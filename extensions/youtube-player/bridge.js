const maxPacketBytes = 2 * 1024 * 1024;
const endpoint = 'ws://127.0.0.1:38947/youtube/';
const pingEndpoint = 'http://127.0.0.1:38947/youtube/ping';
const webPage = /^https?:\/\//;
const syncAlarm = 'live-translator-sync';
const STATE_KEY = 'liveTranslatorBridgeState';
const BACKOFF_MS = [5_000, 15_000, 30_000];
const PING_TIMEOUT_MS = 2000;
const HANDSHAKE_TIMEOUT_MS = 5000;

function detectBrowserSlug() {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  const brands = typeof navigator !== 'undefined' && Array.isArray(navigator.userAgentData?.brands)
    ? navigator.userAgentData.brands.map((b) => String(b?.brand || '')).join(' ')
    : '';
  return /\bEdg\//.test(ua) || /Microsoft Edge/i.test(brands) ? 'edge' : 'chrome';
}

const browserSlug = detectBrowserSlug();

let socket = null;
let phase = 'closed';
let currentLimits = null;
let heartbeat = null;
let connectPromise = null;
let lastConnectAttemptAt = 0;
let consecutiveFailures = 0;
let reconnectTimer = null;
let stateLoaded = false;
let activePort = null;
let activeTabId = null;
let lastRawGeometry = null;
let geometryPushSeq = 0;
let cachedTabMeta = null;
let captureSeq = 0;
let waitingForKey = true;
let tabsDebounce = null;
let cachedKey = null;

function indicate(tabId, text, title) {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  void chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  void chrome.action.setTitle({ tabId, title }).catch(() => {});
}

function sendJson(payload) {
  if (phase === 'ready' && socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

async function loadBackoffState() {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const stored = await chrome.storage?.session?.get?.(STATE_KEY);
    const s = stored?.[STATE_KEY];
    if (s && typeof s === 'object') {
      if (Number.isInteger(s.consecutiveFailures) && s.consecutiveFailures >= 0) {
        consecutiveFailures = s.consecutiveFailures;
      }
      if (typeof s.lastConnectAttemptAt === 'number' && Number.isFinite(s.lastConnectAttemptAt)) {
        lastConnectAttemptAt = s.lastConnectAttemptAt;
      }
    }
  } catch {}
}

function saveBackoffState() {
  try {
    void chrome.storage?.session?.set?.({
      [STATE_KEY]: { consecutiveFailures, lastConnectAttemptAt },
    })?.catch?.(() => {});
  } catch {}
}

async function isDesktopListening() {
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(PING_TIMEOUT_MS)
      : undefined;
    const res = await fetch(pingEndpoint, {
      method: 'HEAD',
      mode: 'cors',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    });
    return res.status === 204 || res.status === 426;
  } catch {
    return false;
  }
}

