'use strict';

const invite = new URLSearchParams(location.hash.slice(1));
let language = invite.get('language');
const token = invite.get('token');
const room = invite.get('room') || undefined;
const languages = new Map([
  ['en', 'English'], ['zh', 'Chinese'], ['id', 'Indonesian'], ['ja', 'Japanese'], ['vi', 'Vietnamese'],
]);
const listen = document.getElementById('listen');
const volume = document.getElementById('volume');
const status = document.getElementById('status');
const caption = document.getElementById('caption');
const channelPicker = document.getElementById('channel');
const sources = new Set();
let socket;
let context;
let gain;
let nextAt = 0;
let skipPhrase = true;
let generation;
let channelState;
let closed = false;
let retry;

function setStatus(text, state = 'idle') {
  status.textContent = text;
  status.dataset.state = state;
}

function resetPlayback() {
  for (const source of sources) source.stop();
  sources.clear();
  caption.textContent = '';
  nextAt = 0;
  skipPhrase = true;
}

function stop() {
  clearTimeout(retry);
  retry = undefined;
  const current = socket;
  socket = undefined;
  closed = true;
  current?.close();
  generation = undefined;
  channelState = undefined;
  resetPlayback();
  listen.textContent = 'Listen';
  setStatus('Not connected');
}

function play(message) {
  if (message.generation !== generation || channelState !== 'live') return;
  const now = context.currentTime;
  // Skip at phrase boundaries so ordinary synthesis bursts do not clip words.
  if (message.phraseStart) skipPhrase = nextAt > now + 2;
  if (skipPhrase) return;
  const pcm = atob(message.pcm);
  const samples = pcm.length / 2;
  if (!Number.isInteger(samples) || samples < 1) return;
  const startAt = nextAt > now ? nextAt : now + 0.04;
  if (startAt - now + samples / 24000 > 6) {
    resetPlayback();
    return;
  }
  const buffer = context.createBuffer(1, samples, 24000);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples; i++) {
    const sample = pcm.charCodeAt(i * 2) | (pcm.charCodeAt(i * 2 + 1) << 8);
    channel[i] = (sample << 16 >> 16) / 32768;
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  sources.add(source);
  const displayedText = message.text;
  // Captions update with scheduling, not with the provider's receive time.
  const captionTimer = displayedText ? setTimeout(() => {
    if (sources.has(source)) caption.textContent = displayedText;
  }, (startAt - now) * 1000) : undefined;
  source.onended = () => {
    clearTimeout(captionTimer);
    sources.delete(source);
    source.disconnect();
  };
  source.start(startAt);
  nextAt = startAt + buffer.duration;
}

function connect() {
  retry = undefined;
  setStatus('Connecting');
  const url = new URL('/stream', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const current = new WebSocket(url);
  socket = current;
  current.onopen = () => {
    if (socket === current) current.send(JSON.stringify({ type: 'join', role: 'listen', language, token, room }));
  };
  current.onmessage = ({ data }) => {
    if (socket !== current) return;
    const message = JSON.parse(data);
    if (message.type === 'joined' && Array.isArray(message.languages)) {
      const allowed = message.languages.filter((code) => languages.has(code));
      channelPicker.replaceChildren(...allowed.map((code) => new Option(languages.get(code), code)));
      channelPicker.value = language;
      channelPicker.hidden = allowed.length < 2;
    } else if (message.type === 'state') {
      resetPlayback();
      generation = message.generation;
      channelState = message.state;
      if (channelState === 'waiting') setStatus('Waiting for a source');
      if (channelState === 'live') setStatus('Connecting to translation');
      if (channelState === 'ended') {
        stop();
        listen.disabled = true;
        setStatus('Channel ended');
      }
    } else if (message.type === 'provider' && channelState === 'live') {
      if (message.status === 'ready') setStatus('Live', 'ready');
      if (message.status === 'connecting') {
        resetPlayback();
        setStatus('Connecting to translation');
      }
      if (message.status === 'unavailable') {
        resetPlayback();
        setStatus('Translation unavailable', 'error');
      }
    } else if (message.type === 'audio') play(message);
  };
  current.onclose = ({ code }) => {
    if (socket !== current) return;
    socket = undefined;
    resetPlayback();
    if (code === 1008) {
      stop();
      setStatus('This invitation is invalid', 'error');
    } else if (!closed) {
      setStatus('Connection lost. Reconnecting...', 'error');
      retry = setTimeout(connect, 1200);
    }
  };
}

channelPicker.addEventListener('change', () => {
  language = channelPicker.value;
  document.getElementById('language').textContent = `${languages.get(language)} translation`;
  if (socket || retry || channelState === 'ended' || listen.disabled) {
    stop();
    closed = false;
    listen.disabled = false;
    listen.textContent = 'Stop listening';
    connect();
  }
});

if (!languages.has(language) || !token || invite.get('role') === 'publish') {
  listen.disabled = true;
  setStatus('Invitation required', 'error');
} else {
  document.getElementById('language').textContent = `${languages.get(language)} translation`;
}
volume.addEventListener('input', () => {
  if (gain) gain.gain.value = Number(volume.value) / 100;
});
listen.addEventListener('click', async () => {
  if (socket || retry) { stop(); return; }
  listen.disabled = true;
  try {
    if (!context) {
      context = new AudioContext();
      gain = context.createGain();
      gain.gain.value = Number(volume.value) / 100;
      gain.connect(context.destination);
    }
    await context.resume();
    closed = false;
    listen.textContent = 'Stop listening';
    connect();
  } catch {
    stop();
    setStatus('Could not start playback', 'error');
  } finally {
    listen.disabled = false;
  }
});
window.addEventListener('pagehide', stop);
