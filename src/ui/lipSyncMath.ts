export type LipSyncTtsProvider = 'soniox' | 'cartesia' | 'elevenlabs' | 'gemini-sts';

export interface LipSyncBreakdown {
  translationMs: number;
  playoutMs: number;
  livePlayoutWaitMs: number;
  liveQueueMs: number;
  hwOutMs: number;
  totalAudioMs: number;
  liveAudioDelayMs: number;
  liveVisualDelayMs: number;
  avDeltaMs: number;
  transitMs: number;
  decodeMs: number;
  visualBiasMs: number;
  totalVideoOverheadMs: number;
  targetQueueDelayMs: number;
  samples: number;
  outputDeviceLabel: string;
}

/**
 * Shared real-time A/V Lip-Sync controller used by BOTH the Electron renderer (`src/ui/renderer.ts`)
 * and the live YouTube E2E harness (`scripts/e2e-youtube.mjs`) so production and tests share
 * one exact mathematical model with zero divergence.
 */
export class LiveLipSyncMath {
  private readonly audioTapOverheadMs = 25;
  // Post-drawImage compositor/vsync + ScreenCaptureKit grab constant (~30ms)
  private readonly videoDisplayOverheadMs = 30;
  private readonly defaultPlayoutWaitMs = 80;
  private readonly deadbandMs = 35;
  private readonly minSlewMsPerSec = 45;
  private readonly maxSlewMsPerSec = 140;
  private readonly largeDriftMaxSlewMsPerSec = 260;
  private readonly warmupMaxSlewMsPerSec = 420;
  private readonly warmupDurationMs = 12_000;

  // Paired exact per-phrase end-to-end audio delay: (tap + synthLatency + clampedPrePushWait + hwOut)
  private combinedAudioWindow: number[] = [];
  private latencyWindow: number[] = [];
  private latencyWindowProvider: LipSyncTtsProvider = 'soniox';
  private smoothedAudioMsEma: number | null = null;
  private activeProvider: LipSyncTtsProvider = 'soniox';
  private fallbackTranslationLatencyMs = 2450;
  private liveQueueMs = 0;
  private lastPlayoutWaitMs = 80;
  private webAudioHwMs = 0;
  private nativeOutputHwFloorMs = 15;
  private audioOutputHwMs = 20;
  private outputDeviceLabel = '';
  private videoTransitMsEma = 25;
  private decodeMsEma = 8;
  private visualBiasMsEma = 0;
  private visualDelayMsEma: number | null = null;
  private hasInitialLock = false;
  private readonly headless: boolean;
  private runStartedAtPerf = performance.now();

  constructor(options?: { headless?: boolean }) {
    this.headless = options?.headless === true;
  }

  /**
   * Switch TTS provider prior cleanly. Clears stale samples from the old provider so
   * switching Soniox <-> Cartesia (idle, live, or via HTTP 402 fallback) never contaminates
   * the new provider's delay model or gets overwritten on `resetForNewRun()`.
   */
  setProviderPrior(provider: LipSyncTtsProvider): void {
    if (provider === this.activeProvider) return;
    this.activeProvider = provider;
    this.fallbackTranslationLatencyMs =
      provider === 'gemini-sts'
        ? 1400
        : provider === 'cartesia'
          ? 1550
          : provider === 'elevenlabs'
            ? 1650
            : 2450;
    this.latencyWindowProvider = provider;
    this.combinedAudioWindow = [];
    this.latencyWindow = [];
    this.smoothedAudioMsEma = null;
    this.hasInitialLock = false;
    this.runStartedAtPerf = performance.now();
  }

