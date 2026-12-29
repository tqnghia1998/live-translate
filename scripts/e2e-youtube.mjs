#!/usr/bin/env node
/**
 * Silent, Off-Screen Real-YouTube A/V Lip-Sync E2E Test.
 *
 * Runs the REAL audio translation pipeline (CoreAudio ProcessTap + Soniox stt-rt-v6 + Soniox tts-rt-v2)
 * and the REAL video relay pipeline (ScreenCaptureKit H.264 + VideoDelayQueue +
 * LipSyncController + Electron WebCodecs hardware VideoDecoder + <canvas>) CONCURRENTLY,
 * then independently compares both real wall-clock end-to-end delays:
 *
 *   D_audio_real = (W_tts_audio_out + 100ms worklet + 15ms hwOut) - (W_word_spoken - 25ms tap)
 *   D_video_real = W_canvas_drawImage - W_screencapturekit_frame_captured
 *   Sync Offset  = D_video_real - D_audio_real   (Acceptance: |offset| <= 150ms)
 *
 * Usage:
 *   npm run test:e2e
 *   npm run test:e2e -- --url https://www.youtube.com/watch?v=zPC5xVe3Yrk --verbose
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

require('dotenv').config({ path: path.join(ROOT, '.env') });

const WebSocket = require('ws');
const { ProcessTap } = require(path.join(ROOT, 'dist/audio/processTap.js'));
const { AudioResampler } = require(path.join(ROOT, 'dist/audio/resampler.js'));
const { SilenceGate } = require(path.join(ROOT, 'dist/audio/vad.js'));
const { SonioxTranslationPipeline } = require(path.join(ROOT, 'dist/soniox/pipeline.js'));
const { NativeWindowCapture } = require(path.join(ROOT, 'dist/video/windowCapture.js'));
const { SONIOX_VOICE_POOLS } = require(path.join(ROOT, 'dist/config/constants.js'));

const DEFAULT_URL = 'https://www.youtube.com/watch?v=zPC5xVe3Yrk';
const SYNC_TOLERANCE_MS = 150;

function describeVoice(rawVoiceId, target) {
  const pool = SONIOX_VOICE_POOLS[target] || SONIOX_VOICE_POOLS.en;
  if (pool.male.includes(rawVoiceId)) return { label: `${rawVoiceId} (M)`, gender: 'male' };
  if (pool.female.includes(rawVoiceId)) return { label: `${rawVoiceId} (F)`, gender: 'female' };
  return { label: rawVoiceId, gender: 'unknown' };
}

function parseArgs() {
  const args = process.argv.slice(2);
  let url = DEFAULT_URL;
  let target = 'en';
  let durationSec = 10;
  let startSec = 15;
  let minSpeakers = 0;
  let requireBothGenders = false;
  let verbose = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) url = args[++i];
    else if (args[i] === '--target' && args[i + 1]) target = args[++i];
    else if (args[i] === '--direction' && args[i + 1]) {
      const dir = args[++i];
      if (dir === 'en-to-zh') target = 'zh';
      else if (dir === 'zh-to-en') target = 'en';
      else target = dir;
    } else if (args[i] === '--duration' && args[i + 1]) durationSec = Number(args[++i]) || 10;
    else if (args[i] === '--start' && args[i + 1]) startSec = Number(args[++i]) || 15;
    else if (args[i] === '--min-speakers' && args[i + 1]) minSpeakers = Math.max(0, Number(args[++i]) || 0);
    else if (args[i] === '--require-both-genders') requireBothGenders = true;
    else if (args[i] === '--verbose') verbose = true;
  }
  return { url, target, durationSec, startSec, minSpeakers, requireBothGenders, verbose };
}

function extractYouTubeVideoId(urlOrId) {
  if (/^[a-zA-Z0-9_-]{11}$/.test(urlOrId)) return urlOrId;
  try {
    const u = new URL(urlOrId);
    if (u.hostname.includes('youtu.be')) return u.pathname.replace(/^\//, '').slice(0, 11);
    const v = u.searchParams.get('v');
    if (v) return v;
    const m = u.pathname.match(/\/embed\/([a-zA-Z0-9_-]{11})/);
    if (m) return m[1];
  } catch {}
  throw new Error(`Invalid YouTube URL/ID: ${urlOrId}`);
}

function resolveSavedSetting(field) {
  const paths = [
    path.join(os.homedir(), 'Library/Application Support/universal-live-translator/soniox-settings.json'),
    path.join(os.homedir(), 'Library/Application Support/Electron/soniox-settings.json'),
  ];
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (typeof data[field] === 'string' && data[field].trim()) return data[field].trim();
    } catch {}
  }
  return '';
}

function resolveSonioxApiKey() {
  const fromEnv = (process.env.SONIOX_API_KEY || '').trim();
  if (fromEnv && fromEnv !== 'your_soniox_api_key_here') return fromEnv;
  return resolveSavedSetting('apiKey');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function normalizeForDedup(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function countWordsSimple(text) {
  const t = text.trim();
  if (!t) return 0;
  return t.split(/\s+/).length;
}

function countClippedInt16Samples(buf) {
  const n = Math.floor(buf.length / 2);
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const s = buf.readInt16LE(i * 2);
    if (s >= 32766 || s <= -32767) clipped++;
  }
  return { total: n, clipped };
}

function computePcm16Rms(buf) {
  const n = Math.floor(buf.length / 2);
  if (n === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const s = buf.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / n);
}

/** Clean local HTTP server serving a full-viewport YouTube IFrame Player page. */
async function startCleanYouTubeEmbedServer(videoId, startSec) {
  const server = http.createServer((_req, res) => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const origin = `http://127.0.0.1:${port}`;
    const startParam = Math.max(0, Math.floor(startSec));
    const iframeSrc = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?enablejsapi=1&autoplay=1&mute=1&controls=0&start=${startParam}&rel=0&modestbranding=1&playsinline=1&origin=${encodeURIComponent(origin)}`;
    const html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><style>
*{margin:0;padding:0;box-sizing:border-box}html,body,#player{width:100vw;height:100vh;background:#000;overflow:hidden;border:0}
</style></head><body><iframe id="player" allow="autoplay; speaker-selection; microphone" src="${iframeSrc}"></iframe>
<script src="https://www.youtube.com/iframe_api"></script>
<script>
window.__ytReady=false;window.__ytError=null;window.__ytPlayer=null;
window.onYouTubeIframeAPIReady=function(){
  window.__ytPlayer=new YT.Player('player',{
    events:{
      onReady:function(e){window.__ytReady=true;try{e.target.unMute();e.target.setVolume(100);e.target.playVideo();}catch(_){}},
      onError:function(e){window.__ytError=e.data;}
    }
  });
};
window.__ytState=function(){
  const p=window.__ytPlayer;
  if(!p||!window.__ytReady)return{ready:false,error:window.__ytError};
  return{
    ready:true,
    playing:p.getPlayerState&&p.getPlayerState()===1,
    currentTime:Number((p.getCurrentTime?p.getCurrentTime():0).toFixed(2)),
    muted:p.isMuted?p.isMuted():true,
    title:(p.getVideoData&&p.getVideoData().title)||document.title,
    error:window.__ytError
  };
};
</script></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { server, embedUrl: `http://127.0.0.1:${port}/` };
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Could not find Google Chrome/Edge/Chromium for E2E harness (set CHROME_PATH).');
}

async function launchChromeWithCdp(extraArgs = []) {
  const chromeBin = findChromeBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chrome-'));
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-popup-blocking',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    ...extraArgs,
  ];
  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  const port = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools port (${stderrBuf.slice(-300)})`));
    }, 15000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (code=${code}): ${stderrBuf.slice(-300)}`));
    });
  });

  // Fetch the page target's WebSocket URL
  let pageWsUrl = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !pageWsUrl) {
    try {
      const targets = await new Promise((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/json/list`, (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => {
              try {
                resolve(JSON.parse(body));
              } catch (e) {
                reject(e);
              }
            });
          })
          .on('error', reject);
      });
      const pageTarget = Array.isArray(targets)
        ? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        : null;
      if (pageTarget) pageWsUrl = pageTarget.webSocketDebuggerUrl;
    } catch {}
    if (!pageWsUrl) await sleep(100);
  }
  if (!pageWsUrl) {
    try { proc.kill('SIGTERM'); } catch {}
    fs.rmSync(userDataDir, { recursive: true, force: true });
    throw new Error('Could not resolve Chrome page DevTools WebSocket URL.');
  }

  const ws = new WebSocket(pageWsUrl);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  let nextId = 1;
  const pending = new Map();
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result);
      }
    } catch {}
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'JS evaluation exception');
    }
    return res?.result?.value;
  };

  const close = async () => {
    try { ws.close(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => {
      const t = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        r();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(t);
        r();
      });
    });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  };

  return { proc, ws, send, evalJs, close };
}

/**
 * Silent, off-corner Chrome player (captured by ScreenCaptureKit + muted via CoreAudio ProcessTap).
 * Routes iframe media to a silent virtual audio sink when available so ZERO sound ever reaches
 * physical speakers, while CoreAudio ProcessTap captures and mutes Chrome's AudioService PCM stream.
 */
async function launchSilentBackgroundPlayer(embedUrl, videoId, startSec) {
  const cdp = await launchChromeWithCdp([
    '--app=about:blank',
    '--window-size=960,540',
    '--window-position=1600,900',
  ]);

  const virtualSinkScript = `
    (() => {
      const sinkPromise = (async () => {
        try {
          if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return null;
          const devs = await navigator.mediaDevices.enumerateDevices();
          const outs = devs.filter((d) => d.kind === 'audiooutput');
          const virtual =
            outs.find((d) => /sokuji|blackhole|null|loopback/i.test(d.label)) ||
            outs.find((d) => /zoomaudiodevice|virtual/i.test(d.label));
          return virtual ? virtual.deviceId : null;
        } catch {
          return null;
        }
      })();
      async function routeEl(el) {
        if (!el || el.__e2eSinkRouted || typeof el.setSinkId !== 'function') return;
        const sinkId = await sinkPromise;
        if (!sinkId) return;
        try { await el.setSinkId(sinkId); el.__e2eSinkRouted = true; } catch {}
      }
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        const el = this;
        if (!el.__e2eSinkRouted && typeof el.setSinkId === 'function') {
          const prevMuted = el.muted;
          el.muted = true;
          return routeEl(el).then(() => { el.muted = prevMuted; return origPlay.apply(el, args); });
        }
        return origPlay.apply(el, args);
      };
    })();
  `;

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: virtualSinkScript });
    // Prime silent AudioContext so macOS CoreAudio creates Chrome's AudioService helper PID
    await cdp.evalJs(`
      (() => {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        g.gain.value = 0.0;
        osc.connect(g).connect(ctx.destination);
        osc.start();
        window.__primeCtx = ctx;
        return true;
      })()
    `);
    await sleep(450);
  } catch (err) {
    await cdp.close();
    throw err;
  }

  const startVideo = async () => {
    await cdp.send('Page.navigate', { url: embedUrl });
    const start = Date.now();
    let t0 = null;
    while (Date.now() - start < 25000) {
      const st = await cdp
        .evalJs('window.__ytState ? window.__ytState() : { ready: false }')
        .catch(() => ({ ready: false }));
      if (st && (st.error === 101 || st.error === 150)) {
        const watchUrl =
          'https://www.youtube.com/watch?v=' +
          encodeURIComponent(videoId) +
          '&t=' +
          Math.max(0, Math.floor(startSec)) +
          's';
        await cdp.send('Page.navigate', { url: watchUrl }).catch(() => {});
        const wStart = Date.now();
        let wt0 = null;
        let sought = false;
        while (Date.now() - wStart < 30000) {
          const wst = await cdp
            .evalJs(`
              (() => {
                const skip = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
                if (skip) { try { skip.click(); } catch {} }
                const isAd = Boolean(document.querySelector('.ad-showing'));
                const v = document.querySelector('video.html5-main-video') || document.querySelector('video');
                if (!v) return { ready: false };
                if (!document.getElementById('__e2e_fs_style')) {
                  const style = document.createElement('style');
                  style.id = '__e2e_fs_style';
                  style.textContent = 'video.html5-main-video{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;object-fit:contain!important;background:#000!important;z-index:2147483647!important}';
                  (document.head || document.documentElement).appendChild(style);
                }
                if (isAd) { v.muted = true; if (v.paused) { try { v.play(); } catch {} } return { ready: true, isAd: true }; }
                v.muted = false;
                v.volume = 1.0;
                if (v.paused) { try { v.play(); } catch {} }
                return {
                  ready: v.readyState >= 2,
                  playing: !v.paused && !v.ended && v.readyState >= 2,
                  muted: v.muted,
                  currentTime: Number((v.currentTime || 0).toFixed(2)),
                  title: document.title.replace(/ - YouTube$/, ''),
                  isAd: false,
                };
              })()
            `)
            .catch(() => ({ ready: false }));
          if (wst && wst.ready && !wst.isAd) {
            if (
              !sought &&
              Math.max(0, Math.floor(startSec)) > 0 &&
              Math.abs(wst.currentTime - Math.max(0, Math.floor(startSec))) > 4
            ) {
              sought = true;
              await cdp
                .evalJs(
                  `(() => { const v = document.querySelector('video.html5-main-video') || document.querySelector('video'); if (v) v.currentTime = ${Math.max(0, Math.floor(startSec))}; return true; })()`
                )
                .catch(() => {});
              await sleep(400);
              continue;
            }
            if (wst.playing && !wst.muted) {
              if (wt0 === null) wt0 = wst.currentTime;
              else if (wst.currentTime > wt0 + 0.35) {
                return { pid: cdp.proc.pid, title: wst.title, t0: wt0, t1: wst.currentTime, mode: 'watch' };
              }
            }
          }
          await sleep(250);
        }
        throw new Error('YouTube player error: watch_fallback_timeout');
      }
      if (st && st.error) throw new Error(`YouTube player error: ${JSON.stringify(st)}`);
      if (st && st.ready && !st.playing) {
        await cdp
          .evalJs(
            'if (window.__ytPlayer) { window.__ytPlayer.unMute(); window.__ytPlayer.setVolume(100); window.__ytPlayer.playVideo(); } true;'
          )
          .catch(() => {});
      }
      if (st && st.playing && !st.muted) {
        if (t0 === null) t0 = st.currentTime;
        else if (st.currentTime > t0 + 0.35) {
          return { pid: cdp.proc.pid, title: st.title, t0, t1: st.currentTime };
        }
      }
      await sleep(300);
    }
    throw new Error('YouTube player error: timeout');
  };

  const mute = async () => {
    try {
      await cdp.evalJs(
        'document.querySelectorAll("video,audio").forEach(el => { el.muted = true; el.pause(); }); true;'
      );
    } catch {}
  };

  const stop = async () => {
    await mute();
    await cdp.close();
  };

  return { pid: cdp.proc.pid, startVideo, mute, stop };
}

/**
 * Live concurrent headless-Chrome video-relay simulator running the EXACT compiled production
 * `LiveLipSyncMath` (`dist/ui/lipSyncMath.js`) + VideoDelayQueue + WebCodecs VideoDecoder + <canvas>
 * and measuring true wall-clock (canvasDrawWallMs - screenCaptureKitWallMs) on every frame!
 */
async function launchLiveRelayHarness(width, height) {
  const { WebSocketServer } = WebSocket;
  const lipSyncJs = fs.readFileSync(path.join(ROOT, 'dist/ui/lipSyncMath.js'), 'utf8');

  const harnessHtml = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"></head><body>
<script type="module">
  import { LiveLipSyncMath } from './lipSyncMath.js';
  const canvas = document.createElement('canvas');
  canvas.width = ${width};
  canvas.height = ${height};
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });

  const lipSync = new LiveLipSyncMath({ headless: true });
  const queue = [];
  let delayMs = lipSync.getBreakdown(undefined, false).targetQueueDelayMs;
  let hasKey = false;
  let decoded = 0;
  let errors = 0;
  const capByTs = new Map();
  const poppedDelayByTs = new Map();
  const decStartByTs = new Map();
  const realVideoDelaysMs = [];
  let firstSample = null;
  let lastSample = null;

  function evictOldest(map, maxSize) {
    while (map.size > maxSize) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  function sampleLuma() {
    const s = document.createElement('canvas'); s.width = 120; s.height = 68;
    const sc = s.getContext('2d', { willReadFrequently: true });
    sc.drawImage(canvas, 0, 0, 120, 68);
    const d = sc.getImageData(0, 0, 120, 68).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += (d[i] + d[i+1] + d[i+2]) / 3;
    return { luma: sum / (120 * 68), bytes: Array.from(d) };
  }

  function extractCodec(bytes) {
    for (let i = 0; i + 7 < bytes.length; i++) {
      if (bytes[i]===0 && bytes[i+1]===0 && bytes[i+2]===0 && bytes[i+3]===1 && (bytes[i+4] & 0x1f) === 7) {
        return 'avc1.' + [bytes[i+5],bytes[i+6],bytes[i+7]].map(b => b.toString(16).padStart(2,'0').toUpperCase()).join('');
      }
    }
    return 'avc1.64002A';
  }

  const decoder = new VideoDecoder({
    output(vf) {
      const drawWall = Date.now();
      const capWall = capByTs.get(vf.timestamp);
      const decStart = decStartByTs.get(vf.timestamp);
      if (decStart !== undefined) {
        decStartByTs.delete(vf.timestamp);
        lipSync.recordDecodeMs(performance.now() - decStart);
      }
      if (canvas.width !== vf.displayWidth || canvas.height !== vf.displayHeight) {
        canvas.width = vf.displayWidth; canvas.height = vf.displayHeight;
      }
      ctx.drawImage(vf, 0, 0, canvas.width, canvas.height);
      decoded++;
      if (capWall !== undefined) {
        capByTs.delete(vf.timestamp);
        const poppedDelay = poppedDelayByTs.get(vf.timestamp);
        poppedDelayByTs.delete(vf.timestamp);
        const frameDelay = drawWall - capWall;
        realVideoDelaysMs.push({ wallMs: drawWall, ms: frameDelay });
        lipSync.recordVisualDelayMs(frameDelay + 30, poppedDelay, false);
      }
      if (decoded === 1) firstSample = sampleLuma();
      if (decoded % 15 === 0) lastSample = sampleLuma();
      vf.close();
    },
    error() { errors++; hasKey = false; }
  });

  let lastTick = performance.now();
  function tick() {
    const now = performance.now();
    const dt = Math.min(100, Math.max(1, now - lastTick));
    lastTick = now;
    delayMs = lipSync.stepAutoDelay(delayMs, dt, decoded === 0, false);

    if (decoder.state === 'configured' && decoder.decodeQueueSize < 8) {
      if (queue.length > 0 && now - queue[0].effCapPerf > delayMs + 350) {
        let best = -1;
        for (let i = 1; i < queue.length; i++) {
          if (queue[i].isKey && now - queue[i].effCapPerf >= delayMs - 100) best = i;
        }
        if (best > 0) queue.splice(0, best);
      }
      let popped = 0;
      while (popped < 4 && queue.length > 0 && now - queue[0].effCapPerf >= delayMs) {
        const item = queue.shift();
        popped++;
        if (!hasKey) { if (!item.isKey) continue; hasKey = true; }
        try {
          decStartByTs.set(item.ts, now);
          poppedDelayByTs.set(item.ts, delayMs);
          evictOldest(decStartByTs, 480);
          evictOldest(poppedDelayByTs, 480);
          decoder.decode(item.chunk);
        } catch { hasKey = false; }
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  function buildReport() {
    let motion = 0;
    if (firstSample && lastSample) {
      let s = 0;
      for (let i = 0; i < firstSample.bytes.length; i++) s += Math.abs(firstSample.bytes[i] - lastSample.bytes[i]);
      motion = s / firstSample.bytes.length;
    }
    const halfIdx = Math.floor(realVideoDelaysMs.length / 2);
    const steadyTimed = realVideoDelaysMs.slice(halfIdx);
    let maxFrameGapMs = 0;
    let stallFrames = 0;
    for (let i = 1; i < steadyTimed.length; i++) {
      const gap = steadyTimed[i].wallMs - steadyTimed[i - 1].wallMs;
      if (gap > maxFrameGapMs) maxFrameGapMs = gap;
      if (gap > 250) stallFrames++;
    }
    const steadySpanSec =
      steadyTimed.length >= 2
        ? Math.max(0.1, (steadyTimed[steadyTimed.length - 1].wallMs - steadyTimed[0].wallMs) / 1000)
        : 0;
    const steadyFps = steadySpanSec > 0 ? Math.round((steadyTimed.length - 1) / steadySpanSec) : 0;
    const breakdown = lipSync.getBreakdown(delayMs, false);
    return {
      decoded,
      errors,
      luma: firstSample ? Number(firstSample.luma.toFixed(1)) : 0,
      motion: Number(motion.toFixed(2)),
      steadyDelaysMs: steadyTimed.map((d) => d.ms),
      timedDelaysMs: realVideoDelaysMs,
      steadyFps,
      maxFrameGapMs: Math.round(maxFrameGapMs),
      stallFrames,
      finalQueueDelayMs: Math.round(delayMs),
      decodeEmaMs: breakdown.decodeMs,
    };
  }

  const ws = new WebSocket('ws://' + location.host + '/relay');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => ws.send(JSON.stringify({ type: 'ready' }));
  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(ev.data);
      if (bytes.byteLength <= 17) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const ts = Number(view.getBigInt64(0, true));
      const capMs = Number(view.getBigInt64(8, true));
      const isKey = bytes[16] === 1;
      const payload = bytes.subarray(17);
      if (decoder.state === 'unconfigured') {
        if (!isKey) return;
        decoder.configure({
          codec: extractCodec(payload),
          codedWidth: ${width},
          codedHeight: ${height},
          hardwareAcceleration: 'prefer-software',
          optimizeForLatency: true,
          avc: { format: 'annexb' },
        });
      }
      const transit = Math.max(0, Math.min(600, Date.now() - capMs));
      capByTs.set(ts, capMs);
      evictOldest(capByTs, 480);
      const chunk = new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: ts, data: payload });
      queue.push({ chunk, ts, isKey, effCapPerf: performance.now() - transit });
      return;
    }
    const msg = JSON.parse(ev.data);
    if (msg.type === 'latency') {
      lipSync.recordTranslationLatency(msg.ms);
    } else if (msg.type === 'report') {
      ws.send(JSON.stringify({ type: 'report', report: buildReport() }));
    }
  };
</script>
</body></html>`;

  const httpServer = http.createServer((req, res) => {
    if (req.url === '/lipSyncMath.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(lipSyncJs);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(harnessHtml);
    }
  });
  const wss = new WebSocketServer({ server: httpServer, path: '/relay' });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = httpServer.address().port;

  let clientWs = null;
  let reportResolver = null;
  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Relay harness startup timeout')), 15000);
    wss.on('connection', (sock) => {
      clientWs = sock;
      sock.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'ready') {
            clearTimeout(timer);
            resolve();
          } else if (msg.type === 'report' && reportResolver) {
            reportResolver(msg.report);
            reportResolver = null;
          }
        } catch {}
      });
    });
  });

  const cdp = await launchChromeWithCdp([
    '--headless=new',
    `http://127.0.0.1:${port}/harness.html`,
  ]);
  try {
    await readyPromise;
  } catch (err) {
    await cdp.close();
    wss.close();
    httpServer.close();
    throw err;
  }

  const cleanup = async () => {
    try { clientWs?.close(); } catch {}
    wss.close();
    httpServer.close();
    await cdp.close();
  };

  return {
    sendFrame(frame) {
      if (!clientWs || clientWs.readyState !== WebSocket.OPEN) return;
      const payload = Buffer.isBuffer(frame.data) ? frame.data : Buffer.from(frame.data);
      const pkt = Buffer.allocUnsafe(17 + payload.length);
      pkt.writeBigInt64LE(BigInt(Math.round(frame.timestampUs)), 0);
      pkt.writeBigInt64LE(BigInt(Math.round(frame.capturedAtMs)), 8);
      pkt[16] = frame.isKeyFrame ? 1 : 0;
      payload.copy(pkt, 17);
      try { clientWs.send(pkt); } catch {}
    },
    sendLatency(ms) {
      if (!clientWs || clientWs.readyState !== WebSocket.OPEN) return;
      try { clientWs.send(JSON.stringify({ type: 'latency', ms })); } catch {}
    },
    async finishAndReport() {
      const rep = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Relay report timeout')), 10000);
        reportResolver = (data) => {
          clearTimeout(timer);
          resolve(data);
        };
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({ type: 'report' }));
        } else {
          clearTimeout(timer);
          reject(new Error('Relay WebSocket closed before report'));
        }
      });
      await cleanup();
      return rep;
    },
    kill() {
      void cleanup();
    },
  };
}

