import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, type VerifyClientCallbackSync, type WebSocket } from 'ws';
import {
  BROWSER_PRESET_BUNDLE_IDS,
  type SupportedBrowserBundleId,
} from '../config/capturePreferences';
import type { NativeVideoFrame } from './windowCapture';

export type YoutubeVideoStatus = 'connected' | 'waiting' | 'unsupported' | 'ended' | 'failed';

export interface Rect2D {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface BrowserVideoGeometry {
  browser: SupportedBrowserBundleId;
  tabId: number;
  visible: boolean;
  tabActive: boolean;
  windowState: string;
  windowBounds: Rect2D | null;
  zoomFactor: number;
  videoRect: Rect2D | null;
  clipRect: Rect2D | null;
  viewport: { width: number; height: number } | null;
  isFullscreen: boolean;
}

export interface BrowserTabInfo {
  id: number;
  title: string;
  url: string;
  audible: boolean;
  active: boolean;
}

export interface BrowserTabState {
  browser: SupportedBrowserBundleId;
  extensionConnected: boolean;
  tabs: BrowserTabInfo[];
  selectedTabId: number | null;
  rememberedTabId?: number | null;
}

export interface YoutubeTabState {
  activeBrowser: SupportedBrowserBundleId;
  browsers: Record<SupportedBrowserBundleId, BrowserTabState>;
  extensionConnected: boolean;
  tabs: BrowserTabInfo[];
  selectedTabId: number | null;
}

interface VideoLimits {
  maxWidth: number;
  maxHeight: number;
  fps: number;
}

interface BrowserClient {
  browser: SupportedBrowserBundleId;
  socket: WebSocket;
  tabs: BrowserTabInfo[];
  selectedTabId: number | null;
  lastTimestamp: number;
  needsKeyframe: boolean;
}

const HEADER_BYTES = 21;
const MAX_PACKET_BYTES = 2 * 1024 * 1024;
const MAX_TABS = 200;
export const YOUTUBE_BRIDGE_PORT = 38947;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const NONCE_PATH = /^\/youtube\/([0-9a-f]{32})(?:\/(chrome|edge))?$/;
const WEB_URL = /^https?:\/\//;

function slugToBrowser(slug: string | undefined): SupportedBrowserBundleId {
  return slug === 'edge' ? BROWSER_PRESET_BUNDLE_IDS.edge : BROWSER_PRESET_BUNDLE_IDS.chrome;
}

function emptyBrowserState(browser: SupportedBrowserBundleId): BrowserTabState {
  return { browser, extensionConnected: false, tabs: [], selectedTabId: null };
}

function parseBrowserTabs(raw: unknown): BrowserTabInfo[] {
  if (!Array.isArray(raw)) return [];
  const tabs: BrowserTabInfo[] = [];
  for (const item of raw) {
    if (tabs.length >= MAX_TABS) break;
    if (!item || typeof item !== 'object') continue;
    const { id, title, url, audible, active } = item as Partial<BrowserTabInfo>;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) continue;
    if (typeof url !== 'string' || !WEB_URL.test(url)) continue;
    const cleanUrl = url.slice(0, 512);
    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 140) : cleanUrl;
    tabs.push({
      id,
      title: cleanTitle,
      url: cleanUrl,
      audible: Boolean(audible),
      active: Boolean(active),
    });
  }
  return tabs;
}