  resetForNewRun(preserveLearnedPrior = true): void {
    // Only carry over learned steady-state latency from the SAME TTS provider
    if (
      preserveLearnedPrior &&
      this.latencyWindowProvider === this.activeProvider &&
      this.latencyWindow.length >= 4
    ) {
      const learned = Math.round(this.medianOf(this.latencyWindow, this.fallbackTranslationLatencyMs));
      if (learned >= 900 && learned <= 3600) {
        this.fallbackTranslationLatencyMs = learned;
      }
    }
    this.hasInitialLock = false;
    this.runStartedAtPerf = performance.now();
    this.combinedAudioWindow = [];
    this.latencyWindow = [];
    this.latencyWindowProvider = this.activeProvider;
    this.smoothedAudioMsEma = null;
    this.liveQueueMs = 0;
    this.lastPlayoutWaitMs = 80;
    this.visualBiasMsEma = 0;
    this.visualDelayMsEma = null;
  }

  recordOutputRoute(info: {
    outputHwLatencyMs: number;
    outputTransport: string;
    outputDeviceName: string;
  }): void {
    if (Number.isFinite(info.outputHwLatencyMs) && info.outputHwLatencyMs >= 0 && info.outputHwLatencyMs <= 600) {
      this.nativeOutputHwFloorMs = info.outputHwLatencyMs;
      // Preserve WebAudio baseLatency+outputLatency if already measured higher than CoreAudio floor
      const effectiveHw = Math.max(this.webAudioHwMs, this.nativeOutputHwFloorMs);
      this.audioOutputHwMs = effectiveHw;
    }
    this.outputDeviceLabel = info.outputDeviceName || '';
  }

  recordTranslationLatency(latencyMs: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 600 || latencyMs > 4500) return;
    this.latencyWindowProvider = this.activeProvider;
    this.latencyWindow.push(latencyMs);
    if (this.latencyWindow.length > 11) this.latencyWindow.shift();

