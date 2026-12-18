import { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUDIO_CONFIG, SONIOX_CONFIG } from '../config/constants';
import {
  getDefaultLocalModelsDir,
  MatchaModelFiles,
  resolveMatchaModelFiles,
} from './localModelManager';
import { SmartPhraseBuffer } from './phraseBuffer';
import { SingleDirection, SonioxLanguageCode, TranslatedAudioEvent } from './types';

export interface SherpaOfflineTtsLike {
  readonly sampleRate: number;
  generateAsync(req: {
    text: string;
    sid: number;
    speed: number;
    onProgress?: (info: { samples: Float32Array; progress: number }) => number | boolean | void;
  }): Promise<{ samples: Float32Array; sampleRate: number }>;
}

export type SherpaTtsLoader = (
  files: MatchaModelFiles,
  numThreads: number
) => Promise<SherpaOfflineTtsLike>;

export interface LocalMatchaTtsClientOptions {
  initialLanguage: SonioxLanguageCode;
  /** Speaking speed multiplier (0.7..1.3, default 1.1) */
  speed?: number;
  /** Directory containing downloaded Matcha models */
  modelsDir?: string;
  /** Override phrase debounce ms (default 240ms) */
  debounceMs?: number;
  /** Optional dependency injection for unit testing without loading real ONNX weights */
  ttsLoader?: SherpaTtsLoader;
  /** Force running sherpa-onnx-node in a separate Node.js worker (auto-enabled in Electron) */
  useWorker?: boolean;
}

/**
 * Resolve a standalone Node.js binary outside Electron's V8 Memory Cage.
 * Electron 21+ forbids N-API external ArrayBuffers (`External buffers are not allowed`),
 * which `sherpa-onnx-node` relies on during synthesis — spawning a tiny Node worker
 * bypasses the cage cleanly with zero main-thread blocking.
 */
export function resolveNodeBinaryPath(): string {
  const fromEnv = (process.env.NODE_BIN || '').trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  // When already running under plain Node.js (tests / CLI), reuse the active node binary
  if (!process.versions?.electron && process.execPath && fs.existsSync(process.execPath)) {
    return process.execPath;
  }

  // Search PATH
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const binName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of pathDirs) {
    const candidate = path.join(dir, binName);
    if (fs.existsSync(candidate)) return candidate;
  }

  // Common macOS / Linux / nvm locations (important when Electron is launched from Finder/Dock)
  const candidates: string[] = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ];
  const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  if (fs.existsSync(nvmDir)) {
    try {
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      for (const v of versions) {
        candidates.push(path.join(nvmDir, v, 'bin', 'node'));
      }
    } catch {
      // Ignore
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  return binName;
}

/**
 * Resample mono Float32 PCM (`srcRate` -> `24000Hz`) into 16-bit signed LE PCM `Buffer`
 * matching our renderer's native 24kHz `AudioWorklet` (`wsola-worklet.js`).
 */
export function resampleFloat32ToPcm24k(samples: Float32Array, srcRate: number): Buffer {
  const dstRate = AUDIO_CONFIG.OUTPUT_SAMPLE_RATE; // 24000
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
    // Soft trim peak clipping + tiny 2ms edge fade to prevent inter-phrase clicks
    if (i < 48) sample *= i / 48;
    else if (outLen - 1 - i < 48) sample *= (outLen - 1 - i) / 48;
    if (sample > 1) sample = 1;
    else if (sample < -1) sample = -1;
    outBuf.writeInt16LE(Math.round(sample * 32767), i * 2);
  }

  return outBuf;
}

/**
 * Default loader invoking `sherpa-onnx-node`'s non-blocking `OfflineTts.createAsync(...)`.
 */
export async function defaultSherpaMatchaLoader(
  files: MatchaModelFiles,
  numThreads: number
): Promise<SherpaOfflineTtsLike> {
  // Lazy require so platforms/tests without the binary only load it when `local` TTS is used
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sherpa = require('sherpa-onnx-node') as {
    OfflineTts: {
      createAsync(config: Record<string, unknown>): Promise<SherpaOfflineTtsLike>;
    };
  };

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

  return await sherpa.OfflineTts.createAsync(config);
}

interface PendingPhrase {
  text: string;
  language: SonioxLanguageCode;
}

/**
 * Ultra-low-latency cross-platform local TTS client powered by `sherpa-onnx-node` + Matcha-TTS:
 * - English (`en`): `matcha-icefall-en_US-ljspeech` + `vocos-22khz-univ` (~40–80ms/phrase)
 * - Chinese (`zh`): `matcha-icefall-zh-en` + `vocos-16khz-univ` (~40–80ms/phrase)
 *
 * Runs C++ ONNX Runtime inference off the main thread (`createAsync` / `generateAsync`),
 * resamples cleanly to 24kHz Int16LE PCM for our existing `AudioWorklet`, and supports
 * instant cancellation / Jump-to-Present.
 */
