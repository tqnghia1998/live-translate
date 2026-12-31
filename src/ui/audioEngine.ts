import type {
  BgmAudioPayload,
  RawPassthroughAudioPayload,
  RawPassWindowPayload,
} from '../preload';

export interface WorkletQueueTelemetry {
  queueMs: number;
  hwOutMs: number;
  prePushWaitMs?: number;
  synthLatencyMs?: number;
  trimmedMs?: number;
  primed?: boolean;
}

const EMPTY_U8 = new Uint8Array(0);

/**
 * Native 24kHz Real-Time AudioWorklet Engine (+ Vis-Synced AI BGM Playback &
 * Cinema Mode 0ms-lip-sync same-target-language original voice passthrough).
 */
export class WebAudioPlaybackEngine {
  private translatedCtx: AudioContext | null = null;
  private translatedGain: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletReady = false;
  private workletInitPromise: Promise<void> | null = null;
  private pendingChunks: Array<{
    samples: Float32Array<ArrayBuffer>;
    synthLatencyMs?: number;
    alignPadMs?: number;
  }> = [];
  private onQueueDepth: ((info: WorkletQueueTelemetry) => void) | null = null;

  private bgmCtx: AudioContext | null = null;
  private bgmGain: GainNode | null = null;
  private bgmSampleRate = 48000;
  private bgWorkletNode: AudioWorkletNode | null = null;
  private bgWorkletReady = false;
  private bgWorkletInitPromise: Promise<void> | null = null;
  private videoBufferingGated = false;
  private bufferingGateTimer: number | null = null;
  private suspendTimer: number | null = null;
  private pendingBgmChunks: Array<{
    left: Float32Array<ArrayBuffer>;
    right: Float32Array<ArrayBuffer>;
    gain: number;
    capturedAtMs?: number;
    chunkDurMs: number;
  }> = [];
  private pendingRawChunks: Array<{
    left: Float32Array<ArrayBuffer>;
    right: Float32Array<ArrayBuffer>;
    endWallMs: number;
  }> = [];
  private pendingPassWindows: RawPassWindowPayload[] = [];
  private bgmByteRemainder: Uint8Array = EMPTY_U8;
  private rawByteRemainder: Uint8Array = EMPTY_U8;
  private bgTargetDelayMs = 25;
  private bgLastSentDelayMs = -1;
  private bgTargetGain = 0;
  private rawMixTargetGain = 0;
  // Default ~-5 dB (0.56 linear) so studio-mastered TTS (~-14 LUFS) matches Zoom/YouTube speech
  // levels (~-19 LUFS) instead of blasting full-scale 0 dBFS into headphones/AirPods.
  private translatedVolume = 0.56;

  setQueueDepthCallback(cb: (info: WorkletQueueTelemetry) => void): void {
    this.onQueueDepth = cb;
  }

  /** Pre-load the 24kHz speech AudioWorklet on Start so Chunk #1 has 0ms init pileup.
   *  Keep `bgmCtx` lazy until BGM or same-language raw passthrough actually arrives so
   *  Bluetooth AirPods in 24kHz HFP mode (Zoom) don't run an unnecessary second 48kHz stream. */
  warmUp(): void {
    this.cancelPendingSuspend();
    this.ensureTranslatedWorklet();
  }

