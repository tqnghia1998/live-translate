export const AUDIO_SYNC_OFFSET_MIN_MS = -2000;
export const AUDIO_SYNC_OFFSET_MAX_MS = 2000;
export const AUDIO_SYNC_OFFSET_STEP_MS = 500;
export const MAX_VIDEO_QUEUE_DELAY_MS = 6500;
export const MIN_VALID_LATENCY_MS = 400;
export const MAX_VALID_LATENCY_MS = 4500;

export function isValidTranslationLatencyMs(value: number | undefined): value is number {
  return typeof value === 'number' &&
    value >= MIN_VALID_LATENCY_MS && value <= MAX_VALID_LATENCY_MS;
}

export type SyncPillSeverity = 'synced' | 'lag';

/**
 * Time-hysteresis (dwell) filter for the top-bar lip-sync status badge.
 * Stays calmly in `synced` through brief startup slews or transient fast-speaker
 * bursts and only surfaces `Off sync` (`lag`) when drift remains >= 450ms for 6s.
 */
export class SyncSeverityDwellTracker {
  private severity: SyncPillSeverity = 'synced';
  private lagSinceMs: number | null = null;

  constructor(
    private readonly options = {
      lagEnterMs: 450,
      lagRecoverMs: 320,
      lagDwellMs: 6000,
    }
  ) {}

  reset(): void {
    this.severity = 'synced';
    this.lagSinceMs = null;
  }

  update(absDeltaMs: number, nowMs = performance.now()): SyncPillSeverity {
    const abs = Number.isFinite(absDeltaMs) ? Math.abs(absDeltaMs) : 0;
    const o = this.options;

    if (this.severity === 'lag') {
      if (abs <= o.lagRecoverMs) {
        this.reset();
      }
      return this.severity;
    }

    if (abs >= o.lagEnterMs) {
      if (this.lagSinceMs === null) this.lagSinceMs = nowMs;
      if (nowMs - this.lagSinceMs >= o.lagDwellMs) {
        this.severity = 'lag';
      }
    } else {
      this.lagSinceMs = null;
    }

    return this.severity;
  }
}

export function formatAudioSyncOffset(ms: number): string {
  const rounded = Math.round(ms);
  if (rounded === 0) return '0.0s';
  const sign = rounded > 0 ? '+' : '-';
  return `${sign}${(Math.abs(rounded) / 1000).toFixed(1)}s`;
}

export interface LipSyncBreakdown {
  translationMs: number;
  playoutMs: number;
  livePlayoutWaitMs: number;
  liveQueueMs: number;
  hwOutMs: number;
  audioSyncOffsetMs: number;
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
  private readonly manualOffsetMaxSlewMsPerSec = 900;
  private readonly warmupDurationMs = 12_000;

  // Paired exact per-phrase end-to-end audio delay: (tap + synthLatency + clampedPrePushWait + hwOut)
  private combinedAudioWindow: number[] = [];
  private latencyWindow: number[] = [];
  private smoothedAudioMsEma: number | null = null;
  private expectedTtsProvider: 'soniox' | 'inworld' = 'soniox';
  private priorTranslationLatencyMs = 2450;
  private audioSyncOffsetMs = 0;
  private manualOffsetBurstUntilPerf = 0;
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

  setExpectedTtsProvider(provider: 'soniox' | 'inworld'): void {
    if (provider === this.expectedTtsProvider) return;
    this.expectedTtsProvider = provider;
    // Reset default startup prior when switching TTS engine (Inworld TTS-2 Flash is ~350-400ms faster than Soniox TTS)
    this.priorTranslationLatencyMs = provider === 'inworld' ? 2050 : 2450;
    this.clearLatencySamples();
  }

  private clearLatencySamples(): void {
    this.combinedAudioWindow = [];
    this.latencyWindow = [];
    this.smoothedAudioMsEma = null;
  }

  resetForNewRun(preserveLearnedPrior = true): void {
    // Carry over learned steady-state translation latency across runs
    if (preserveLearnedPrior && this.latencyWindow.length >= 4) {
      const learned = Math.round(this.medianOf(this.latencyWindow, this.priorTranslationLatencyMs));
      if (isValidTranslationLatencyMs(learned)) {
        this.priorTranslationLatencyMs = learned;
      }
    }
    this.hasInitialLock = false;
    this.runStartedAtPerf = performance.now();
    this.clearLatencySamples();
    this.liveQueueMs = 0;
    this.lastPlayoutWaitMs = 80;
    this.visualBiasMsEma = 0;
    this.visualDelayMsEma = null;
  }

  getAudioSyncOffsetMs(): number {
    return this.audioSyncOffsetMs;
  }

