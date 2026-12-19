import { AUDIO_CONFIG } from '../config/constants';
import { AudioResampler } from './resampler';

export interface VadResult {
  /** Ordered 20ms (640-byte) PCM frames to forward to Soniox STT */
  framesToSend: Buffer[];
  /** Whether voice activity is currently open */
  isSpeechActive: boolean;
  /** True on the exact frame where speech onset opened the gate */
  speechStarted: boolean;
  /**
   * True whenever voice energy rises after a natural >=240ms clause/sentence pause,
   * even in continuous streaming mode (non-gating; purely for continuous latency telemetry).
   */
  utteranceStarted: boolean;
  /** True on the exact frame where 1.5s hangover expired and digital silence suppression resumed */
  speechEnded: boolean;
  /** Normalized RMS amplitude [0..1] for UI audio level meter */
  rms: number;
}

export interface SilenceGateOptions {
  /** RMS threshold in [0..1] above which a frame counts as speech */
  rmsThreshold?: number;
  /** Number of 20ms frames retained in circular pre-roll buffer (5 = 100ms) */
  preRollFrames?: number;
  /** Number of silent 20ms frames kept open after speech drops (75 = 1.5s) */
  hangoverFrames?: number;
  /**
   * Continuous low-latency streaming mode: bypasses local energy threshold and streams
   * immediately on any non-zero audio (letting Soniox's built-in endpoint detection handle speech),
   * while still suppressing pure digital silence after 1.5s when media is paused.
   */
  continuousMode?: boolean;
}

/**
 * Energy-based Silence Gate (VAD) with a fixed-size 100ms circular pre-roll buffer
 * and 1.5s post-speech silence suppression.
 *
 * - Preserves the first 100ms before speech onset so initial syllables are never clipped.
 * - Suppresses pure digital silence after 1.5s (75 x 20ms frames) of inactivity.
 * - Supports `continuousMode` to bypass local energy thresholding for 0ms local trigger lag.
 */
export class SilenceGate {
  private readonly rmsThreshold: number;
  private readonly preRollCapacity: number;
  private readonly hangoverCapacity: number;
  private continuousMode: boolean;

  // True O(1) circular ring buffer for pre-roll frames
  private readonly preRollSlots: Array<Buffer | undefined>;
  private preRollWriteIdx = 0;
  private preRollCount = 0;

  private speaking = false;
  private hangoverRemaining = 0;

  // Non-gating continuous utterance-onset detector (tracks speech bursts even over background music)
  private noiseFloor = 0.004;
  private utteranceActive = false;
  private utteranceQuietFrames = 12;

  constructor(options?: SilenceGateOptions) {
    this.rmsThreshold = options?.rmsThreshold ?? AUDIO_CONFIG.VAD_RMS_THRESHOLD;
    this.preRollCapacity = options?.preRollFrames ?? AUDIO_CONFIG.VAD_PREROLL_FRAMES;
    this.hangoverCapacity = options?.hangoverFrames ?? AUDIO_CONFIG.VAD_HANGOVER_FRAMES;
    this.continuousMode = options?.continuousMode ?? false;
    this.preRollSlots = new Array<Buffer | undefined>(Math.max(0, this.preRollCapacity));
  }

  setContinuousMode(enabled: boolean): void {
    this.continuousMode = enabled;
  }

  isContinuousMode(): boolean {
    return this.continuousMode;
  }

  reset(): void {
    this.preRollSlots.fill(undefined);
    this.preRollWriteIdx = 0;
    this.preRollCount = 0;
    this.speaking = false;
    this.hangoverRemaining = 0;
    this.noiseFloor = 0.004;
    this.utteranceActive = false;
    this.utteranceQuietFrames = 12;
  }

  private detectUtteranceOnset(rms: number): boolean {
    // Slowly track background floor when level is near/below current floor
    if (rms < this.noiseFloor * 1.4) {
      this.noiseFloor = this.noiseFloor * 0.96 + rms * 0.04;
    } else {
      this.noiseFloor = this.noiseFloor * 0.998 + rms * 0.002;
    }
    this.noiseFloor = Math.max(0.002, Math.min(0.035, this.noiseFloor));

    const speechThreshold = Math.max(this.rmsThreshold, this.noiseFloor * 2.1);
    const isVoice = rms >= speechThreshold;

    if (isVoice) {
      const started = !this.utteranceActive && this.utteranceQuietFrames >= 12; // >=240ms pause
      this.utteranceActive = true;
      this.utteranceQuietFrames = 0;
      return started;
    }

    this.utteranceQuietFrames++;
    if (this.utteranceQuietFrames >= 12) {
      this.utteranceActive = false;
    }
    return false;
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  /**
   * Process one 20ms (640-byte) 16kHz Int16LE PCM frame.
   */
  processFrame(frame: Buffer): VadResult {
    const rms = AudioResampler.computeRms(frame);
    const utteranceStarted = this.detectUtteranceOnset(rms);
    const activeThreshold = this.continuousMode
      ? AUDIO_CONFIG.VAD_DIGITAL_SILENCE_EPSILON
      : this.rmsThreshold;
    const hasEnergy = rms >= activeThreshold;

    if (!this.speaking) {
      if (hasEnergy) {
        // Speech onset! Drain circular pre-roll buffer in strict chronological order + current frame
        this.speaking = true;
        this.hangoverRemaining = this.hangoverCapacity;
        const framesToSend = this.drainPreRoll();
        framesToSend.push(frame);
        return {
          framesToSend,
          isSpeechActive: true,
          speechStarted: true,
          utteranceStarted: true,
          speechEnded: false,
          rms,
        };
      }

      // Silence: write into circular pre-roll buffer in O(1)
      if (this.preRollCapacity > 0) {
        this.preRollSlots[this.preRollWriteIdx] = Buffer.from(frame);
        this.preRollWriteIdx = (this.preRollWriteIdx + 1) % this.preRollCapacity;
        if (this.preRollCount < this.preRollCapacity) {
          this.preRollCount++;
        }
      }

      return {
        framesToSend: [],
        isSpeechActive: false,
        speechStarted: false,
        utteranceStarted: false,
        speechEnded: false,
        rms,
      };
    }

    // Currently speaking
    if (hasEnergy) {
      this.hangoverRemaining = this.hangoverCapacity;
      return {
        framesToSend: [frame],
        isSpeechActive: true,
        speechStarted: false,
        utteranceStarted,
        speechEnded: false,
        rms,
      };
    }

    // In 1.5s inactivity hangover window
    this.hangoverRemaining--;
    if (this.hangoverRemaining <= 0) {
      this.speaking = false;
      return {
        framesToSend: [frame],
        isSpeechActive: false,
        speechStarted: false,
        utteranceStarted: false,
        speechEnded: true,
        rms,
      };
    }

    return {
      framesToSend: [frame],
      isSpeechActive: true,
      speechStarted: false,
      utteranceStarted,
      speechEnded: false,
      rms,
    };
  }

  private drainPreRoll(): Buffer[] {
    if (this.preRollCount === 0 || this.preRollCapacity === 0) return [];
    const out: Buffer[] = [];
    const startIdx =
      (this.preRollWriteIdx - this.preRollCount + this.preRollCapacity) % this.preRollCapacity;
    for (let i = 0; i < this.preRollCount; i++) {
      const idx = (startIdx + i) % this.preRollCapacity;
      const buf = this.preRollSlots[idx];
      if (buf) out.push(buf);
      this.preRollSlots[idx] = undefined;
    }
    this.preRollWriteIdx = 0;
    this.preRollCount = 0;
    return out;
  }
}
