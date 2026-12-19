import { describe, expect, it } from 'vitest';
import { PlaybackController } from '../src/audio/playback';

describe('PlaybackController (Mute Original + 15% Ducking)', () => {
  it('handles muted (default 0%), ducked (15%), and unmuted (100%) modes correctly', () => {
    const ctrl = new PlaybackController();

    // Default: muted 0% -> native tap muted, ducking passthrough 0
    expect(ctrl.getSettings().originalMuted).toBe(true);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getDuckingPassthroughGain()).toBe(0);

    // Unmute -> native tap unmuted at 100%, ducking passthrough 0
    ctrl.setOriginalMuted(false);
    expect(ctrl.shouldNativeTapMute()).toBe(false);
    expect(ctrl.getDuckingPassthroughGain()).toBe(0);

    // Mute Original -> native tap muted, ducking passthrough 0
    ctrl.setOriginalMuted(true);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getDuckingPassthroughGain()).toBe(0);

    // 15% Ducking -> native tap muted (silences 100% hardware out), passthrough plays at 0.15
    ctrl.setOriginalVolume(0.15);
    expect(ctrl.getSettings().originalMuted).toBe(false);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getDuckingPassthroughGain()).toBeCloseTo(0.15, 5);

    // Restore to 100% -> native tap unmuted, passthrough disabled
    ctrl.setOriginalVolume(1.0);
    expect(ctrl.shouldNativeTapMute()).toBe(false);
    expect(ctrl.getDuckingPassthroughGain()).toBe(0);

    // Remove Voice Only (AI Neural Vocal Separator): native tap muted, renderer gets BGM volume (defaults to 1.0 from 0%)
    ctrl.setOriginalMuted(true);
    ctrl.setRemoveVoiceOnly(true);
    expect(ctrl.getSettings().removeVoiceOnly).toBe(true);
    expect(ctrl.getSettings().originalMuted).toBe(false);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getDuckingPassthroughGain()).toBeCloseTo(1.0, 5);

    // Even at 100% volume, Remove Voice Only keeps native tap muted and feeds 1.0 to AI vocal separator
    ctrl.setOriginalVolume(1.0);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getDuckingPassthroughGain()).toBeCloseTo(1.0, 5);

    // Muting original turns off Remove Voice Only cleanly
    ctrl.setOriginalMuted(true);
    expect(ctrl.getSettings().removeVoiceOnly).toBe(false);
    expect(ctrl.getDuckingPassthroughGain()).toBe(0);
  });
});
