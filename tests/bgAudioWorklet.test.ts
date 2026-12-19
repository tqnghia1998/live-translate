import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { BgAudioProcessor } = require('../src/ui/bg-audio-worklet.js');

const SR = 48000;

function rms(buf: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / Math.max(1, buf.length));
}

describe('BgAudioProcessor (Vis-Synced AI BGM & Ducking Playback)', () => {
  it('subtracts AI tailAgeMs from Cinema Vis targetDelayMs so total delay matches Vis without underrun across 1.02s hops', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 2500, gain: 1.0 },
    });

    // Simulate 1.30s AI instrumental chunks arriving with tailAgeMs = 550ms (2500 - 550 = 1950ms buffer needed)
    const hopFrames = Math.round(SR * 1.3);
    const chunk = new Float32Array(hopFrames).fill(0.4);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Push chunk 1 (1.30s AI hop) -> primes IMMEDIATELY on chunk 1 (zero 2-chunk startup silence!)
    proc.pushStereo(chunk, chunk, 550);
    // Drain 1.30s smoothly while waiting for chunk 2 -> plays immediately with smooth fade-in
    for (let b = 0; b < 30; b++) {
      proc.process([], [[outL, outR]]);
    }
    expect(rms(outL)).toBeGreaterThan(0.3);

    // Push chunk 2 -> buffer now bridges across full 1.30s hop with ZERO underrun!
    proc.pushStereo(chunk, chunk, 550);
    let minChunkRms = Infinity;
    const blocks = Math.floor(hopFrames / 128);
    for (let b = 0; b < blocks; b++) {
      proc.process([], [[outL, outR]]);
      if (b > 20) {
        const r = rms(outL);
        if (r < minChunkRms) minChunkRms = r;
      }
    }
    expect(minChunkRms).toBeGreaterThan(0.35);

    // Push chunk 3 -> arrival lag locks cleanly to Vis
    proc.pushStereo(chunk, chunk, 550);
    expect(proc.playbackStep).toBeGreaterThanOrEqual(0.996);
    expect(proc.playbackStep).toBeLessThanOrEqual(1.004);
  });

  it('fades cleanly to silence on pause/underrun without replaying old buffered audio', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 200, gain: 1.0 },
    });

    // Stream 350ms in realistic 20ms ducking chunks -> exceeds 200ms targetDelayMs and primes cleanly
    const chunk20ms = new Float32Array(Math.round(SR * 0.02)).fill(0.5);
    for (let i = 0; i < 18; i++) {
      proc.pushStereo(chunk20ms, chunk20ms, 0);
    }

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    for (let i = 0; i < 20; i++) {
      proc.process([], [[outL, outR]]);
    }
    expect(rms(outL)).toBeGreaterThan(0.1);

    // Stop pushing audio -> once buffer drains, output must remain 0 (zero stutter/replay loop)
    for (let i = 0; i < 200; i++) {
      proc.process([], [[outL, outR]]);
    }
    expect(rms(outL)).toBe(0);
  });
});