async function loadHmacKey() {
  if (cachedKey) return cachedKey;
  const config = await fetch(chrome.runtime.getURL('local.json')).then((r) => r.json());
  if (typeof config?.key !== 'string' || !/^[0-9a-f]{64}$/.test(config.key)) {
    throw new Error('Invalid local setup.');
  }
  cachedKey = await crypto.subtle.importKey(
    'raw',
    Uint8Array.fromHex(config.key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  return cachedKey;
}

async function pushTabs() {
  if (phase !== 'ready' || socket?.readyState !== WebSocket.OPEN) return;
  if (typeof chrome.tabs?.query !== 'function') return;
  try {
    const raw = await chrome.tabs.query({});
    const tabs = raw
      .filter((t) => Number.isInteger(t.id) && t.id > 0 && webPage.test(t.url ?? ''))
      .sort((a, b) => {
        if (Boolean(a.audible) !== Boolean(b.audible)) return a.audible ? -1 : 1;
        if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
        return (a.windowId ?? 0) - (b.windowId ?? 0) || (a.index ?? 0) - (b.index ?? 0);
      })
      .map((t) => ({
        id: t.id,
        title: String(t.title || t.url || '').slice(0, 140),
        url: String(t.url || '').slice(0, 512),
        audible: Boolean(t.audible),
        active: Boolean(t.active),
      }));
    sendJson({ type: 'tabs', tabs, selectedTabId: activeTabId });
  } catch {
    // Ignore transient tab query errors during window close
  }
}

function schedulePushTabs() {
  if (phase !== 'ready') return;
  clearTimeout(tabsDebounce);
  tabsDebounce = setTimeout(() => {
    tabsDebounce = null;
    void pushTabs();
  }, 150);
}

async function refreshTabMeta(tabId) {
  const tab = typeof chrome.tabs?.get === 'function' ? await chrome.tabs.get(tabId) : null;
  if (!tab) return null;
  const [win, zoomFactor] = await Promise.all([
    typeof chrome.windows?.get === 'function'
      ? chrome.windows.get(tab.windowId).catch(() => null)
      : Promise.resolve(null),
    typeof chrome.tabs?.getZoom === 'function'
      ? chrome.tabs.getZoom(tabId).catch(() => 1)
      : Promise.resolve(1),
  ]);
  const windowState = win?.state || 'normal';
  const windowBounds = win && Number.isFinite(win.left) && Number.isFinite(win.top) &&
      Number.isFinite(win.width) && Number.isFinite(win.height)
    ? { left: win.left, top: win.top, width: win.width, height: win.height }
    : null;
  return {
    tabId,
    windowId: tab.windowId ?? null,
    tabActive: Boolean(tab.active),
    windowState,
    windowBounds,
    zoomFactor: Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1,
  };
}

function sendGeometryWithMeta(tabId, rawGeometry, meta) {
  const tabActive = meta ? meta.tabActive : true;
  const windowState = meta ? meta.windowState : 'normal';
  const windowBounds = meta ? meta.windowBounds : null;
  const zoomFactor = meta ? meta.zoomFactor : 1;
  sendJson({
    type: 'geometry',
    tabId,
    visible: Boolean(rawGeometry.visible) && tabActive && windowState !== 'minimized',
    tabActive,
    windowState,
    windowBounds,
    zoomFactor,
    videoRect: rawGeometry.videoRect,
    clipRect: rawGeometry.clipRect,
    viewport: rawGeometry.viewport,
    isFullscreen: Boolean(rawGeometry.isFullscreen),
  });
}

async function pushGeometry(rawGeometry = lastRawGeometry, forceRefreshMeta = false) {
  if (phase !== 'ready' || socket?.readyState !== WebSocket.OPEN || !activeTabId) return;
  const tabId = activeTabId;
  // Always invalidate cached tab metadata when a forced refresh is requested (tab switch,
  // window focus/bounds change) BEFORE any early return, so a stale `tabActive: false`
  // cached while leaving the video tab can never stick when returning to the tab.
  if (forceRefreshMeta) {
    cachedTabMeta = null;
  }
  if (!rawGeometry || !rawGeometry.visible) {
    sendJson({ type: 'geometry', tabId, visible: false });
    return;
  }
  // Fast zero-await path during smooth page scrolling using cached tab/window/zoom metadata
  if (!forceRefreshMeta && cachedTabMeta && cachedTabMeta.tabId === tabId) {
    sendGeometryWithMeta(tabId, rawGeometry, cachedTabMeta);
    return;
  }
  const seq = ++geometryPushSeq;
  try {
    const meta = await refreshTabMeta(tabId);
    if (seq !== geometryPushSeq || activeTabId !== tabId) return;
    if (meta) cachedTabMeta = meta;
    const latestRaw = lastRawGeometry || rawGeometry;
    if (!latestRaw || !latestRaw.visible) {
      sendJson({ type: 'geometry', tabId, visible: false });
      return;
    }
    sendGeometryWithMeta(tabId, latestRaw, meta);
  } catch {
    // Ignore transient tab/window query errors during navigation/close
  }
}

function disconnectActivePort(notifyEnded = false) {
  const port = activePort;
  const tabId = activeTabId;
  activePort = null;
  activeTabId = null;
  lastRawGeometry = null;
  cachedTabMeta = null;
  waitingForKey = true;
  if (tabId) indicate(tabId, '', 'Connect Video Player');
  if (notifyEnded && tabId) {
    sendJson({ type: 'tab-ended', tabId });
  }
  if (port) {
    try { port.disconnect(); } catch {}
  }
}

function scheduleFastReconnect(delaysMs) {
  if (!delaysMs.length || reconnectTimer) return;
  const [nextDelay, ...rest] = delaysMs;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (phase === 'ready' && socket?.readyState === WebSocket.OPEN) return;
    void ensureSocket(true).then((ok) => {
      if (!ok && rest.length > 0) {
        scheduleFastReconnect(rest);
      }
    });
  }, nextDelay);
}

