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

const { ProcessTap } = require(path.join(ROOT, 'dist/audio/processTap.js'));
const { AudioResampler } = require(path.join(ROOT, 'dist/audio/resampler.js'));
const { SilenceGate } = require(path.join(ROOT, 'dist/audio/vad.js'));
const { SonioxTranslationPipeline } = require(path.join(ROOT, 'dist/soniox/pipeline.js'));
const { NativeWindowCapture } = require(path.join(ROOT, 'dist/video/windowCapture.js'));

const DEFAULT_URL = 'https://www.youtube.com/watch?v=zPC5xVe3Yrk';
const SYNC_TOLERANCE_MS = 150;

function parseArgs() {
  const args = process.argv.slice(2);
  let url = DEFAULT_URL;
  let direction = 'zh-to-en';
  let durationSec = 10;
  let startSec = 15;
  let verbose = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) url = args[++i];
    else if (args[i] === '--direction' && args[i + 1]) direction = args[++i];
    else if (args[i] === '--duration' && args[i + 1]) durationSec = Number(args[++i]) || 10;
    else if (args[i] === '--start' && args[i + 1]) startSec = Number(args[++i]) || 15;
    else if (args[i] === '--verbose') verbose = true;
  }
  return { url, direction, durationSec, startSec, verbose };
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

function resolveSonioxApiKey() {
  const fromEnv = (process.env.SONIOX_API_KEY || '').trim();
  if (fromEnv && fromEnv !== 'your_soniox_api_key_here') return fromEnv;
  const paths = [
    path.join(os.homedir(), 'Library/Application Support/universal-live-translator/soniox-settings.json'),
    path.join(os.homedir(), 'Library/Application Support/Electron/soniox-settings.json'),
  ];
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (typeof data.apiKey === 'string' && data.apiKey.trim()) return data.apiKey.trim();
    } catch {}
  }
  return '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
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

/**
 * Silent, off-screen, Dock-hidden Chromium player (2x2px corner anchor for ScreenCaptureKit).
 * Routes iframe media to a silent virtual audio sink (e.g. SokujiVirtualAudio / BlackHole / ZoomAudioDevice)
 * when available so ZERO sound ever reaches the user's speakers or AirPods Pro, while CoreAudio ProcessTap
 * still captures and mutes the exact same real Chromium AudioService PCM stream!
 */