  /**
   * Manual source A/V skew compensation in ms (negative = shift audio earlier by delaying video
   * more, e.g. -1000ms for a Zoom screen share whose audio arrives 1s late; positive = shift audio
   * later by delaying video less).
   */
  setAudioSyncOffsetMs(ms: number): number {
    const clamped = Number.isFinite(ms)
      ? Math.max(AUDIO_SYNC_OFFSET_MIN_MS, Math.min(AUDIO_SYNC_OFFSET_MAX_MS, Math.round(ms)))
      : 0;
    if (clamped !== this.audioSyncOffsetMs) {
      this.audioSyncOffsetMs = clamped;
      this.manualOffsetBurstUntilPerf = performance.now() + 2500;
    }
    return this.audioSyncOffsetMs;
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
    if (!isValidTranslationLatencyMs(latencyMs)) return;
    this.latencyWindow.push(latencyMs);
    if (this.latencyWindow.length > 11) this.latencyWindow.shift();

    // If running in headless/E2E mode without a WebAudio worklet, update smoothedAudioMsEma directly
    if (this.headless) {
      const priorTotal = this.computePriorTotalAudioMs();
      const effective =
        this.latencyWindow.length < 3
          ? [this.priorTranslationLatencyMs, ...this.latencyWindow]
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
      if (isValidTranslationLatencyMs(synthLatencyMs)) {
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
    decodeLeadAbsorbed = true,
    dtMs?: number
  ): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 8000) return;
    this.visualDelayMsEma =
      this.visualDelayMsEma === null ? ms : this.visualDelayMsEma * 0.75 + ms * 0.25;
    if (typeof poppedTargetDelayMs === 'number' && Number.isFinite(poppedTargetDelayMs)) {
      const modeled =
        poppedTargetDelayMs +
        this.videoDisplayOverheadMs +
        (decodeLeadAbsorbed ? 0 : this.decodeMsEma);
      const residual = Math.max(-100, Math.min(200, ms - modeled));
      // Use time-constant EMA (~135ms) when dtMs is provided so 12.5 Hz Sticky stats and
      // 30/60/120 Hz Cinema frames converge at the exact same speed.
      const alpha =
        typeof dtMs === 'number' && Number.isFinite(dtMs) && dtMs > 0
          ? 1 - Math.exp(-Math.max(8, Math.min(200, dtMs)) / 135)
          : 0.12;
      this.visualBiasMsEma = this.visualBiasMsEma * (1 - alpha) + residual * alpha;
    }
  }

  private computePriorTotalAudioMs(): number {
    return (
      this.audioTapOverheadMs +
      this.priorTranslationLatencyMs +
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
        ? [this.priorTranslationLatencyMs, ...this.latencyWindow]
        : this.latencyWindow;
    return this.medianOf(effective, this.priorTranslationLatencyMs);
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
      Math.min(
        MAX_VIDEO_QUEUE_DELAY_MS,
        Math.round(totalAudioMs - this.audioSyncOffsetMs - totalVideoOverheadMs)
      )
    );
    const liveVisualDelayMs =
      this.visualDelayMsEma !== null
        ? Math.round(this.visualDelayMsEma)
        : Math.round((currentQueueDelayMs ?? targetQueueDelayMs) + totalVideoOverheadMs);
    const avDeltaMs = liveAudioDelayMs - this.audioSyncOffsetMs - liveVisualDelayMs;
    return {
      translationMs,
      playoutMs,
      livePlayoutWaitMs,
      liveQueueMs,
      hwOutMs,
      audioSyncOffsetMs: this.audioSyncOffsetMs,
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
    const nowPerf = performance.now();
    const inManualBurst = nowPerf < this.manualOffsetBurstUntilPerf;
    const inWarmup = nowPerf - this.runStartedAtPerf < this.warmupDurationMs;
    const slewCap = inManualBurst
      ? this.manualOffsetMaxSlewMsPerSec
      : inWarmup && absErr > 120
        ? this.warmupMaxSlewMsPerSec
        : absErr > 350
          ? this.largeDriftMaxSlewMsPerSec
          : this.maxSlewMsPerSec;
    const gain = inManualBurst ? 1.5 : inWarmup ? 0.85 : 0.65;
    const slew = Math.min(slewCap, Math.max(this.minSlewMsPerSec, absErr * gain));
    // Keep fractional ms step so 120 Hz ProMotion displays don't clamp 0.375ms -> 1ms/tick (120 ms/s!)
    const maxStep = (slew * Math.max(0, dtMs)) / 1000;
    return absErr <= maxStep ? target : currentDelayMs + Math.sign(err) * maxStep;
  }
}