async function ensureSocket(force = false) {
  if (phase === 'ready' && socket?.readyState === WebSocket.OPEN) {
    return true;
  }
  await loadBackoffState();
  ensureSyncAlarm();
  if (force) {
    consecutiveFailures = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    saveBackoffState();
  }
  if (connectPromise) return connectPromise;
  const now = Date.now();
  const minDelay = consecutiveFailures > 0
    ? BACKOFF_MS[Math.min(consecutiveFailures - 1, BACKOFF_MS.length - 1)]
    : BACKOFF_MS[0];
  if (!force && now - lastConnectAttemptAt < minDelay) {
    return false;
  }
  lastConnectAttemptAt = now;
  saveBackoffState();

  connectPromise = new Promise((resolve) => {
    let settled = false;
    let reachedReady = false;
    let handshakeTimer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      connectPromise = null;
      if (ok) {
        consecutiveFailures = 0;
      } else if (!reachedReady) {
        consecutiveFailures = Math.min(consecutiveFailures + 1, BACKOFF_MS.length);
      }
      saveBackoffState();
      resolve(ok);
    };

    (async () => {
      try {
        // Probe over HTTP first: in MV3 service workers a refused fetch() only rejects
        // the JS promise (caught cleanly), whereas a refused new WebSocket() always logs
        // a hard ERR_CONNECTION_REFUSED entry to chrome://extensions Errors.
        if (!await isDesktopListening()) {
          finish(false);
          return;
        }
        const key = await loadHmacKey();
        const clientNonce = crypto.getRandomValues(new Uint8Array(16)).toHex();
        const ws = new WebSocket(`${endpoint}${clientNonce}/${browserSlug}`);
        socket = ws;
        phase = 'challenge';
        handshakeTimer = setTimeout(() => {
          if (socket === ws && phase !== 'ready') {
            try { ws.close(); } catch {}
          }
          finish(false);
        }, HANDSHAKE_TIMEOUT_MS);

        ws.onerror = () => {
          if (socket === ws) {
            try { ws.close(); } catch {}
          }
          finish(false);
        };

        ws.onclose = () => {
          const wasReady = reachedReady;
          if (socket === ws) {
            clearInterval(heartbeat);
            heartbeat = null;
            socket = null;
            phase = 'closed';
            currentLimits = null;
            disconnectActivePort();
          }
          finish(false);
          if (wasReady) {
            consecutiveFailures = 0;
            saveBackoffState();
            ensureSyncAlarm();
            scheduleFastReconnect([2_000, 3_000, 5_000]);
          }
        };

        ws.onmessage = async ({ data }) => {
          if (socket !== ws || typeof data !== 'string') return;
          try {
            const message = JSON.parse(data);
            if (phase === 'challenge') {
              phase = 'verifying';
              const { nonce, proof } = message;
              if (!/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(proof)) {
                throw new Error('Invalid desktop challenge.');
              }
              const bytes = (role) => new TextEncoder().encode(`live-translator/youtube/v1/${role}/${clientNonce}/${nonce}`);
              if (!await crypto.subtle.verify('HMAC', key, Uint8Array.fromHex(proof), bytes('desktop'))) {
                throw new Error('Desktop connection could not be verified.');
              }
              const answer = await crypto.subtle.sign('HMAC', key, bytes('extension'));
              if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
              phase = 'limits';
              ws.send(new Uint8Array(answer).toHex());
            } else if (phase === 'limits') {
              phase = 'ready';
              reachedReady = true;
              currentLimits = message;
              heartbeat = setInterval(() => {
                if (socket === ws && ws.readyState === WebSocket.OPEN) ws.send('heartbeat');
              }, 15_000);
              finish(true);
              void pushTabs();
            } else if (phase === 'ready') {
              if (message?.type === 'select-tab' && Number.isInteger(message.tabId)) {
                void captureTab(message.tabId);
              } else if (message?.type === 'request-keyframe') {
                if (activePort && (!Number.isInteger(message.tabId) || activeTabId === message.tabId)) {
                  waitingForKey = true;
                  try {
                    activePort.postMessage({ type: 'request-keyframe' });
                  } catch {
                    if (Number.isInteger(message.tabId)) void captureTab(message.tabId);
                  }
                } else if (Number.isInteger(message.tabId)) {
                  void captureTab(message.tabId);
                }
              } else if (message?.type === 'stop-tab') {
                disconnectActivePort();
                void pushTabs();
              } else if (message?.type === 'list-tabs') {
                void pushTabs();
              }
            } else {
              ws.close();
            }
          } catch {
            ws.close();
          }
        };
      } catch {
        finish(false);
      }
    })();
  });

  return connectPromise;
}

