import { ChildProcess, execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export interface NativeVideoMeta {
  width: number;
  height: number;
  fps: number;
  windowId: number;
  windowTitle: string;
  showsCursor: boolean;
}

export interface NativeVideoFrame {
  data: Uint8Array;
  timestampUs: number;
  isKeyFrame: boolean;
  capturedAtMs: number;
}

export interface AppWindowInfo {
  windowId: number;
  title: string;
  width: number;
  height: number;
  x: number;
  y: number;
}

export function resolveWindowCaptureBinaryPath(): string | null {
  if (process.platform !== 'darwin') return null;
  const binPath = path.resolve(__dirname, '..', '..', 'native', 'bin', 'window_capture');
  return fs.existsSync(binPath) ? binPath : null;
}

export async function listAppWindows(pid: number): Promise<AppWindowInfo[]> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  const binPath = resolveWindowCaptureBinaryPath();
  if (!binPath) return [];
  return new Promise((resolve) => {
    execFile(binPath, ['--pid', String(pid), '--list-windows'], { timeout: 3000 }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim() || '[]');
        if (!Array.isArray(parsed)) {
          resolve([]);
          return;
        }
        resolve(
          parsed
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .map((item) => ({
              windowId: Number(item.windowId) || 0,
              title: typeof item.title === 'string' ? item.title : '',
              width: Number(item.width) || 0,
              height: Number(item.height) || 0,
              x: Number(item.x) || 0,
              y: Number(item.y) || 0,
            }))
            .filter((w) => Number.isSafeInteger(w.windowId) && w.windowId > 0 && w.width >= 160 && w.height >= 90),
        );
      } catch {
        resolve([]);
      }
    });
  });
}

/**
 * Wraps the native macOS ScreenCaptureKit + VideoToolbox H.264 cursor-free helper
 * (`native/bin/window_capture`, `showsCursor = false`) and parses its binary framed stdout.
 */
export class NativeWindowCapture extends EventEmitter {
  private child: ChildProcess | null = null;
  private stdoutRemainder: Buffer = Buffer.alloc(0);
  private stderrBuffer = '';
  private stopping = false;
  private startSeq = 0;