  private cancelPendingSuspend(): void {
    if (this.suspendTimer !== null) {
      window.clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
  }

  /**
   * Suspends idle AudioContexts after Stop/Pause so CoreAudio stops waking the
   * 24 kHz + 48 kHz AudioWorklet threads (~560 wakeups/sec) while idle.
   */
  suspend(): void {
    this.cancelPendingSuspend();
    this.suspendTimer = window.setTimeout(() => {
      this.suspendTimer = null;
      if (this.translatedCtx && this.translatedCtx.state === 'running') {
        void this.translatedCtx.suspend().catch(() => {});
      }
      if (this.bgmCtx && this.bgmCtx.state === 'running') {
        void this.bgmCtx.suspend().catch(() => {});
      }
    }, 60);
  }

  dispose(): void {
    this.cancelPendingSuspend();
    if (this.bufferingGateTimer !== null) {
      window.clearTimeout(this.bufferingGateTimer);
      this.bufferingGateTimer = null;
    }
    this.flushAll();
    if (this.translatedCtx) {
      try {
        void this.translatedCtx.close();
      } catch {
        // Ignore
      }
      this.translatedCtx = null;
      this.translatedGain = null;
      this.workletNode = null;
      this.workletReady = false;
      this.workletInitPromise = null;
    }
    if (this.bgmCtx) {
      try {
        void this.bgmCtx.close();
      } catch {
        // Ignore
      }
      this.bgmCtx = null;
      this.bgmGain = null;
      this.bgWorkletNode = null;
      this.bgWorkletReady = false;
      this.bgWorkletInitPromise = null;
    }
  }

  /**
   * Synchronized Cinema Mode startup gate: holds both translated voice & BGM output silently at 0
   * while video is still behind the buffering overlay, then fades both in smoothly (25ms)
   * on the exact rAF tick Video Frame #0 renders so audio never plays early into a blank screen.
   */
  setVideoBufferingGate(gated: boolean): void {
    this.videoBufferingGated = gated;
    if (this.bgWorkletReady && this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({ type: 'gated', gated });
    }
    if (this.bufferingGateTimer !== null) {
      window.clearTimeout(this.bufferingGateTimer);
      this.bufferingGateTimer = null;
    }
    const targetTranslated = gated ? 0.0 : this.translatedVolume;
    const targetBgm = gated ? 0.0 : 1.0;
    const rampSec = gated ? 0.01 : 0.025;
    if (this.translatedCtx && this.translatedGain) {
      const now = this.translatedCtx.currentTime;
      this.translatedGain.gain.cancelScheduledValues(now);
      this.translatedGain.gain.setValueAtTime(this.translatedGain.gain.value, now);
      this.translatedGain.gain.linearRampToValueAtTime(targetTranslated, now + rampSec);
    }
    if (this.bgmCtx && this.bgmGain) {
      const now = this.bgmCtx.currentTime;
      this.bgmGain.gain.cancelScheduledValues(now);
      this.bgmGain.gain.setValueAtTime(this.bgmGain.gain.value, now);
      this.bgmGain.gain.linearRampToValueAtTime(targetBgm, now + rampSec);
    }
    if (gated) {
      this.bufferingGateTimer = window.setTimeout(() => {
        this.bufferingGateTimer = null;
        if (this.videoBufferingGated) {
          this.setVideoBufferingGate(false);
        }
      }, 4500);
    }
  }

  getHardwareOutputLatencyMs(): number {
    if (!this.translatedCtx) return 15;
    const base = typeof this.translatedCtx.baseLatency === 'number' ? this.translatedCtx.baseLatency : 0;
    const out =
      typeof this.translatedCtx.outputLatency === 'number' ? this.translatedCtx.outputLatency : 0;
    const totalMs = (base + out) * 1000;
    return Number.isFinite(totalMs) && totalMs > 0 ? totalMs : 15;
  }

  getBgmHardwareOutputLatencyMs(): number {
    if (!this.bgmCtx) return this.getHardwareOutputLatencyMs();
    const base = typeof this.bgmCtx.baseLatency === 'number' ? this.bgmCtx.baseLatency : 0;
    const out = typeof this.bgmCtx.outputLatency === 'number' ? this.bgmCtx.outputLatency : 0;
    const totalMs = (base + out) * 1000;
    return Number.isFinite(totalMs) && totalMs > 0 ? totalMs : 15;
  }

  private ensureTranslatedWorklet(): void {
    this.cancelPendingSuspend();
    if (!this.translatedCtx) {
      this.translatedCtx = new AudioContext({
        sampleRate: 24000,
        latencyHint: 'playback',
      });
      this.translatedGain = this.translatedCtx.createGain();
      this.translatedGain.gain.value = this.videoBufferingGated ? 0.0 : this.translatedVolume;
      this.translatedGain.connect(this.translatedCtx.destination);
    }
    if (this.translatedCtx.state === 'suspended') {
      void this.translatedCtx.resume();
    }
    if (!this.workletInitPromise) {
      const ctx = this.translatedCtx;
      this.workletInitPromise = ctx.audioWorklet
        .addModule('./pcm-worklet.js')
        .then(() => {
          const node = new AudioWorkletNode(ctx, 'pcm-speech-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [1],
          });
          if (this.translatedGain) {
            node.connect(this.translatedGain);
          }
          node.port.onmessage = (e) => {
            const msg = e.data as {
              type?: string;
              queueMs?: number;
              waitMs?: number;
              synthLatencyMs?: number;
              trimmedMs?: number;
              primed?: boolean;
            };
            if (msg?.type === 'enqueue' && typeof msg.queueMs === 'number') {
              this.onQueueDepth?.({
                queueMs: msg.queueMs,
                hwOutMs: this.getHardwareOutputLatencyMs(),
                prePushWaitMs: msg.waitMs,
                synthLatencyMs: msg.synthLatencyMs,
                primed: msg.primed,
              });
            } else if (msg?.type === 'queue' && typeof msg.queueMs === 'number') {
              this.onQueueDepth?.({
                queueMs: msg.queueMs,
                hwOutMs: this.getHardwareOutputLatencyMs(),
                trimmedMs: msg.trimmedMs,
                primed: msg.primed,
              });
            }
          };
          this.workletNode = node;
          this.workletReady = true;
          for (const chunk of this.pendingChunks) {
            node.port.postMessage(
              {
                type: 'pcm',
                samples: chunk.samples,
                synthLatencyMs: chunk.synthLatencyMs,
                alignPadMs: chunk.alignPadMs,
              },
              [chunk.samples.buffer]
            );
          }
          this.pendingChunks = [];
        })
        .catch((err) => {
          console.error('[AudioWorklet] Failed to initialize:', err);
          this.workletInitPromise = null;
        });
    }
  }

