import { ChildProcess, fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureVocalModelDownloaded } from './vocalModelManager';

/**
 * Locate a standalone system Node.js binary when available.
 * Standalone Node uses standard system malloc (allowing ONNX BFCArena -> ~300ms CoreML inference),
 * whereas Electron's PartitionAlloc requires disabling the CPU arena (~650ms fallback).
 */
function findStandaloneNodeBinary(): string | null {
  const envNode = (process.env.NODE_BIN || '').trim();
  if (envNode && fs.existsSync(envNode)) return envNode;

  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'node.exe' : 'node';
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates: string[] = [];

  for (const dir of pathDirs) {
    candidates.push(path.join(dir, exeName));
  }
  if (!isWin) {
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
    const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
    try {
      if (fs.existsSync(nvmDir)) {
        const versions = fs.readdirSync(nvmDir).sort().reverse();
        for (const v of versions) {
          candidates.push(path.join(nvmDir, v, 'bin', 'node'));
        }
      }
    } catch {
      // Ignore
    }
  }

  for (const p of candidates) {
    try {
      if (p !== process.execPath && fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    } catch {
      // Ignore
    }
  }
  return null;
}

export interface SeparatedInstrumentalEvent {
  pcmFloat32: Uint8Array;
  sampleRate: number;
  channels: number;
  capturedAtMs: number;
  inferMs: number;
}

/**
 * Main-process controller for the AI Neural Vocal Separator (`UVR-MDX-NET-Inst_HQ_4.onnx`).
 *
 * Spawns an isolated child process (`ELECTRON_RUN_AS_NODE=1` + V8 structured-clone binary IPC)
 * running `onnxruntime-node` (CoreML Apple Neural Engine/GPU on macOS, DirectML on Windows,
 * CPU fallback) with `enableCpuMemArena: false` so ONNX native allocations never collide with
 * Electron's PartitionAlloc malloc zone or block the GUI / 60fps video thread.
 */
export class AiVocalSeparator extends EventEmitter {
  private child: ChildProcess | null = null;
  private ready = false;
  private startingPromise: Promise<{ provider: string; loadMs: number }> | null = null;
  private startEpoch = 0;
  private cancelStarting: (() => void) | null = null;
  private idleUnloadTimer: NodeJS.Timeout | null = null;

  isReady(): boolean {
    return this.ready && this.child !== null && this.child.connected;
  }

  /** Reclaim ~400-500 MB ONNX worker RAM automatically if Mute mode stays active for >delayMs. */
  scheduleIdleUnload(delayMs = 30_000): void {
    this.cancelIdleUnload();
    if (!this.child && !this.startingPromise) return;
    this.idleUnloadTimer = setTimeout(() => {
      this.idleUnloadTimer = null;
      this.stop();
    }, delayMs);
    this.idleUnloadTimer.unref?.();
  }

  cancelIdleUnload(): void {
    if (this.idleUnloadTimer) {
      clearTimeout(this.idleUnloadTimer);
      this.idleUnloadTimer = null;
    }
  }

  async ensureStarted(onDownloadProgress?: (pct: number) => void): Promise<{
    provider: string;
    loadMs: number;
  }> {
    this.cancelIdleUnload();
    if (this.isReady()) {
      return { provider: 'ready', loadMs: 0 };
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    const epoch = ++this.startEpoch;
    this.startingPromise = (async () => {
      const modelPath = await ensureVocalModelDownloaded(onDownloadProgress);
      if (epoch !== this.startEpoch) {
        throw new Error('AI vocal separator start cancelled.');
      }
      const workerScript = path.join(__dirname, 'vocalSeparatorWorker.js');

      return await new Promise<{ provider: string; loadMs: number }>((resolve, reject) => {
        let settled = false;
        const standaloneNode = findStandaloneNodeBinary();
        const useStandalone = standaloneNode !== null;
        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          VOCAL_MODEL_PATH: modelPath,
          VOCAL_USE_ARENA: useStandalone ? '1' : '0',
        };
        if (useStandalone) {
          delete childEnv.ELECTRON_RUN_AS_NODE;
        } else {
          childEnv.ELECTRON_RUN_AS_NODE = '1';
        }
        const child = fork(workerScript, [], {
          execPath: standaloneNode ?? process.execPath,
          serialization: 'advanced',
          env: childEnv,
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        this.child = child;

        // Continuously drain child.stderr so ONNX/CoreML native logs can NEVER fill the OS pipe buffer & deadlock!
        let lastStderr = '';
        child.stderr?.on('data', (chunk: Buffer) => {
          lastStderr += chunk.toString('utf8');
          if (lastStderr.length > 2048) {
            lastStderr = lastStderr.slice(-1024);
          }
        });

        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            this.cancelStarting = null;
            this.stop();
            reject(new Error('AI vocal separator worker timed out during initialization.'));
          }
        }, 30_000);

        this.cancelStarting = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.cancelStarting = null;
            reject(new Error('AI vocal separator stopped during initialization.'));
          }
        };

        child.on('message', (msg: Record<string, unknown>) => {
          if (this.child !== child) return;
          if (msg.type === 'ready') {
            clearTimeout(timer);
            this.cancelStarting = null;
            this.ready = true;
            const info = {
              provider: String(msg.provider || 'cpu'),
              loadMs: Number(msg.loadMs || 0),
            };
            if (!settled) {
              settled = true;
              resolve(info);
            }
            this.emit('ready', info);
          } else if (msg.type === 'instrumental' && msg.pcmFloat32) {
            const bytes =
              msg.pcmFloat32 instanceof Uint8Array
                ? msg.pcmFloat32
                : new Uint8Array(msg.pcmFloat32 as ArrayBufferLike);
            const evt: SeparatedInstrumentalEvent = {
              pcmFloat32: bytes,
              sampleRate: Number(msg.sampleRate || 48000),
              channels: Number(msg.channels || 2),
              capturedAtMs: Number(msg.capturedAtMs || Date.now()),
              inferMs: Number(msg.inferMs || 0),
            };
            this.emit('instrumental', evt);
          } else if (msg.type === 'overloaded') {
            this.emit('overloaded', { avgInferMs: Number(msg.avgInferMs || 0) });
          } else if (msg.type === 'error') {
            const err = new Error(String(msg.message || 'AI vocal separator error'));
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              this.cancelStarting = null;
              this.stop();
              reject(err);
              return;
            }
            this.emit('error', err);
          }
        });

        child.on('error', (err) => {
          if (this.child !== child) return;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.cancelStarting = null;
            this.stop();
            reject(err);
            return;
          }
          this.emit('error', err);
        });

        child.on('exit', (code, signal) => {
          if (this.child !== child) return;
          this.child = null;
          this.ready = false;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.cancelStarting = null;
            const detail = lastStderr.trim() ? ` (${lastStderr.trim().slice(-200)})` : '';
            reject(
              new Error(
                `AI vocal separator worker exited unexpectedly (code=${code}, signal=${signal ?? 'none'})${detail}`
              )
            );
          }
        });
      });
    })().finally(() => {
      if (epoch === this.startEpoch) {
        this.startingPromise = null;
      }
    });

    return this.startingPromise;
  }

  pushPcm(rawChunk: Buffer, sampleRate: number, channels: number, capturedAtMs = Date.now()): void {
    if (!this.isReady() || !this.child || rawChunk.length === 0) return;
    try {
      this.child.send({
        type: 'pcm',
        pcmFloat32: new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength),
        sampleRate,
        channels,
        capturedAtMs,
      });
    } catch {
      // Ignore transient IPC close during shutdown
    }
  }

  reset(): void {
    if (this.child && this.child.connected) {
      try {
        this.child.send({ type: 'reset' });
      } catch {
        // Ignore
      }
    }
  }

  stop(): void {
    this.cancelIdleUnload();
    this.startEpoch++;
    this.ready = false;
    this.startingPromise = null;
    const cancel = this.cancelStarting;
    this.cancelStarting = null;
    if (cancel) cancel();
    const c = this.child;
    this.child = null;
    if (c) {
      try {
        if (c.connected) {
          c.send({ type: 'shutdown' });
        }
        c.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
  }
}