async function main() {
  const { url, target, durationSec, startSec, minSpeakers, requireBothGenders, verbose } = parseArgs();
  const apiKey = resolveSonioxApiKey();
  if (!apiKey) throw new Error('SONIOX_API_KEY not found in .env or saved app settings.');
  const videoId = extractYouTubeVideoId(url);

  const tap = new ProcessTap();
  const videoCap = new NativeWindowCapture();
  let pipeline = null;
  let embedServer = null;
  let player = null;
  let relay = null;

  try {
    // 1. Silent background YouTube player + CoreAudio mute BEFORE video loads
    const { server, embedUrl } = await startCleanYouTubeEmbedServer(videoId, startSec);
    embedServer = server;
    player = await launchSilentBackgroundPlayer(embedUrl, videoId, startSec);

    const tapFormat = await tap.startCapture(player.pid, { muted: true });
    await player.startVideo();

    // 2. Start BOTH real audio translation AND real delayed-video relay CONCURRENTLY
    const videoMeta = await videoCap.startCapture(player.pid, { fps: 60 });
    relay = await launchLiveRelayHarness(videoMeta.width, videoMeta.height);

    let capturedVideoFrames = 0;
    const vidStartMs = Date.now();
    videoCap.on('frame', (frame) => {
      capturedVideoFrames++;
      relay.sendFrame(frame);
    });

    const detectedSpeakers = new Set();
    const usedVoices = new Map();
    const voiceTurns = [];
    const sonioxStreamVoices = new Map();
    const dispatchedStreams = new Map();

    pipeline = new SonioxTranslationPipeline({
      apiKey,
      targetLanguage: target,
      multiSpeakerVoices: true,
      wsFactory: (wsUrl, opts) => {
        const ws = new WebSocket(wsUrl, opts);
        const isSonioxTtsWs = wsUrl.includes('tts-rt.soniox.com');
        if (isSonioxTtsWs) {
          const origSend = ws.send.bind(ws);
          ws.send = (data) => {
            try {
              const msg = JSON.parse(String(data));
              if (msg.voice && msg.stream_id) {
                const info = describeVoice(msg.voice, target);
                usedVoices.set(info.label, info.gender);
                sonioxStreamVoices.set(msg.stream_id, info.label);
              } else if (msg.text && msg.stream_id) {
                const label = sonioxStreamVoices.get(msg.stream_id) || 'Soniox';
                voiceTurns.push({ voice: label, text: msg.text, sentAtMs: Date.now() });
                dispatchedStreams.set(msg.stream_id, Date.now());
              }
            } catch {}
            return origSend(data);
          };
        }
        return ws;
      },
    });
    let sourceText = '';
    let translatedText = '';
    let ttsBytes = 0;
    let totalTtsSamples = 0;
    let clippedTtsSamples = 0;
    let maxTtsRms = 0;
    let spokenSubtitleStreams = 0;
    let missingSubtitleMeta = 0;
    const streamAudioStats = new Map();
    const sonioxLatenciesMs = [];
    const timedAudioLatencies = [];
    const pipelineErrors = [];

    pipeline.on('inputTranscript', (e) => {
      if (e.finalText) sourceText += e.finalText;
      if (e.speaker) detectedSpeakers.add(e.speaker);
    });
    pipeline.on('outputTranscript', (e) => {
      if (e.finalText) translatedText += e.finalText;
      if (e.speaker) detectedSpeakers.add(e.speaker);
    });
    pipeline.on('error', (e) => pipelineErrors.push(e.message));
    pipeline.on('audio', (e) => {
      ttsBytes += e.pcm24k.length;
      const rms = computePcm16Rms(e.pcm24k);
      if (rms > maxTtsRms) maxTtsRms = rms;
      const clip = countClippedInt16Samples(e.pcm24k);
      totalTtsSamples += clip.total;
      clippedTtsSamples += clip.clipped;

      const sid = e.streamId || `anon-${spokenSubtitleStreams}`;
      const st = streamAudioStats.get(sid) || { bytes: 0, maxRms: 0 };
      st.bytes += e.pcm24k.length;
      if (rms > st.maxRms) st.maxRms = rms;
      streamAudioStats.set(sid, st);

      if (e.isFirstChunk) {
        if (e.streamId && typeof e.text === 'string' && e.text.trim().length > 0) {
          spokenSubtitleStreams++;
        } else {
          missingSubtitleMeta++;
        }
      }

      if (typeof e.latencyMs === 'number') {
        sonioxLatenciesMs.push(e.latencyMs);
        timedAudioLatencies.push({ wallMs: Date.now(), ms: e.latencyMs });
        relay.sendLatency(e.latencyMs);
      }
    });

    await pipeline.start();

    const resampler = new AudioResampler({
      inputSampleRate: tapFormat.sampleRate,
      inputChannels: tapFormat.channels,
      inputFormat: tapFormat.format,
      outputSampleRate: 16000,
      frameSamples: 320,
    });
    const vad = new SilenceGate({ continuousMode: true });
    let maxInputRms = 0;

    tap.on('pcm', (rawChunk) => {
      for (const frame640 of resampler.process(rawChunk)) {
        const res = vad.processFrame(frame640);
        if (res.rms > maxInputRms) maxInputRms = res.rms;
        if (res.speechStarted || res.utteranceStarted) pipeline.markSpeechOnset();
        for (const outFrame of res.framesToSend) pipeline.sendAudioFrame(outFrame);
      }
    });

    await sleep(durationSec * 1000);

    // 3. Collect real concurrent wall-clock measurements & tear down silently
    const runEndWallMs = Date.now();
    const vidElapsedSec = Math.max(0.1, (runEndWallMs - vidStartMs) / 1000);
    const capturedFps = Math.round(capturedVideoFrames / vidElapsedSec);
    const speakerSnapshot = pipeline.getSpeakerVoiceSnapshot();
    await player.stop();
    player = null;
    await videoCap.stopCapture();
    const relayReport = await relay.finishAndReport();
    relay = null;
    pipeline.stop();
    pipeline = null;
    await tap.stopCapture();

    // Independent physical wall-clock delays over the exact same steady-state second half:
    // Both Audio and Video are measured across the same second-half window so median audio delay
    // matches LiveLipSyncMath's 11-sample steady-state target window cleanly.
    const steadyCutoffWallMs = durationSec > 15 ? vidStartMs + Math.round((runEndWallMs - vidStartMs) / 2) : 0;
    const steadyAudioSamples =
      steadyCutoffWallMs > 0
        ? timedAudioLatencies.filter((x) => x.wallMs >= steadyCutoffWallMs).map((x) => x.ms)
        : sonioxLatenciesMs;
    const audioWindow = steadyAudioSamples.length >= 3 ? steadyAudioSamples : sonioxLatenciesMs;
    const steadyVideoSamples =
      steadyCutoffWallMs > 0 && Array.isArray(relayReport.timedDelaysMs)
        ? relayReport.timedDelaysMs.filter((x) => x.wallMs >= steadyCutoffWallMs).map((x) => x.ms)
        : relayReport.steadyDelaysMs;
    const videoWindow =
      steadyVideoSamples.length >= 25 ? steadyVideoSamples : relayReport.steadyDelaysMs;

    // Startup convergence telemetry (first 10s after video capture starts)
    const startupCutoffWallMs = vidStartMs + 10_000;
    const startupAudioSamples = timedAudioLatencies
      .filter((x) => x.wallMs <= startupCutoffWallMs)
      .map((x) => x.ms);
    const startupVideoSamples = Array.isArray(relayReport.timedDelaysMs)
      ? relayReport.timedDelaysMs
          .filter((x) => x.wallMs <= startupCutoffWallMs)
          .map((x) => x.ms)
      : [];
    const startupOffsetMs =
      startupAudioSamples.length > 0 && startupVideoSamples.length > 0
        ? Math.round(median(startupVideoSamples) + 30) -
          Math.round(25 + median(startupAudioSamples) + 80 + 15)
        : null;

    // ── Pillar 1: Lip-Sync & Audio-Locked Subtitle Timing ──
    const realAudioDelayMs =
      audioWindow.length > 0 ? Math.round(25 + median(audioWindow) + 80 + 15) : 0;
    const realScreenDelayMs =
      videoWindow.length > 0 ? Math.round(median(videoWindow) + 30) : 0;
    const syncOffsetMs = realScreenDelayMs - realAudioDelayMs;
    const syncedOk =
      realAudioDelayMs > 0 &&
      realScreenDelayMs > 0 &&
      Math.abs(syncOffsetMs) <= SYNC_TOLERANCE_MS;
    const subtitleSyncOk = spokenSubtitleStreams > 0 && missingSubtitleMeta === 0;
    // Streams sent >2s before shutdown must have received PCM back (catches 429/dropped turns)
    let droppedStreams = 0;
    for (const [sid, sentAt] of dispatchedStreams.entries()) {
      if (runEndWallMs - sentAt > 2000 && !streamAudioStats.has(sid)) {
        droppedStreams++;
      }
    }
    const pillar1TimingOk = syncedOk && subtitleSyncOk && droppedStreams === 0;

    // ── Pillar 2: Delay & Latency Health ──
    const maxAudioDelayMs = 3600;
    const p95AudioDelayMs =
      sonioxLatenciesMs.length > 0 ? Math.round(25 + percentile(sonioxLatenciesMs, 95) + 80 + 15) : 0;
    const iqrAudioMs =
      sonioxLatenciesMs.length >= 4
        ? Math.round(percentile(sonioxLatenciesMs, 75) - percentile(sonioxLatenciesMs, 25))
        : 0;
    const pillar2DelayOk =
      realAudioDelayMs > 0 &&
      realAudioDelayMs <= maxAudioDelayMs &&
      pipelineErrors.length === 0;

    // ── Pillar 3: Video Smoothness & Decode ──
    const stallRatio =
      videoWindow.length > 0 ? relayReport.stallFrames / videoWindow.length : 1;
    const pillar3VideoOk =
      videoMeta.showsCursor === false &&
      relayReport.decoded >= 25 &&
      relayReport.errors === 0 &&
      relayReport.luma > 10 &&
      relayReport.motion > 0.5 &&
      relayReport.decodeEmaMs <= 40 &&
      relayReport.maxFrameGapMs <= 450 &&
      stallRatio <= 0.05;

    // ── Pillar 4: Translation & Speech Quality ──
    const controlTokenLeaks = (sourceText + translatedText).match(/<(?:end|fin|eos)>/gi)?.length ?? 0;
    let duplicateTurns = 0;
    let totalTurnWords = 0;
    let brokenWordSplits = 0;
    for (let i = 0; i < voiceTurns.length; i++) {
      const text = voiceTurns[i].text.trim();
      totalTurnWords += countWordsSimple(text);
      if (i > 0) {
        const prev = voiceTurns[i - 1];
        const normA = normalizeForDedup(prev.text);
        const normB = normalizeForDedup(text);
        if (
          countWordsSimple(normB) >= 4 &&
          normA === normB &&
          voiceTurns[i].sentAtMs - prev.sentAtMs <= 4000
        ) {
          duplicateTurns++;
        }
        // Detect mid-word split artifacts (e.g., prev ends with bare letter + next starts with lowercase suffix)
        if (/^[a-z]{1,4}\b/.test(text) && /(?:ing|ed|tion|ment|ness|ly)\b/.test(text.split(/\s+/)[0]) && /[a-z]$/.test(prev.text.trim())) {
          brokenWordSplits++;
        }
      }
    }
    const avgWordsPerTurn =
      voiceTurns.length > 0 ? Number((totalTurnWords / voiceTurns.length).toFixed(1)) : 0;
    let silentStreams = 0;
    for (const st of streamAudioStats.values()) {
      if (st.maxRms < 0.005) silentStreams++;
    }
    const clippedPct =
      totalTtsSamples > 0 ? Number(((clippedTtsSamples / totalTtsSamples) * 100).toFixed(2)) : 0;
    const audioHealthy = maxInputRms > 0.005 && ttsBytes > 24000 && maxTtsRms > 0.01;
    const captionsHealthy = sourceText.trim().length > 0 && translatedText.trim().length > 0;
    const pillar4QualityOk =
      audioHealthy &&
      captionsHealthy &&
      controlTokenLeaks === 0 &&
      duplicateTurns === 0 &&
      brokenWordSplits === 0 &&
      silentStreams === 0 &&
      clippedPct < 2.0;

    // ── Pillar 5: Speaker & Gender Accuracy ──
    const gendersUsed = new Set([...usedVoices.values()].filter((g) => g === 'male' || g === 'female'));
    let pitchGenderMismatch = 0;
    const speakerLabels = speakerSnapshot.map((s) => {
      if (typeof s.medianPitchHz === 'number' && s.pitchConfirmed) {
        const expected = s.medianPitchHz < 165 ? 'male' : 'female';
        if (expected !== s.gender) pitchGenderMismatch++;
      }
      const gTag = s.gender === 'male' ? 'M' : 'F';
      const f0Tag = typeof s.medianPitchHz === 'number' ? `, ${s.medianPitchHz}Hz` : '';
      return `spk${s.speakerId}:${gTag}#${s.index}${f0Tag}`;
    });
    let speakerSwitches = 0;
    for (let i = 1; i < voiceTurns.length; i++) {
      if (voiceTurns[i].voice !== voiceTurns[i - 1].voice) speakerSwitches++;
    }
    const pillar5SpeakersOk =
      (minSpeakers === 0 || (detectedSpeakers.size >= minSpeakers && usedVoices.size >= minSpeakers)) &&
      (!requireBothGenders || (gendersUsed.has('male') && gendersUsed.has('female'))) &&
      pitchGenderMismatch === 0;

    const pillars = [pillar1TimingOk, pillar2DelayOk, pillar3VideoOk, pillar4QualityOk, pillar5SpeakersOk];
    const passedCount = pillars.filter(Boolean).length;
    const allOk = passedCount === 5;

    const engineLabel = 'Soniox tts-rt-v2';
    const sign = syncOffsetMs > 0 ? '+' : '';
    const tag = (ok) => (ok ? 'PASS' : 'FAIL');

    const startupTag =
      startupOffsetMs !== null
        ? ` · Startup ${startupOffsetMs > 0 ? '+' : ''}${startupOffsetMs}ms`
        : '';
    console.log('');
    console.log(`5-Pillar E2E Scorecard — YouTube ${videoId} (Auto -> ${target}, ${engineLabel})`);
    console.log(
      `  1. Timing & Subtitles : ${tag(pillar1TimingOk)} | Sync ${sign}${syncOffsetMs}ms (±${SYNC_TOLERANCE_MS}ms)${startupTag} · Audio ${realAudioDelayMs}ms · Screen ${realScreenDelayMs}ms · ${spokenSubtitleStreams}/${spokenSubtitleStreams + missingSubtitleMeta} audio-locked subs · ${droppedStreams} dropped`
    );
    console.log(
      `  2. Delay & Stability  : ${tag(pillar2DelayOk)} | Median ${realAudioDelayMs}ms (≤${maxAudioDelayMs}ms) · p95 ${p95AudioDelayMs}ms · IQR ${iqrAudioMs}ms · ${pipelineErrors.length} WS/429 errors`
    );
    console.log(
      `  3. Video Smoothness   : ${tag(pillar3VideoOk)} | ${relayReport.steadyFps || capturedFps}fps · decode ${relayReport.decodeEmaMs}ms (≤40ms) · maxGap ${relayReport.maxFrameGapMs}ms (≤450ms) · ${relayReport.stallFrames} stalls · cursor-free`
    );
    console.log(
      `  4. Speech & Quality   : ${tag(pillar4QualityOk)} | ${voiceTurns.length} turns (avg ${avgWordsPerTurn}w) · ${duplicateTurns} dupes · ${controlTokenLeaks} leaks · ${brokenWordSplits} chops · ${silentStreams} silent · ${clippedPct}% clip`
    );
    console.log(
      `  5. Speakers & Gender  : ${tag(pillar5SpeakersOk)} | ${detectedSpeakers.size} speakers · ${usedVoices.size} voices [${[...usedVoices.keys()].join(', ')}] · pitch [${speakerLabels.join(', ')}] · ${speakerSwitches} switches`
    );
    console.log(`  Verdict               : ${allOk ? '✅ SYNCED (5/5 pillars)' : `❌ FAILED (${passedCount}/5 pillars)`}`);
    console.log('');

    if (verbose) {
      console.log(
        JSON.stringify(
          {
            scorecard: {
              timing: { ok: pillar1TimingOk, syncOffsetMs, realAudioDelayMs, realScreenDelayMs, spokenSubtitleStreams, missingSubtitleMeta, droppedStreams },
              delay: { ok: pillar2DelayOk, medianMs: realAudioDelayMs, p95Ms: p95AudioDelayMs, iqrMs: iqrAudioMs, errors: pipelineErrors },
              video: { ok: pillar3VideoOk, steadyFps: relayReport.steadyFps || capturedFps, decodeEmaMs: relayReport.decodeEmaMs, maxFrameGapMs: relayReport.maxFrameGapMs, stallFrames: relayReport.stallFrames, decoded: relayReport.decoded },
              quality: { ok: pillar4QualityOk, turns: voiceTurns.length, avgWordsPerTurn, duplicateTurns, controlTokenLeaks, brokenWordSplits, silentStreams, clippedPct, ttsAudioSec: Number((ttsBytes / 48000).toFixed(2)) },
              speakers: { ok: pillar5SpeakersOk, speakersDetected: [...detectedSpeakers], voicesUsed: [...usedVoices.keys()], speakerPitch: speakerSnapshot, speakerSwitches, pitchGenderMismatch },
            },
            voiceTurns: voiceTurns.map(({ voice, text }) => ({ voice, text })),
            sourceText: sourceText.trim(),
            translatedText: translatedText.trim(),
          },
          null,
          2
        )
      );
    }

    if (!allOk) {
      process.exitCode = 1;
    }
  } finally {
    try { pipeline?.stop(); } catch {}
    try { await player?.stop(); } catch {}
    try { await videoCap.stopCapture(); } catch {}
    try { relay?.kill(); } catch {}
    try { await tap.stopCapture(); } catch {}
    try { embedServer?.close(); } catch {}
  }
}

main().catch((err) => {
  console.error(`\n❌ E2E FAILED: ${err instanceof Error ? err.message : err}\n`);
  process.exit(1);
});