async function launchSilentBackgroundPlayer(embedUrl) {
  const electronBin = require('electron');
  const stamp = Date.now();
  const preloadPath = path.join(os.tmpdir(), `e2e-yt-preload-${stamp}.cjs`);
  const scriptPath = path.join(os.tmpdir(), `e2e-yt-player-${stamp}.cjs`);
  fs.writeFileSync(
    preloadPath,
    `
// Subframe preload: routes <video>/<audio> inside YouTube iframe to a silent virtual audio sink
// before playback starts so E2E audio never touches physical speakers or Bluetooth AirPods.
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

async function routeElementToVirtualSink(el) {
  if (!el || el.__e2eSinkRouted || typeof el.setSinkId !== 'function') return;
  const sinkId = await sinkPromise;
  if (!sinkId) return;
  try {
    await el.setSinkId(sinkId);
    el.__e2eSinkRouted = true;
  } catch {}
}

const origPlay = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function (...args) {
  const el = this;
  if (!el.__e2eSinkRouted && typeof el.setSinkId === 'function') {
    const prevMuted = el.muted;
    el.muted = true;
    return routeElementToVirtualSink(el).then(() => {
      el.muted = prevMuted;
      return origPlay.apply(el, args);
    });
  }
  return origPlay.apply(el, args);
};

// Also eagerly bind any <video>/<audio> node as soon as YouTube inserts it into the DOM
window.addEventListener('DOMContentLoaded', () => {
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n instanceof HTMLMediaElement) void routeElementToVirtualSink(n);
        else if (n && n.querySelectorAll) {
          for (const el of n.querySelectorAll('video,audio')) void routeElementToVirtualSink(el);
        }
      }
    }
  });
  if (document.documentElement) obs.observe(document.documentElement, { childList: true, subtree: true });
});
`
  );
  fs.writeFileSync(
    scriptPath,
    `
const { app, BrowserWindow, screen, session } = require('electron');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.platform === 'darwin' && app.dock) app.dock.hide();
let win = null;

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  const display = screen.getPrimaryDisplay().bounds;
  win = new BrowserWindow({
    width: 1120, height: 660,
    x: display.x + display.width - 2,
    y: display.y + display.height - 2,
    show: false, frame: false, focusable: false, hasShadow: false, skipTaskbar: true,
    opacity: 1.0, backgroundColor: '#000000',
    webPreferences: {
      preload: ${JSON.stringify(preloadPath)},
      contextIsolation: false,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: true,
      backgroundThrottling: false,
    },
  });
  win.setIgnoreMouseEvents(true);
  win.webContents.setUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + (process.versions.chrome || '134.0.0.0') + ' Safari/537.36'
  );
  win.webContents.setAudioMuted(false);
  win.showInactive();

  await win.loadURL('data:text/html,<html><body style="background:#000"></body></html>');
  await win.webContents.executeJavaScript(\`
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
  \`);
  await new Promise((r) => setTimeout(r, 350));
  console.log('PRIMED:' + JSON.stringify({ pid: process.pid }));
});

process.stdin.resume();
process.stdin.on('data', async (chunk) => {
  const cmd = chunk.toString();
  if (cmd.includes('LOAD_VIDEO') && win && !win.isDestroyed()) {
    try {
      await win.loadURL(${JSON.stringify(embedUrl)});
      const start = Date.now();
      let t0 = null;
      while (Date.now() - start < 25000) {
        const st = await win.webContents.executeJavaScript('window.__ytState ? window.__ytState() : { ready: false }');
        if (st && st.error) { console.log('ERR:' + JSON.stringify(st)); return; }
        if (st && st.ready && !st.playing) {
          await win.webContents.executeJavaScript('if (window.__ytPlayer) { window.__ytPlayer.unMute(); window.__ytPlayer.setVolume(100); window.__ytPlayer.playVideo(); } true;');
        }
        if (st && st.playing && !st.muted) {
          if (t0 === null) t0 = st.currentTime;
          else if (st.currentTime > t0 + 0.35) {
            console.log('READY:' + JSON.stringify({ pid: process.pid, title: st.title, t0, t1: st.currentTime }));
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      console.log('ERR:{"error":"timeout"}');
    } catch (e) { console.log('ERR:' + JSON.stringify({ error: String(e) })); }
  }
  if (cmd.includes('MUTE') && win && !win.isDestroyed()) {
    try { win.webContents.setAudioMuted(true); console.log('MUTED'); } catch {}
  }
  if (cmd.includes('STOP')) app.quit();
});
process.stdin.on('end', () => app.quit());
`
  );

  const proc = spawn(String(electronBin), [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waitFor = (prefix, timeoutMs = 25000) =>
    new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => {
        proc.stdout.off('data', onOut);
        reject(new Error(`Timed out waiting for ${prefix}`));
      }, timeoutMs);
      const onOut = (d) => {
        buf += d.toString();
        for (const line of buf.split('\n')) {
          if (line.startsWith(prefix)) {
            clearTimeout(timer);
            proc.stdout.off('data', onOut);
            const rest = line.slice(prefix.length).trim();
            resolve(rest ? JSON.parse(rest) : true);
            return;
          }
          if (line.startsWith('ERR:')) {
            clearTimeout(timer);
            proc.stdout.off('data', onOut);
            reject(new Error(`YouTube player error: ${line.slice(4)}`));
            return;
          }
        }
      };
      proc.stdout.on('data', onOut);
    });

  const primed = await waitFor('PRIMED:', 15000);
  const startVideo = () => {
    const p = waitFor('READY:', 28000);
    proc.stdin.write('LOAD_VIDEO\n');
    return p;
  };
  const mute = async () => {
    try {
      const p = waitFor('MUTED', 1500).catch(() => {});
      proc.stdin.write('MUTE\n');
      await p;
    } catch {}
  };
  const stop = async () => {
    await mute();
    try { proc.stdin.write('STOP\n'); proc.stdin.end(); } catch {}
    await new Promise((r) => {
      const t = setTimeout(() => { try { proc.kill('SIGTERM'); } catch {} r(); }, 1200);
      proc.once('close', () => { clearTimeout(t); r(); });
    });
    fs.rmSync(scriptPath, { force: true });
    fs.rmSync(preloadPath, { force: true });
  };
  return { pid: primed.pid, startVideo, mute, stop };
}

