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

describe('BgAudioProcessor (Vis-Synced AI BGM Playback)', () => {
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

    // Push chunk 1 (1.30s AI hop) with desiredLag = 1950ms -> holds 650ms startup alignment silence
    // so BGM begins locked to Cinema Vis (0ms early music offset!), then fades in cleanly.
    proc.pushStereo(chunk, chunk, 550);
    // Advance past the 650ms startup alignment (~244 blocks) + 30 blocks fade-in
    const alignBlocks = Math.ceil((SR * 0.65) / 128) + 30;
    for (let b = 0; b < alignBlocks; b++) {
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

    // Stream 350ms in 20ms chunks -> exceeds 200ms targetDelayMs and primes cleanly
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

  it('never jumps totalRead backwards on Chunk #1 -> #2 arrival (zero audio echo) and reacts immediately to config.delayMs', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 2800, gain: 1.0 },
    });

    const hopFrames = Math.round(SR * 1.48);
    const chunk = new Float32Array(hopFrames).fill(0.35);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Chunk #1 primes with exact startup alignment silence; render past alignment + 1.1s
    proc.pushStereo(chunk, chunk, 350);
    const blocks = Math.floor((SR * 2.1) / 128);
    for (let i = 0; i < blocks; i++) {
      proc.process([], [[outL, outR]]);
    }
    // Increase delay target to 3400ms before Chunk #2 arrives so lag < desiredLag
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 3400 },
    });
    const readBeforeChunk2 = proc.totalRead;

    // Chunk #2 arrives when lag is well below desiredLag (~3.05s):
    // totalRead MUST NOT move backwards (which previously replayed 0.5s+ of audio as an echo!)
    proc.pushStereo(chunk, chunk, 350);
    expect(proc.totalRead).toBeGreaterThanOrEqual(readBeforeChunk2);
    expect(proc.playbackStep).toBeLessThan(1.0); // Smoothly builds cushion at 0.988-0.996x

    // Config delayMs drops sharply -> playbackStep adjusts immediately without waiting for next 1.5s AI hop
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 1200 },
    });
    expect(proc.playbackStep).toBeGreaterThanOrEqual(1.0);
  });

  it('crossfades cleanly to Ring B raw stereo audio inside same-language passWindows', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    // Isolate the raw ring from the separated background mix.
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 200, gain: 0.0 },
    });

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    const chunk50ms = Math.round(SR * 0.05);
    const blocksPer50ms = Math.floor(chunk50ms / 128);
    const rawChunk = new Float32Array(chunk50ms).fill(0.6);

    // Stream 350ms of raw stereo spanning wallMs 1000..1350 while processing in real time
    // (200ms delay -> readWallMs reaches ~1150ms, outside the upcoming window [1250, 1550])
    let wallMs = 1000;
    for (let i = 0; i < 7; i++) {
      wallMs += 50;
      proc.pushRawStereo(rawChunk, rawChunk, wallMs, 0);
      for (let b = 0; b < blocksPer50ms; b++) {
        proc.process([], [[outL, outR]]);
      }
    }
    expect(rms(outL)).toBe(0);

    // Register a same-language passWindow covering wallMs 1250..1550
    proc.port.onmessage?.({
      data: { type: 'passWindow', startWallMs: 1250, endWallMs: 1550 },
    });

    // Stream another 250ms (wallMs 1350..1600 -> readWallMs advances 1150..1400ms, squarely inside [1250, 1550])
    for (let i = 0; i < 5; i++) {
      wallMs += 50;
      proc.pushRawStereo(rawChunk, rawChunk, wallMs, 0);
      for (let b = 0; b < blocksPer50ms; b++) {
        proc.process([], [[outL, outR]]);
      }
    }
    expect(proc.rawMix).toBeGreaterThan(0.95);
    expect(rms(outL)).toBeGreaterThan(0.55);

    // Continue streaming 300ms past 1550ms -> readWallMs exits [1250, 1550] and crossfades back to 0!
    for (let i = 0; i < 6; i++) {
      wallMs += 50;
      proc.pushRawStereo(rawChunk, rawChunk, wallMs, 0);
      for (let b = 0; b < blocksPer50ms; b++) {
        proc.process([], [[outL, outR]]);
      }
    }
    expect(proc.rawMix).toBeLessThan(0.05);
    expect(rms(outL)).toBeLessThan(0.05);

    // Adjacent passWindows (< 350ms apart) merge seamlessly without dipping!
    const countBefore = proc.passWindows.length;
    proc.addPassWindow(3000, 3500);
    proc.addPassWindow(3700, 4200);
    expect(proc.passWindows).toHaveLength(countBefore + 1);
    expect(proc.passWindows[proc.passWindows.length - 1]).toEqual({
      startWallMs: 3000,
      endWallMs: 4200,
    });
  });

  it('silences buffered original voice immediately when playback is flushed', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.addPassWindow(1000, 1250);
    const speech = new Float32Array(12000).fill(0.6);
    proc.pushRawStereo(speech, speech, 1250, 0);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    proc.process([], [[outL, outR]]);
    expect(rms(outL)).toBeGreaterThan(0);

    proc.port.onmessage?.({ data: { type: 'flush' } });
    proc.process([], [[outL, outR]]);
    expect(rms(outL)).toBe(0);
  });

  it('does not replay a finished same-language passage when Cinema increases its delay', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({ data: { type: 'config', delayMs: 200, gain: 0 } });
    proc.addPassWindow(1000, 1400);

    const speech = new Float32Array(2400).fill(0.6);
    const silence = new Float32Array(2400);
    const outL = new Float32Array(120);
    const outR = new Float32Array(120);
    let endWallMs = 1000;
    const pushAndRender = (chunk: Float32Array) => {
      endWallMs += 50;
      proc.pushRawStereo(chunk, chunk, endWallMs, 0);
      let peakRms = 0;
      for (let i = 0; i < 20; i++) {
        proc.process([], [[outL, outR]]);
        peakRms = Math.max(peakRms, rms(outL));
      }
      return peakRms;
    };

    let heardSpeech = 0;
    for (let i = 0; i < 8; i++) heardSpeech = Math.max(heardSpeech, pushAndRender(speech));
    expect(heardSpeech).toBeGreaterThan(0.5);
    for (let i = 0; i < 6; i++) pushAndRender(silence);
    expect(rms(outL)).toBe(0);

    proc.port.onmessage?.({ data: { type: 'config', delayMs: 600 } });
    for (let i = 0; i < 8; i++) expect(pushAndRender(silence)).toBe(0);

    // And Ring B catches up to the new 600ms delay within ~400ms of silence instead of crawling for 20s!
    const lagMs = ((proc.rawTotalWritten - proc.rawTotalRead) / SR) * 1000;
    expect(lagMs).toBeGreaterThanOrEqual(550);
    expect(lagMs).toBeLessThanOrEqual(660);
  });

  it('does not lock rawPlayedThrough while output is gated during startup buffering', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({ data: { type: 'gated', gated: true } });
    proc.port.onmessage?.({ data: { type: 'config', delayMs: 100, gain: 0 } });
    proc.addPassWindow(1000, 1400);

    const speech = new Float32Array(2400).fill(0.5);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    let wallMs = 1000;
    for (let i = 0; i < 6; i++) {
      wallMs += 50;
      proc.pushRawStereo(speech, speech, wallMs, 0);
      for (let b = 0; b < 18; b++) proc.process([], [[outL, outR]]);
    }
    expect(proc.rawPlayedThrough).toBe(0);
  });

  it('flushBgm clears Ring A BGM without interrupting active Ring B same-language voice', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({ data: { type: 'config', delayMs: 100, gain: 0.8 } });
    proc.pushStereo(new Float32Array(24000).fill(0.4), new Float32Array(24000).fill(0.4), 0);
    proc.addPassWindow(1000, 1400);
    proc.pushRawStereo(new Float32Array(12000).fill(0.6), new Float32Array(12000).fill(0.6), 1250, 0);

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    for (let i = 0; i < 20; i++) proc.process([], [[outL, outR]]);
    expect(proc.primed).toBe(true);
    expect(proc.rawPrimed).toBe(true);

    proc.port.onmessage?.({ data: { type: 'flushBgm' } });
    expect(proc.primed).toBe(false);
    expect(proc.totalWritten).toBe(0);
    expect(proc.rawPrimed).toBe(true);

    proc.process([], [[outL, outR]]);
    expect(rms(outL)).toBeGreaterThan(0.5);
  });

  it('does not slam playbackStep to 0.978x when config.delayMs nudges slightly mid-hop', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 2500, gain: 1.0 },
    });

    const hopFrames = Math.round(SR * 1.48);
    const chunk = new Float32Array(hopFrames).fill(0.4);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Push Hop #1 + align + Hop #2 so steady-state lag locks cleanly to Vis=2500ms (tailAge=550ms -> 1950ms)
    proc.pushStereo(chunk, chunk, 550);
    const alignBlocks = Math.ceil((SR * 0.6) / 128);
    for (let b = 0; b < alignBlocks; b++) proc.process([], [[outL, outR]]);
    proc.pushStereo(chunk, chunk, 550);

    // Advance 1.0s into the 1.48s hop so lag naturally drains by 48,000 samples
    const midHopBlocks = Math.floor(SR / 128);
    for (let b = 0; b < midHopBlocks; b++) proc.process([], [[outL, outR]]);

    // Small +20ms Vis slew mid-hop must stay at 1.000x (zero sawtooth -38c pitch drop!)
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 2520 },
    });
    expect(proc.playbackStep).toBe(1.0);
  });

  it('plays continuous raw stereo audio at config.rawGain in Mix mode without passWindows or jumps', () => {
    const proc = new BgAudioProcessor({ processorOptions: { sampleRate: SR } });
    proc.port.onmessage?.({
      data: { type: 'config', delayMs: 25, gain: 0.0, rawGain: 0.4 },
    });

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    const chunk20ms = Math.round(SR * 0.02);
    const blocksPer20ms = Math.floor(chunk20ms / 128);
    const rawChunk = new Float32Array(chunk20ms).fill(0.5);

    let wallMs = 5000;
    for (let i = 0; i < 12; i++) {
      wallMs += 20;
      proc.pushRawStereo(rawChunk, rawChunk, wallMs, 0);
      for (let b = 0; b < blocksPer20ms; b++) {
        proc.process([], [[outL, outR]]);
      }
    }
    // 0.5 input * 0.4 rawGain ≈ 0.20 RMS
    expect(rms(outL)).toBeGreaterThan(0.18);
    expect(rms(outL)).toBeLessThan(0.22);

    // Same-language passWindow must NOT jump Mix volume from 0.4 up to 1.0
    proc.port.onmessage?.({
      data: { type: 'passWindow', startWallMs: wallMs - 100, endWallMs: wallMs + 200 },
    });
    for (let i = 0; i < 5; i++) {
      wallMs += 20;
      proc.pushRawStereo(rawChunk, rawChunk, wallMs, 0);
      for (let b = 0; b < blocksPer20ms; b++) {
        proc.process([], [[outL, outR]]);
      }
    }
    expect(rms(outL)).toBeGreaterThan(0.18);
    expect(rms(outL)).toBeLessThan(0.22);

    // Raising rawGain to 0.9 scales smoothly; setting rawGain to 0.0 fades cleanly to silence
    proc.port.onmessage?.({ data: { type: 'config', rawGain: 0.9 } });
    for (let i = 0; i < 10; i++) {
      wallMs += 20;
      proc.pushRawStereo(rawChunk, rawChunk, wallMs, 0);
      for (let b = 0; b < blocksPer20ms; b++) {
        proc.process([], [[outL, outR]]);
      }
    }
    expect(rms(outL)).toBeGreaterThan(0.42);

    proc.port.onmessage?.({ data: { type: 'config', rawGain: 0.0 } });
    for (let i = 0; i < 10; i++) {
      wallMs += 20;
      proc.pushRawStereo(rawChunk, rawChunk, wallMs, 0);
      for (let b = 0; b < blocksPer20ms; b++) {
        proc.process([], [[outL, outR]]);
      }
    }
    expect(rms(outL)).toBeLessThan(0.01);
  });
});
