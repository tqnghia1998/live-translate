import { describe, expect, it } from 'vitest';
import { PlaybackController } from '../src/audio/playback';

describe('PlaybackController (AI BGM Vocal Removal + Mute Original)', () => {
  it('defaults to BGM and toggles cleanly between BGM and Mute', () => {
    const ctrl = new PlaybackController();

    expect(ctrl.getSettings().removeVoiceOnly).toBe(true);
    expect(ctrl.getSettings().originalMuted).toBe(false);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getBgmGain()).toBeCloseTo(1.0, 5);

    // Adjust BGM level (e.g. 60% slider) -> native tap remains muted, BGM gain scales to 0.6
    ctrl.setOriginalVolume(0.6);
    expect(ctrl.getSettings().removeVoiceOnly).toBe(true);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getBgmGain()).toBeCloseTo(0.6, 5);

    // Mute Original -> turns off BGM cleanly, native tap muted, BGM gain 0
    ctrl.setOriginalMuted(true);
    expect(ctrl.getSettings().originalMuted).toBe(true);
    expect(ctrl.getSettings().removeVoiceOnly).toBe(false);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getBgmGain()).toBe(0);

    // Re-enable BGM -> native tap stays muted, BGM gain active
    ctrl.setRemoveVoiceOnly(true);
    ctrl.setOriginalVolume(1.0);
    expect(ctrl.getSettings().removeVoiceOnly).toBe(true);
    expect(ctrl.getSettings().originalMuted).toBe(false);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getBgmGain()).toBeCloseTo(1.0, 5);
  });

  it('allows Cinema original voice only in BGM mode', () => {
    const ctrl = new PlaybackController();
    expect(ctrl.shouldPlayCinemaOriginalVoice(false)).toBe(false);
    expect(ctrl.shouldPlayCinemaOriginalVoice(true)).toBe(true);
    ctrl.setSoundMode('mute');
    expect(ctrl.shouldPlayCinemaOriginalVoice(true)).toBe(false);
  });
});