function parseRect2D(raw: unknown): Rect2D | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Rect2D>;
  if (
    typeof r.left !== 'number' || !Number.isFinite(r.left) ||
    typeof r.top !== 'number' || !Number.isFinite(r.top) ||
    typeof r.width !== 'number' || !Number.isFinite(r.width) ||
    typeof r.height !== 'number' || !Number.isFinite(r.height)
  ) {
    return null;
  }
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function parseBrowserGeometry(
  raw: Record<string, unknown>,
  browser: SupportedBrowserBundleId
): BrowserVideoGeometry | null {
  const tabId = typeof raw.tabId === 'number' && Number.isSafeInteger(raw.tabId) && raw.tabId > 0
    ? raw.tabId
    : 0;
  if (!tabId) return null;
  const viewportRaw = raw.viewport as { width?: unknown; height?: unknown } | undefined;
  const viewport =
    viewportRaw &&
    typeof viewportRaw.width === 'number' && Number.isFinite(viewportRaw.width) && viewportRaw.width > 0 &&
    typeof viewportRaw.height === 'number' && Number.isFinite(viewportRaw.height) && viewportRaw.height > 0
      ? { width: viewportRaw.width, height: viewportRaw.height }
      : null;
  const zoom = typeof raw.zoomFactor === 'number' && Number.isFinite(raw.zoomFactor) && raw.zoomFactor > 0
    ? raw.zoomFactor
    : 1;
  return {
    browser,
    tabId,
    visible: Boolean(raw.visible),
    tabActive: raw.tabActive !== false,
    windowState: typeof raw.windowState === 'string' ? raw.windowState : 'normal',
    windowBounds: parseRect2D(raw.windowBounds),
    zoomFactor: zoom,
    videoRect: parseRect2D(raw.videoRect),
    clipRect: parseRect2D(raw.clipRect),
    viewport,
    isFullscreen: Boolean(raw.isFullscreen),
  };
}

export class YoutubeCapture {
  private current: {
    httpServer: http.Server;
    server: WebSocketServer;
    clients: Map<SupportedBrowserBundleId, BrowserClient>;
    activeBrowser: SupportedBrowserBundleId;
    acceptFrames: boolean;
    lastGeometry: BrowserVideoGeometry | null;
    onFrame: (frame: NativeVideoFrame) => void;
    onStatus: (status: YoutubeVideoStatus) => void;
    onTabs?: (state: YoutubeTabState) => void;
    onGeometry?: (geometry: BrowserVideoGeometry | null) => void;
  } | null = null;

  constructor(private readonly port = YOUTUBE_BRIDGE_PORT) {}

  isListening(): boolean {
    return this.current !== null;
  }

  getTabState(browser?: SupportedBrowserBundleId): YoutubeTabState {
    const session = this.current;
    const active = browser ?? session?.activeBrowser ?? BROWSER_PRESET_BUNDLE_IDS.chrome;
    const browsers: Record<SupportedBrowserBundleId, BrowserTabState> = {
      [BROWSER_PRESET_BUNDLE_IDS.chrome]: emptyBrowserState(BROWSER_PRESET_BUNDLE_IDS.chrome),
      [BROWSER_PRESET_BUNDLE_IDS.edge]: emptyBrowserState(BROWSER_PRESET_BUNDLE_IDS.edge),
    };
    if (session) {
      for (const [bundleId, client] of session.clients.entries()) {
        if (client.socket.readyState === 1) {
          browsers[bundleId] = {
            browser: bundleId,
            extensionConnected: true,
            tabs: [...client.tabs],
            selectedTabId: client.selectedTabId,
          };
        }
      }
    }
    const activeState = browsers[active];
    return {
      activeBrowser: active,
      browsers,
      extensionConnected: activeState.extensionConnected,
      tabs: [...activeState.tabs],
      selectedTabId: activeState.selectedTabId,
    };
  }

  setActiveBrowser(browser: SupportedBrowserBundleId): void {
    const session = this.current;
    if (!session) return;
    if (session.activeBrowser !== browser) {
      const prevClient = session.clients.get(session.activeBrowser);
      if (prevClient && prevClient.selectedTabId !== null) {
        this.stopTab(session.activeBrowser);
      }
      session.activeBrowser = browser;
    }
    const client = session.clients.get(browser);
    if (client) {
      client.lastTimestamp = -1;
      client.needsKeyframe = true;
    }
  }

  setAcceptFrames(accept: boolean): void {
    if (!this.current) return;
    this.current.acceptFrames = accept;
    if (accept) {
      const activeClient = this.current.clients.get(this.current.activeBrowser);
      if (activeClient) activeClient.needsKeyframe = true;
    }
  }

  updateCallbacks(callbacks: {
    onFrame?: (frame: NativeVideoFrame) => void;
    onStatus?: (status: YoutubeVideoStatus) => void;
    onTabs?: (state: YoutubeTabState) => void;
    onGeometry?: (geometry: BrowserVideoGeometry | null) => void;
  }): void {
    if (!this.current) return;
    if (callbacks.onFrame) this.current.onFrame = callbacks.onFrame;
    if (callbacks.onStatus) this.current.onStatus = callbacks.onStatus;
    if (callbacks.onTabs) this.current.onTabs = callbacks.onTabs;
    if (callbacks.onGeometry) this.current.onGeometry = callbacks.onGeometry;
  }

