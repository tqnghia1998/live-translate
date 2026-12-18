export interface PlaybackSettings {
  playTranslatedVoice: boolean;
  originalMuted: boolean;
  originalVolume: number; // 0.0 (mute) .. 0.15 (duck) .. 1.0 (full native)
  continuousStream: boolean; // Bypass local energy VAD (only suppress pure digital silence)
}

/**
 * Coordinates translated audio playback state and original-app mute/ducking mode.
 *
 * Ducking architecture:
 * - `originalVolume >= 0.99` (and `!originalMuted`):
 *     Native OS tap uses `.unmuted`; original app plays directly to speakers at 100%,
 *     ducking passthrough gain = 0.
 * - `originalMuted || originalVolume <= 0.01`:
 *     Native OS tap uses `.muted`; original app is completely silent in speakers,
 *     ducking passthrough gain = 0.
 * - `0.01 < originalVolume < 0.99` (e.g., 0.15 = 15% ducking):
 *     Native OS tap uses `.muted` so full-volume audio never reaches speakers,
 *     while the renderer Web Audio engine mixes a low-latency passthrough copy of the tapped PCM
 *     scaled by `originalVolume` (15%) underneath the translated voice.
 */
export class PlaybackController {
  private settings: PlaybackSettings = {
    playTranslatedVoice: true,
    originalMuted: true,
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
    if (muted && this.settings.originalVolume >= 0.99) {
      this.settings.originalVolume = 0;
    } else if (!muted && this.settings.originalVolume <= 0.01) {
      this.settings.originalVolume = 1.0;
    }
    return this.getSettings();
  }

  setOriginalVolume(volume: number): PlaybackSettings {
    const clamped = Math.max(0, Math.min(1, volume));
    this.settings.originalVolume = clamped;
    this.settings.originalMuted = clamped <= 0.01;
    return this.getSettings();
  }

  /** Whether the native OS tap should mute the original app's direct speaker output */
  shouldNativeTapMute(): boolean {
    return this.settings.originalMuted || this.settings.originalVolume < 0.99;
  }

  /** Effective ducking passthrough gain in [0, 1) to mix in the renderer audio engine */
  getDuckingPassthroughGain(): number {
    if (this.settings.originalMuted || this.settings.originalVolume <= 0.01) {
      return 0;
    }
    if (this.settings.originalVolume >= 0.99) {
      return 0;
    }
    return this.settings.originalVolume;
  }
}
