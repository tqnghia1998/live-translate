export interface PlaybackSettings {
  playTranslatedVoice: boolean;
  originalMuted: boolean;
  /** AI Neural Vocal Separator (UVR-MDX-NET): remove human speech while keeping full-quality BGM & SFX */
  removeVoiceOnly: boolean;
  originalVolume: number; // 0.0 (mute) .. 0.15 (duck) .. 1.0 (full native)
  continuousStream: boolean; // Bypass local energy VAD (only suppress pure digital silence)
}

/**
 * Coordinates translated audio playback state and original-app mute/ducking/vocal-removal mode.
 *
 * Audio routing architecture:
 * - `removeVoiceOnly === true` (and `!originalMuted` and `originalVolume > 0.01`):
 *     Native OS tap uses `.muted`; main-process `AiVocalSeparator` worker (`UVR-MDX-NET-Inst_HQ_4.onnx`)
 *     separates clean instrumental BGM/SFX and streams timestamped stereo PCM to the renderer
 *     `bg-audio-worklet.js` (synced to Cinema Vis delay) scaled by `originalVolume`.
 * - `originalVolume >= 0.99` (and `!originalMuted` and `!removeVoiceOnly`):
 *     Native OS tap uses `.unmuted`; original app plays directly to speakers at 100%,
 *     renderer passthrough gain = 0.
 * - `originalMuted || originalVolume <= 0.01`:
 *     Native OS tap uses `.muted`; original app is completely silent in speakers,
 *     renderer passthrough gain = 0.
 * - `0.01 < originalVolume < 0.99` (e.g., 0.15 = 15% ducking):
 *     Native OS tap uses `.muted`; renderer plays attenuated passthrough copy
 *     scaled by `originalVolume` underneath the translated voice.
 */
export class PlaybackController {
  private settings: PlaybackSettings = {
    playTranslatedVoice: true,
    originalMuted: true,
    removeVoiceOnly: false,
    originalVolume: 0.0,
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

  setOriginalVolume(volume: number): PlaybackSettings {
    const clamped = Math.max(0, Math.min(1, volume));
    this.settings.originalVolume = clamped;
    this.settings.originalMuted = clamped <= 0.01;
    if (this.settings.originalMuted) {
      this.settings.removeVoiceOnly = false;
    }
    return this.getSettings();
  }

  /** Whether the native OS tap should mute the original app's direct speaker output */
  shouldNativeTapMute(): boolean {
    return (
      this.settings.originalMuted ||
      this.settings.removeVoiceOnly ||
      this.settings.originalVolume < 0.99
    );
  }

  /** Effective passthrough/BGM gain in [0, 1] to mix in the renderer audio engine */
  getDuckingPassthroughGain(): number {
    if (this.settings.originalMuted || this.settings.originalVolume <= 0.01) {
      return 0;
    }
    if (this.settings.removeVoiceOnly) {
      return this.settings.originalVolume;
    }
    if (this.settings.originalVolume >= 0.99) {
      return 0;
    }
    return this.settings.originalVolume;
  }
}