  getLastGeometry(): BrowserVideoGeometry | null {
    return this.current?.lastGeometry ?? null;
  }

  selectTab(tabId: number, browser?: SupportedBrowserBundleId): boolean {
    const session = this.current;
    if (!session || !Number.isSafeInteger(tabId) || tabId <= 0) return false;
    const targetBrowser = browser ?? session.activeBrowser;
    if (targetBrowser !== session.activeBrowser) {
      this.setActiveBrowser(targetBrowser);
    }
    const client = session.clients.get(targetBrowser);
    if (!client || client.socket.readyState !== 1) return false;
    client.lastTimestamp = -1;
    client.needsKeyframe = true;
    client.socket.send(JSON.stringify({ type: 'select-tab', tabId }));
    return true;
  }

  stopTab(browser?: SupportedBrowserBundleId): void {
    const session = this.current;
    if (!session) return;
    const targets = browser
      ? [session.clients.get(browser)].filter((c): c is BrowserClient => Boolean(c))
      : Array.from(session.clients.values());
    for (const client of targets) {
      client.needsKeyframe = true;
      client.selectedTabId = null;
      if (client.socket.readyState === 1) {
        client.socket.send(JSON.stringify({ type: 'stop-tab' }));
      }
    }
    if (!browser || browser === session.activeBrowser) {
      session.lastGeometry = null;
      session.onGeometry?.(null);
    }
  }

  requestTabs(browser?: SupportedBrowserBundleId): void {
    const session = this.current;
    if (!session) return;
    const targets = browser
      ? [session.clients.get(browser)].filter((c): c is BrowserClient => Boolean(c))
      : Array.from(session.clients.values());
    for (const client of targets) {
      if (client.socket.readyState === 1) {
        client.socket.send(JSON.stringify({ type: 'list-tabs' }));
      }
    }
  }

