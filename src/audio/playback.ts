export interface PlaybackSettings {
  playTranslatedVoice: boolean;
  originalMuted: boolean;
  /** AI Neural Vocal Separator (UVR-MDX-NET): remove human speech while keeping full-quality BGM & SFX */
  removeVoiceOnly: boolean;
  originalVolume: number; // 0.0 (mute) .. 1.0 (full BGM / native)
  continuousStream: boolean; // Bypass local energy VAD (only suppress pure digital silence)
}

/**
 * Coordinates translated audio playback state and original-app Mute vs AI BGM Vocal Removal mode.
 *
 * Audio routing architecture:
 * - `removeVoiceOnly === true` (default; `!originalMuted && originalVolume > 0.01`):
 *     Native OS tap uses `.muted`; main-process `AiVocalSeparator` worker (`UVR-MDX-NET-Inst_HQ_4.onnx`)
 *     separates clean instrumental BGM/SFX and streams timestamped stereo PCM to the renderer
 *     `bg-audio-worklet.js` (synced to Cinema Vis delay) scaled by `originalVolume`.
 * - `originalMuted || originalVolume <= 0.01`:
 *     Native OS tap uses `.muted`; original app is completely silent in speakers, BGM gain = 0.
 * - `!originalMuted && !removeVoiceOnly`:
 *     Native OS tap uses `.unmuted`; original app plays directly to speakers, BGM gain = 0.
 */
export class PlaybackController {
  private settings: PlaybackSettings = {
    playTranslatedVoice: true,
    originalMuted: false,
    removeVoiceOnly: true,
    originalVolume: 1.0,
    continuousStream: true,
  };

  getSettings(): PlaybackSettings {
    return { ...this.settings };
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
      this.settings.originalVolume = 1.0;
    }
    return this.getSettings();
  }

  setRemoveVoiceOnly(enabled: boolean): PlaybackSettings {
    this.settings.removeVoiceOnly = enabled;
    if (enabled) {
      this.settings.originalMuted = false;
      if (this.settings.originalVolume <= 0.01) {
        this.settings.originalVolume = 1.0;
      }
    }
    return this.getSettings();
  }

  /**
   * Atomically switch between Mute and AI BGM mode (prevents 2-IPC races where a
   * trailing volume update could unmute raw original speakers while UI shows Mute).
   */
  setSoundMode(mode: 'mute' | 'bgm', bgmVolume?: number): PlaybackSettings {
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
            : 1.0;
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
    }
    return this.getSettings();
  }

  /** Whether the native OS tap should mute the original app's direct speaker output */
  shouldNativeTapMute(): boolean {
    return this.settings.originalMuted || this.settings.removeVoiceOnly;
  }

  shouldPlayCinemaOriginalVoice(cinema: boolean): boolean {
    return cinema && this.getBgmGain() > 0;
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
