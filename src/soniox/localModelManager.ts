import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { SonioxLanguageCode } from './types';

const execFileAsync = promisify(execFile);

export interface MatchaModelFiles {
  acousticModel: string;
  vocoder: string;
  tokens: string;
  lexicon: string;
  dataDir: string;
  ruleFsts: string;
}

export interface LocalTtsModelStatus {
  installed: boolean;
  enReady: boolean;
  zhReady: boolean;
  modelsDir: string;
  downloading: boolean;
  progressPct: number;
  stageLabel: string;
  error?: string;
}

export interface DownloadAssetSpec {
  id: string;
  label: string;
  url: string;
  destName: string;
  isTarBz2: boolean;
}

export const MATCHA_DOWNLOAD_ASSETS: DownloadAssetSpec[] = [
  {
    id: 'en-acoustic',
    label: 'Matcha English voice (en_US)',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-en_US-ljspeech.tar.bz2',
    destName: 'matcha-icefall-en_US-ljspeech.tar.bz2',
    isTarBz2: true,
  },
  {
    id: 'en-vocoder',
    label: 'Vocos 22kHz vocoder',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-22khz-univ.onnx',
    destName: 'vocos-22khz-univ.onnx',
    isTarBz2: false,
  },
  {
    id: 'zh-acoustic',
    label: 'Matcha Chinese+English voice (zh-en)',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-en.tar.bz2',
    destName: 'matcha-icefall-zh-en.tar.bz2',
    isTarBz2: true,
  },
  {
    id: 'zh-vocoder',
    label: 'Vocos 16kHz vocoder',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-16khz-univ.onnx',
    destName: 'vocos-16khz-univ.onnx',
    isTarBz2: false,
  },
];

export function getDefaultLocalModelsDir(): string {
  const fromEnv = (process.env.LOCAL_TTS_MODELS_DIR || '').trim();
  if (fromEnv) return fromEnv;

  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'universal-live-translator',
      'models',
      'matcha'
    );
  }
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'universal-live-translator', 'models', 'matcha');
  }
  return path.join(os.homedir(), '.config', 'universal-live-translator', 'models', 'matcha');
}

function findFirstOnnx(dir: string, prefix = 'model'): string | null {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir);
  const exact = entries.find((f) => f.startsWith(prefix) && f.endsWith('.onnx'));
  if (exact) return path.join(dir, exact);
  const anyOnnx = entries.find((f) => f.endsWith('.onnx'));
  return anyOnnx ? path.join(dir, anyOnnx) : null;
}

/**
 * Resolve all required `sherpa-onnx` Matcha-TTS files for English (`en`) or Chinese (`zh`).
 */
export function resolveMatchaModelFiles(
  language: SonioxLanguageCode,
  modelsDir: string = getDefaultLocalModelsDir()
): MatchaModelFiles | null {
  if (language === 'zh') {
    const dir = path.join(modelsDir, 'matcha-icefall-zh-en');
    const acousticModel = findFirstOnnx(dir, 'model-steps');
    const vocoder = path.join(modelsDir, 'vocos-16khz-univ.onnx');
    const tokens = path.join(dir, 'tokens.txt');
    const lexicon = path.join(dir, 'lexicon.txt');
    const dataDir = path.join(dir, 'espeak-ng-data');

    if (!acousticModel || !fs.existsSync(vocoder) || !fs.existsSync(tokens)) {
      return null;
    }

    const fstCandidates = ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst']
      .map((f) => path.join(dir, f))
      .filter((p) => fs.existsSync(p));

    return {
      acousticModel,
      vocoder,
      tokens,
      lexicon: fs.existsSync(lexicon) ? lexicon : '',
      dataDir: fs.existsSync(dataDir) ? dataDir : '',
      ruleFsts: fstCandidates.join(','),
    };
  }

  // English (`en`): crisp native US English LJ Speech Matcha-TTS + 22kHz Vocos
  const dir = path.join(modelsDir, 'matcha-icefall-en_US-ljspeech');
  const acousticModel = findFirstOnnx(dir, 'model-steps');
  const vocoder = path.join(modelsDir, 'vocos-22khz-univ.onnx');
  const tokens = path.join(dir, 'tokens.txt');
  const lexicon = path.join(dir, 'lexicon.txt');
  const dataDir = path.join(dir, 'espeak-ng-data');

  if (!acousticModel || !fs.existsSync(vocoder) || !fs.existsSync(tokens)) {
    return null;
  }

  return {
    acousticModel,
    vocoder,
    tokens,
    lexicon: fs.existsSync(lexicon) ? lexicon : '',
    dataDir: fs.existsSync(dataDir) ? dataDir : '',
    ruleFsts: '',
  };
}

let activeDownloadPromise: Promise<LocalTtsModelStatus> | null = null;
let downloadProgressPct = 0;
let downloadStageLabel = '';
let lastDownloadError: string | undefined;