  async startCapture(
    pid: number,
    options?: { windowId?: number; fps?: number; maxWidth?: number; maxHeight?: number; requireWindow?: boolean }
  ): Promise<NativeVideoMeta> {
    if (options?.requireWindow && (!Number.isSafeInteger(options.windowId) || (options.windowId ?? 0) <= 0)) {
      throw new Error('Strict window capture requires an explicit window ID.');
    }
    const seq = ++this.startSeq;
    if (this.child) {
      await this.stopCapture();
    }
    if (seq !== this.startSeq) {
      throw new Error('Window capture start superseded by a newer capture request.');
    }

    const binPath = resolveWindowCaptureBinaryPath();
    if (!binPath) {
      throw new Error('Native macOS window_capture helper is not available on this platform.');
    }

    this.stopping = false;
    this.stdoutRemainder = Buffer.alloc(0);
    this.stderrBuffer = '';

    const args = ['--pid', String(pid), '--fps', String(options?.fps ?? 60)];
    if (typeof options?.windowId === 'number' && options.windowId > 0) {
      args.push('--window-id', String(options.windowId));
    }
    if (typeof options?.maxWidth === 'number' && options.maxWidth >= 640) {
      args.push('--max-width', String(Math.round(options.maxWidth)));
    }
    if (typeof options?.maxHeight === 'number' && options.maxHeight >= 360) {
      args.push('--max-height', String(Math.round(options.maxHeight)));
    }
    if (options?.requireWindow) {
      args.push('--require-window');
    }

    return new Promise<NativeVideoMeta>((resolve, reject) => {
      let settled = false;
      let ready = false;
      const proc = spawn(binPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = proc;

      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (this.child === proc) {
            void this.stopCapture();
          } else {
            try {
              proc.stdin?.end();
              proc.kill('SIGTERM');
            } catch {
              // Ignore
            }
          }
          reject(new Error('Timed out waiting for ScreenCaptureKit window capture to start.'));
        }
      }, 8000);

      proc.stdout?.on('data', (chunk: Buffer) => {
        if (this.child !== proc || this.stopping || chunk.length === 0) return;
        this.parseFramedStream(chunk);
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        if (this.child !== proc) return;
        this.stderrBuffer += chunk.toString('utf8');
        if (this.stderrBuffer.length > 8192) {
          this.stderrBuffer = this.stderrBuffer.slice(-4096);
        }
        let idx: number;
        while ((idx = this.stderrBuffer.indexOf('\n')) !== -1) {
          const line = this.stderrBuffer.slice(0, idx).trim();
          this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
          if (!line) continue;
          try {
            const evt = JSON.parse(line) as Record<string, unknown>;
            if (evt.type === 'ready') {
              const meta: NativeVideoMeta = {
                width: Number(evt.width) || 1280,
                height: Number(evt.height) || 720,
                fps: Number(evt.fps) || 60,
                windowId: Number(evt.windowId) || 0,
                windowTitle: String(evt.windowTitle || ''),
                showsCursor: Boolean(evt.showsCursor),
              };
              if (!settled) {
                settled = true;
                ready = true;
                clearTimeout(startupTimer);
                resolve(meta);
              }
            } else if (evt.type === 'error') {
              const err = new Error(String(evt.message || 'ScreenCaptureKit error'));
              if (!settled) {
                settled = true;
                clearTimeout(startupTimer);
                reject(err);
              } else {
                this.emit('error', err);
              }
            }
          } catch {
            // Non-JSON diagnostic line
          }
        }
      });

      proc.on('error', (err) => {
        clearTimeout(startupTimer);
        const isCurrent = this.child === proc;
        if (isCurrent) {
          this.child = null;
        }
        if (!settled) {
          settled = true;
          reject(err);
        } else if (isCurrent) {
          this.emit('error', err);
        }
      });

      proc.on('close', (code) => {
        clearTimeout(startupTimer);
        const isCurrent = this.child === proc;
        if (isCurrent) {
          this.child = null;
        }
        if (!settled) {
          settled = true;
          if (this.stopping || seq !== this.startSeq) {
            reject(new Error('Native video start cancelled.'));
          } else {
            reject(
              new Error(
                `Native window_capture exited prematurely (code=${code ?? 'unknown'}): ${this.stderrBuffer.trim()}`
              )
            );
          }
        }
        if (isCurrent && ready && !this.stopping) {
          this.emit('close', code);
        }
      });
    });
  }

  private parseFramedStream(chunk: Buffer): void {
    const buf =
      this.stdoutRemainder.length > 0 ? Buffer.concat([this.stdoutRemainder, chunk]) : chunk;

    let offset = 0;
    const HEADER_BYTES = 21; // uint32 len + int64 timestampUs + int64 capturedEpochMs + uint8 flags

    while (offset + HEADER_BYTES <= buf.length) {
      const payloadLen = buf.readUInt32LE(offset);
      if (payloadLen === 0 || payloadLen > 16 * 1024 * 1024) {
        // Corrupt framing guard
        this.stdoutRemainder = Buffer.alloc(0);
        return;
      }
      if (offset + HEADER_BYTES + payloadLen > buf.length) {
        break;
      }

      const timestampUs = Number(buf.readBigInt64LE(offset + 4));
      const capturedEpochMs = Number(buf.readBigInt64LE(offset + 12));
      const flags = buf.readUInt8(offset + 20);
      const isKeyFrame = (flags & 1) !== 0;

      // Copy slice into standalone Uint8Array so Electron IPC transfers cleanly
      const payloadStart = offset + HEADER_BYTES;
      const data = new Uint8Array(payloadLen);
      buf.copy(data, 0, payloadStart, payloadStart + payloadLen);

      const frame: NativeVideoFrame = {
        data,
        timestampUs,
        isKeyFrame,
        capturedAtMs: capturedEpochMs > 0 ? capturedEpochMs : Date.now(),
      };
      this.emit('frame', frame);

      offset = payloadStart + payloadLen;
    }

    this.stdoutRemainder =
      offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
  }

  async stopCapture(): Promise<void> {
    const proc = this.child;
    this.stopping = true;
    this.stdoutRemainder = Buffer.alloc(0);
    if (!proc) return;

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write('STOP\n');
        proc.stdin.end();
      }
    } catch {
      // Ignore
    }

    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // Ignore
        }
        resolve();
      }, 400);
      proc.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });

    if (this.child === proc) {
      this.child = null;
    }
  }

  emergencyStopSync(): void {
    const proc = this.child;
    this.stopping = true;
    if (!proc) return;
    try {
      proc.stdin?.end();
      proc.kill('SIGTERM');
    } catch {
      // Ignore
    }
    this.child = null;
  }

  isCapturing(): boolean {
    return this.child !== null;
  }
}