export class LocalMatchaTtsClient extends EventEmitter {
  private readonly initialLanguage: SonioxLanguageCode;
  private readonly speed: number;
  private readonly modelsDir: string;
  private readonly numThreads: number;
  private readonly ttsLoader: SherpaTtsLoader;
  private readonly useWorker: boolean;
  private readonly phraseBuffer: SmartPhraseBuffer;

  private engines = new Map<SonioxLanguageCode, SherpaOfflineTtsLike>();
  private loadingEngines = new Map<SonioxLanguageCode, Promise<SherpaOfflineTtsLike>>();
  private worker: ChildProcess | null = null;
  private workerStdoutBuf = '';
  private workerNextId = 1;
  private workerPending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private ready = false;
  private closedManually = false;
  private generationEpoch = 0;

  private pendingPhrases: PendingPhrase[] = [];
  private processingQueue = false;

  constructor(options: LocalMatchaTtsClientOptions) {
    super();
    this.initialLanguage = options.initialLanguage;
    const rawSpeed = options.speed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED;
    this.speed = Math.max(
      0.7,
      Math.min(1.4, Number.isFinite(rawSpeed) ? rawSpeed : SONIOX_CONFIG.DEFAULT_TTS_SPEED)
    );
    this.modelsDir = options.modelsDir ?? getDefaultLocalModelsDir();
    this.numThreads = Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2)));
    this.ttsLoader = options.ttsLoader ?? defaultSherpaMatchaLoader;
    // Automatically run sherpa-onnx-node in a standalone Node worker inside Electron
    // (Electron's V8 Memory Cage blocks N-API external ArrayBuffers in-process)
    this.useWorker =
      options.ttsLoader === undefined &&
      (options.useWorker ?? Boolean(process.versions?.electron));

    this.phraseBuffer = new SmartPhraseBuffer({
      maxWords: 5,
      maxCjkChars: 28,
      debounceMs: options.debounceMs ?? 240,
      onFlush: (phrase, lang) => {
        const targetLang: SonioxLanguageCode = lang === 'zh' ? 'zh' : 'en';
        this.enqueuePhrase(phrase, targetLang);
      },
    });
  }

  isReady(): boolean {
    if (!this.ready || this.closedManually) return false;
    if (this.useWorker && !this.worker) return false;
    return true;
  }

  async connect(): Promise<{ handshakeMs: number }> {
    this.closedManually = false;
    const startMs = performance.now();
    if (this.useWorker) {
      await this.startWorkerAndInit(this.initialLanguage);
    } else {
      await this.ensureEngine(this.initialLanguage);
    }
    this.ready = true;
    return { handshakeMs: Math.max(1, Math.round(performance.now() - startMs)) };
  }

  sendTextChunk(text: string, language: SonioxLanguageCode = this.initialLanguage): boolean {
    if (!this.isReady() || !text) return false;
    this.phraseBuffer.push(text, language);
    return true;
  }

  flushPendingBuffer(): void {
    if (!this.isReady()) return;
    this.phraseBuffer.flushNow();
  }

  stopSpeaking(): void {
    this.generationEpoch += 1;
    this.phraseBuffer.clear();
    this.pendingPhrases = [];
  }

  close(): void {
    this.closedManually = true;
    this.ready = false;
    this.generationEpoch += 1;
    this.phraseBuffer.destroy();
    this.pendingPhrases = [];
    this.engines.clear();
    this.loadingEngines.clear();
    this.stopWorker();
    this.emit('close', { manual: true });
  }

  private resolveWorkerScriptPath(): string {
    const jsPath = path.resolve(__dirname, 'matchaWorker.js');
    if (fs.existsSync(jsPath)) return jsPath;
    const distPath = path.resolve(__dirname, '..', '..', 'dist', 'soniox', 'matchaWorker.js');
    if (fs.existsSync(distPath)) return distPath;
    throw new Error(`Matcha worker script not found at ${jsPath}. Run "npm run build" first.`);
  }

  private async startWorkerAndInit(language: SonioxLanguageCode): Promise<void> {
    if (!resolveMatchaModelFiles(language, this.modelsDir)) {
      throw new Error(
        `Matcha Local TTS model for "${language}" is not downloaded yet. Open Settings (⚙) and click "Download Models".`
      );
    }

    if (!this.worker) {
      const nodeBin = resolveNodeBinaryPath();
      const workerScript = this.resolveWorkerScriptPath();
      const proc = spawn(nodeBin, [workerScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      });
      this.worker = proc;
      this.workerStdoutBuf = '';

      proc.stdout?.on('data', (chunk: Buffer) => {
        this.workerStdoutBuf += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.workerStdoutBuf.indexOf('\n')) !== -1) {
          const line = this.workerStdoutBuf.slice(0, idx).trim();
          this.workerStdoutBuf = this.workerStdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            const reqId = Number(msg.id);
            const pending = this.workerPending.get(reqId);
            if (!pending) continue;
            this.workerPending.delete(reqId);
            if (msg.type === 'error') {
              pending.reject(new Error(String(msg.message || 'Matcha worker error')));
            } else {
              pending.resolve(msg);
            }
          } catch {
            // Ignore non-JSON diagnostic output
          }
        }
      });

      proc.on('error', (err) => {
        this.rejectAllWorkerPending(err);
        if (!this.closedManually) {
          this.emit('error', err);
        }
      });

      proc.on('close', (code) => {
        if (this.worker === proc) {
          this.worker = null;
        }
        this.rejectAllWorkerPending(
          new Error(`Matcha worker exited unexpectedly (code=${code ?? 'unknown'})`)
        );
        if (!this.closedManually) {
          this.ready = false;
          this.emit('close', { manual: false, code });
        }
      });
    }

    await this.sendWorkerRequest({
      cmd: 'init',
      language,
      modelsDir: this.modelsDir,
      numThreads: this.numThreads,
    });
  }

  private sendWorkerRequest(
    payload: Record<string, unknown>,
    timeoutMs = 30000
  ): Promise<Record<string, unknown>> {
    const proc = this.worker;
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return Promise.reject(new Error('Matcha worker process is not running'));
    }
    const id = this.workerNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.workerPending.delete(id);
        reject(new Error(`Matcha worker request timed out (${String(payload.cmd)})`));
      }, timeoutMs);

      this.workerPending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      try {
        proc.stdin!.write(JSON.stringify({ ...payload, id }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.workerPending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllWorkerPending(err: Error): void {
    for (const [, p] of this.workerPending) {
      p.reject(err);
    }
    this.workerPending.clear();
  }

  private stopWorker(): void {
    const proc = this.worker;
    this.worker = null;
    this.rejectAllWorkerPending(new Error('Matcha worker closed'));
    if (!proc) return;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n');
        proc.stdin.end();
      }
    } catch {
      // Ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }, 300);
  }

  private async ensureEngine(language: SonioxLanguageCode): Promise<SherpaOfflineTtsLike> {
    const existing = this.engines.get(language);
    if (existing) return existing;

    const inflight = this.loadingEngines.get(language);
    if (inflight) return inflight;

    const files = resolveMatchaModelFiles(language, this.modelsDir);
    if (!files && this.ttsLoader === defaultSherpaMatchaLoader) {
      throw new Error(
        `Matcha Local TTS model for "${language}" is not downloaded yet. Open Settings (⚙) and click "Download Models".`
      );
    }

    const dummyFiles: MatchaModelFiles = files ?? {
      acousticModel: '',
      vocoder: '',
      tokens: '',
      lexicon: '',
      dataDir: '',
      ruleFsts: '',
    };

    const loadPromise = this.ttsLoader(dummyFiles, this.numThreads)
      .then((engine) => {
        this.engines.set(language, engine);
        this.loadingEngines.delete(language);
        return engine;
      })
      .catch((err) => {
        this.loadingEngines.delete(language);
        throw err;
      });

    this.loadingEngines.set(language, loadPromise);
    return loadPromise;
  }

  private enqueuePhrase(text: string, language: SonioxLanguageCode): void {
    if (!this.isReady() || !text.trim()) return;
    this.pendingPhrases.push({ text, language });

    if (!this.processingQueue) {
      void this.drainQueue();
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.processingQueue) return;
    this.processingQueue = true;

    try {
      while (this.pendingPhrases.length > 0 && this.isReady()) {
        const job = this.pendingPhrases.shift()!;
        const epoch = this.generationEpoch;

        try {
          let pcm24k: Buffer;
          if (this.useWorker) {
            const res = await this.sendWorkerRequest({
              cmd: 'generate',
              language: job.language,
              text: job.text,
              speed: this.speed,
              modelsDir: this.modelsDir,
              numThreads: this.numThreads,
            });
            if (epoch !== this.generationEpoch || !this.isReady()) continue;
            const b64 = typeof res.pcm24kBase64 === 'string' ? res.pcm24kBase64 : '';
            pcm24k = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
          } else {
            const engine = await this.ensureEngine(job.language);
            if (epoch !== this.generationEpoch || !this.isReady()) continue;

            const generated = await engine.generateAsync({
              text: job.text,
              sid: 0,
              speed: this.speed,
              onProgress: () => (epoch === this.generationEpoch && this.isReady() ? 1 : 0),
            });

            if (epoch !== this.generationEpoch || !this.isReady()) continue;
            if (!generated?.samples || generated.samples.length === 0) continue;

            pcm24k = resampleFloat32ToPcm24k(
              generated.samples,
              generated.sampleRate || engine.sampleRate || 22050
            );
          }

          if (pcm24k.length === 0) continue;

          const direction: SingleDirection = job.language === 'zh' ? 'en-to-zh' : 'zh-to-en';
          const evt: TranslatedAudioEvent = {
            pcm24k,
            direction,
            streamId: `matcha-${epoch}`,
          };
          this.emit('audio', evt);
        } catch (err) {
          if (epoch === this.generationEpoch && this.isReady()) {
            this.emit('error', err instanceof Error ? err : new Error(String(err)));
          }
        }
      }
    } finally {
      this.processingQueue = false;
    }
  }
}
