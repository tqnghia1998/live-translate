import { describe, expect, it } from 'vitest';
import { AudioResampler } from '../src/audio/resampler';
import { AUDIO_CONFIG } from '../src/config/constants';

function generateStereoFloat32Sine(
  sampleRate: number,
  durationSec: number,
  freqHz: number,
  amplitude = 0.5
): Buffer {
  const numFrames = Math.floor(sampleRate * durationSec);
  const buf = Buffer.alloc(numFrames * 2 * 4);
  for (let i = 0; i < numFrames; i++) {
    const val = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    buf.writeFloatLE(val, i * 8); // Left
    buf.writeFloatLE(val, i * 8 + 4); // Right
  }
  return buf;
}

describe('AudioResampler', () => {
  it('downsamples 48kHz stereo float32 into exact 640-byte (20ms) 16kHz Int16LE mono frames', () => {
    const resampler = new AudioResampler({
      inputSampleRate: 48000,
      inputChannels: 2,
      inputFormat: 'f32le',
    });

    // 100ms of 48kHz stereo audio -> ~5 frames of 20ms (640 bytes each)
    const input = generateStereoFloat32Sine(48000, 0.12, 440, 0.6);
    const frames = resampler.process(input);

    expect(frames.length).toBeGreaterThanOrEqual(5);
    for (const frame of frames) {
      expect(frame.length).toBe(AUDIO_CONFIG.FRAME_BYTES);
      expect(AudioResampler.computeRms(frame)).toBeGreaterThan(0.2);
    }
  });

  it('handles 44.1kHz stereo float32 across odd byte-split chunk boundaries without corruption', () => {
    const resampler = new AudioResampler({
      inputSampleRate: 44100,
      inputChannels: 2,
      inputFormat: 'f32le',
    });

    const full = generateStereoFloat32Sine(44100, 0.25, 1000, 0.5);
    const emitted: Buffer[] = [];

    // Feed arbitrary odd-sized chunks (e.g., 137 bytes at a time)
    for (let offset = 0; offset < full.length; offset += 137) {
      const slice = full.subarray(offset, Math.min(full.length, offset + 137));
      emitted.push(...resampler.process(slice));
    }

    // 0.25s = 12.5 frames -> should emit 12 full 20ms frames
    expect(emitted.length).toBe(12);
    for (const f of emitted) {
      expect(f.length).toBe(640);
    }
  });

  it('downmixes opposite-phase stereo channels cleanly to silence', () => {
    const resampler = new AudioResampler({
      inputSampleRate: 48000,
      inputChannels: 2,
      inputFormat: 'f32le',
    });

    const numFrames = 4800; // 100ms
    const buf = Buffer.alloc(numFrames * 8);
    for (let i = 0; i < numFrames; i++) {
      const s = Math.sin((2 * Math.PI * 500 * i) / 48000) * 0.5;
      buf.writeFloatLE(s, i * 8);
      buf.writeFloatLE(-s, i * 8 + 4);
    }

    const frames = resampler.process(buf);
    expect(frames.length).toBeGreaterThanOrEqual(4);
    for (const f of frames) {
      expect(AudioResampler.computeRms(f)).toBeLessThan(0.001);
    }
  });
});