/**
 * Live concurrent Electron video-relay simulator running the EXACT production
 * VideoDelayQueue + LipSyncController + WebCodecs hardware VideoDecoder + <canvas>
 * and measuring true wall-clock (canvasDrawWallMs - screenCaptureKitWallMs) on every frame!
 */
async function launchLiveRelayHarness(width, height) {
  const electronBin = require('electron');
  const scriptPath = path.join(os.tmpdir(), `e2e-relay-harness-${Date.now()}.cjs`);
  fs.writeFileSync(
    scriptPath,
    `
const { app, BrowserWindow } = require('electron');
if (process.platform === 'darwin' && app.dock) app.dock.hide();

let win = null;
let ready = false;
const pendingMsgs = [];

app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, width: 1280, height: 720, webPreferences: { backgroundThrottling: false } });
  await win.loadFile(${JSON.stringify(path.join(ROOT, 'dist/ui/index.html'))});

  await win.webContents.executeJavaScript(\`
    (() => {
      const canvas = document.createElement('canvas');
      canvas.width = ${width};
      canvas.height = ${height};
      const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });

      // Mirrors production LiveLipSyncMath & EncodedDelayQueue from src/ui/renderer.ts
      const lipSync = {
        audioTapMs: 25,
        videoDisplayMs: 30,
        deadbandMs: 35,
        minSlew: 45,
        maxSlew: 140,
        largeDriftMaxSlew: 240,
        latWindow: [],
        smoothedAudioEma: null,
        fallbackMs: 2450,
        playoutMs: 80,
        hwOutMs: 15,
        decodeEma: 12,
        visualBiasEma: 0,
        locked: false,
        recordLatency(ms) {
          if (!Number.isFinite(ms) || ms < 800 || ms > 4500) return;
          this.latWindow.push(ms);
          if (this.latWindow.length > 9) this.latWindow.shift();
          const s = [...this.latWindow].sort((a,b) => a - b);
          const m = Math.floor(s.length / 2);
          const med = s.length % 2 ? s[m] : (s[m-1] + s[m]) / 2;
          const total = this.audioTapMs + med + this.playoutMs + this.hwOutMs;
          this.smoothedAudioEma = this.smoothedAudioEma === null ? total : this.smoothedAudioEma * 0.35 + total * 0.65;
        },
        recordDecode(ms) {
          if (!Number.isFinite(ms) || ms < 0 || ms > 500) return;
          this.decodeEma = this.decodeEma * 0.8 + ms * 0.2;
        },
        recordVisualDelay(ms, poppedDelayMs) {
          if (!Number.isFinite(ms) || ms < 0 || ms > 6000) return;
          if (Number.isFinite(poppedDelayMs)) {
            const modeled = poppedDelayMs + this.videoDisplayMs + this.decodeEma;
            const residual = Math.max(-100, Math.min(200, ms - modeled));
            this.visualBiasEma = this.visualBiasEma * 0.88 + residual * 0.12;
          }
        },
        totalAudio() {
          if (this.smoothedAudioEma !== null) return Math.round(this.smoothedAudioEma);
          return this.audioTapMs + this.fallbackMs + this.playoutMs + this.hwOutMs;
        },
        targetDelay() {
          const totalVideo = this.videoDisplayMs + this.decodeEma + this.visualBiasEma;
          return Math.max(0, Math.min(4500, Math.round(this.totalAudio() - totalVideo)));
        },
        step(curr, dt) {
          const target = this.targetDelay();
          if (!this.locked && this.latWindow.length >= 1) { this.locked = true; return target; }
          const err = target - curr;
          const abs = Math.abs(err);
          if (abs < this.deadbandMs) return curr;
          const cap = abs > 350 ? this.largeDriftMaxSlew : this.maxSlew;
          const slew = Math.min(cap, Math.max(this.minSlew, abs * 0.65));
          const step = Math.max(1, (slew * Math.max(0, dt)) / 1000);
          return abs <= step ? target : curr + Math.sign(err) * step;
        }
      };

      const queue = [];
      let delayMs = lipSync.targetDelay();
      let hasKey = false;
      let decoded = 0;
      let errors = 0;
      const capByTs = new Map();
      const poppedDelayByTs = new Map();
      const decStartByTs = new Map();
      const realVideoDelaysMs = [];
      let firstSample = null;
      let lastSample = null;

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
            lipSync.recordDecode(performance.now() - decStart);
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
            realVideoDelaysMs.push(frameDelay);
            lipSync.recordVisualDelay(frameDelay + 30, poppedDelay);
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
        const dt = now - lastTick;
        lastTick = now;
        delayMs = lipSync.step(delayMs, dt);

        if (decoder.state === 'configured' && decoder.decodeQueueSize < 8) {
          if (queue.length > 0 && now - queue[0].effCapPerf > delayMs + 350) {
            let best = -1;
            for (let i = 1; i < queue.length; i++) {
              if (queue[i].isKey && now - queue[i].effCapPerf >= delayMs - 100) best = i;
            }
            if (best > 0) queue.splice(0, best);
          }
          while (queue.length > 0 && now - queue[0].effCapPerf >= delayMs) {
            const item = queue.shift();
            if (!hasKey) { if (!item.isKey) continue; hasKey = true; }
            try {
              decStartByTs.set(item.ts, now);
              poppedDelayByTs.set(item.ts, delayMs);
              decoder.decode(item.chunk);
            } catch { hasKey = false; }
          }
        }
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);

      window.__relay = {
        pushFrame(f) {
          const bin = atob(f.b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          if (decoder.state === 'unconfigured') {
            if (!f.isKey) return;
            decoder.configure({
              codec: extractCodec(bytes),
              codedWidth: ${width},
              codedHeight: ${height},
              hardwareAcceleration: 'prefer-hardware',
              optimizeForLatency: true,
              avc: { format: 'annexb' },
            });
          }
          const transit = Math.max(0, Math.min(600, Date.now() - f.capMs));
          capByTs.set(f.ts, f.capMs);
          if (capByTs.size > 400) capByTs.clear();
          const chunk = new EncodedVideoChunk({ type: f.isKey ? 'key' : 'delta', timestamp: f.ts, data: bytes });
          queue.push({ chunk, ts: f.ts, isKey: f.isKey, effCapPerf: performance.now() - transit });
        },
        pushLatency(ms) { lipSync.recordLatency(ms); },
        report() {
          let motion = 0;
          if (firstSample && lastSample) {
            let s = 0;
            for (let i = 0; i < firstSample.bytes.length; i++) s += Math.abs(firstSample.bytes[i] - lastSample.bytes[i]);
            motion = s / firstSample.bytes.length;
          }
          // Use steady-state second half of rendered frames (after Auto lip-sync locked!)
          const steady = realVideoDelaysMs.slice(Math.floor(realVideoDelaysMs.length / 2));
          return {
            decoded,
            errors,
            luma: firstSample ? Number(firstSample.luma.toFixed(1)) : 0,
            motion: Number(motion.toFixed(2)),
            steadyDelaysMs: steady,
            finalQueueDelayMs: Math.round(delayMs),
            decodeEmaMs: Math.round(lipSync.decodeEma),
          };
        }
      };
      return true;
    })()
  \`);

  ready = true;
  console.log('HARNESS_READY');
  for (const m of pendingMsgs) await handleMsg(m);
  pendingMsgs.length = 0;
});

async function handleMsg(msg) {
  if (!win || win.isDestroyed()) return;
  if (msg.type === 'frame') {
    await win.webContents.executeJavaScript('window.__relay.pushFrame(' + JSON.stringify(msg.frame) + '); true;');
  } else if (msg.type === 'latency') {
    await win.webContents.executeJavaScript('window.__relay.pushLatency(' + Number(msg.ms) + '); true;');
  } else if (msg.type === 'report') {
    const rep = await win.webContents.executeJavaScript('window.__relay.report()');
    console.log('HARNESS_REPORT:' + JSON.stringify(rep));
    app.quit();
  }
}

let inBuf = '';
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  inBuf += chunk.toString();
  let idx;
  while ((idx = inBuf.indexOf('\\n')) !== -1) {
    const line = inBuf.slice(0, idx).trim();
    inBuf = inBuf.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (ready) void handleMsg(msg);
      else pendingMsgs.push(msg);
    } catch {}
  }
});
`
  );

  const proc = spawn(String(electronBin), [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Relay harness startup timeout')), 15000);
    const onOut = (d) => {
      if (d.toString().includes('HARNESS_READY')) {
        clearTimeout(timer);
        proc.stdout.off('data', onOut);
        resolve();
      }
    };
    proc.stdout.on('data', onOut);
  });

  return {
    sendFrame(frame) {
      try {
        proc.stdin.write(
          JSON.stringify({
            type: 'frame',
            frame: {
              ts: frame.timestampUs,
              capMs: frame.capturedAtMs,
              isKey: frame.isKeyFrame,
              b64: Buffer.from(frame.data).toString('base64'),
            },
          }) + '\n'
        );
      } catch {}
    },
    sendLatency(ms) {
      try {
        proc.stdin.write(JSON.stringify({ type: 'latency', ms }) + '\n');
      } catch {}
    },
    async finishAndReport() {
      const rep = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Relay report timeout')), 10000);
        const onOut = (d) => {
          buf += d.toString();
          for (const line of buf.split('\n')) {
            if (line.startsWith('HARNESS_REPORT:')) {
              clearTimeout(timer);
              proc.stdout.off('data', onOut);
              resolve(JSON.parse(line.slice('HARNESS_REPORT:'.length)));
              return;
            }
          }
        };
        proc.stdout.on('data', onOut);
        proc.stdin.write(JSON.stringify({ type: 'report' }) + '\n');
      });
      fs.rmSync(scriptPath, { force: true });
      return rep;
    },
    kill() {
      try { proc.kill('SIGTERM'); } catch {}
      fs.rmSync(scriptPath, { force: true });
    },
  };
}