  private ensureBgWorklet(sampleRate: number): void {
    this.cancelPendingSuspend();
    const targetSr = sampleRate > 0 ? sampleRate : 48000;
    if (this.bgmCtx && this.bgmSampleRate !== targetSr) {
      try {
        void this.bgmCtx.close();
      } catch {
        // Ignore
      }
      this.bgmCtx = null;
      this.bgmGain = null;
      this.bgWorkletNode = null;
      this.bgWorkletReady = false;
      this.bgWorkletInitPromise = null;
      this.pendingBgmChunks = [];
      this.pendingRawChunks = [];
    }

    if (!this.bgmCtx) {
      this.bgmSampleRate = targetSr;
      this.bgmCtx = new AudioContext({
        sampleRate: targetSr,
        latencyHint: 'playback',
      });
      this.bgmGain = this.bgmCtx.createGain();
      this.bgmGain.gain.value = this.videoBufferingGated ? 0.0 : 1.0;
      this.bgmGain.connect(this.bgmCtx.destination);
    }
    if (this.bgmCtx.state === 'suspended') {
      void this.bgmCtx.resume();
    }
    if (!this.bgWorkletInitPromise) {
      const ctx = this.bgmCtx;
      this.bgWorkletInitPromise = ctx.audioWorklet
        .addModule('./bg-audio-worklet.js')
        .then(() => {
          const node = new AudioWorkletNode(ctx, 'bg-audio-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: { sampleRate: targetSr },
          });
          if (this.bgmGain) {
            node.connect(this.bgmGain);
          } else {
            node.connect(ctx.destination);
          }
          this.bgWorkletNode = node;
          this.bgWorkletReady = true;
          this.bgLastSentDelayMs = this.bgTargetDelayMs;
          node.port.postMessage({
            type: 'gated',
            gated: this.videoBufferingGated,
          });
          node.port.postMessage({
            type: 'config',
            delayMs: this.bgTargetDelayMs,
            gain: this.bgTargetGain,
            rawGain: this.rawMixTargetGain,
          });
          const flushNow = Date.now();
          for (const chunk of this.pendingBgmChunks) {
            const tailAgeMs =
              typeof chunk.capturedAtMs === 'number'
                ? Math.max(0, Math.min(4500, flushNow - (chunk.capturedAtMs + chunk.chunkDurMs)))
                : 0;
            node.port.postMessage(
              {
                type: 'pcm',
                left: chunk.left,
                right: chunk.right,
                gain: chunk.gain,
                tailAgeMs,
              },
              [chunk.left.buffer, chunk.right.buffer]
            );
          }
          this.pendingBgmChunks = [];
          for (const raw of this.pendingRawChunks) {
            const tailAgeMs = Math.max(0, Math.min(6500, flushNow - raw.endWallMs));
            node.port.postMessage(
              {
                type: 'rawPcm',
                left: raw.left,
                right: raw.right,
                endWallMs: raw.endWallMs,
                tailAgeMs,
              },
              [raw.left.buffer, raw.right.buffer]
            );
          }
          this.pendingRawChunks = [];
          for (const win of this.pendingPassWindows) {
            node.port.postMessage({
              type: 'passWindow',
              startWallMs: win.startWallMs,
              endWallMs: win.endWallMs,
            });
          }
          this.pendingPassWindows = [];
        })
        .catch((err) => {
          console.error('[BgAudioWorklet] Failed to initialize:', err);
          this.bgWorkletInitPromise = null;
        });
    }
  }

  setBackgroundDelayMs(delayMs: number): void {
    const clamped = Math.max(25, Math.min(6500, Math.round(delayMs)));
    this.bgTargetDelayMs = clamped;
    if (
      this.bgWorkletReady &&
      this.bgWorkletNode &&
      Math.abs(clamped - this.bgLastSentDelayMs) >= 15
    ) {
      this.bgLastSentDelayMs = clamped;
      this.bgWorkletNode.port.postMessage({ type: 'config', delayMs: clamped });
    }
  }

  setTranslatedVolume(gain: number): void {
    const clamped = Number.isFinite(gain) ? Math.max(0.05, Math.min(1.0, gain)) : 0.56;
    this.translatedVolume = clamped;
    if (this.translatedCtx && this.translatedGain && !this.videoBufferingGated) {
      const now = this.translatedCtx.currentTime;
      this.translatedGain.gain.cancelScheduledValues(now);
      this.translatedGain.gain.setValueAtTime(this.translatedGain.gain.value, now);
      this.translatedGain.gain.linearRampToValueAtTime(clamped, now + 0.02);
    }
  }

  setBackgroundGain(gain: number): void {
    this.bgTargetGain = Math.max(0, Math.min(1, gain));
    if (this.bgWorkletReady && this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({
        type: 'config',
        gain: this.bgTargetGain,
      });
    }
  }

  setRawMixGain(gain: number): void {
    this.rawMixTargetGain = Math.max(0, Math.min(1, gain));
    if (this.bgWorkletReady && this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({
        type: 'config',
        rawGain: this.rawMixTargetGain,
      });
    }
  }

  playTranslatedPcm24k(pcmBytes: Uint8Array, synthLatencyMs?: number, alignPadMs?: number): void {
    const sampleCount = Math.floor(pcmBytes.byteLength / 2);
    if (sampleCount === 0) return;

    this.ensureTranslatedWorklet();

    const samples = new Float32Array(sampleCount);
    const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }

    if (this.workletReady && this.workletNode) {
      this.workletNode.port.postMessage(
        { type: 'pcm', samples, synthLatencyMs, alignPadMs },
        [samples.buffer]
      );
    } else {
      this.pendingChunks.push({ samples, synthLatencyMs, alignPadMs });
    }
  }

  playBgmPcmFloat32(payload: BgmAudioPayload): void {
    if (payload.gain <= 0.01) return;
    this.bgTargetGain = payload.gain;
    const sr = payload.sampleRate || 48000;
    this.ensureBgWorklet(sr);

    const channels = Math.max(1, payload.channels);
    const bytesPerFrame = channels * 4;

    let combined = payload.pcmFloat32;
    if (this.bgmByteRemainder.byteLength > 0) {
      const merged = new Uint8Array(
        this.bgmByteRemainder.byteLength + payload.pcmFloat32.byteLength
      );
      merged.set(this.bgmByteRemainder, 0);
      merged.set(payload.pcmFloat32, this.bgmByteRemainder.byteLength);
      combined = merged;
    }

    const frames = Math.floor(combined.byteLength / bytesPerFrame);
    const consumedBytes = frames * bytesPerFrame;
    this.bgmByteRemainder =
      consumedBytes < combined.byteLength
        ? combined.slice(consumedBytes)
        : EMPTY_U8;
    if (frames === 0) return;

    const view = new DataView(combined.buffer, combined.byteOffset, consumedBytes);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    if (channels >= 2) {
      for (let f = 0; f < frames; f++) {
        const base = f * channels * 4;
        left[f] = view.getFloat32(base, true);
        right[f] = view.getFloat32(base + 4, true);
      }
    } else {
      for (let f = 0; f < frames; f++) {
        const s = view.getFloat32(f * 4, true);
        left[f] = s;
        right[f] = s;
      }
    }

    const chunkDurMs = (frames / sr) * 1000;

    if (this.bgWorkletReady && this.bgWorkletNode) {
      const tailAgeMs =
        typeof payload.capturedAtMs === 'number'
          ? Math.max(0, Math.min(4500, Date.now() - (payload.capturedAtMs + chunkDurMs)))
          : 0;
      this.bgWorkletNode.port.postMessage(
        {
          type: 'pcm',
          left,
          right,
          gain: payload.gain,
          tailAgeMs,
        },
        [left.buffer, right.buffer]
      );
    } else {
      this.pendingBgmChunks.push({
        left,
        right,
        gain: payload.gain,
        capturedAtMs: payload.capturedAtMs,
        chunkDurMs,
      });
      if (this.pendingBgmChunks.length > 200) {
        this.pendingBgmChunks.shift();
      }
    }
  }

  playRawPcmForPassthrough(payload: RawPassthroughAudioPayload): void {
    const sr = payload.sampleRate || 48000;
    this.ensureBgWorklet(sr);

    const channels = Math.max(1, payload.channels);
    const bytesPerSample = payload.format === 's16le' ? 2 : 4;
    const bytesPerFrame = channels * bytesPerSample;

    let combined = payload.pcmBytes;
    if (this.rawByteRemainder.byteLength > 0) {
      const merged = new Uint8Array(this.rawByteRemainder.byteLength + payload.pcmBytes.byteLength);
      merged.set(this.rawByteRemainder, 0);
      merged.set(payload.pcmBytes, this.rawByteRemainder.byteLength);
      combined = merged;
    }

    const frames = Math.floor(combined.byteLength / bytesPerFrame);
    const consumedBytes = frames * bytesPerFrame;
    this.rawByteRemainder =
      consumedBytes < combined.byteLength ? combined.slice(consumedBytes) : EMPTY_U8;
    if (frames === 0) return;

    const view = new DataView(combined.buffer, combined.byteOffset, consumedBytes);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    if (payload.format === 's16le') {
      if (channels >= 2) {
        for (let f = 0; f < frames; f++) {
          const base = f * channels * 2;
          left[f] = view.getInt16(base, true) / 32768;
          right[f] = view.getInt16(base + 2, true) / 32768;
        }
      } else {
        for (let f = 0; f < frames; f++) {
          const s = view.getInt16(f * 2, true) / 32768;
          left[f] = s;
          right[f] = s;
        }
      }
    } else if (channels >= 2) {
      for (let f = 0; f < frames; f++) {
        const base = f * channels * 4;
        left[f] = view.getFloat32(base, true);
        right[f] = view.getFloat32(base + 4, true);
      }
    } else {
      for (let f = 0; f < frames; f++) {
        const s = view.getFloat32(f * 4, true);
        left[f] = s;
        right[f] = s;
      }
    }

    if (this.bgWorkletReady && this.bgWorkletNode) {
      const tailAgeMs = Math.max(0, Math.min(6500, Date.now() - payload.endWallMs));
      this.bgWorkletNode.port.postMessage(
        {
          type: 'rawPcm',
          left,
          right,
          endWallMs: payload.endWallMs,
          tailAgeMs,
        },
        [left.buffer, right.buffer]
      );
    } else {
      this.pendingRawChunks.push({ left, right, endWallMs: payload.endWallMs });
      if (this.pendingRawChunks.length > 200) {
        this.pendingRawChunks.shift();
      }
    }
  }

  addRawPassWindow(win: RawPassWindowPayload): void {
    if (this.bgWorkletReady && this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({
        type: 'passWindow',
        startWallMs: win.startWallMs,
        endWallMs: win.endWallMs,
      });
    } else {
      this.pendingPassWindows.push(win);
      if (this.pendingPassWindows.length > 32) {
        this.pendingPassWindows.shift();
      }
    }
  }

  flushTranslated(): void {
    this.pendingChunks = [];
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'flush' });
    }
  }

  flushAll(): void {
    this.flushTranslated();
    this.flushOriginalAudio();
  }

  flushBgmOnly(): void {
    this.bgmByteRemainder = EMPTY_U8;
    this.pendingBgmChunks = [];
    this.bgTargetGain = 0;
    this.bgWorkletNode?.port.postMessage({ type: 'flushBgm' });
  }

  flushOriginalAudio(): void {
    this.bgmByteRemainder = EMPTY_U8;
    this.rawByteRemainder = EMPTY_U8;
    this.pendingBgmChunks = [];
    this.pendingRawChunks = [];
    this.pendingPassWindows = [];
    if (this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({ type: 'flush' });
    }
  }

  clearCinemaOriginalVoice(): void {
    this.rawByteRemainder = EMPTY_U8;
    this.pendingRawChunks = [];
    this.pendingPassWindows = [];
    this.bgWorkletNode?.port.postMessage({ type: 'flushRaw' });
  }
}
