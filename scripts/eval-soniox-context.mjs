#!/usr/bin/env node
/**
 * Synthetic Live A/B Context Benchmark for Soniox `stt-rt-v6`.
 *
 * Synthesizes 2-part audio fixtures (`Part A` -> simulated reconnect/switch -> `Part B`)
 * and streams identical 16kHz Int16LE mono 20ms frames of `Part B` into two real
 * `SonioxSttClient` instances:
 *   - Control   : `contextText: undefined`
 *   - Treatment : `contextText: <finalized original transcript from Part A>`
 *
 * Usage:
 *   node scripts/eval-soniox-context.mjs
 *   node scripts/eval-soniox-context.mjs --mp4
 *   node scripts/eval-soniox-context.mjs --case zh-en-pronoun-subject --repeats 3
 *   node scripts/eval-soniox-context.mjs --regen
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

require('dotenv').config({ path: path.join(ROOT, '.env') });

const WebSocket = require('ws');
const { AUDIO_CONFIG, LANGUAGE_VOICES, SONIOX_CONFIG } = require(path.join(ROOT, 'dist/config/constants.js'));
const { SonioxSttClient, appendRollingContext } = require(path.join(ROOT, 'dist/soniox/sttClient.js'));

const API_KEY = (process.env.SONIOX_API_KEY || '').trim();
if (!API_KEY || API_KEY === 'your_soniox_api_key_here') {
  console.error('Missing SONIOX_API_KEY in .env');
  process.exit(1);
}

const args = process.argv.slice(2);
const flagValue = (name, fallback) => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};
const hasFlag = (name) => args.includes(name);

const FIXTURE_DIR = path.join(ROOT, '.tmp', 'eval-context');
const ONLY_CASE = flagValue('--case', '');
const REPEATS = Math.max(1, Math.min(5, Number(flagValue('--repeats', '1')) || 1));
const RENDER_MP4 = hasFlag('--mp4');
const REGEN = hasFlag('--regen');
const PACING = flagValue('--pacing', '1') === '0' ? false : true;

const CASES = [
  {
    id: 'zh-en-proper-noun',
    title: 'ZH -> EN rare coined proper nouns',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    partA:
      '我们今天评审两个新的内部项目，第一个数据库叫 KestrelDB，第二个支付网关叫 ZephyraPay，由林思远负责整体架构设计。',
    partB: '我觉得 KestrelDB 和 ZephyraPay 的整合下周就可以灰度上线了。',
    checks: [
      { label: 'Kestrel DB', test: (r) => /kestrel[\s.,。]*db/i.test(r.orig) || /kestrel[\s.,。]*db/i.test(r.trans) },
      { label: 'Zephyra Pay', test: (r) => /zephyra[\s.,。]*pay/i.test(r.orig) || /zephyra[\s.,。]*pay/i.test(r.trans) },
    ],
  },
  {
    id: 'zh-en-homophone-domain',
    title: 'ZH -> EN technical homophones (domain framing + translation_terms)',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    partA:
      '这是一场 Kubernetes 集群和后端微服务的故障复盘会议。我们正在排查网关超时、Redis 缓存击穿和幂等性重试的问题。',
    partB: '所以我们要先做限流和熔断，再检查幂等键有没有过期，避免重复扣款。',
    translationTerms: [
      { source: '熔断', target: 'circuit breaking' },
      { source: '限流', target: 'rate limiting' },
    ],
    checks: [
      { label: '幂等 / idempotent', test: (r) => /幂等/.test(r.orig) || /idempoten/i.test(r.trans) },
      { label: 'circuit break in trans', test: (r) => /circuit[\s-]?break/i.test(r.trans) },
      { label: 'rate limit in trans', test: (r) => /rate[\s-]?limit|throttl/i.test(r.trans) },
    ],
  },
  {
    id: 'zh-en-pronoun-subject',
    title: 'ZH -> EN gender-ambiguous pronoun (male voice Wei talking about female colleague)',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    voice: 'Wei',
    partA:
      '关于我们新招的女工程师陈雅婷，她上个月完成了整个支付结算模块的迁移，并且已经带领三个实习生上线了两个功能。',
    partB: '下个季度我打算让她直接负责核心风控系统，我觉得她完全能胜任。',
    checks: [
      { label: 'uses she/her', test: (r) => /\b(she|her)\b/i.test(r.trans) },
      { label: 'no he/him/his', test: (r) => !/\b(he|him|his)\b/i.test(r.trans) },
    ],
  },
  {
    id: 'vi-en-term-consistency',
    title: 'VI -> EN proper noun & Vietnamese name spelling',
    sourceLanguage: 'vi',
    targetLanguage: 'en',
    partA:
      'Buổi họp hôm nay tập trung vào nền tảng phân tích dữ liệu nội bộ tên là QuasarGrid, do chị Nguyễn Thảo Vy phụ trách. Mục tiêu chính là giảm độ trễ xử lý sự kiện.',
    partB: 'Trong tuần này, nhóm sẽ thử nghiệm QuasarGrid với lưu lượng thực tế cùng chị Thảo Vy.',
    checks: [
      { label: 'Quasar Grid', test: (r) => /quasar[\s.,。]*grid/i.test(r.orig) || /quasar[\s.,。]*grid/i.test(r.trans) },
      { label: 'Thảo Vy name', test: (r) => /th[ảa]o\s+vy/i.test(r.orig) || /th[ảa]o\s+vy/i.test(r.trans) },
    ],
  },
  {
    id: 'neg-topic-shift',
    title: 'Negative control: abrupt topic shift (bleed check)',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    partA:
      '今天我们来做一道红烧牛肉面，先准备牛腩、八角、香叶、生抽和冰糖，小火慢炖两个小时会非常入味。',
    partB: '数据库迁移已经顺利完成，没有发生停机，所有只读副本目前运行正常。',
    checks: [
      { label: 'database migration', test: (r) => /database/i.test(r.trans) && /migrat/i.test(r.trans) },
      { label: 'no recipe bleed', test: (r) => !/(noodle|beef|soup|brais|soy|star anise|牛肉|八角|香叶|冰糖|红烧)/i.test(`${r.orig} ${r.trans}`) },
    ],
  },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeWavInt16Mono(filePath, pcm, sampleRate) {
  const header = Buffer.alloc(44);
  const dataSize = pcm.length;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, pcm]));
}

function readWavPcm(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error(`Invalid WAV file: ${filePath}`);
  }
  return buf.subarray(44);
}

function resample24kTo16k(pcm24k) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-loglevel', 'error',
      '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0',
      '-f', 's16le', '-ar', String(AUDIO_CONFIG.INPUT_SAMPLE_RATE), '-ac', '1', 'pipe:1',
    ],
    { input: pcm24k, maxBuffer: 64 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg resample failed: ${res.stderr.toString('utf8')}`);
  }
  return res.stdout;
}

function renderMp4Fixture(wavPath, mp4Path, title, subtitle) {
  const esc = (s) => s.replace(/[:'\\]/g, (ch) => `\\${ch}`);
  const vf = [
    `drawbox=x=40:y=40:w=1200:h=640:color=0x111827@0.95:t=fill`,
    `drawtext=text='${esc(title)}':fontcolor=0x5eead4:fontsize=34:x=80:y=180`,
    `drawtext=text='${esc(subtitle)}':fontcolor=0xe2e8f0:fontsize=24:x=80:y=260`,
  ].join(',');
  const res = spawnSync(
    'ffmpeg',
    [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x0b1120:s=1280x720:r=25',
      '-i', wavPath,
      '-vf', vf,
      '-shortest',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      mp4Path,
    ],
    { stdio: 'pipe' }
  );
  if (res.status !== 0) {
    // Fallback without drawtext if libfreetype isn't built in
    const fallback = spawnSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=0x0b1120:s=1280x720:r=25',
        '-i', wavPath,
        '-shortest',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k',
        mp4Path,
      ],
      { stdio: 'pipe' }
    );
    if (fallback.status !== 0) {
      throw new Error(`ffmpeg mp4 render failed: ${fallback.stderr.toString('utf8')}`);
    }
  }
}

async function synthesizeSonioxPcm16k(text, language, streamId, voiceOverride) {
  const voice = voiceOverride || LANGUAGE_VOICES[language] || LANGUAGE_VOICES.en;
  const pcm24k = await new Promise((resolve, reject) => {
    const ws = new WebSocket(SONIOX_CONFIG.TTS_WS_URL, {
      perMessageDeflate: false,
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    const chunks = [];
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        ws.close();
        reject(new Error(`TTS synthesis timed out for ${streamId}`));
      }
    }, 25000);

    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve(Buffer.concat(chunks));
    };

    ws.on('open', () => {
      ws.send(JSON.stringify({
        model: SONIOX_CONFIG.TTS_MODEL,
        stream_id: streamId,
        language,
        voice,
        audio_format: 'pcm_s16le',
        sample_rate: 24000,
        speed: 1.0,
        reduce_silence: true,
      }));
      ws.send(JSON.stringify({
        stream_id: streamId,
        text,
        text_end: true,
      }));
    });

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg.error_code || msg.error_message) {
        finish(new Error(`Soniox TTS error (${msg.error_code}): ${msg.error_message}`));
        return;
      }
      if (typeof msg.audio === 'string' && msg.audio.length > 0) {
        chunks.push(Buffer.from(msg.audio, 'base64'));
      }
      if (msg.audio_end || msg.terminated) {
        finish();
      }
    });

    ws.on('error', (err) => finish(err));
    ws.on('close', () => {
      if (!done) {
        if (chunks.length > 0) finish();
        else finish(new Error(`Soniox TTS closed before audio for ${streamId}`));
      }
    });
  });

  if (pcm24k.length === 0) {
    throw new Error(`Empty TTS audio returned for ${streamId}`);
  }
  return resample24kTo16k(pcm24k);
}

async function ensureFixture(testCase) {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const voice = testCase.voice || LANGUAGE_VOICES[testCase.sourceLanguage] || LANGUAGE_VOICES.en;
  const suffix = testCase.voice ? `.${testCase.voice}` : '';
  const wavA = path.join(FIXTURE_DIR, `${testCase.id}${suffix}.partA.wav`);
  const wavB = path.join(FIXTURE_DIR, `${testCase.id}${suffix}.partB.wav`);

  let pcmA;
  let pcmB;
  if (!REGEN && fs.existsSync(wavA) && fs.existsSync(wavB)) {
    pcmA = readWavPcm(wavA);
    pcmB = readWavPcm(wavB);
  } else {
    pcmA = await synthesizeSonioxPcm16k(testCase.partA, testCase.sourceLanguage, `${testCase.id}-a`, voice);
    pcmB = await synthesizeSonioxPcm16k(testCase.partB, testCase.sourceLanguage, `${testCase.id}-b`, voice);
    writeWavInt16Mono(wavA, pcmA, AUDIO_CONFIG.INPUT_SAMPLE_RATE);
    writeWavInt16Mono(wavB, pcmB, AUDIO_CONFIG.INPUT_SAMPLE_RATE);
  }

  if (RENDER_MP4) {
    const silenceGap = Buffer.alloc(AUDIO_CONFIG.INPUT_SAMPLE_RATE * 2 * 1); // 1s reconnect marker
    const fullWav = path.join(FIXTURE_DIR, `${testCase.id}${suffix}.full.wav`);
    const fullMp4 = path.join(FIXTURE_DIR, `${testCase.id}${suffix}.mp4`);
    writeWavInt16Mono(fullWav, Buffer.concat([pcmA, silenceGap, pcmB]), AUDIO_CONFIG.INPUT_SAMPLE_RATE);
    renderMp4Fixture(fullWav, fullMp4, testCase.id, testCase.title);
  }

  return { pcmA, pcmB };
}

async function runSttOnce({ targetLanguage, pcm, contextText, translationTerms }) {
  const client = new SonioxSttClient({
    apiKey: API_KEY,
    targetLanguage,
    enableSpeakerDiarization: false,
    contextText,
    translationTerms,
  });

  let orig = '';
  let trans = '';
  let firstAudioSentMs = 0;
  let firstFinalTransMs = null;
  let errorMsg = null;

  let resolveFinished;
  const finishedPromise = new Promise((resolve) => {
    resolveFinished = resolve;
  });

  client.on('inputTranscript', (evt) => {
    if (evt.finalText) {
      orig = appendRollingContext(orig, evt.finalText, SONIOX_CONFIG.CONTEXT_MAX_CHARS);
    }
  });
  client.on('outputTranscript', (evt) => {
    if (evt.finalText) {
      if (firstFinalTransMs === null && firstAudioSentMs > 0) {
        firstFinalTransMs = Math.round(performance.now() - firstAudioSentMs);
      }
      trans += evt.finalText;
    }
  });
  client.on('error', (err) => {
    errorMsg = err.message || String(err);
    resolveFinished();
  });
  client.on('finished', () => resolveFinished());
  client.on('close', () => resolveFinished());

  const { handshakeMs } = await client.connect();
  const frameBytes = AUDIO_CONFIG.FRAME_BYTES; // 640 bytes = 20ms @ 16kHz
  // Pad 600ms silence after speech so endpoint detection cleanly finalizes the last word
  const padded = Buffer.concat([pcm, Buffer.alloc(frameBytes * 30)]);

  firstAudioSentMs = performance.now();
  for (let offset = 0; offset < padded.length; offset += frameBytes) {
    const chunk = padded.subarray(offset, Math.min(offset + frameBytes, padded.length));
    client.sendAudioFrame(chunk);
    if (PACING) await sleep(AUDIO_CONFIG.FRAME_DURATION_MS);
  }

  // Send empty binary frame to flush cleanly per Soniox protocol without waiting for idle close
  if (client.ws && client.ws.readyState === 1) {
    client.ws.send(Buffer.alloc(0));
  }

  await Promise.race([finishedPromise, sleep(12000)]);
  client.close();

  return {
    orig: orig.trim(),
    trans: trans.trim(),
    handshakeMs,
    firstFinalTransMs,
    errorMsg,
  };
}

function evaluateChecks(testCase, result) {
  const details = testCase.checks.map((c) => ({
    label: c.label,
    pass: !result.errorMsg && Boolean(c.test(result)),
  }));
  return {
    passed: details.filter((d) => d.pass).length,
    total: details.length,
    details,
  };
}

function fmtChecks(ev) {
  return ev.details.map((d) => `${d.pass ? 'PASS' : 'FAIL'} ${d.label}`).join(' | ');
}

async function main() {
  const onlyIds = ONLY_CASE ? ONLY_CASE.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const selected = onlyIds ? CASES.filter((c) => onlyIds.includes(c.id)) : CASES;
  if (selected.length === 0) {
    console.error(`Unknown case "${ONLY_CASE}". Valid: ${CASES.map((c) => c.id).join(', ')}`);
    process.exit(1);
  }

  console.log(`Synthetic Soniox stt-rt-v6 A/B Context Benchmark (${selected.length} cases x ${REPEATS} run(s), pacing=${PACING ? '1x' : 'fast'})`);
  console.log(`Fixtures: ${path.relative(ROOT, FIXTURE_DIR)}${RENDER_MP4 ? ' (+ .mp4)' : ''}\n`);

  let ctrlPassed = 0;
  let treatPassed = 0;
  let termsPassed = 0;
  let termsTotal = 0;
  let totalChecks = 0;
  let errors = 0;
  const ctrlLatencies = [];
  const treatLatencies = [];
  const termsLatencies = [];
  const termsCtrlLatencies = [];
  const termsTreatLatencies = [];

  for (const tc of selected) {
    console.log(`=== ${tc.id}: ${tc.title} ===`);
    const { pcmA, pcmB } = await ensureFixture(tc);
    const durA = (pcmA.length / (AUDIO_CONFIG.INPUT_SAMPLE_RATE * 2)).toFixed(1);
    const durB = (pcmB.length / (AUDIO_CONFIG.INPUT_SAMPLE_RATE * 2)).toFixed(1);

    // Stream Part A once through SonioxSttClient so context.text matches real production output
    const partARes = await runSttOnce({ targetLanguage: tc.targetLanguage, pcm: pcmA });
    if (partARes.errorMsg) {
      errors++;
      console.log(`  Part A ERROR: ${partARes.errorMsg}\n`);
      continue;
    }
    const contextText = partARes.orig;
    console.log(`  Part A (${durA}s) -> context.text (${contextText.length} chars): "${contextText}"`);

    const runIndices = Array.from({ length: REPEATS }, (_, i) => i + 1);
    const batchResults = await Promise.all(
      runIndices.map(async (r) => {
        const hasTerms = Array.isArray(tc.translationTerms) && tc.translationTerms.length > 0;
        const [ctrl, treat, withTerms] = await Promise.all([
          runSttOnce({ targetLanguage: tc.targetLanguage, pcm: pcmB }),
          runSttOnce({ targetLanguage: tc.targetLanguage, pcm: pcmB, contextText }),
          hasTerms
            ? runSttOnce({
                targetLanguage: tc.targetLanguage,
                pcm: pcmB,
                contextText,
                translationTerms: tc.translationTerms,
              })
            : Promise.resolve(null),
        ]);
        return { r, ctrl, treat, withTerms };
      })
    );

    for (const { r, ctrl, treat, withTerms } of batchResults) {
      if (ctrl.errorMsg || treat.errorMsg || withTerms?.errorMsg) errors++;
      if (typeof ctrl.firstFinalTransMs === 'number') ctrlLatencies.push(ctrl.firstFinalTransMs);
      if (typeof treat.firstFinalTransMs === 'number') treatLatencies.push(treat.firstFinalTransMs);
      if (withTerms) {
        if (typeof ctrl.firstFinalTransMs === 'number') termsCtrlLatencies.push(ctrl.firstFinalTransMs);
        if (typeof treat.firstFinalTransMs === 'number') termsTreatLatencies.push(treat.firstFinalTransMs);
        if (typeof withTerms.firstFinalTransMs === 'number') termsLatencies.push(withTerms.firstFinalTransMs);
      }

      const ctrlEv = evaluateChecks(tc, ctrl);
      const treatEv = evaluateChecks(tc, treat);
      ctrlPassed += ctrlEv.passed;
      treatPassed += treatEv.passed;
      totalChecks += ctrlEv.total;

      const prefix = REPEATS > 1 ? `  [run ${r}]` : `  Part B (${durB}s)`;
      console.log(`${prefix} CONTROL (no context) | ttft=${ctrl.firstFinalTransMs ?? 'n/a'}ms | ${ctrlEv.passed}/${ctrlEv.total} | ${fmtChecks(ctrlEv)}`);
      if (ctrl.errorMsg) console.log(`    ERROR: ${ctrl.errorMsg}`);
      console.log(`    orig : "${ctrl.orig}"`);
      console.log(`    trans: "${ctrl.trans}"`);

      console.log(`${prefix} TREAT   (context)    | ttft=${treat.firstFinalTransMs ?? 'n/a'}ms | ${treatEv.passed}/${treatEv.total} | ${fmtChecks(treatEv)}`);
      if (treat.errorMsg) console.log(`    ERROR: ${treat.errorMsg}`);
      console.log(`    orig : "${treat.orig}"`);
      console.log(`    trans: "${treat.trans}"`);

      if (withTerms) {
        const termsEv = evaluateChecks(tc, withTerms);
        termsPassed += termsEv.passed;
        termsTotal += termsEv.total;
        console.log(`${prefix} TERMS   (ctx+terms)  | ttft=${withTerms.firstFinalTransMs ?? 'n/a'}ms | ${termsEv.passed}/${termsEv.total} | ${fmtChecks(termsEv)}`);
        if (withTerms.errorMsg) console.log(`    ERROR: ${withTerms.errorMsg}`);
        console.log(`    orig : "${withTerms.orig}"`);
        console.log(`    trans: "${withTerms.trans}"`);
      }
    }
    console.log('');
  }

  const avg = (arr) => (arr.length ? `${Math.round(arr.reduce((a, b) => a + b, 0) / arr.length)}ms` : 'n/a');
  console.log('--- Summary ---');
  console.log(`Control (no context) : ${ctrlPassed}/${totalChecks} checks | avg first-final=${avg(ctrlLatencies)}`);
  console.log(`Treatment (context)  : ${treatPassed}/${totalChecks} checks | avg first-final=${avg(treatLatencies)}`);
  if (termsTotal > 0) {
    console.log(
      `Terms (ctx+terms)    : ${termsPassed}/${termsTotal} checks | matched avg first-final: ctrl=${avg(termsCtrlLatencies)} ctx=${avg(termsTreatLatencies)} ctx+terms=${avg(termsLatencies)}`
    );
  }
  console.log(`Delta (ctx - ctrl)   : ${treatPassed - ctrlPassed >= 0 ? '+' : ''}${treatPassed - ctrlPassed} checks | errors=${errors}`);
  if (errors > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
