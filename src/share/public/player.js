'use strict';

const invite = new URLSearchParams(location.hash.slice(1));
let language = invite.get('language');
const token = invite.get('token');
const room = invite.get('room') || undefined;
const languages = new Map([
  ['en', 'English'], ['zh', 'Chinese'], ['id', 'Indonesian'], ['vi', 'Vietnamese'],
]);
const listen = document.getElementById('listen');
const muteBtn = document.getElementById('mute');
const volume = document.getElementById('volume');
const status = document.getElementById('status');
const caption = document.getElementById('caption');
const channelPicker = document.getElementById('channel');
const langHeading = document.getElementById('language');
const sources = new Set();
const captionTimers = new Set();
let socket;
let context;
let gain;
let nextAt = 0;
let skipPhrase = true;
let generation;
let channelState;
let closed = false;
let retry;
let reconnectDelayMs = 1000;
let muted = false;
let lastVolume = Number(volume.value) || 90;

function setStatus(text, state = 'idle') {
  status.textContent = text;
  status.dataset.state = state;
}

function updateListenButton(active) {
  listen.textContent = active ? 'Stop' : 'Listen';
  listen.dataset.active = active ? 'true' : 'false';
}

function applyGain() {
  const pct = muted ? 0 : Math.max(0, Math.min(100, Number(volume.value) || 0));
  if (gain) gain.gain.value = pct / 100;
  muteBtn.setAttribute('aria-pressed', String(muted || pct === 0));
  muteBtn.textContent = muted || pct === 0 ? 'Muted' : `${pct}%`;
  muteBtn.title = muted || pct === 0 ? 'Unmute' : 'Mute';
}

function updateHeading() {
  const name = languages.get(language);
  langHeading.textContent = name || 'Room';
  document.title = name ? `Live Translator · ${name}` : 'Live Translator';
}

function resetPlayback() {
  for (const timer of captionTimers) clearTimeout(timer);
  captionTimers.clear();
  for (const source of sources) {
    try { source.stop(); } catch { /* already stopped */ }
    try { source.disconnect(); } catch { /* ignore */ }
  }
  sources.clear();
  caption.textContent = '';
  nextAt = 0;
  skipPhrase = true;
}

function stop(nextStatus = 'Ready', state = 'idle') {
  clearTimeout(retry);
  retry = undefined;
  reconnectDelayMs = 1000;
  const current = socket;
  socket = undefined;
  closed = true;
  if (current) {
    try { current.close(); } catch { /* ignore */ }
  }
  generation = undefined;
  channelState = undefined;
  resetPlayback();
  updateListenButton(false);
  setStatus(nextStatus, state);
}

function play(message) {
  if (!context || !gain || message.generation !== generation || channelState !== 'live') return;
  if (typeof message.pcm !== 'string' || !message.pcm) return;
  const now = context.currentTime;
  // Skip at phrase boundaries so ordinary synthesis bursts do not clip words.
  if (message.phraseStart) skipPhrase = nextAt > now + 2;
  if (skipPhrase) return;
  let pcm;
  try {
    pcm = atob(message.pcm);
  } catch {
    return;
  }
  const samples = pcm.length / 2;
  if (!Number.isInteger(samples) || samples < 1) return;
  const startAt = nextAt > now ? nextAt : now + 0.04;
  if (startAt - now + samples / 24000 > 6) {
    resetPlayback();
    return;
  }
  let buffer;
  try {
    buffer = context.createBuffer(1, samples, 24000);
  } catch {
    return;
  }
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples; i++) {
    const sample = pcm.charCodeAt(i * 2) | (pcm.charCodeAt(i * 2 + 1) << 8);
    channel[i] = (sample << 16 >> 16) / 32768;
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  sources.add(source);
  const displayedText = typeof message.text === 'string' ? message.text : '';
  // Captions update with scheduling, not with the provider's receive time.
  let captionTimer;
  if (displayedText) {
    captionTimer = setTimeout(() => {
      captionTimers.delete(captionTimer);
      if (sources.has(source)) caption.textContent = displayedText;
    }, Math.max(0, (startAt - now) * 1000));
    captionTimers.add(captionTimer);
  }
  source.onended = () => {
    if (captionTimer !== undefined) {
      clearTimeout(captionTimer);
      captionTimers.delete(captionTimer);
    }
    sources.delete(source);
    try { source.disconnect(); } catch { /* ignore */ }
  };
  try {
    source.start(startAt);
    nextAt = startAt + buffer.duration;
  } catch {
    sources.delete(source);
    if (captionTimer !== undefined) {
      clearTimeout(captionTimer);
      captionTimers.delete(captionTimer);
    }
  }
}