export function getLocalModelStatus(
  modelsDir: string = getDefaultLocalModelsDir()
): LocalTtsModelStatus {
  const enReady = resolveMatchaModelFiles('en', modelsDir) !== null;
  const zhReady = resolveMatchaModelFiles('zh', modelsDir) !== null;
  const installed = enReady && zhReady;
  return {
    installed,
    enReady,
    zhReady,
    modelsDir,
    downloading: activeDownloadPromise !== null,
    progressPct: installed ? 100 : downloadProgressPct,
    stageLabel:
      activeDownloadPromise !== null
        ? downloadStageLabel
        : installed
          ? 'Matcha EN + ZH models ready'
          : 'Models not downloaded (~170 MB)',
    error: lastDownloadError,
  };
}

async function downloadFileWithProgress(
  url: string,
  destPath: string,
  onChunkProgress: (receivedBytes: number, totalBytes: number) => void
): Promise<void> {
  const tmpPath = `${destPath}.part`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${path.basename(destPath)}`);
  }

  const totalBytes = Number(res.headers.get('content-length') || 0);
  let received = 0;

  const reader = res.body.getReader();
  const nodeStream = new Readable({
    async read() {
      try {
        const { done, value } = await reader.read();
        if (done) {
          this.push(null);
          return;
        }
        received += value.byteLength;
        onChunkProgress(received, totalBytes);
        this.push(Buffer.from(value));
      } catch (err) {
        this.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });

  await pipeline(nodeStream, fs.createWriteStream(tmpPath));
  fs.renameSync(tmpPath, destPath);
}

/**
 * Download and extract the official `k2-fsa/sherpa-onnx` Matcha-TTS EN + ZH models + Vocos vocoders.
 * Deduplicates concurrent calls and emits clean 0..100% progress callbacks.
 */
export async function downloadMatchaModels(options?: {
  modelsDir?: string;
  onProgress?: (status: LocalTtsModelStatus) => void;
}): Promise<LocalTtsModelStatus> {
  const modelsDir = options?.modelsDir ?? getDefaultLocalModelsDir();

  if (activeDownloadPromise) {
    return activeDownloadPromise;
  }

  const emitProgress = () => {
    options?.onProgress?.(getLocalModelStatus(modelsDir));
  };

  activeDownloadPromise = (async () => {
    lastDownloadError = undefined;
    downloadProgressPct = 1;
    downloadStageLabel = 'Preparing local model folder…';
    fs.mkdirSync(modelsDir, { recursive: true });
    emitProgress();

    try {
      const assets = MATCHA_DOWNLOAD_ASSETS;
      const slicePerAsset = 100 / assets.length;

      for (let i = 0; i < assets.length; i++) {
        const asset = assets[i];
        const basePct = i * slicePerAsset;

        // Skip assets that are already extracted / present
        if (asset.id === 'en-acoustic' && resolveMatchaModelFiles('en', modelsDir)) {
          downloadProgressPct = Math.round(basePct + slicePerAsset);
          emitProgress();
          continue;
        }
        if (asset.id === 'zh-acoustic' && resolveMatchaModelFiles('zh', modelsDir)) {
          downloadProgressPct = Math.round(basePct + slicePerAsset);
          emitProgress();
          continue;
        }

        const destPath = path.join(modelsDir, asset.destName);
        if (!asset.isTarBz2 && fs.existsSync(destPath) && fs.statSync(destPath).size > 100_000) {
          downloadProgressPct = Math.round(basePct + slicePerAsset);
          emitProgress();
          continue;
        }

        downloadStageLabel = `Downloading ${asset.label} (${i + 1}/${assets.length})…`;
        emitProgress();

        let lastEmitAt = 0;
        await downloadFileWithProgress(asset.url, destPath, (received, total) => {
          const frac = total > 0 ? Math.min(0.92, received / total) : 0.4;
          downloadProgressPct = Math.min(99, Math.round(basePct + frac * slicePerAsset));
          const now = Date.now();
          if (now - lastEmitAt >= 180) {
            lastEmitAt = now;
            const mb = (received / (1024 * 1024)).toFixed(1);
            const totalMb = total > 0 ? ` / ${(total / (1024 * 1024)).toFixed(1)} MB` : ' MB';
            downloadStageLabel = `Downloading ${asset.label} (${mb}${totalMb})…`;
            emitProgress();
          }
        });

        if (asset.isTarBz2) {
          downloadStageLabel = `Extracting ${asset.label}…`;
          emitProgress();
          await execFileAsync('tar', ['-xjf', destPath, '-C', modelsDir], {
            timeout: 120_000,
          });
          fs.rmSync(destPath, { force: true });
        }

        downloadProgressPct = Math.min(99, Math.round(basePct + slicePerAsset));
        emitProgress();
      }

      const finalStatus = getLocalModelStatus(modelsDir);
      if (!finalStatus.installed) {
        throw new Error(
          `Download completed, but expected Matcha ONNX files were not found in ${modelsDir}.`
        );
      }

      downloadProgressPct = 100;
      downloadStageLabel = 'Matcha EN + ZH models ready';
      return {
        ...finalStatus,
        downloading: false,
        progressPct: 100,
        stageLabel: 'Matcha EN + ZH models ready',
      };
    } catch (err) {
      lastDownloadError = err instanceof Error ? err.message : String(err);
      downloadStageLabel = `Download failed: ${lastDownloadError}`;
      throw err;
    } finally {
      activeDownloadPromise = null;
      emitProgress();
    }
  })();

  return activeDownloadPromise;
}