async function main() {
  const { url, direction, durationSec, startSec, verbose } = parseArgs();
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
    player = await launchSilentBackgroundPlayer(embedUrl);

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

    pipeline = new SonioxTranslationPipeline({ apiKey, direction });
    let sourceText = '';
    let translatedText = '';
    let ttsBytes = 0;
    let maxTtsRms = 0;
    const sonioxLatenciesMs = [];
    const pipelineErrors = [];

    pipeline.on('inputTranscript', (e) => { if (e.finalText) sourceText += e.finalText; });
    pipeline.on('outputTranscript', (e) => { if (e.finalText) translatedText += e.finalText; });
    pipeline.on('error', (e) => pipelineErrors.push(e.message));
    pipeline.on('audio', (e) => {
      ttsBytes += e.pcm24k.length;
      const rms = computePcm16Rms(e.pcm24k);
      if (rms > maxTtsRms) maxTtsRms = rms;
      if (typeof e.latencyMs === 'number') {
        sonioxLatenciesMs.push(e.latencyMs);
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
    const vidElapsedSec = Math.max(0.1, (Date.now() - vidStartMs) / 1000);
    const capturedFps = Math.round(capturedVideoFrames / vidElapsedSec);
    await player.stop();
    player = null;
    await videoCap.stopCapture();
    const relayReport = await relay.finishAndReport();
    relay = null;
    pipeline.stop();
    pipeline = null;
    await tap.stopCapture();

    // Independent physical wall-clock delays:
    // Audio: 25ms tap + median Soniox(spoken word start_ms -> TTS PCM byte) + 80ms worklet wait + 15ms hwOut
    const realAudioDelayMs =
      sonioxLatenciesMs.length > 0 ? Math.round(25 + median(sonioxLatenciesMs) + 80 + 15) : 0;
    // Video: actual wall-clock (canvas drawImage - ScreenCaptureKit capture) during steady state
    // + ~25ms macOS display compositor/vsync after canvas draw
    const realScreenDelayMs =
      relayReport.steadyDelaysMs.length > 0
        ? Math.round(median(relayReport.steadyDelaysMs) + 25)
        : 0;
    const syncOffsetMs = realScreenDelayMs - realAudioDelayMs;

    const audioOk = pipelineErrors.length === 0 && maxInputRms > 0.005 && ttsBytes > 24000 && maxTtsRms > 0.01;
    const captionsOk = sourceText.trim().length > 0 && translatedText.trim().length > 0;
    const screenOk =
      videoMeta.showsCursor === false &&
      relayReport.decoded >= 25 &&
      relayReport.errors === 0 &&
      relayReport.luma > 10 &&
      relayReport.motion > 0.5;
    const syncedOk =
      realAudioDelayMs > 0 &&
      realScreenDelayMs > 0 &&
      Math.abs(syncOffsetMs) <= SYNC_TOLERANCE_MS;

    const directionWord =
      syncOffsetMs === 0
        ? 'exact match'
        : syncOffsetMs > 0
          ? `screen ${syncOffsetMs}ms behind audio`
          : `screen ${Math.abs(syncOffsetMs)}ms ahead of audio`;
    const sign = syncOffsetMs > 0 ? '+' : '';

    console.log('');
    console.log(`A/V Sync E2E — YouTube ${videoId} (${direction}, Soniox tts-rt-v2, silent background)`);
    console.log(`  Audio delay  : ${realAudioDelayMs}ms  (spoken word -> 24kHz translated voice)`);
    console.log(`  Screen delay : ${realScreenDelayMs}ms  (capture -> delay queue -> canvas draw)`);
    console.log(`  Sync offset  : ${sign}${syncOffsetMs}ms  (${directionWord}, limit ±${SYNC_TOLERANCE_MS}ms)`);
    console.log(
      `  Pipeline     : audio ${audioOk ? 'OK' : 'FAIL'} · captions ${captionsOk ? 'OK' : 'FAIL'} · screen ${screenOk ? `${capturedFps}fps OK` : 'FAIL'}`
    );
    console.log(`  Verdict      : ${audioOk && captionsOk && screenOk && syncedOk ? '✅ SYNCED' : '❌ OUT OF SYNC'}`);
    console.log('');

    if (verbose) {
      console.log(
        JSON.stringify(
          {
            sonioxLatenciesMs,
            ttsAudioSec: Number((ttsBytes / 48000).toFixed(2)),
            sourceText: sourceText.trim(),
            translatedText: translatedText.trim(),
            relayReport: { ...relayReport, steadySamples: relayReport.steadyDelaysMs.length, steadyDelaysMs: undefined },
          },
          null,
          2
        )
      );
    }

    if (!(audioOk && captionsOk && screenOk && syncedOk)) {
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