    // If running in headless/E2E mode without a WebAudio worklet, update smoothedAudioMsEma directly
    if (this.headless) {
      const priorTotal = this.computePriorTotalAudioMs();
      const effective =
        this.latencyWindow.length < 3
          ? [this.fallbackTranslationLatencyMs, ...this.latencyWindow]
          : this.latencyWindow;
      const medLat = this.medianOf(effective, latencyMs);
      const total =
        this.audioTapOverheadMs + medLat + this.defaultPlayoutWaitMs + Math.round(this.audioOutputHwMs);
      const base = this.smoothedAudioMsEma ?? priorTotal;
      const alpha =
        this.latencyWindow.length === 1 ? 0.55 : this.latencyWindow.length === 2 ? 0.72 : 0.42;
      let delta = (total - base) * alpha;
      if (this.latencyWindow.length === 1) {
        delta = Math.max(-320, Math.min(320, delta));
      }
      this.smoothedAudioMsEma = base + delta;
    }
  }

  recordAudioPlayoutQueue(
    queueMs: number,
    hwOutMs?: number,
    prePushWaitMs?: number,
    synthLatencyMs?: number
  ): void {
    if (Number.isFinite(queueMs) && queueMs >= 0 && queueMs <= 30_000) {
      this.liveQueueMs = Math.round(queueMs);
    }
    if (typeof hwOutMs === 'number' && Number.isFinite(hwOutMs) && hwOutMs >= 0 && hwOutMs <= 600) {
      this.webAudioHwMs = hwOutMs;
      const effectiveHw = Math.max(hwOutMs, this.nativeOutputHwFloorMs);
      this.audioOutputHwMs = this.audioOutputHwMs * 0.8 + effectiveHw * 0.2;
    }
    if (typeof prePushWaitMs === 'number' && Number.isFinite(prePushWaitMs) && prePushWaitMs >= 0) {
      // Bound wait contribution to <= 550ms so temporary monologue bursts never whipsaw video delay
      const clampedWait = Math.max(80, Math.min(550, Math.round(prePushWaitMs)));
      this.lastPlayoutWaitMs = clampedWait;
      if (
        typeof synthLatencyMs === 'number' &&
        Number.isFinite(synthLatencyMs) &&
        synthLatencyMs >= 600 &&
        synthLatencyMs <= 4500
      ) {
        const pairedTotal =
          this.audioTapOverheadMs + synthLatencyMs + clampedWait + Math.round(this.audioOutputHwMs);
        if (pairedTotal >= 500 && pairedTotal <= 5000) {
          this.combinedAudioWindow.push(pairedTotal);
          if (this.combinedAudioWindow.length > 11) this.combinedAudioWindow.shift();
          const priorTotal = this.computePriorTotalAudioMs();
          // Prior-anchored warmup median (samples 1–2): rejects single wild Phrase #1 outliers while
          // locking within ~100ms by Phrase #2 (instead of taking 4-5 phrases / ~10s!).
          const effectiveWindow =
            this.combinedAudioWindow.length < 3
              ? [priorTotal, ...this.combinedAudioWindow]
              : this.combinedAudioWindow;
          const med = this.medianOf(effectiveWindow, pairedTotal);
          const base = this.smoothedAudioMsEma ?? priorTotal;
          // During warmup (samples 1-2), react quickly UPWARD so slower translations catch up fast,
          // but damp DOWNWARD drops (0.25) so brief 1-word greetings ("Hello.") never yank Cinema Vis
          // prematurely below normal full-sentence translation latency (alignPadMs handles early phrases!).
          const isWarmup = this.combinedAudioWindow.length <= 2;
          const alpha =
            isWarmup && med < base
              ? 0.25
              : this.combinedAudioWindow.length === 1
                ? 0.55
                : this.combinedAudioWindow.length === 2
                  ? 0.72
                  : 0.4;
          let delta = (med - base) * alpha;
          if (this.combinedAudioWindow.length === 1) {
            delta = Math.max(-220, Math.min(320, delta));
          }
          this.smoothedAudioMsEma = base + delta;
        }
      }
    } else if (queueMs === 0) {
      this.lastPlayoutWaitMs = 80;
    }
  }

  recordVideoTransitMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 800) return;
    this.videoTransitMsEma = this.videoTransitMsEma * 0.85 + ms * 0.15;
  }

  recordDecodeMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 500) return;
    this.decodeMsEma = this.decodeMsEma * 0.8 + ms * 0.2;
  }

  /**
   * Record measured visual delay for a rendered frame.
   * When `decodeLeadAbsorbed === true` (production renderer using `DECODE_LEAD_MS = 35ms` pre-decode),
   * decode time is already absorbed before `presentAtPerf`, so `modeled` omits `decodeMsEma` (zero double-counting!).
   */
  recordVisualDelayMs(
    ms: number,
    poppedTargetDelayMs?: number,
    decodeLeadAbsorbed = true
  ): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 6000) return;
    this.visualDelayMsEma =
      this.visualDelayMsEma === null ? ms : this.visualDelayMsEma * 0.75 + ms * 0.25;
    if (typeof poppedTargetDelayMs === 'number' && Number.isFinite(poppedTargetDelayMs)) {
      const modeled =
        poppedTargetDelayMs +
        this.videoDisplayOverheadMs +
        (decodeLeadAbsorbed ? 0 : this.decodeMsEma);
      const residual = Math.max(-100, Math.min(200, ms - modeled));
      this.visualBiasMsEma = this.visualBiasMsEma * 0.88 + residual * 0.12;
    }
  }

  private computePriorTotalAudioMs(): number {
    return (
      this.audioTapOverheadMs +
      this.fallbackTranslationLatencyMs +
      this.defaultPlayoutWaitMs +
      Math.round(this.audioOutputHwMs)
    );
  }

  private medianOf(arr: number[], fallback: number): number {
    if (arr.length === 0) return fallback;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  getMedianTranslationMs(): number {
    const effective =
      this.latencyWindow.length > 0 && this.latencyWindow.length < 3
        ? [this.fallbackTranslationLatencyMs, ...this.latencyWindow]
        : this.latencyWindow;
    return this.medianOf(effective, this.fallbackTranslationLatencyMs);
  }

  getBreakdown(currentQueueDelayMs?: number, decodeLeadAbsorbed = true): LipSyncBreakdown {
    const translationMs = Math.round(this.getMedianTranslationMs());
    const hwOutMs = Math.round(this.audioOutputHwMs);
    const fallbackTotalAudioMs =
      this.audioTapOverheadMs + translationMs + this.defaultPlayoutWaitMs + hwOutMs;
    const totalAudioMs = Math.round(
      this.smoothedAudioMsEma ?? this.medianOf(this.combinedAudioWindow, fallbackTotalAudioMs)
    );
    // Honest playout contribution so tooltip terms (tap + translate + playout + hwOut) sum cleanly to totalAudioMs
    const playoutMs = Math.max(0, totalAudioMs - this.audioTapOverheadMs - translationMs - hwOutMs);
    // Surface severe real worklet queue buildup (>700ms) honestly in perceived liveAudioDelayMs
    // without yanking the target video queue on brief spikes.
    const severeBacklogMs = Math.max(0, this.liveQueueMs - 700);
    const liveAudioDelayMs = totalAudioMs + Math.round(severeBacklogMs * 0.5);
    const liveQueueMs = this.liveQueueMs;
    const livePlayoutWaitMs = Math.round(this.lastPlayoutWaitMs);
    const transitMs = Math.round(this.videoTransitMsEma);
    const decodeMs = Math.round(this.decodeMsEma);
    const visualBiasMs = Math.round(this.visualBiasMsEma);
    const totalVideoOverheadMs =
      this.videoDisplayOverheadMs + (decodeLeadAbsorbed ? 0 : decodeMs) + visualBiasMs;
    const targetQueueDelayMs = Math.max(
      0,
      Math.min(4500, Math.round(totalAudioMs - totalVideoOverheadMs))
    );
    const liveVisualDelayMs =
      this.visualDelayMsEma !== null
        ? Math.round(this.visualDelayMsEma)
        : Math.round((currentQueueDelayMs ?? targetQueueDelayMs) + totalVideoOverheadMs);
    const avDeltaMs = liveAudioDelayMs - liveVisualDelayMs;
    return {
      translationMs,
      playoutMs,
      livePlayoutWaitMs,
      liveQueueMs,
      hwOutMs,
      totalAudioMs,
      liveAudioDelayMs,
      liveVisualDelayMs,
      avDeltaMs,
      transitMs,
      decodeMs,
      visualBiasMs,
      totalVideoOverheadMs,
      targetQueueDelayMs,
      samples: this.combinedAudioWindow.length || this.latencyWindow.length,
      outputDeviceLabel: this.outputDeviceLabel,
    };
  }

  stepAutoDelay(
    currentDelayMs: number,
    dtMs: number,
    allowInitialSnap = true,
    decodeLeadAbsorbed = true
  ): number {
    const target = this.getBreakdown(currentDelayMs, decodeLeadAbsorbed).targetQueueDelayMs;
    // Wait for paired worklet sample when AudioWorklet is active so we never lock prematurely on un-paired latencyWindow
    const readyForLock = this.headless
      ? this.latencyWindow.length >= 1
      : this.combinedAudioWindow.length >= 1;
    if (!this.hasInitialLock && readyForLock) {
      this.hasInitialLock = true;
      if (allowInitialSnap) {
        return target;
      }
    }
    const err = target - currentDelayMs;
    const absErr = Math.abs(err);
    if (absErr < this.deadbandMs) return currentDelayMs;
    const inWarmup = performance.now() - this.runStartedAtPerf < this.warmupDurationMs;
    const slewCap =
      inWarmup && absErr > 120
        ? this.warmupMaxSlewMsPerSec
        : absErr > 350
          ? this.largeDriftMaxSlewMsPerSec
          : this.maxSlewMsPerSec;
    const gain = inWarmup ? 0.85 : 0.65;
    const slew = Math.min(slewCap, Math.max(this.minSlewMsPerSec, absErr * gain));
    const maxStep = Math.max(1, (slew * Math.max(0, dtMs)) / 1000);
    return absErr <= maxStep ? target : currentDelayMs + Math.sign(err) * maxStep;
  }
}
