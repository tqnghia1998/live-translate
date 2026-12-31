export type SoundMode = 'mute' | 'mix' | 'bgm';

export interface PlaybackSettings {
  playTranslatedVoice: boolean;
  originalMuted: boolean;
  /** AI Neural Vocal Separator (UVR-MDX-NET): remove human speech while keeping full-quality BGM & SFX */
  removeVoiceOnly: boolean;
  /** Continuous raw original stereo mix through Ring B (zero AI vocal removal; exact lip-sync in Cinema/Sticky) */
  mixOriginal?: boolean;
  originalVolume: number; // 0.0 (mute) .. 1.0 (full BGM / Mix original)
  continuousStream: boolean; // Bypass local energy VAD (only suppress pure digital silence)
}

export function readSoundMode(value: unknown): SoundMode {
  if (value === 'bgm') return 'bgm';
  if (value === 'mix') return 'mix';
  return 'mute';
}

export function readBgmVolume(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1.0;
  return Math.max(0.1, Math.min(1, value));
}

export function readMixVolume(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0.8;
  return Math.max(0.1, Math.min(1, value));
}

/**
 * Coordinates translated audio playback state and original-app Mute vs AI BGM Vocal Removal mode.
 *
 * Audio routing architecture:
 * - `originalMuted || originalVolume <= 0.01` (default):
 *     Native OS tap uses `.muted`; original app is completely silent in speakers, BGM gain = 0,
 *     and the local AI vocal separator worker is never started unless the user enables Keep BGM.
 * - `removeVoiceOnly === true` (`!originalMuted && originalVolume > 0.01`):
 *     Native OS tap uses `.muted`; main-process `AiVocalSeparator` worker (`UVR-MDX-NET-Inst_HQ_4.onnx`)
 *     separates clean instrumental BGM/SFX and streams timestamped stereo PCM to the renderer
 *     `bg-audio-worklet.js` (synced to Cinema Vis delay) scaled by `originalVolume`.
 * - `!originalMuted && !removeVoiceOnly`:
 *     Native OS tap uses `.unmuted`; original app plays directly to speakers, BGM gain = 0.
 */
export class PlaybackController {
  private settings: PlaybackSettings = {
    playTranslatedVoice: true,
    originalMuted: true,
    removeVoiceOnly: false,
    mixOriginal: false,
    originalVolume: 0,
    continuousStream: true,
  };
  private preferredBgmVolume = 1.0;
  private preferredMixVolume = 0.8;

  getSettings(): PlaybackSettings {
    return { ...this.settings };
  }

  getSoundMode(): SoundMode {
    if (this.settings.removeVoiceOnly && !this.settings.originalMuted) return 'bgm';
    if (this.settings.mixOriginal && !this.settings.originalMuted) return 'mix';
    return 'mute';
  }

  getPreferredBgmVolume(): number {
    return this.preferredBgmVolume;
  }

  getPreferredMixVolume(): number {
    return this.preferredMixVolume;
  }

  restoreSoundPreference(mode: SoundMode, bgmVolume?: number, mixVolume?: number): PlaybackSettings {
    if (bgmVolume !== undefined) {
      this.preferredBgmVolume = readBgmVolume(bgmVolume);
    }
    if (mixVolume !== undefined) {
      this.preferredMixVolume = readMixVolume(mixVolume);
    }
    const vol =
      mode === 'bgm'
        ? this.preferredBgmVolume
        : mode === 'mix'
          ? this.preferredMixVolume
          : undefined;
    return this.setSoundMode(mode, vol);
  }

  setPlayTranslatedVoice(enabled: boolean): PlaybackSettings {
    this.settings.playTranslatedVoice = enabled;
    return this.getSettings();
  }

  setOriginalMuted(muted: boolean): PlaybackSettings {
    this.settings.originalMuted = muted;
    if (muted) {
      this.settings.removeVoiceOnly = false;
      this.settings.mixOriginal = false;
      if (this.settings.originalVolume >= 0.99) {
        this.settings.originalVolume = 0;
      }
    } else if (this.settings.originalVolume <= 0.01) {
      this.settings.originalVolume = this.preferredBgmVolume;
    }
    return this.getSettings();
  }