async function pickTargetFrame(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      if (typeof globalThis.liveTranslatorProbeVideo === 'function') {
        return globalThis.liveTranslatorProbeVideo();
      }
      return -1;
    },
  });
  let bestFrameId = 0;
  let bestScore = -1;
  for (const entry of results) {
    const score = typeof entry?.result === 'number' ? entry.result : -1;
    if (score > bestScore) {
      bestScore = score;
      bestFrameId = entry.frameId;
    }
  }
  return bestFrameId;
}

async function captureTab(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, message: 'Invalid browser tab.' };
  }
  const seq = ++captureSeq;
  if (typeof chrome.tabs?.get === 'function') {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (seq !== captureSeq) return { ok: false, message: 'Superseded by another tab.' };
      if (!webPage.test(tab?.url ?? '')) {
        indicate(tabId, '!', 'Open a webpage with a video first');
        return { ok: false, message: 'Open a webpage with a video first.' };
      }
    } catch {
      void pushTabs();
      return { ok: false, message: 'That tab is no longer open.' };
    }
  }

  indicate(tabId, '...', 'Connecting to Live Translator');
  const ready = await ensureSocket(true);
  if (seq !== captureSeq) return { ok: false, message: 'Superseded by another tab.' };
  if (!ready) {
    indicate(tabId, '!', 'Start Live Translator with Browser Tab selected');
    return { ok: false, message: 'Start Live Translator with Browser Tab selected.' };
  }

  if (activePort && activeTabId === tabId) {
    waitingForKey = true;
    try {
      activePort.postMessage({ type: 'request-keyframe' });
      indicate(tabId, 'ON', 'Connected to Live Translator');
      sendJson({ type: 'tab-selected', tabId });
      void pushTabs();
      if (lastRawGeometry) void pushGeometry(lastRawGeometry, true);
      return { ok: true };
    } catch {
      disconnectActivePort(false);
    }
  } else if (activePort) {
    disconnectActivePort(false);
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['player.js'],
    });
    if (seq !== captureSeq) return { ok: false, message: 'Superseded by another tab.' };
    const frameId = await pickTargetFrame(tabId);
    if (seq !== captureSeq) return { ok: false, message: 'Superseded by another tab.' };
    const result = await chrome.tabs.sendMessage(
      tabId,
      { type: 'connect-youtube-player' },
      { frameId },
    );
    if (seq !== captureSeq) return { ok: false, message: 'Superseded by another tab.' };
    indicate(
      tabId,
      result?.ok ? 'ON' : '!',
      result?.ok ? 'Connected to Live Translator' : (result?.message ?? 'Could not connect to Live Translator'),
    );
    if (!result?.ok) {
      sendJson({ type: 'waiting' });
    }
    return result;
  } catch {
    if (seq === captureSeq) {
      indicate(tabId, '!', 'Could not connect to this tab');
      sendJson({ type: 'waiting' });
    }
    return { ok: false, message: 'Could not connect to this tab.' };
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  if (!webPage.test(tab.url ?? '')) {
    indicate(tab.id, '!', 'Open a webpage with a video first');
    return;
  }
  await captureTab(tab.id);
});

chrome.runtime.onConnect.addListener((port) => {
  const sender = port.sender;
  if (port.name !== 'youtube-player' || sender?.id !== chrome.runtime.id ||
      !sender.tab?.id || !Number.isInteger(sender.frameId) || sender.frameId < 0 ||
      !webPage.test(sender.url ?? '')) {
    port.disconnect();
    return;
  }

  const tabId = sender.tab.id;
  if (activePort && activePort !== port) {
    disconnectActivePort();
  }
  activePort = port;
  activeTabId = tabId;
  cachedTabMeta = null;
  waitingForKey = true;

  port.onDisconnect.addListener(() => {
    if (activePort === port) {
      activePort = null;
      activeTabId = null;
      lastRawGeometry = null;
      cachedTabMeta = null;
      waitingForKey = true;
      indicate(tabId, '', 'Connect Video Player');
      sendJson({ type: 'tab-ended', tabId });
      void pushTabs();
    }
  });

  port.onMessage.addListener((message) => {
    if (activePort !== port) return;
    if (message?.type === 'connect') {
      void (async () => {
        const ready = await ensureSocket(true);
        if (activePort !== port) return;
        if (!ready || !currentLimits) {
          port.postMessage({ type: 'error', message: 'Rebuild Live Translator and reload the browser extension.' });
          port.disconnect();
          return;
        }
        waitingForKey = true;
        sendJson({ type: 'tab-selected', tabId });
        port.postMessage({ type: 'limits', limits: currentLimits, binaryProbe: new Uint8Array(1) });
        void pushTabs();
      })();
    } else if (phase === 'ready' && socket?.readyState === WebSocket.OPEN) {
      if (message?.type === 'frame') {
        let packet = message.packet;
        if (typeof packet === 'string' && packet.length <= 4 * Math.ceil(maxPacketBytes / 3)) {
          try {
            packet = Uint8Array.fromBase64(packet);
          } catch {
            packet = undefined;
          }
        }
        if (!(packet instanceof Uint8Array) || packet.length <= 21 || packet.length > maxPacketBytes) {
          port.postMessage({ type: 'ack', dropped: true });
          return;
        }
        const key = packet[20] === 1;
        const dropped = socket.bufferedAmount > 512 * 1024 || (waitingForKey && !key);
        waitingForKey = dropped;
        if (!dropped) socket.send(packet);
        port.postMessage({ type: 'ack', dropped });
      } else if (message?.type === 'geometry') {
        const becameVisible = Boolean(message.visible) && !lastRawGeometry?.visible;
        lastRawGeometry = message;
        void pushGeometry(message, becameVisible);
      } else if (message?.type === 'waiting' || message?.type === 'unsupported') {
        lastRawGeometry = null;
        waitingForKey = true;
        socket.send(message.type);
      }
    }
  });
});

