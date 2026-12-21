import { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { AppInfo, listAudioApps, resolveNativeBinaryPath } from './appDiscovery';

export interface TapFormat {
  sampleRate: number;
  channels: number;
  format: 'f32le' | 's16le';
  muted: boolean;
  targetPid: number;
  tappedPids: number[];
  outputHwLatencyMs?: number;
  outputTransport?: string;
  outputDeviceName?: string;
}

export interface OutputRouteInfo {
  outputHwLatencyMs: number;
  outputTransport: string;
  outputDeviceName: string;
}

/**
 * Unified OS-agnostic interface for native per-app audio capture and speaker isolation:
 * - macOS 14.2+: CoreAudio Process Tap (`AudioHardwareCreateProcessTap` + `CATapDescription`)
 * - Windows 10/11: WASAPI Process Loopback (`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`)
 */
export interface ProcessAudioTap extends EventEmitter {
  listAudioApps(options?: { includeIcons?: boolean }): Promise<AppInfo[]>;
  startCapture(pid: number, options?: { muted?: boolean }): Promise<TapFormat>;
  setOriginalVolume(volume: number): void;
  setOriginalMuted(muted: boolean): void;
  stopCapture(): Promise<void>;
  emergencyRestoreSync(): void;
  isCapturing(): boolean;
  getTargetPid(): number | null;
  getOriginalVolume(): number;
  isOriginalMuted(): boolean;
  getFormat(): TapFormat | null;
}

export class ProcessTap extends EventEmitter implements ProcessAudioTap {
  private child: ChildProcess | null = null;
  private targetPid: number | null = null;
  private originalMuted = false;
  private originalVolume = 1.0;
  private format: TapFormat | null = null;
  private stderrBuffer = '';
  private stopping = false;
  private startSeq = 0;

  async listAudioApps(options?: { includeIcons?: boolean }): Promise<AppInfo[]> {
    return listAudioApps(options);
  }

  /**
   * Start capturing raw PCM audio from the target app (including its entire process tree).
   */
  async startCapture(pid: number, options?: { muted?: boolean }): Promise<TapFormat> {
    const seq = ++this.startSeq;
    if (this.child) {
      await this.stopCapture();
    }
    if (seq !== this.startSeq) {
      throw new Error('Audio tap start superseded by a newer capture request.');
    }

    const binPath = resolveNativeBinaryPath();
    if (!fs.existsSync(binPath)) {
      throw new Error(
        `Native audio helper binary missing at ${binPath}. Run "npm run build" first.`
      );
    }

    this.stopping = false;
    this.targetPid = pid;
    if (typeof options?.muted === 'boolean') {
      this.originalMuted = options.muted;
    } else {
      this.originalMuted = this.originalVolume < 0.99;
    }
    this.stderrBuffer = '';
    this.format = null;

    const args = ['--tap', String(pid), '--muted', this.originalMuted ? '1' : '0'];

    return new Promise<TapFormat>((resolve, reject) => {
      let settled = false;

      const proc = spawn(binPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = proc;

      const killStaleProc = () => {
        try {
          if (proc.stdin && !proc.stdin.destroyed) {
            proc.stdin.write(process.platform === 'darwin' ? 'STOP\n' : 'MUTE 0\nSTOP\n');
            proc.stdin.end();
          }
          proc.kill('SIGTERM');
        } catch {
          // Ignore
        }
      };

      const startupTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (this.child === proc) {
            void this.stopCapture();
          } else {
            killStaleProc();
          }
          reject(
            new Error(
              'Timed out waiting for native audio tap to initialize. Check macOS System Audio Recording permissions.'
            )
          );
        }
      }, 10000);

      proc.stdout?.on('data', (chunk: Buffer) => {
        if (this.child !== proc || this.stopping || chunk.length === 0) return;
        this.emit('pcm', chunk);
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        if (this.child !== proc) return;
        this.stderrBuffer += chunk.toString('utf8');
        if (this.stderrBuffer.length > 8192) {
          this.stderrBuffer = this.stderrBuffer.slice(-4096);
        }
        let newlineIdx: number;
        while ((newlineIdx = this.stderrBuffer.indexOf('\n')) !== -1) {
          const line = this.stderrBuffer.slice(0, newlineIdx).trim();
          this.stderrBuffer = this.stderrBuffer.slice(newlineIdx + 1);
          if (!line) continue;

          try {
            const evt = JSON.parse(line) as Record<string, unknown>;
            if (evt.type === 'ready') {
              const tapFormat: TapFormat = {
                sampleRate: Number(evt.sampleRate) || 48000,
                channels: Number(evt.channels) || 2,
                format: evt.format === 's16le' ? 's16le' : 'f32le',
                muted: Boolean(evt.muted),
                targetPid: Number(evt.targetPid) || pid,
                tappedPids: Array.isArray(evt.tappedPids)
                  ? evt.tappedPids.map(Number)
                  : [pid],
                outputHwLatencyMs:
                  typeof evt.outputHwLatencyMs === 'number' ? evt.outputHwLatencyMs : undefined,
                outputTransport:
                  typeof evt.outputTransport === 'string' ? evt.outputTransport : undefined,
                outputDeviceName:
                  typeof evt.outputDeviceName === 'string' ? evt.outputDeviceName : undefined,
              };
              this.format = tapFormat;
              this.emit('ready', tapFormat);
              if (typeof tapFormat.outputHwLatencyMs === 'number') {
                this.emit('outputRouteChanged', {
                  outputHwLatencyMs: tapFormat.outputHwLatencyMs,
                  outputTransport: tapFormat.outputTransport || 'other',
                  outputDeviceName: tapFormat.outputDeviceName || 'Default Output',
                } satisfies OutputRouteInfo);
              }
              if (!settled) {
                settled = true;
                clearTimeout(startupTimeout);
                resolve(tapFormat);
              }
            } else if (evt.type === 'format_changed') {
              const nextSr = Number(evt.sampleRate) || this.format?.sampleRate || 48000;
              const nextCh = Number(evt.channels) || this.format?.channels || 2;
              const nextFmt: 'f32le' | 's16le' = evt.format === 's16le' ? 's16le' : 'f32le';
              if (this.format) {
                this.format.sampleRate = nextSr;
                this.format.channels = nextCh;
                this.format.format = nextFmt;
              }
              this.emit('formatChanged', {
                sampleRate: nextSr,
                channels: nextCh,
                format: nextFmt,
              });
            } else if (evt.type === 'mute_changed') {
              this.originalMuted = Boolean(evt.muted);
              this.emit(
                'muteChanged',
                this.originalMuted,
                typeof evt.note === 'string' ? evt.note : undefined
              );
            } else if (evt.type === 'output_route_changed') {
              const info: OutputRouteInfo = {
                outputHwLatencyMs: Number(evt.outputHwLatencyMs) || 15,
                outputTransport: String(evt.outputTransport || 'other'),
                outputDeviceName: String(evt.outputDeviceName || 'Default Output'),
              };
              if (this.format) {
                this.format.outputHwLatencyMs = info.outputHwLatencyMs;
                this.format.outputTransport = info.outputTransport;
                this.format.outputDeviceName = info.outputDeviceName;
              }
              this.emit('outputRouteChanged', info);
            } else if (evt.type === 'processes_updated') {
              const pids = Array.isArray(evt.tappedPids) ? evt.tappedPids.map(Number) : [];
              if (this.format) {
                this.format.tappedPids = pids;
              }
              this.emit('processesUpdated', pids);
            } else if (evt.type === 'error') {
              const err = new Error(String(evt.message || 'Unknown native audio tap error'));
              if (!settled) {
                settled = true;
                clearTimeout(startupTimeout);
                reject(err);
              } else {
                this.emit('error', err);
              }
            }
          } catch {
            // Non-JSON diagnostic line from OS audio subsystem
          }
        }
      });

      proc.on('error', (err) => {
        clearTimeout(startupTimeout);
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
        clearTimeout(startupTimeout);
        const isCurrent = this.child === proc;
        if (isCurrent) {
          this.child = null;
          this.format = null;
        }
        if (!settled) {
          settled = true;
          reject(
            new Error(
              `Native audio tap exited prematurely (code ${code ?? 'unknown'}). ${this.stderrBuffer.trim()}`
            )
          );
        }
        if (isCurrent) {
          this.emit('close', code);
        }
      });
    });
  }

  /**
   * Set original app volume in [0.0 .. 1.0]:
   * - 1.0 (unmuted): native hardware playback unmuted
   * - Muted or AI BGM mode: native hardware playback muted while renderer plays translated voice (+ optional AI BGM)
   */
  setOriginalVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.originalVolume = clamped;
    this.setOriginalMuted(clamped < 0.99);
  }

  /**
   * Toggle muting of the original application's audio output to speakers.
   * Safe to call dynamically while capturing.
   */
  setOriginalMuted(muted: boolean): void {
    this.originalMuted = muted;
    if (this.child && this.child.stdin && !this.child.stdin.destroyed) {
      this.child.stdin.write(muted ? 'MUTE 1\n' : 'MUTE 0\n');
    }
  }

  /**
   * Immediately unmute the target app and tear down the audio tap.
   * Safe to call from exit/crash fail-safe handlers.
   */
  async stopCapture(): Promise<void> {
    const proc = this.child;
    if (!proc) {
      this.targetPid = null;
      this.format = null;
      this.originalMuted = false;
      return;
    }

    this.stopping = true;
    this.originalMuted = false;

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        // On macOS, coreaudio_tap's STOP handler explicitly unmutes inside cleanup() without
        // forcing an unnecessary full CoreAudio tap rebuild right before destruction.
        proc.stdin.write(process.platform === 'darwin' ? 'STOP\n' : 'MUTE 0\nSTOP\n');
        proc.stdin.end();
      }
    } catch {
      // Ignore broken pipe during emergency teardown
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // Process already exited
        }
        resolve();
      }, 600);

      proc.once('close', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });

    if (this.child === proc) {
      this.child = null;
      this.targetPid = null;
      this.format = null;
    }
  }

  /**
   * Synchronous emergency fail-safe unmute for process exit / uncaughtException hooks.
   */
  emergencyRestoreSync(): void {
    const proc = this.child;
    if (!proc) return;
    this.stopping = true;
    this.originalMuted = false;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(process.platform === 'darwin' ? 'STOP\n' : 'MUTE 0\nSTOP\n');
        proc.stdin.end();
      }
    } catch {
      // Ignore
    }
    try {
      proc.kill('SIGTERM');
    } catch {
      // Ignore
    }
    this.child = null;
    this.targetPid = null;
    this.format = null;
  }

  isCapturing(): boolean {
    return this.child !== null;
  }

  getTargetPid(): number | null {
    return this.targetPid;
  }

  getOriginalVolume(): number {
    return this.originalVolume;
  }

  isOriginalMuted(): boolean {
    return this.originalMuted;
  }

  getFormat(): TapFormat | null {
    return this.format;
  }
}