function scheduleReconnect() {
  if (closed || retry !== undefined) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setStatus('Offline', 'error');
    return;
  }
  setStatus('Reconnecting…', 'error');
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(8000, reconnectDelayMs * 2);
  retry = setTimeout(connect, delay);
}

function connect() {
  retry = undefined;
  if (closed) return;
  setStatus('Connecting…');
  let current;
  try {
    const url = new URL('./stream', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    current = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  socket = current;
  current.onopen = () => {
    if (socket !== current) return;
    reconnectDelayMs = 1000;
    try {
      current.send(JSON.stringify({ type: 'join', role: 'listen', language, token, room }));
    } catch {
      current.close();
    }
  };
  current.onmessage = ({ data }) => {
    if (socket !== current || typeof data !== 'string') return;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'joined' && Array.isArray(message.languages)) {
      const allowed = message.languages.filter((code) => languages.has(code));
      channelPicker.replaceChildren(...allowed.map((code) => new Option(languages.get(code), code)));
      channelPicker.value = language;
      channelPicker.hidden = allowed.length < 2;
    } else if (message.type === 'state') {
      resetPlayback();
      generation = message.generation;
      channelState = message.state;
      if (channelState === 'waiting') setStatus('Waiting for host');
      if (channelState === 'live') setStatus('Connecting…');
      if (channelState === 'ended') {
        stop('Channel ended');
        listen.disabled = true;
      }
    } else if (message.type === 'provider' && channelState === 'live') {
      if (message.status === 'ready') setStatus('Live', 'ready');
      if (message.status === 'connecting') {
        resetPlayback();
        setStatus('Connecting…');
      }
      if (message.status === 'unavailable') {
        resetPlayback();
        setStatus('Unavailable', 'error');
      }
    } else if (message.type === 'audio') {
      play(message);
    }
  };
  current.onclose = ({ code }) => {
    if (socket !== current) return;
    socket = undefined;
    resetPlayback();
    if (code === 1008) {
      stop('Invalid link', 'error');
      listen.disabled = true;
    } else if (!closed) {
      scheduleReconnect();
    }
  };
}

channelPicker.addEventListener('change', () => {
  language = channelPicker.value;
  updateHeading();
  if (socket || retry || channelState === 'ended' || listen.disabled) {
    stop();
    closed = false;
    listen.disabled = false;
    updateListenButton(true);
    connect();
  }
});

if (!languages.has(language) || !token || invite.get('role') === 'publish') {
  listen.disabled = true;
  setStatus('Invalid link', 'error');
} else {
  updateHeading();
}

applyGain();

volume.addEventListener('input', () => {
  const pct = Number(volume.value) || 0;
  if (pct > 0) {
    muted = false;
    lastVolume = pct;
  }
  applyGain();
});

muteBtn.addEventListener('click', () => {
  if (muted || Number(volume.value) === 0) {
    muted = false;
    volume.value = String(lastVolume > 0 ? lastVolume : 90);
  } else {
    lastVolume = Number(volume.value) || 90;
    muted = true;
  }
  applyGain();
});

listen.addEventListener('click', async () => {
  if (socket || retry) {
    stop();
    return;
  }
  listen.disabled = true;
  try {
    if (!context) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) throw new Error('Audio unavailable');
      context = new AudioCtx();
      gain = context.createGain();
      gain.connect(context.destination);
      applyGain();
    }
    await context.resume();
    closed = false;
    updateListenButton(true);
    connect();
  } catch {
    stop('Playback unavailable', 'error');
  } finally {
    if (status.textContent !== 'Channel ended' && status.textContent !== 'Invalid link') {
      listen.disabled = false;
    }
  }
});

window.addEventListener('online', () => {
  if (!closed && !socket) {
    clearTimeout(retry);
    retry = undefined;
    reconnectDelayMs = 1000;
    connect();
  }
});

window.addEventListener('offline', () => {
  if (!closed) {
    clearTimeout(retry);
    retry = undefined;
    setStatus('Offline', 'error');
  }
});

window.addEventListener('pagehide', () => {
  stop();
  if (context) {
    void context.close().catch(() => {});
    context = undefined;
    gain = undefined;
  }
});
