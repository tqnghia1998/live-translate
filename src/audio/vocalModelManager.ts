import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export const VOCAL_MODEL_INFO = {
  filename: 'UVR-MDX-NET-Inst_HQ_4.onnx',
  expectedBytes: 59_074_342,
  expectedSha256: '3c4b5b9b05090fdf238f38ba5046813982d50e2a652e9cb3324ea79720c3c9c8',
  urls: [
    'https://huggingface.co/aaatmy/uvr-mdx-net-onnx/resolve/main/UVR-MDX-NET-Inst_HQ_4.onnx',
    'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_4.onnx',
  ],
} as const;

let activeDownloadPromise: Promise<string> | null = null;

export function getVocalModelsDir(): string {
  const custom = (process.env.VOCAL_MODEL_DIR || '').trim();
  if (custom) return custom;
  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'universal-live-translator',
      'models',
      'vocal-separator'
    );
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env.APPDATA || os.homedir(),
      'universal-live-translator',
      'models',
      'vocal-separator'
    );
  }
  return path.join(os.homedir(), '.config', 'universal-live-translator', 'models', 'vocal-separator');
}

export function getVocalModelPath(): string {
  return path.join(getVocalModelsDir(), VOCAL_MODEL_INFO.filename);
}

export function isVocalModelInstalled(): boolean {
  const modelPath = getVocalModelPath();
  try {
    const stat = fs.statSync(modelPath);
    return stat.isFile() && stat.size === VOCAL_MODEL_INFO.expectedBytes;
  } catch {
    return false;
  }
}

function downloadFileWithRedirects(
  url: string,
  destPath: string,
  onProgress?: (pct: number) => void,
  redirectsLeft = 5
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'universal-live-translator/1.0' } }, (res) => {
      const code = res.statusCode ?? 0;
      if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('Too many redirects while downloading AI vocal model.'));
          return;
        }
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadFileWithRedirects(nextUrl, destPath, onProgress, redirectsLeft - 1).then(resolve, reject);
        return;
      }

      if (code !== 200) {
        res.resume();
        reject(new Error(`HTTP ${code} downloading AI vocal model from ${url}`));
        return;
      }

      const totalBytes = Number(res.headers['content-length']) || VOCAL_MODEL_INFO.expectedBytes;
      let receivedBytes = 0;
      let lastReportedPct = -1;
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(destPath);

      res.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
        hash.update(chunk);
        const pct = Math.min(99, Math.round((receivedBytes / totalBytes) * 100));
        if (pct !== lastReportedPct) {
          lastReportedPct = pct;
          onProgress?.(pct);
        }
      });

      res.pipe(out);

      out.on('finish', () => {
        out.close(() => {
          const digest = hash.digest('hex');
          if (digest !== VOCAL_MODEL_INFO.expectedSha256) {
            try {
              fs.rmSync(destPath, { force: true });
            } catch {
              // Ignore
            }
            reject(new Error(`SHA-256 mismatch for AI vocal model (got ${digest.slice(0, 12)})`));
            return;
          }
          resolve(digest);
        });
      });

      const fail = (err: Error) => {
        try {
          out.destroy();
          fs.rmSync(destPath, { force: true });
        } catch {
          // Ignore
        }
        reject(err);
      };
      res.on('error', fail);
      out.on('error', fail);
    });

    req.on('error', reject);
    req.setTimeout(30_000, () => {
      req.destroy(new Error('Download timed out while fetching AI vocal model.'));
    });
  });
}

/**
 * Ensures `UVR-MDX-NET-Inst_HQ_4.onnx` is present on disk, downloading & SHA-256 verifying it once if needed.
 */
export async function ensureVocalModelDownloaded(
  onProgress?: (pct: number) => void
): Promise<string> {
  const modelPath = getVocalModelPath();
  if (isVocalModelInstalled()) {
    onProgress?.(100);
    return modelPath;
  }
  if (activeDownloadPromise) {
    return activeDownloadPromise;
  }

  activeDownloadPromise = (async () => {
    fs.mkdirSync(path.dirname(modelPath), { recursive: true });
    const tmpPath = `${modelPath}.tmp`;
    let lastErr: Error | null = null;

    for (const url of VOCAL_MODEL_INFO.urls) {
      try {
        await downloadFileWithRedirects(url, tmpPath, onProgress);
        fs.renameSync(tmpPath, modelPath);
        onProgress?.(100);
        return modelPath;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // Ignore
        }
      }
    }

    throw lastErr ?? new Error('Failed to download AI vocal separation model.');
  })().finally(() => {
    activeDownloadPromise = null;
  });

  return activeDownloadPromise;
}