  async start(
    key: Buffer,
    limits: VideoLimits,
    onFrame: (frame: NativeVideoFrame) => void,
    onStatus: (status: YoutubeVideoStatus) => void,
    onTabs?: (state: YoutubeTabState) => void,
    acceptFrames = true,
    activeBrowser: SupportedBrowserBundleId = BROWSER_PRESET_BUNDLE_IDS.chrome,
    onGeometry?: (geometry: BrowserVideoGeometry | null) => void,
  ): Promise<number> {
    this.stop();
    const httpServer = http.createServer((req, res) => {
      if (req.method === 'HEAD' && req.url === '/youtube/ping') {
        // Host-permitted extension HEAD requests can omit Origin.
        const { origin } = req.headers;
        if (origin !== undefined && !EXTENSION_ORIGIN.test(origin)) {
          res.writeHead(403, { Connection: 'close', 'Cache-Control': 'no-store' }).end();
          return;
        }
        res.writeHead(204, {
          Connection: 'close',
          'Cache-Control': 'no-store',
          ...(origin === undefined ? {} : { 'Access-Control-Allow-Origin': origin }),
        }).end();
        return;
      }
      res.writeHead(426, { Connection: 'close', 'Content-Type': 'text/plain' }).end('Upgrade Required');
    });
    const verifyClient: VerifyClientCallbackSync = ({ origin, req }) =>
      EXTENSION_ORIGIN.test(origin) && NONCE_PATH.test(req.url ?? '') && server.clients.size < 8;
    const server = new WebSocketServer({
      server: httpServer, maxPayload: MAX_PACKET_BYTES, perMessageDeflate: false, verifyClient,
    });
    // ws re-emits httpServer errors onto WebSocketServer; absorb here so httpServer's
    // error listener owns startup rejection and runtime failure without uncaught throws.
    server.on('error', () => {});
    const session: NonNullable<YoutubeCapture['current']> = {
      httpServer,
      server,
      clients: new Map(),
      activeBrowser,
      acceptFrames,
      lastGeometry: null,
      onFrame,
      onStatus,
      onTabs,
      onGeometry,
    };
    this.current = session;

    const emitTabs = () => {
      if (this.current === session) session.onTabs?.(this.getTabState());
    };

    server.on('connection', (socket, req) => {
      const match = NONCE_PATH.exec(req.url ?? '');
      const clientNonce = match?.[1];
      const browser = slugToBrowser(match?.[2]);
      if (this.current !== session || !clientNonce) {
        socket.terminate();
        return;
      }
      const serverNonce = randomBytes(16).toString('hex');
      const proof = (role: 'desktop' | 'extension') => createHmac('sha256', key)
        .update(`live-translator/youtube/v1/${role}/${clientNonce}/${serverNonce}`).digest();
      const authenticateBy = setTimeout(() => socket.terminate(), 5000);
      socket.on('error', () => socket.terminate());
      socket.on('close', () => {
        clearTimeout(authenticateBy);
        if (this.current === session && session.clients.get(browser)?.socket === socket) {
          session.clients.delete(browser);
          emitTabs();
          if (session.activeBrowser === browser) {
            session.lastGeometry = null;
            session.onGeometry?.(null);
            if (session.acceptFrames) session.onStatus('ended');
          }
        }
      });
      socket.send(JSON.stringify({ nonce: serverNonce, proof: proof('desktop').toString('hex') }));

      let authenticated = false;
      socket.on('message', (data, binary) => {
        if (this.current !== session || !Buffer.isBuffer(data)) return;
        if (!authenticated) {
          const response = data.length === 64 && !binary ? data.toString('utf8') : '';
          if (!/^[0-9a-f]{64}$/.test(response) || !timingSafeEqual(Buffer.from(response, 'hex'), proof('extension'))) {
            socket.close(1008, 'Invalid extension proof.');
            return;
          }
          authenticated = true;
          clearTimeout(authenticateBy);
          const previous = session.clients.get(browser);
          const client: BrowserClient = {
            browser,
            socket,
            tabs: [],
            selectedTabId: null,
            lastTimestamp: -1,
            needsKeyframe: true,
          };
          session.clients.set(browser, client);
          previous?.socket.close(1000, 'Switched to another connection.');
          socket.send(JSON.stringify(limits));
          emitTabs();
          if (session.acceptFrames && session.activeBrowser === browser) {
            session.onStatus('connected');
          }
          return;
        }
        const client = session.clients.get(browser);
        if (!client || client.socket !== socket) return;
        const isActiveBrowser = session.activeBrowser === browser;
        if (!binary) {
          if (data.equals(Buffer.from('unsupported'))) {
            client.needsKeyframe = true;
            client.selectedTabId = null;
            emitTabs();
            if (isActiveBrowser) {
              session.lastGeometry = null;
              session.onGeometry?.(null);
              if (session.acceptFrames) session.onStatus('unsupported');
            }
            if (!session.onTabs) {
              session.clients.delete(browser);
              socket.close();
            }
            return;
          }
          if (data.equals(Buffer.from('waiting'))) {
            client.needsKeyframe = true;
            if (isActiveBrowser) {
              session.lastGeometry = null;
              session.onGeometry?.(null);
              if (session.acceptFrames) session.onStatus('waiting');
            }
            return;
          }
          if (data.length > 0 && data[0] === 0x7b) {
            try {
              const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
              if (msg.type === 'tabs') {
                client.tabs = parseBrowserTabs(msg.tabs);
                client.selectedTabId = typeof msg.selectedTabId === 'number' &&
                  Number.isSafeInteger(msg.selectedTabId) && msg.selectedTabId > 0
                  ? msg.selectedTabId
                  : null;
                emitTabs();
              } else if (msg.type === 'tab-selected' && typeof msg.tabId === 'number' &&
                  Number.isSafeInteger(msg.tabId) && msg.tabId > 0) {
                console.log(`[YoutubeCapture] tab-selected (${browser}, tabId=${msg.tabId})`);
                client.selectedTabId = msg.tabId;
                client.lastTimestamp = -1;
                client.needsKeyframe = true;
                emitTabs();
                if (session.acceptFrames && isActiveBrowser) session.onStatus('connected');
              } else if (msg.type === 'tab-ended') {
                if (typeof msg.tabId === 'number' && client.selectedTabId === msg.tabId) {
                  client.selectedTabId = null;
                }
                client.needsKeyframe = true;
                emitTabs();
                if (isActiveBrowser) {
                  session.lastGeometry = null;
                  session.onGeometry?.(null);
                  if (session.acceptFrames) session.onStatus('ended');
                }
              } else if (msg.type === 'geometry') {
                if (isActiveBrowser) {
                  const geom = parseBrowserGeometry(msg, browser);
                  session.lastGeometry = geom;
                  session.onGeometry?.(geom);
                }
              } else if (msg.type === 'waiting') {
                client.needsKeyframe = true;
                if (isActiveBrowser) {
                  session.lastGeometry = null;
                  session.onGeometry?.(null);
                  if (session.acceptFrames) session.onStatus('waiting');
                }
              }
            } catch {
              // Ignore malformed control payload
            }
          }
          return;
        }
        if (!session.acceptFrames || !isActiveBrowser) return;
        if (data.length <= HEADER_BYTES || data.readUInt32LE(0) !== data.length - HEADER_BYTES ||
            data[20] > 1) return;
        const timestampUs = Number(data.readBigUInt64LE(4));
        const capturedAtMs = Number(data.readBigUInt64LE(12));
        const isKeyFrame = data[20] === 1;
        const ageMs = Date.now() - capturedAtMs;
        if (!Number.isSafeInteger(timestampUs) || timestampUs <= client.lastTimestamp ||
            Math.abs(ageMs) > 3000 || (client.needsKeyframe && !isKeyFrame)) {
          if (client.lastTimestamp === -1) {
            const reason = !Number.isSafeInteger(timestampUs)
              ? 'bad-ts'
              : Math.abs(ageMs) > 3000
                ? `stale(age=${ageMs}ms)`
                : !isKeyFrame
                  ? 'awaiting-keyframe'
                  : 'out-of-order';
            console.warn(`[YoutubeCapture] Dropping first frame (${reason}, key=${isKeyFrame})`);
          }
          return;
        }
        if (client.lastTimestamp === -1) {
          console.log(`[YoutubeCapture] First frame accepted (${browser}, age=${ageMs}ms, bytes=${data.length - HEADER_BYTES})`);
        }
        client.lastTimestamp = timestampUs;
        client.needsKeyframe = false;
        session.onFrame({ data: new Uint8Array(data.subarray(HEADER_BYTES)), timestampUs, capturedAtMs, isKeyFrame });
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onClose = () => reject(new Error('The browser video connection was cancelled.'));
      httpServer.once('close', onClose);
      httpServer.once('error', reject);
      httpServer.listen(this.port, '127.0.0.1', () => {
        httpServer.off('close', onClose);
        httpServer.off('error', reject);
        httpServer.on('error', () => {
          if (this.current !== session) return;
          const notifyStatus = session.acceptFrames;
          const statusCb = session.onStatus;
          this.stop();
          if (notifyStatus) statusCb('failed');
        });
        resolve();
      });
    }).catch((err) => {
      if (this.current === session) this.stop();
      throw err;
    });
    if (this.current !== session) throw new Error('The browser video connection was cancelled.');
    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      this.stop();
      throw new Error('Could not open the local browser video connection.');
    }
    return address.port;
  }

  stop(): void {
    const session = this.current;
    if (!session) return;
    this.current = null;
    session.lastGeometry = null;
    session.onGeometry?.(null);
    for (const socket of session.server.clients) socket.terminate();
    session.server.close();
    session.httpServer.close();
    session.httpServer.closeAllConnections?.();
    session.onTabs?.({
      activeBrowser: session.activeBrowser,
      browsers: {
        [BROWSER_PRESET_BUNDLE_IDS.chrome]: emptyBrowserState(BROWSER_PRESET_BUNDLE_IDS.chrome),
        [BROWSER_PRESET_BUNDLE_IDS.edge]: emptyBrowserState(BROWSER_PRESET_BUNDLE_IDS.edge),
      },
      extensionConnected: false,
      tabs: [],
      selectedTabId: null,
    });
  }
}
