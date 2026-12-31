import { describe, expect, it } from 'vitest';
import {
  PlaybackController,
  readBgmVolume,
  readMixVolume,
  readSoundMode,
} from '../src/audio/playback';

describe('PlaybackController (AI BGM Vocal Removal + Mute Original)', () => {
  it('defaults to Original Muted and toggles cleanly between Mute and BGM', () => {
    const ctrl = new PlaybackController();

    expect(ctrl.getSettings().originalMuted).toBe(true);
    expect(ctrl.getSettings().removeVoiceOnly).toBe(false);
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getBgmGain()).toBe(0);

    // Enabling BGM keeps native tap muted and activates BGM gain
    ctrl.setSoundMode('bgm');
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

  it('allows Cinema original voice in both Original Muted and BGM modes when spoken playback is on', () => {
    const ctrl = new PlaybackController();
    // Default Original Muted: active in Cinema/Sticky, off in audio-only
    expect(ctrl.shouldPlayCinemaOriginalVoice(false)).toBe(false);
    expect(ctrl.shouldPlayCinemaOriginalVoice(true)).toBe(true);

    // Keep BGM: still active in Cinema/Sticky, off in audio-only
    ctrl.setSoundMode('bgm');
    expect(ctrl.shouldPlayCinemaOriginalVoice(false)).toBe(false);
    expect(ctrl.shouldPlayCinemaOriginalVoice(true)).toBe(true);

    // Turning off spoken playback (captions-only) disables raw voice passthrough
    ctrl.setPlayTranslatedVoice(false);
    expect(ctrl.shouldPlayCinemaOriginalVoice(true)).toBe(false);
    ctrl.setPlayTranslatedVoice(true);

    // Raw unmuted native speaker output disables delayed passthrough to avoid echo
    ctrl.setRemoveVoiceOnly(false);
    ctrl.setOriginalMuted(false);
    expect(ctrl.shouldPlayCinemaOriginalVoice(true)).toBe(false);

    // Back to Mute restores Cinema original voice passthrough
    ctrl.setSoundMode('mute');
    expect(ctrl.shouldPlayCinemaOriginalVoice(true)).toBe(true);
  });

  it('reads and restores persisted soundMode and bgmVolume safely across restarts', () => {
    expect(readSoundMode(undefined)).toBe('mute');
    expect(readSoundMode('invalid')).toBe('mute');
    expect(readSoundMode('mute')).toBe('mute');
    expect(readSoundMode('bgm')).toBe('bgm');

    expect(readBgmVolume(undefined)).toBe(1.0);
    expect(readBgmVolume(NaN)).toBe(1.0);
    expect(readBgmVolume(0.01)).toBeCloseTo(0.1, 5);
    expect(readBgmVolume(1.5)).toBeCloseTo(1.0, 5);
    expect(readBgmVolume(0.65)).toBeCloseTo(0.65, 5);

    const ctrl = new PlaybackController();
    ctrl.restoreSoundPreference('bgm', 0.65);
    expect(ctrl.getSoundMode()).toBe('bgm');
    expect(ctrl.getPreferredBgmVolume()).toBeCloseTo(0.65, 5);
    expect(ctrl.getBgmGain()).toBeCloseTo(0.65, 5);

    // Restoring Mute preserves preferred BGM volume for the next time BGM is toggled on
    ctrl.restoreSoundPreference('mute', 0.65);
    expect(ctrl.getSoundMode()).toBe('mute');
    expect(ctrl.getBgmGain()).toBe(0);
    expect(ctrl.getPreferredBgmVolume()).toBeCloseTo(0.65, 5);

    ctrl.setSoundMode('bgm');
    expect(ctrl.getBgmGain()).toBeCloseTo(0.65, 5);
  });

  it('supports Mix mode with independent original volume while keeping native tap muted and BGM off', () => {
    expect(readSoundMode('mix')).toBe('mix');
    expect(readMixVolume(undefined)).toBeCloseTo(0.8, 5);
    expect(readMixVolume(0.02)).toBeCloseTo(0.1, 5);
    expect(readMixVolume(1.5)).toBeCloseTo(1.0, 5);

    const ctrl = new PlaybackController();
    ctrl.setSoundMode('mix');
    expect(ctrl.getSoundMode()).toBe('mix');
    expect(ctrl.shouldNativeTapMute()).toBe(true);
    expect(ctrl.getBgmGain()).toBe(0);
    expect(ctrl.getRawMixGain()).toBeCloseTo(0.8, 5);

    ctrl.setOriginalVolume(0.45);
    expect(ctrl.getRawMixGain()).toBeCloseTo(0.45, 5);
    expect(ctrl.getPreferredMixVolume()).toBeCloseTo(0.45, 5);

    // Switching to BGM preserves Mix volume independently
    ctrl.setSoundMode('bgm', 0.7);
    expect(ctrl.getSoundMode()).toBe('bgm');
    expect(ctrl.getRawMixGain()).toBe(0);
    expect(ctrl.getBgmGain()).toBeCloseTo(0.7, 5);
    expect(ctrl.getPreferredMixVolume()).toBeCloseTo(0.45, 5);

    // Switching back to Mix restores 0.45 without turning on BGM
    ctrl.setSoundMode('mix');
    expect(ctrl.getSoundMode()).toBe('mix');
    expect(ctrl.getRawMixGain()).toBeCloseTo(0.45, 5);
    expect(ctrl.getBgmGain()).toBe(0);
  });
});
