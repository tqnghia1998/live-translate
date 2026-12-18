import os from 'node:os';
import readline from 'node:readline';
import {
  getDefaultLocalModelsDir,
  MatchaModelFiles,
  resolveMatchaModelFiles,
} from './localModelManager';
import type { SonioxLanguageCode } from './types';

interface SherpaOfflineTtsLike {
  readonly sampleRate: number;
  generateAsync(req: {
    text: string;
    sid: number;
    speed: number;
  }): Promise<{ samples: Float32Array; sampleRate: number }>;
}

function resampleToPcm24k(samples: Float32Array, srcRate: number): Buffer {
  const dstRate = 24000;
  if (!samples || samples.length === 0 || srcRate <= 0) {
    return Buffer.alloc(0);
  }
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const outBuf = Buffer.allocUnsafe(outLen * 2);

  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = samples[Math.min(idx, samples.length - 1)];
    const s1 = samples[Math.min(idx + 1, samples.length - 1)];
    let sample = s0 + (s1 - s0) * frac;
    if (i < 48) sample *= i / 48;
    else if (outLen - 1 - i < 48) sample *= (outLen - 1 - i) / 48;
    if (sample > 1) sample = 1;
    else if (sample < -1) sample = -1;
    outBuf.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  return outBuf;
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sherpa = require('sherpa-onnx-node') as {
  OfflineTts: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineTtsLike>;
  };
};

const engines = new Map<SonioxLanguageCode, SherpaOfflineTtsLike>();
const loading = new Map<SonioxLanguageCode, Promise<SherpaOfflineTtsLike>>();

async function getEngine(
  language: SonioxLanguageCode,
  modelsDir: string,
  numThreads: number
): Promise<SherpaOfflineTtsLike> {
  const existing = engines.get(language);
  if (existing) return existing;

  const inflight = loading.get(language);
  if (inflight) return inflight;

  const files: MatchaModelFiles | null = resolveMatchaModelFiles(language, modelsDir);
  if (!files) {
    throw new Error(
      `Matcha Local TTS model for "${language}" is not downloaded yet. Open Settings (⚙) and click "Download Models".`
    );
  }

  const config: Record<string, unknown> = {
    model: {
      matcha: {
        acousticModel: files.acousticModel,
        vocoder: files.vocoder,
        tokens: files.tokens,
        lexicon: files.lexicon,
        dataDir: files.dataDir,
        noiseScale: 0.667,
        lengthScale: 1.0,
      },
      numThreads,
      debug: 0,
      provider: 'cpu',
    },
    ruleFsts: files.ruleFsts,
    maxNumSentences: 1,
    silenceScale: 0.2,
  };

  const p = sherpa.OfflineTts.createAsync(config)
    .then((engine) => {
      engines.set(language, engine);
      loading.delete(language);
      return engine;
    })
    .catch((err) => {
      loading.delete(language);
      throw err;
    });

  loading.set(language, p);
  return p;
}

// Serialized command queue so synthesis runs cleanly in order without overlapping stdout writes
let chain: Promise<void> = Promise.resolve();

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd: Record<string, unknown>;
  try {
    cmd = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  if (cmd.cmd === 'quit') {
    process.exit(0);
  }

  chain = chain.then(async () => {
    const modelsDir =
      typeof cmd.modelsDir === 'string' && cmd.modelsDir.trim()
        ? cmd.modelsDir
        : getDefaultLocalModelsDir();
    const numThreads =
      typeof cmd.numThreads === 'number' && cmd.numThreads > 0
        ? Math.floor(cmd.numThreads)
        : Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2)));
    const language: SonioxLanguageCode = cmd.language === 'zh' ? 'zh' : 'en';

    if (cmd.cmd === 'init') {
      try {
        const t0 = performance.now();
        const engine = await getEngine(language, modelsDir, numThreads);
        emit({
          type: 'ready',
          id: cmd.id,
          language,
          sampleRate: engine.sampleRate,
          loadMs: Math.round(performance.now() - t0),
        });
      } catch (err) {
        emit({
          type: 'error',
          id: cmd.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (cmd.cmd === 'generate') {
      const id = Number(cmd.id) || 0;
      const text = typeof cmd.text === 'string' ? cmd.text : '';
      const speed = typeof cmd.speed === 'number' && Number.isFinite(cmd.speed) ? cmd.speed : 1.1;
      try {
        const t0 = performance.now();
        const engine = await getEngine(language, modelsDir, numThreads);
        const generated = await engine.generateAsync({ text, sid: 0, speed });
        const pcm24k = resampleToPcm24k(
          generated.samples,
          generated.sampleRate || engine.sampleRate || 22050
        );
        emit({
          type: 'audio',
          id,
          language,
          pcm24kBase64: pcm24k.toString('base64'),
          synthMs: Math.round(performance.now() - t0),
        });
      } catch (err) {
        emit({
          type: 'error',
          id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });
});

rl.on('close', () => {
  process.exit(0);
});
