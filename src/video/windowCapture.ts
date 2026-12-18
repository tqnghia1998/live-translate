import { ChildProcess, spawn } from 'node:child_process';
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

export function resolveWindowCaptureBinaryPath(): string | null {
  if (process.platform !== 'darwin') return null;
  const binPath = path.resolve(__dirname, '..', '..', 'native', 'bin', 'window_capture');
  return fs.existsSync(binPath) ? binPath : null;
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

  async startCapture(
    pid: number,
    options?: { windowId?: number; fps?: number }
  ): Promise<NativeVideoMeta> {
    if (this.child) {
      await this.stopCapture();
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

    return new Promise<NativeVideoMeta>((resolve, reject) => {
      let settled = false;
      const proc = spawn(binPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = proc;

      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this.stopCapture();
          reject(new Error('Timed out waiting for ScreenCaptureKit window capture to start.'));
        }
      }, 8000);

      proc.stdout?.on('data', (chunk: Buffer) => {
        if (this.stopping || chunk.length === 0) return;
        this.parseFramedStream(chunk);
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        this.stderrBuffer += chunk.toString('utf8');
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
        this.child = null;
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.emit('error', err);
        }
      });

      proc.on('close', (code) => {
        clearTimeout(startupTimer);
        this.child = null;
        if (!settled) {
          settled = true;
          reject(
            new Error(
              `Native window_capture exited prematurely (code=${code ?? 'unknown'}): ${this.stderrBuffer.trim()}`
            )
          );
        }
        this.emit('close', code);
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

    this.child = null;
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