function ensureSyncAlarm() {
  try {
    chrome.alarms?.create?.(syncAlarm, { periodInMinutes: 0.5 });
  } catch {}
}

chrome.runtime.onInstalled?.addListener?.(() => {
  ensureSyncAlarm();
  void ensureSocket(true);
});

chrome.runtime.onStartup?.addListener?.(() => {
  ensureSyncAlarm();
  void ensureSocket(true);
});

chrome.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm?.name === syncAlarm) void ensureSocket();
});

chrome.tabs?.onCreated?.addListener?.(() => {
  if (phase === 'ready') schedulePushTabs();
});

chrome.tabs?.onRemoved?.addListener?.((tabId) => {
  if (activeTabId === tabId) disconnectActivePort(true);
  if (phase === 'ready') schedulePushTabs();
});

chrome.tabs?.onActivated?.addListener?.((activeInfo) => {
  if (phase === 'ready') {
    schedulePushTabs();
    if (activeTabId) {
      cachedTabMeta = null;
      if (activeInfo && Number.isInteger(activeInfo.tabId) && activeInfo.tabId === activeTabId && activePort) {
        try {
          activePort.postMessage({ type: 'request-geometry' });
        } catch {}
      }
      void pushGeometry(lastRawGeometry, true);
    }
  } else {
    void ensureSocket();
  }
});

chrome.tabs?.onZoomChange?.addListener?.((info) => {
  if (phase === 'ready' && activeTabId && info?.tabId === activeTabId) {
    if (cachedTabMeta && cachedTabMeta.tabId === activeTabId &&
        typeof info.newZoomFactor === 'number' && Number.isFinite(info.newZoomFactor) && info.newZoomFactor > 0) {
      cachedTabMeta.zoomFactor = info.newZoomFactor;
      void pushGeometry(lastRawGeometry, false);
    } else {
      void pushGeometry(lastRawGeometry, true);
    }
  }
});

chrome.windows?.onBoundsChanged?.addListener?.((win) => {
  if (phase === 'ready' && activeTabId) {
    if (cachedTabMeta && cachedTabMeta.tabId === activeTabId && win &&
        cachedTabMeta.windowId === win.id &&
        Number.isFinite(win.left) && Number.isFinite(win.top) &&
        Number.isFinite(win.width) && Number.isFinite(win.height)) {
      cachedTabMeta.windowState = win.state || cachedTabMeta.windowState;
      cachedTabMeta.windowBounds = { left: win.left, top: win.top, width: win.width, height: win.height };
      void pushGeometry(lastRawGeometry, false);
    } else {
      void pushGeometry(lastRawGeometry, true);
    }
  }
});

chrome.windows?.onFocusChanged?.addListener?.(() => {
  if (phase === 'ready') {
    if (activeTabId) void pushGeometry(lastRawGeometry, true);
  } else {
    void ensureSocket();
  }
});

chrome.tabs?.onUpdated?.addListener?.((_tabId, changeInfo) => {
  if (!changeInfo) return;
  if (changeInfo.title !== undefined || changeInfo.url !== undefined ||
      changeInfo.audible !== undefined || changeInfo.status === 'complete') {
    if (phase === 'ready') schedulePushTabs();
  }
});

void (async () => {
  await loadBackoffState();
  ensureSyncAlarm();
  await ensureSocket();
})();