  setRemoveVoiceOnly(enabled: boolean): PlaybackSettings {
    this.settings.removeVoiceOnly = enabled;
    if (enabled) {
      this.settings.mixOriginal = false;
      this.settings.originalMuted = false;
      if (this.settings.originalVolume <= 0.01) {
        this.settings.originalVolume = this.preferredBgmVolume;
      }
    }
    return this.getSettings();
  }

  /**
   * Atomically switch between Mute, Mix, and AI BGM mode (prevents 2-IPC races where a
   * trailing volume update could unmute raw original speakers while UI shows Mute).
   */
  setSoundMode(mode: SoundMode, volume?: number): PlaybackSettings {
    if (mode === 'mute') {
      this.settings.originalMuted = true;
      this.settings.removeVoiceOnly = false;
      this.settings.mixOriginal = false;
      this.settings.originalVolume = 0;
    } else if (mode === 'mix') {
      this.settings.removeVoiceOnly = false;
      this.settings.mixOriginal = true;
      this.settings.originalMuted = false;
      const vol =
        typeof volume === 'number' && Number.isFinite(volume)
          ? Math.max(0.1, Math.min(1, volume))
          : this.preferredMixVolume;
      this.preferredMixVolume = vol;
      this.settings.originalVolume = vol;
    } else {
      this.settings.removeVoiceOnly = true;
      this.settings.mixOriginal = false;
      this.settings.originalMuted = false;
      const vol =
        typeof volume === 'number' && Number.isFinite(volume)
          ? Math.max(0.1, Math.min(1, volume))
          : this.preferredBgmVolume;
      this.preferredBgmVolume = vol;
      this.settings.originalVolume = vol;
    }
    return this.getSettings();
  }

  setOriginalVolume(volume: number): PlaybackSettings {
    const clamped = Math.max(0, Math.min(1, volume));
    // Never unmute raw original speakers if the user is in Mute mode
    if (
      this.settings.originalMuted &&
      !this.settings.removeVoiceOnly &&
      !this.settings.mixOriginal &&
      clamped > 0.01
    ) {
      return this.getSettings();
    }
    this.settings.originalVolume = clamped;
    this.settings.originalMuted = clamped <= 0.01;
    if (this.settings.originalMuted) {
      this.settings.removeVoiceOnly = false;
      this.settings.mixOriginal = false;
    } else if (this.settings.removeVoiceOnly) {
      this.preferredBgmVolume = Math.max(0.1, clamped);
    } else if (this.settings.mixOriginal) {
      this.preferredMixVolume = Math.max(0.1, clamped);
    }
    return this.getSettings();
  }

  /** Whether the native OS tap should mute the original app's direct speaker output */
  shouldNativeTapMute(): boolean {
    return Boolean(
      this.settings.originalMuted ||
        this.settings.removeVoiceOnly ||
        this.settings.mixOriginal
    );
  }

  /**
   * Whether Cinema/Sticky Mode should pass through delayed original raw stereo voice for
   * same-target-language speech (0 ms lip-sync, no local AI required).
   */
  shouldPlayCinemaOriginalVoice(cinema: boolean): boolean {
    return cinema && this.shouldNativeTapMute() && this.settings.playTranslatedVoice;
  }

  /** Effective AI-separated BGM gain in [0, 1] to mix in the renderer audio engine */
  getBgmGain(): number {
    if (
      !this.settings.removeVoiceOnly ||
      this.settings.originalMuted ||
      this.settings.originalVolume <= 0.01
    ) {
      return 0;
    }
    return this.settings.originalVolume;
  }

  /** Effective continuous raw original stereo gain in [0, 1] when Mix mode is active */
  getRawMixGain(): number {
    if (
      !this.settings.mixOriginal ||
      this.settings.originalMuted ||
      this.settings.originalVolume <= 0.01
    ) {
      return 0;
    }
    return this.settings.originalVolume;
  }
}
