export type SoundMode = 'mute' | 'bgm';

export interface PlaybackSettings {
  playTranslatedVoice: boolean;
  originalMuted: boolean;
  /** AI Neural Vocal Separator (UVR-MDX-NET): remove human speech while keeping full-quality BGM & SFX */
  removeVoiceOnly: boolean;
  originalVolume: number; // 0.0 (mute) .. 1.0 (full BGM / native)
  continuousStream: boolean; // Bypass local energy VAD (only suppress pure digital silence)
}

export function readSoundMode(value: unknown): SoundMode {
  return value === 'bgm' ? 'bgm' : 'mute';
}

export function readBgmVolume(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1.0;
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
    originalVolume: 0,
    continuousStream: true,
  };
  private preferredBgmVolume = 1.0;

  getSettings(): PlaybackSettings {
    return { ...this.settings };
  }

  getSoundMode(): SoundMode {
    return this.settings.removeVoiceOnly && !this.settings.originalMuted ? 'bgm' : 'mute';
  }

  getPreferredBgmVolume(): number {
    return this.preferredBgmVolume;
  }

  restoreSoundPreference(mode: SoundMode, bgmVolume?: number): PlaybackSettings {
    if (bgmVolume !== undefined) {
      this.preferredBgmVolume = readBgmVolume(bgmVolume);
    }
    return this.setSoundMode(mode, this.preferredBgmVolume);
  }

  setPlayTranslatedVoice(enabled: boolean): PlaybackSettings {
    this.settings.playTranslatedVoice = enabled;
    return this.getSettings();
  }

  setOriginalMuted(muted: boolean): PlaybackSettings {
    this.settings.originalMuted = muted;
    if (muted) {
      this.settings.removeVoiceOnly = false;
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
      this.settings.originalMuted = false;
      if (this.settings.originalVolume <= 0.01) {
        this.settings.originalVolume = this.preferredBgmVolume;
      }
    }
    return this.getSettings();
  }

  /**
   * Atomically switch between Mute and AI BGM mode (prevents 2-IPC races where a
   * trailing volume update could unmute raw original speakers while UI shows Mute).
   */
  setSoundMode(mode: SoundMode, bgmVolume?: number): PlaybackSettings {
    if (mode === 'mute') {
      this.settings.originalMuted = true;
      this.settings.removeVoiceOnly = false;
      this.settings.originalVolume = 0;
    } else {
      this.settings.removeVoiceOnly = true;
      this.settings.originalMuted = false;
      const vol =
        typeof bgmVolume === 'number' && Number.isFinite(bgmVolume)
          ? Math.max(0.1, Math.min(1, bgmVolume))
          : this.settings.originalVolume > 0.01
            ? this.settings.originalVolume
            : this.preferredBgmVolume;
      this.preferredBgmVolume = vol;
      this.settings.originalVolume = vol;
    }
    return this.getSettings();
  }

  setOriginalVolume(volume: number): PlaybackSettings {
    const clamped = Math.max(0, Math.min(1, volume));
    // Never unmute raw original speakers if the user is in Mute mode (removeVoiceOnly === false && originalMuted === true)
    if (this.settings.originalMuted && !this.settings.removeVoiceOnly && clamped > 0.01) {
      return this.getSettings();
    }
    this.settings.originalVolume = clamped;
    this.settings.originalMuted = clamped <= 0.01;
    if (this.settings.originalMuted) {
      this.settings.removeVoiceOnly = false;
    } else if (this.settings.removeVoiceOnly) {
      this.preferredBgmVolume = Math.max(0.1, clamped);
    }
    return this.getSettings();
  }

  /** Whether the native OS tap should mute the original app's direct speaker output */
  shouldNativeTapMute(): boolean {
    return this.settings.originalMuted || this.settings.removeVoiceOnly;
  }

  /**
   * Whether Cinema/Sticky Mode should pass through delayed original raw stereo voice for
   * same-target-language speech (0 ms lip-sync, no local AI required).
   * Enabled whenever video delay sync is open, native speaker output is muted (both Original
   * Muted and Keep BGM modes), and spoken playback is enabled.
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
}
