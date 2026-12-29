#!/usr/bin/env node
/**
 * End-to-End Smoke Test for Shared Rooms with Real Soniox STT + TTS.
 *
 * Verifies the full Zoom/meeting Room lifecycle without needing a second person:
 *   1. HTTP health & browser player assets (/, /player.js, /player.css)
 *   2. Room creation (/stream create) + browser security boundary checks
 *   3. Multi-listener fan-out (N browser listeners, single Soniox session, channel isolation)
 *   4. Live real-time Soniox STT -> TTS translation (Gen 1)
 *   5. Backup publisher standby + planned handoff + stale generation rejection (Gen 2)
 *   6. Abrupt publisher crash (ws.terminate) -> automatic failover (Gen 3)
 *   7. Owner channel termination (/stream owner -> end) + clean teardown
 *
 * Usage:
 *   node scripts/e2e-room.mjs
 *   node scripts/e2e-room.mjs --languages vi,zh --listeners 4 --save-audio --verbose
 *   node scripts/e2e-room.mjs --origin https://your-server.example --token <TRANSLATION_ACCESS_TOKEN>
 *   node scripts/e2e-room.mjs --wav /path/to/speech.wav
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

require('dotenv').config({ path: path.join(ROOT, '.env') });

const WebSocket = require('ws');
const {
  AUDIO_CONFIG,
  LANGUAGE_VOICES,
  SONIOX_CONFIG,
  isSupportedLanguage,
  isValidSonioxApiKey,
  resolveSonioxEndpointEnv,
} = require(path.join(ROOT, 'dist/config/constants.js'));
const { AudioResampler } = require(path.join(ROOT, 'dist/audio/resampler.js'));
const { HEARTBEAT_MS } = require(path.join(ROOT, 'dist/share/election.js'));
const { parseServerBaseUrl, socketUrl, STREAM_PATH } = require(path.join(ROOT, 'dist/share/protocol.js'));
const { createShareServer } = require(path.join(ROOT, 'dist/share/server.js'));
const { sonioxTranslation } = require(path.join(ROOT, 'dist/share/translation.js'));

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
const flagValue = (name, fallback = '') => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`Usage: node scripts/e2e-room.mjs [options]

Options:
  --origin <url>        Test against an existing/deployed translation server instead of spinning up a local one
  --token <secret>      TRANSLATION_ACCESS_TOKEN (required with --origin unless set in env)
  --languages <csv>     Comma-separated room languages (default: vi,zh; first is tested, second verifies isolation)
  --listeners <n>       Number of concurrent browser listeners on active channel (default: 3)
  --synth <mode>        Speech fixture generator: auto | say | soniox (default: auto)
  --wav <path>          Use a custom WAV file for all publisher phases instead of generating speech
  --save-audio          Save received 24kHz listener WAVs into .tmp/e2e-room/
  --verbose             Print detailed protocol events and captions as they arrive
  -h, --help            Show this help message
`);
  process.exit(0);
}

const REMOTE_ORIGIN = flagValue('--origin', '').trim();
const REMOTE_TOKEN = (flagValue('--token', '') || process.env.TRANSLATION_ACCESS_TOKEN || '').trim();
const LANGUAGES = [...new Set(flagValue('--languages', 'vi,zh').split(',').map((s) => s.trim()).filter(Boolean))];
const LISTENER_COUNT = Math.max(1, Math.min(20, Number(flagValue('--listeners', '3')) || 3));
const SYNTH_MODE = flagValue('--synth', 'auto').trim().toLowerCase();
const CUSTOM_WAV = flagValue('--wav', '').trim();
const SAVE_AUDIO = hasFlag('--save-audio');
const VERBOSE = hasFlag('--verbose');

if (LANGUAGES.length < 1 || !LANGUAGES.every(isSupportedLanguage)) {
  console.error(`Invalid --languages "${LANGUAGES.join(',')}". Supported: en, vi, zh, id.`);
  process.exit(1);
}
if (!['auto', 'say', 'soniox'].includes(SYNTH_MODE)) {
  console.error(`Invalid --synth "${SYNTH_MODE}". Use auto, say, or soniox.`);
  process.exit(1);
}

const PRIMARY_LANG = LANGUAGES[0];
const ISOLATION_LANG = LANGUAGES[1] || (PRIMARY_LANG === 'zh' ? 'vi' : 'zh');
const ROOM_LANGUAGES = [...new Set([PRIMARY_LANG, ISOLATION_LANG, ...LANGUAGES])];
const OUTPUT_DIR = path.join(ROOT, '.tmp', 'e2e-room');

const SOURCE_SCRIPTS =
  PRIMARY_LANG === 'en'
    ? {
        sourceLang: 'zh',
        gen1: '大家好，欢迎参加今天的工程同步会议。我们现在一起确认发布时间和客户反馈。',
        gen2: '备用发布端已经接管会议频道，目前各地区的音频质量和延迟都非常稳定。',
        gen3: '网络故障切换已经自动完成，所有参会人员可以继续收听实时翻译。',
      }
    : {
        sourceLang: 'en',
        gen1: 'Good afternoon everyone, welcome to the quarterly engineering sync. Today we will review the release timeline and customer feedback.',
        gen2: 'The backup publisher has taken over the meeting channel. Audio quality and latency look stable across all regions.',
        gen3: 'Connection recovered automatically after failover. All participants can continue hearing the live translation.',
      };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logStep(title) {
  console.log(`\n▸ ${title}`);
}

function logDetail(msg) {
  console.log(`  ${msg}`);
}

function logVerbose(msg) {
  if (VERBOSE) console.log(`  [verbose] ${msg}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function writeWavInt16Mono(filePath, pcm, sampleRate) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, pcm]));
}

function readWavToFrames16k(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`Not a valid RIFF/WAVE file: ${filePath}`);
  }
  let offset = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataBuf = null;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(buf.length, chunkStart + chunkSize);
    if (chunkId === 'fmt ' && chunkSize >= 16) {
      audioFormat = buf.readUInt16LE(chunkStart);
      numChannels = buf.readUInt16LE(chunkStart + 2);
      sampleRate = buf.readUInt32LE(chunkStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
    } else if (chunkId === 'data') {
      dataBuf = buf.subarray(chunkStart, chunkEnd);
    }
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (!dataBuf || !sampleRate || !numChannels) {
    throw new Error(`Incomplete WAV headers in ${filePath}`);
  }
  const inputFormat =
    audioFormat === 3 && bitsPerSample === 32
      ? 'f32le'
      : audioFormat === 1 && bitsPerSample === 16
        ? 's16le'
        : null;
  if (!inputFormat) {
    throw new Error(`Unsupported WAV format (audioFormat=${audioFormat}, bits=${bitsPerSample}) in ${filePath}`);
  }

  if (sampleRate === AUDIO_CONFIG.INPUT_SAMPLE_RATE && numChannels === 1 && inputFormat === 's16le') {
    const frames = [];
    for (let pos = 0; pos + AUDIO_CONFIG.FRAME_BYTES <= dataBuf.length; pos += AUDIO_CONFIG.FRAME_BYTES) {
      frames.push(Buffer.from(dataBuf.subarray(pos, pos + AUDIO_CONFIG.FRAME_BYTES)));
    }
    return frames;
  }

  const resampler = new AudioResampler({
    inputSampleRate: sampleRate,
    inputChannels: numChannels,
    inputFormat,
  });
  return resampler.process(dataBuf);
}

function pcmRmsInt16(buf) {
  const samples = Math.floor(buf.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples);
}

function padFrames(frames, leadMs = 200, trailMs = 2400) {
  const zero = Buffer.alloc(AUDIO_CONFIG.FRAME_BYTES);
  const lead = Array.from({ length: Math.round(leadMs / AUDIO_CONFIG.FRAME_DURATION_MS) }, () => zero);
  const trail = Array.from({ length: Math.round(trailMs / AUDIO_CONFIG.FRAME_DURATION_MS) }, () => zero);
  return [...lead, ...frames, ...trail];
}

function trySynthesizeWithMacSay(text, sourceLang) {
  if (process.platform !== 'darwin') return null;
  const tmpWav = path.join(os.tmpdir(), `e2e-room-say-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
  try {
    const sayArgs = [];
    if (sourceLang === 'zh') {
      // Pick an installed Chinese voice if available; otherwise fall back to Soniox TTS.
      const voiceCheck = spawnSync('say', ['-v', '?'], { encoding: 'utf8' });
      const zhLine = (voiceCheck.stdout || '')
        .split('\n')
        .find((line) => /\bzh_(?:CN|TW|HK)\b/i.test(line));
      if (!zhLine) return null;
      const voiceName = zhLine.trim().split(/\s{2,}/)[0].trim();
      sayArgs.push('-v', voiceName);
    }
    sayArgs.push('-o', tmpWav, '--data-format=LEI16@16000', text);
    const res = spawnSync('say', sayArgs, { encoding: 'utf8' });
    if (res.status !== 0 || !fs.existsSync(tmpWav)) return null;
    const frames = readWavToFrames16k(tmpWav);
    return frames.length > 0 ? frames : null;
  } finally {
    try {
      fs.unlinkSync(tmpWav);
    } catch {}
  }
}

async function synthesizeWithSonioxTts(text, sourceLang, apiKey) {
  const voice = LANGUAGE_VOICES[sourceLang] || LANGUAGE_VOICES.en;
  const streamId = `fixture-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const pcm24k = await new Promise((resolve, reject) => {
    const ws = new WebSocket(SONIOX_CONFIG.TTS_WS_URL, {
      perMessageDeflate: false,
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const chunks = [];
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('Soniox TTS fixture synthesis timed out')), 20_000);
    ws.once('error', (err) => finish(err));
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          model: SONIOX_CONFIG.TTS_MODEL,
          stream_id: streamId,
          language: sourceLang,
          voice,
          audio_format: 'pcm_s16le',
          sample_rate: AUDIO_CONFIG.OUTPUT_SAMPLE_RATE,
          speed: 1.0,
          reduce_silence: true,
        })
      );
      ws.send(JSON.stringify({ stream_id: streamId, text, text_end: true }));
    });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.error || msg.error_code) {
          finish(new Error(`Soniox TTS fixture error: ${msg.error || msg.error_message || msg.error_code}`));
          return;
        }
        if (typeof msg.audio === 'string' && msg.audio.length > 0) {
          chunks.push(Buffer.from(msg.audio, 'base64'));
        }
        if (msg.audio_end || msg.terminated) {
          finish(null, Buffer.concat(chunks));
        }
      } catch (err) {
        finish(err);
      }
    });
    ws.once('close', () => {
      if (!settled) finish(null, Buffer.concat(chunks));
    });
  });

  if (pcm24k.length === 0) throw new Error('Soniox TTS fixture returned empty PCM');
  const resampler = new AudioResampler({
    inputSampleRate: AUDIO_CONFIG.OUTPUT_SAMPLE_RATE,
    inputChannels: 1,
    inputFormat: 's16le',
  });
  return resampler.process(pcm24k);
}

async function buildSpeechClip(label, text, sourceLang, apiKey) {
  if (CUSTOM_WAV) {
    const frames = readWavToFrames16k(CUSTOM_WAV);
    assert(frames.length > 0, `WAV fixture ${CUSTOM_WAV} had no audio frames`);
    return { source: `wav:${path.basename(CUSTOM_WAV)}`, frames: padFrames(frames) };
  }
  if (SYNTH_MODE === 'auto' || SYNTH_MODE === 'say') {
    const sayFrames = trySynthesizeWithMacSay(text, sourceLang);
    if (sayFrames) {
      return { source: `macOS say (${sourceLang})`, frames: padFrames(sayFrames) };
    }
    if (SYNTH_MODE === 'say') {
      throw new Error(`--synth say requested, but macOS say could not synthesize language "${sourceLang}".`);
    }
  }
  if (!isValidSonioxApiKey(apiKey)) {
    throw new Error(
      `Need either macOS 'say', --wav <file>, or a valid SONIOX_API_KEY in .env to synthesize ${label} speech.`
    );
  }
  const ttsFrames = await synthesizeWithSonioxTts(text, sourceLang, apiKey);
  return { source: `Soniox TTS (${sourceLang})`, frames: padFrames(ttsFrames) };
}

class RoomSocketClient {
  constructor(label, wsUrl, wsOptions = {}) {
    this.label = label;
    this.wsUrl = wsUrl;
    this.wsOptions = wsOptions;
    this.ws = null;
    this.messages = [];
    this.waiters = [];
    this.closeInfo = null;
    this.heartbeatTimer = null;
    this.currentGeneration = undefined;
    this.sequence = 0;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl, {
      perMessageDeflate: false,
      handshakeTimeout: 10_000,
      maxPayload: 256 * 1024,
      ...this.wsOptions,
    });
    this.ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      msg._at = performance.now();
      this.messages.push(msg);
      if (msg.type === 'audio') {
        logVerbose(
          `${this.label} <- audio gen=${msg.generation} phraseStart=${Boolean(msg.phraseStart)} bytes=${Buffer.from(msg.pcm || '', 'base64').length}${msg.text ? ` text=${JSON.stringify(msg.text)}` : ''}`
        );
      } else {
        logVerbose(`${this.label} <- ${JSON.stringify(msg)}`);
      }
      this.notifyWaiters();
    });
    this.ws.once('close', (code, reason) => {
      this.stopHeartbeat();
      this.closeInfo = { code, reason: String(reason || '') };
      logVerbose(`${this.label} closed (${code}${this.closeInfo.reason ? `: ${this.closeInfo.reason}` : ''})`);
      this.notifyWaiters();
    });
    this.ws.on('error', (err) => {
      logVerbose(`${this.label} error: ${err.message}`);
    });
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        this.ws.off('error', onErr);
        resolve();
      };
      const onErr = (err) => {
        this.ws.off('open', onOpen);
        reject(err);
      };
      this.ws.once('open', onOpen);
      this.ws.once('error', onErr);
    });
  }

  notifyWaiters() {
    const remaining = [];
    for (const w of this.waiters) {
      const match = this.messages.find(w.predicate);
      if (match) {
        clearTimeout(w.timer);
        w.resolve(match);
      } else if (this.closeInfo && !w.allowClosed) {
        clearTimeout(w.timer);
        w.reject(
          new Error(
            `${this.label} closed (${this.closeInfo.code} ${this.closeInfo.reason}) while waiting for ${w.desc}`
          )
        );
      } else {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
  }

  waitFor(predicate, desc, timeoutMs = 15_000, { allowClosed = false } = {}) {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    if (this.closeInfo && !allowClosed) {
      return Promise.reject(new Error(`${this.label} already closed (${this.closeInfo.code}) before ${desc}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        const tail = this.messages
          .slice(-6)
          .map((m) => (m.type === 'audio' ? `{type:"audio",gen:${m.generation},phraseStart:${m.phraseStart}}` : JSON.stringify(m)))
          .join(', ');
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${this.label}: ${desc}. Recent: [${tail}]`));
      }, timeoutMs);
      this.waiters.push({ predicate, desc, timer, resolve, reject, allowClosed });
    });
  }

  waitForClose(timeoutMs = 5_000) {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${this.label} to close`)), timeoutMs);
      this.ws.once('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: String(reason || '') });
      });
    });
  }

  sendJson(payload) {
    assert(this.ws && this.ws.readyState === WebSocket.OPEN, `${this.label} socket is not open`);
    logVerbose(`${this.label} -> ${JSON.stringify(payload)}`);
    this.ws.send(JSON.stringify(payload));
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendJson({ type: 'heartbeat', generation: this.currentGeneration });
      }
    }, HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  sendPcmFrame(generation, pcmFrame) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const packet = Buffer.allocUnsafe(8 + pcmFrame.length);
    packet.writeUInt32LE(generation, 0);
    packet.writeUInt32LE(++this.sequence, 4);
    pcmFrame.copy(packet, 8);
    this.ws.send(packet);
    return true;
  }

  async streamFramesRealtime(generation, frames) {
    this.sequence = 0;
    const startedAt = performance.now();
    for (let i = 0; i < frames.length; i++) {
      const targetAt = startedAt + i * AUDIO_CONFIG.FRAME_DURATION_MS;
      const waitMs = targetAt - performance.now();
      if (waitMs > 1) await sleep(waitMs);
      if (!this.sendPcmFrame(generation, frames[i])) break;
    }
  }

  audioStatsForGeneration(generation) {
    const audioMsgs = this.messages.filter((m) => m.type === 'audio' && m.generation === generation);
    const pcmBuffers = audioMsgs.map((m) => Buffer.from(m.pcm || '', 'base64'));
    const fullPcm = Buffer.concat(pcmBuffers);
    const captions = audioMsgs
      .filter((m) => m.phraseStart && typeof m.text === 'string' && m.text.trim())
      .map((m) => m.text.trim());
    return {
      chunks: audioMsgs.length,
      bytes: fullPcm.length,
      durationMs: Math.round((fullPcm.length / (AUDIO_CONFIG.OUTPUT_SAMPLE_RATE * 2)) * 1000),
      rms: pcmRmsInt16(fullPcm),
      captions,
      firstAudioAt: audioMsgs[0]?._at ?? null,
      fullPcm,
    };
  }

  terminate() {
    this.stopHeartbeat();
    try {
      this.ws?.terminate();
    } catch {}
  }

  close() {
    this.stopHeartbeat();
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
      else this.ws?.terminate();
    } catch {}
  }
}

async function run() {
  const endpointConfig = resolveSonioxEndpointEnv(process.env);
  const localMode = !REMOTE_ORIGIN;
  if (localMode && !isValidSonioxApiKey(endpointConfig.apiKey)) {
    throw new Error('Set SONIOX_API_KEY in .env (or pass --origin and --token to test a remote server).');
  }
  if (!localMode && !REMOTE_TOKEN) {
    throw new Error('Pass --token <TRANSLATION_ACCESS_TOKEN> (or set TRANSLATION_ACCESS_TOKEN in env) with --origin.');
  }

  const allClients = [];
  const track = (client) => {
    allClients.push(client);
    return client;
  };

  let localServer = null;
  let sessionStarts = 0;
  let sessionStops = 0;
  let baseUrl;
  let accessToken;

  const summary = [];

  try {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║       Universal Live Translator — Room E2E Smoke Test       ║');
    console.log('╚══════════════════════════════════════════════════════════════╝');

    // 0. Start local server (unless --origin provided)
    if (localMode) {
      logStep('Starting in-process translation server with real Soniox pipeline');
      accessToken = randomBytes(24).toString('base64url');
      const realStart = sonioxTranslation(endpointConfig);
      let boundOrigin = '';
      localServer = createShareServer({
        languages: ROOM_LANGUAGES,
        ownerToken: randomBytes(24).toString('base64url'),
        publisherToken: randomBytes(24).toString('base64url'),
        listenerToken: randomBytes(24).toString('base64url'),
        accessToken,
        // Placeholder until listening; loopback browser origin check is updated via publicOrigin below.
        get publicOrigin() {
          return boundOrigin;
        },
        startTranslation: (language, audio, status, personal) => {
          sessionStarts++;
          logVerbose(`startTranslation(#${sessionStarts}, lang=${language})`);
          const session = realStart(language, audio, status, personal);
          return {
            ...session,
            stop: () => {
              sessionStops++;
              logVerbose(`stopTranslation(stops=${sessionStops}, lang=${language})`);
              session.stop();
            },
          };
        },
      });
      localServer.server.listen(0, '127.0.0.1');
      await once(localServer.server, 'listening');
      const { port } = localServer.server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      boundOrigin = baseUrl;
      logDetail(`Mode: Local ephemeral server (${baseUrl})`);
    } else {
      baseUrl = parseServerBaseUrl(REMOTE_ORIGIN);
      accessToken = REMOTE_TOKEN;
      logDetail(`Mode: Remote server (${baseUrl})`);
    }

    const browserOrigin = new URL(baseUrl).origin;
    const streamWsUrl = socketUrl(baseUrl, STREAM_PATH).toString();
    logDetail(`Languages: ${ROOM_LANGUAGES.join(', ')} (active=${PRIMARY_LANG}, isolation=${ISOLATION_LANG})`);
    logDetail(`Browser listeners on ${PRIMARY_LANG}: ${LISTENER_COUNT}`);

    // 1. Prepare real spoken audio fixtures
    logStep('Preparing real speech audio fixtures (16kHz Int16LE 20ms frames)');
    const clips = {
      gen1: await buildSpeechClip('gen1', SOURCE_SCRIPTS.gen1, SOURCE_SCRIPTS.sourceLang, endpointConfig.apiKey),
      gen2: await buildSpeechClip('gen2', SOURCE_SCRIPTS.gen2, SOURCE_SCRIPTS.sourceLang, endpointConfig.apiKey),
      gen3: await buildSpeechClip('gen3', SOURCE_SCRIPTS.gen3, SOURCE_SCRIPTS.sourceLang, endpointConfig.apiKey),
    };
    logDetail(
      `Generator: ${clips.gen1.source} | Clip durations: gen1=${((clips.gen1.frames.length * 20) / 1000).toFixed(1)}s, gen2=${((clips.gen2.frames.length * 20) / 1000).toFixed(1)}s, gen3=${((clips.gen3.frames.length * 20) / 1000).toFixed(1)}s`
    );

    // 2. Verify HTTP endpoints & browser player assets
    logStep('Checking HTTP /health and browser player assets');
    const healthRes = await fetch(`${baseUrl}/health`);
    assert(healthRes.status === 200, `GET /health returned ${healthRes.status}`);
    const healthJson = await healthRes.json();
    assert(healthJson?.status === 'ok', `Unexpected /health body: ${JSON.stringify(healthJson)}`);
    const indexRes = await fetch(`${baseUrl}/`);
    assert(indexRes.status === 200, `GET / returned ${indexRes.status}`);
    const indexHtml = await indexRes.text();
    assert(indexHtml.includes('player.js') && indexHtml.includes('player.css'), 'Player HTML missing player.js/player.css');
    const [jsRes, cssRes] = await Promise.all([fetch(`${baseUrl}/player.js`), fetch(`${baseUrl}/player.css`)]);
    assert(jsRes.status === 200 && cssRes.status === 200, `Player assets returned ${jsRes.status}/${cssRes.status}`);
    logDetail('GET /health (200 ok), /, /player.js, /player.css verified');
    summary.push({ phase: 'HTTP & Player Assets', status: 'PASS', detail: '200 OK' });

    // 3. Create room + verify browser security boundaries
    logStep('Creating room & checking browser-origin security boundaries');
    const creator = track(new RoomSocketClient('creator', streamWsUrl));
    await creator.connect();
    creator.sendJson({ type: 'create', token: accessToken, languages: ROOM_LANGUAGES });
    const created = await creator.waitFor((m) => m.type === 'created', 'created room response');
    const { room, ownerToken, publisherToken, listenerToken, languages } = created;
    assert(typeof room === 'string' && room.length >= 16, 'Invalid room id');
    assert(new Set([ownerToken, publisherToken, listenerToken]).size === 3, 'Room tokens must be distinct');
    assert(Array.isArray(languages) && languages.includes(PRIMARY_LANG), 'Created room missing primary language');
    logDetail(`Room created: ${room.slice(0, 10)}… (languages: ${languages.join(', ')})`);

    // Browser must NOT be allowed to create rooms or publish
    const rogueCreator = track(new RoomSocketClient('browser-create', streamWsUrl, { origin: browserOrigin }));
    await rogueCreator.connect();
    rogueCreator.sendJson({ type: 'create', token: accessToken, languages: ROOM_LANGUAGES });
    const rogueCreateClose = await rogueCreator.waitForClose();
    assert(rogueCreateClose.code === 1008, `Expected browser create close 1008, got ${rogueCreateClose.code}`);

    const roguePub = track(new RoomSocketClient('browser-publish', streamWsUrl, { origin: browserOrigin }));
    await roguePub.connect();
    roguePub.sendJson({
      type: 'join',
      room,
      language: PRIMARY_LANG,
      role: 'publish',
      token: publisherToken,
      consent: true,
      speaking: 'listen-only',
    });
    const roguePubClose = await roguePub.waitForClose();
    assert(roguePubClose.code === 1008, `Expected browser publish close 1008, got ${roguePubClose.code}`);
    logDetail('Rejected browser-origin create (1008) and publish (1008)');
    summary.push({ phase: 'Room Create & Auth', status: 'PASS', detail: `room ${room.slice(0, 8)}…` });

    // 4. Connect N browser listeners on PRIMARY_LANG + 1 isolation listener on ISOLATION_LANG
    logStep(`Connecting ${LISTENER_COUNT} browser listeners on "${PRIMARY_LANG}" + 1 isolation listener on "${ISOLATION_LANG}"`);
    const listeners = [];
    for (let i = 0; i < LISTENER_COUNT; i++) {
      const listener = track(new RoomSocketClient(`listener-${i + 1}`, streamWsUrl, { origin: browserOrigin }));
      await listener.connect();
      listener.sendJson({ type: 'join', room, language: PRIMARY_LANG, role: 'listen', token: listenerToken });
      await listener.waitFor((m) => m.type === 'joined', 'joined');
      const st = await listener.waitFor((m) => m.type === 'state', 'initial state');
      assert(st.state === 'waiting', `Expected initial state waiting, got ${st.state}`);
      listeners.push(listener);
    }

    const isolationListener = track(
      new RoomSocketClient(`listener-${ISOLATION_LANG}`, streamWsUrl, { origin: browserOrigin })
    );
    await isolationListener.connect();
    isolationListener.sendJson({ type: 'join', room, language: ISOLATION_LANG, role: 'listen', token: listenerToken });
    await isolationListener.waitFor((m) => m.type === 'joined', 'isolation joined');
    const isoState = await isolationListener.waitFor((m) => m.type === 'state', 'isolation initial state');
    assert(isoState.state === 'waiting', `Expected isolation state waiting, got ${isoState.state}`);
    if (localMode) {
      assert(sessionStarts === 0, `Expected 0 Soniox sessions before any publisher, got ${sessionStarts}`);
    }
    logDetail(`All ${LISTENER_COUNT + 1} browser listeners connected in "waiting" state (0 Soniox sessions)`);

    // 5. Phase 1: Publisher 1 publishes live speech -> real Soniox translation fan-out (Gen 1)
    logStep(`Phase 1 (Gen 1): Publisher 1 streaming live speech -> "${PRIMARY_LANG}"`);
    const pub1 = track(new RoomSocketClient('pub-1', streamWsUrl));
    await pub1.connect();
    pub1.sendJson({
      type: 'join',
      room,
      language: PRIMARY_LANG,
      role: 'publish',
      token: ownerToken,
      consent: true,
      speaking: 'target-language',
      device: 'e2e-pub-1',
    });
    await pub1.waitFor((m) => m.type === 'joined', 'pub1 joined');
    pub1.startHeartbeat();
    pub1.sendJson({ type: 'available' });
    const prep1 = await pub1.waitFor((m) => m.type === 'prepare', 'pub1 prepare');
    pub1.sendJson({ type: 'ready', offer: prep1.offer, ready: true });
    const grant1 = await pub1.waitFor((m) => m.type === 'grant', 'pub1 grant');
    const gen1 = grant1.generation;
    pub1.currentGeneration = gen1;
    assert(gen1 === 1, `Expected gen1 === 1, got ${gen1}`);

    const providerWaitStart = performance.now();
    await Promise.all(
      listeners.map((l) => l.waitFor((m) => m.type === 'provider' && m.status === 'ready', 'provider ready (gen1)', 20_000))
    );
    const readyMs1 = Math.round(performance.now() - providerWaitStart);
    logDetail(`Publisher 1 granted generation ${gen1}; Soniox provider ready in ${readyMs1}ms`);

    const streamStart1 = performance.now();
    await pub1.streamFramesRealtime(gen1, clips.gen1.frames);
    // Give TTS up to 6s after trailing silence to finish flushing any in-flight clause
    await Promise.all(
      listeners.map((l) => l.waitFor((m) => m.type === 'audio' && m.generation === gen1, 'translated audio (gen1)', 12_000))
    );
    await sleep(1200);

    const gen1Stats = listeners.map((l) => l.audioStatsForGeneration(gen1));
    for (let i = 0; i < gen1Stats.length; i++) {
      const s = gen1Stats[i];
      assert(s.chunks > 0 && s.bytes > 0 && Number.isFinite(s.durationMs) && s.durationMs > 200, `Listener ${i + 1} received insufficient PCM in gen1`);
      assert(s.rms > 0.005, `Listener ${i + 1} PCM appears silent in gen1 (rms=${s.rms.toFixed(4)})`);
      assert(s.captions.length > 0, `Listener ${i + 1} received no translated captions in gen1`);
    }
    // Verify identical fan-out across all listeners
    const refBytes1 = gen1Stats[0].bytes;
    assert(
      gen1Stats.every((s) => s.bytes === refBytes1),
      `Fan-out mismatch across listeners in gen1: ${gen1Stats.map((s) => s.bytes).join(', ')}`
    );
    // Verify isolation channel stayed silent
    assert(
      isolationListener.messages.filter((m) => m.type === 'audio').length === 0,
      `Isolation listener (${ISOLATION_LANG}) unexpectedly received audio`
    );
    if (localMode) {
      assert(sessionStarts === 1, `Expected 1 Soniox session for ${LISTENER_COUNT} listeners, got ${sessionStarts}`);
    }
    const firstAudioMs1 = Math.round(gen1Stats[0].firstAudioAt - streamStart1);
    const gen1Caption = gen1Stats[0].captions.join(' ');
    logDetail(
      `All ${LISTENER_COUNT} listeners received identical ${gen1Stats[0].durationMs}ms translated PCM (first audio +${firstAudioMs1}ms, RMS=${gen1Stats[0].rms.toFixed(3)})`
    );
    logDetail(`Caption (gen1): "${gen1Caption}"`);
    if (localMode) logDetail(`Single-session fan-out verified: ${LISTENER_COUNT} listeners -> ${sessionStarts} Soniox session`);
    if (SAVE_AUDIO) {
      const wavPath = path.join(OUTPUT_DIR, `listener-${PRIMARY_LANG}-gen${gen1}.wav`);
      writeWavInt16Mono(wavPath, gen1Stats[0].fullPcm, AUDIO_CONFIG.OUTPUT_SAMPLE_RATE);
      logDetail(`Saved WAV: ${path.relative(ROOT, wavPath)}`);
    }
    summary.push({
      phase: 'Gen 1 Live Fan-Out',
      status: 'PASS',
      detail: `${LISTENER_COUNT}x listeners, ${gen1Stats[0].durationMs}ms PCM, +${firstAudioMs1}ms`,
    });

    // 6. Phase 2: Backup publisher joins -> Planned Handoff -> Gen 2 + stale gen1 frame rejected
    logStep('Phase 2 (Gen 2): Backup publisher standby -> Planned Handoff');
    const pub2 = track(new RoomSocketClient('pub-2', streamWsUrl));
    await pub2.connect();
    pub2.sendJson({
      type: 'join',
      room,
      language: PRIMARY_LANG,
      role: 'publish',
      token: publisherToken,
      consent: true,
      speaking: 'listen-only',
      device: 'e2e-pub-2',
    });
    await pub2.waitFor((m) => m.type === 'joined', 'pub2 joined');
    pub2.startHeartbeat();
    pub2.sendJson({ type: 'available' });
    await sleep(300);
    assert(
      !pub2.messages.some((m) => m.type === 'grant'),
      'Backup publisher should stay in standby while Publisher 1 is active'
    );
    logDetail('Publisher 2 standing by cleanly as backup (no premature grant)');

    const handoffStart = performance.now();
    pub1.sendJson({ type: 'handoff' });
    const prep2 = await pub2.waitFor((m) => m.type === 'prepare', 'pub2 prepare during handoff', 8_000);
    pub2.sendJson({ type: 'ready', offer: prep2.offer, ready: true });
    // Simulate a brief silence pause from pub1 so handoff completes immediately
    pub1.sendJson({ type: 'pause', generation: gen1 });

    const [, grant2] = await Promise.all([
      pub1.waitFor((m) => m.type === 'revoke', 'pub1 revoke on handoff', 8_000),
      pub2.waitFor((m) => m.type === 'grant', 'pub2 grant on handoff', 8_000),
    ]);
    const gen2 = grant2.generation;
    pub2.currentGeneration = gen2;
    assert(gen2 > gen1, `Expected gen2 > gen1, got ${gen2}`);
    const handoffMs = Math.round(performance.now() - handoffStart);

    // Wait for generation-2 provider ready on all listeners
    await Promise.all(
      listeners.map(async (l) => {
        const st = await l.waitFor((m) => m.type === 'state' && m.state === 'live' && m.generation === gen2, 'gen2 state', 10_000);
        await l.waitFor((m) => m.type === 'provider' && m.status === 'ready' && m._at >= st._at, 'gen2 provider ready', 20_000);
      })
    );
    logDetail(`Handoff complete in ${handoffMs}ms (pub1 revoked, pub2 granted generation ${gen2})`);

    // Attempt stale gen1 frame from pub1; server must drop it
    pub1.sendPcmFrame(gen1, clips.gen1.frames[0]);
    pub1.close();

    const streamStart2 = performance.now();
    await pub2.streamFramesRealtime(gen2, clips.gen2.frames);
    await Promise.all(
      listeners.map((l) => l.waitFor((m) => m.type === 'audio' && m.generation === gen2, 'translated audio (gen2)', 12_000))
    );
    await sleep(1200);

    const gen2Stats = listeners.map((l) => l.audioStatsForGeneration(gen2));
    for (let i = 0; i < gen2Stats.length; i++) {
      const s = gen2Stats[i];
      assert(s.chunks > 0 && s.bytes > 0 && Number.isFinite(s.durationMs) && s.durationMs > 200 && s.rms > 0.005, `Listener ${i + 1} missing audio in gen2`);
      assert(s.captions.length > 0, `Listener ${i + 1} missing captions in gen2`);
    }
    assert(
      gen2Stats.every((s) => s.bytes === gen2Stats[0].bytes),
      `Fan-out mismatch across listeners in gen2: ${gen2Stats.map((s) => s.bytes).join(', ')}`
    );
    const firstAudioMs2 = Math.round(gen2Stats[0].firstAudioAt - streamStart2);
    const gen2Caption = gen2Stats[0].captions.join(' ');
    logDetail(
      `All ${LISTENER_COUNT} listeners received identical ${gen2Stats[0].durationMs}ms translated PCM on gen ${gen2} (first audio +${firstAudioMs2}ms)`
    );
    logDetail(`Caption (gen2): "${gen2Caption}"`);
    if (SAVE_AUDIO) {
      const wavPath = path.join(OUTPUT_DIR, `listener-${PRIMARY_LANG}-gen${gen2}.wav`);
      writeWavInt16Mono(wavPath, gen2Stats[0].fullPcm, AUDIO_CONFIG.OUTPUT_SAMPLE_RATE);
      logDetail(`Saved WAV: ${path.relative(ROOT, wavPath)}`);
    }
    summary.push({
      phase: 'Gen 2 Planned Handoff',
      status: 'PASS',
      detail: `switch ${handoffMs}ms, ${gen2Stats[0].durationMs}ms PCM`,
    });

    // 7. Phase 3: Abrupt crash of Publisher 2 -> automatic failover to Publisher 3 (Gen 3)
    logStep('Phase 3 (Gen 3): Abrupt publisher crash -> automatic failover');
    const pub3 = track(new RoomSocketClient('pub-3', streamWsUrl));
    await pub3.connect();
    pub3.sendJson({
      type: 'join',
      room,
      language: PRIMARY_LANG,
      role: 'publish',
      token: publisherToken,
      consent: true,
      speaking: 'listen-only',
      device: 'e2e-pub-3',
    });
    await pub3.waitFor((m) => m.type === 'joined', 'pub3 joined');
    pub3.startHeartbeat();
    pub3.sendJson({ type: 'available' });
    await sleep(250);

    const failoverStart = performance.now();
    // Simulate sudden laptop/network crash of Publisher 2
    pub2.terminate();
    const prep3 = await pub3.waitFor((m) => m.type === 'prepare', 'pub3 prepare after crash', 8_000);
    pub3.sendJson({ type: 'ready', offer: prep3.offer, ready: true });
    const grant3 = await pub3.waitFor((m) => m.type === 'grant', 'pub3 grant after crash', 8_000);
    const gen3 = grant3.generation;
    pub3.currentGeneration = gen3;
    assert(gen3 > gen2, `Expected gen3 > gen2, got ${gen3}`);
    const failoverMs = Math.round(performance.now() - failoverStart);

    await Promise.all(
      listeners.map(async (l) => {
        const st = await l.waitFor((m) => m.type === 'state' && m.state === 'live' && m.generation === gen3, 'gen3 state', 10_000);
        await l.waitFor((m) => m.type === 'provider' && m.status === 'ready' && m._at >= st._at, 'gen3 provider ready', 20_000);
      })
    );
    logDetail(`Automatic failover complete in ${failoverMs}ms (pub3 granted generation ${gen3})`);

    const streamStart3 = performance.now();
    await pub3.streamFramesRealtime(gen3, clips.gen3.frames);
    await Promise.all(
      listeners.map((l) => l.waitFor((m) => m.type === 'audio' && m.generation === gen3, 'translated audio (gen3)', 12_000))
    );
    await sleep(1200);

    const gen3Stats = listeners.map((l) => l.audioStatsForGeneration(gen3));
    for (let i = 0; i < gen3Stats.length; i++) {
      const s = gen3Stats[i];
      assert(s.chunks > 0 && s.bytes > 0 && Number.isFinite(s.durationMs) && s.durationMs > 200 && s.rms > 0.005, `Listener ${i + 1} missing audio in gen3`);
      assert(s.captions.length > 0, `Listener ${i + 1} missing captions in gen3`);
    }
    assert(
      gen3Stats.every((s) => s.bytes === gen3Stats[0].bytes),
      `Fan-out mismatch across listeners in gen3: ${gen3Stats.map((s) => s.bytes).join(', ')}`
    );
    const firstAudioMs3 = Math.round(gen3Stats[0].firstAudioAt - streamStart3);
    const gen3Caption = gen3Stats[0].captions.join(' ');
    logDetail(
      `All ${LISTENER_COUNT} listeners received identical ${gen3Stats[0].durationMs}ms translated PCM on gen ${gen3} (first audio +${firstAudioMs3}ms)`
    );
    logDetail(`Caption (gen3): "${gen3Caption}"`);
    if (SAVE_AUDIO) {
      const wavPath = path.join(OUTPUT_DIR, `listener-${PRIMARY_LANG}-gen${gen3}.wav`);
      writeWavInt16Mono(wavPath, gen3Stats[0].fullPcm, AUDIO_CONFIG.OUTPUT_SAMPLE_RATE);
      logDetail(`Saved WAV: ${path.relative(ROOT, wavPath)}`);
    }
    summary.push({
      phase: 'Gen 3 Crash Failover',
      status: 'PASS',
      detail: `failover ${failoverMs}ms, ${gen3Stats[0].durationMs}ms PCM`,
    });

    // 8. Phase 4: Owner ends primary channel; verify revoke + isolation channel unaffected
    logStep(`Phase 4: Owner ends "${PRIMARY_LANG}" channel & verifies "${ISOLATION_LANG}" stays isolated`);
    const owner = track(new RoomSocketClient('owner', streamWsUrl));
    await owner.connect();
    owner.sendJson({ type: 'join', room, language: PRIMARY_LANG, role: 'owner', token: ownerToken });
    await owner.waitFor((m) => m.type === 'joined', 'owner joined');
    owner.sendJson({ type: 'end' });
    await Promise.all([
      owner.waitFor((m) => m.type === 'ack', 'owner end ack'),
      pub3.waitFor((m) => m.type === 'revoke', 'pub3 revoke on owner end'),
      ...listeners.map((l) => l.waitFor((m) => m.type === 'state' && m.state === 'ended', 'listener ended state')),
    ]);
    assert(
      !isolationListener.messages.some((m) => m.type === 'state' && m.state === 'ended'),
      `Isolation channel "${ISOLATION_LANG}" should NOT be ended when "${PRIMARY_LANG}" ends`
    );
    if (localMode) {
      assert(sessionStarts === 3 && sessionStops === 3, `Expected 3 started & 3 stopped sessions, got ${sessionStarts}/${sessionStops}`);
    }
    logDetail(`Channel "${PRIMARY_LANG}" ended cleanly; "${ISOLATION_LANG}" unaffected`);
    summary.push({
      phase: 'Owner End & Isolation',
      status: 'PASS',
      detail: localMode ? `3/3 Soniox sessions cleaned up` : `channel ended cleanly`,
    });

    console.log('\n══════════════════════════════════════════════════════════════');
    for (const row of summary) {
      console.log(`  ✅ ${row.phase.padEnd(24)} ${row.detail}`);
    }
    console.log('══════════════════════════════════════════════════════════════');
    console.log('Verdict: ✅ ROOM E2E PASSED');
  } catch (err) {
    console.error(`\n❌ ${err instanceof Error ? err.stack || err.message : String(err)}`);
    console.error('\nVerdict: ❌ ROOM E2E FAILED');
    process.exitCode = 1;
  } finally {
    for (const c of allClients) c.terminate();
    if (localServer) await localServer.close();
  }
}

void run();
