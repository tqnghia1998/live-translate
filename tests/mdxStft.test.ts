import { describe, expect, it } from 'vitest';
import { Fft5120, MDX_CONFIG, MdxStreamingStft, StereoCubicResampler } from '../src/audio/mdxStft';

describe('UVR-MDX-NET STFT / iSTFT & Stereo Resampler', () => {
  it('inverts 5120-pt mixed-radix FFT with < 1e-5 RMS error', () => {
    const fft = new Fft5120();
    const inRe = new Float32Array(5120);
    const inIm = new Float32Array(5120);
    const specRe = new Float32Array(5120);
    const specIm = new Float32Array(5120);
    const recRe = new Float32Array(5120);
    const recIm = new Float32Array(5120);

    for (let i = 0; i < 5120; i++) {
      inRe[i] =
        0.5 * Math.sin((2 * Math.PI * 17 * i) / 5120) +
        0.3 * Math.cos((2 * Math.PI * 193 * i) / 5120);
    }

    fft.forward(inRe, inIm, specRe, specIm);
    fft.inverse(specRe, specIm, recRe, recIm);

    let errSq = 0;
    for (let i = 0; i < 5120; i++) {
      const d = recRe[i] - inRe[i];
      errSq += d * d + recIm[i] * recIm[i];
    }
    expect(Math.sqrt(errSq / 5120)).toBeLessThan(1e-5);
  });

  it('reconstructs continuous stereo waveform seamlessly across consecutive 44-frame hops (identity model)', () => {
    const stft = new MdxStreamingStft();
    const sr = MDX_CONFIG.SAMPLE_RATE;
    const totalSamples = Math.round(sr * 4.8);
    const srcL = new Float32Array(totalSamples);
    const srcR = new Float32Array(totalSamples);

    for (let i = 0; i < totalSamples; i++) {
      srcL[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / sr);
      srcR[i] = 0.35 * Math.sin((2 * Math.PI * 660 * i) / sr);
    }

    const outputsL: Float32Array[] = [];
    const outputsR: Float32Array[] = [];
    const hopTimestamps: number[] = [];
    const chunk = 1024;
    const t0 = 1_700_000_000_000;

    for (let off = 0; off + chunk <= totalSamples; off += chunk) {
      const endWallMs = t0 + ((off + chunk) / sr) * 1000;
      const ready = stft.push44k(srcL.subarray(off, off + chunk), srcR.subarray(off, off + chunk), endWallMs);
      if (ready) {
        const { tensorData, sliceCapturedAtMs } = stft.consumeModelInput();
        // Account for 5120-sample window (~116ms) + Hop #1's 10-frame right-margin zero prefix (~232ms)
        expect(sliceCapturedAtMs).toBeGreaterThanOrEqual(t0 - 400);
        hopTimestamps.push(sliceCapturedAtMs);
        // Identity pass-through (compensate = 1.0) should match input sine cleanly with zero seam clicks
        const synth = stft.synthesizeHopOutput(tensorData, 1.0);
        outputsL.push(synth.left);
        outputsR.push(synth.right);
      }
    }

    expect(outputsL.length).toBeGreaterThanOrEqual(3);
    // Hop #1 -> Hop #2 -> Hop #3 timestamps must advance by exact hop duration (no 232ms Hop #1 jump)
    const hopDurationMs = ((MDX_CONFIG.HOP_FRAMES * MDX_CONFIG.HOP) / sr) * 1000;
    expect(Math.abs(hopTimestamps[1] - hopTimestamps[0] - hopDurationMs)).toBeLessThan(2);
    expect(Math.abs(hopTimestamps[2] - hopTimestamps[1] - hopDurationMs)).toBeLessThan(2);
    // Verify steady-state hop #2 matches original RMS and has zero discontinuity at the crossfade seam
    const hop2L = outputsL[1];
    const hop3L = outputsL[2];
    const hop2R = outputsR[1];
    let sumSqL = 0;
    let sumSqR = 0;
    for (let i = 0; i < hop2L.length; i++) {
      sumSqL += hop2L[i] * hop2L[i];
      sumSqR += hop2R[i] * hop2R[i];
    }
    expect(Math.sqrt(sumSqL / hop2L.length)).toBeCloseTo(0.4 / Math.SQRT2, 2);
    expect(Math.sqrt(sumSqR / hop2R.length)).toBeCloseTo(0.35 / Math.SQRT2, 2);

    // Check seam between end of hop2 and start of hop3 has no sudden jump/click
    const maxStep = Math.abs(hop3L[0] - hop2L[hop2L.length - 1]);
    expect(maxStep).toBeLessThan(0.05);
  });

  it('resamples 48kHz -> 44.1kHz -> 48kHz stereo cleanly with accurate duration and amplitude', () => {
    const down = new StereoCubicResampler(48000, 44100);
    const up = new StereoCubicResampler(44100, 48000);
    const n = 48000;
    const inL = new Float32Array(n);
    const inR = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      inL[i] = 0.5 * Math.sin((2 * Math.PI * 500 * i) / 48000);
      inR[i] = 0.25 * Math.sin((2 * Math.PI * 800 * i) / 48000);
    }

    const d = down.process(inL, inR);
    expect(Math.abs(d.left.length - 44100)).toBeLessThan(8);
    const u = up.process(d.left, d.right);
    expect(Math.abs(u.left.length - 48000)).toBeLessThan(8);

    let rmsL = 0;
    let rmsR = 0;
    for (let i = 1000; i < u.left.length - 1000; i++) {
      rmsL += u.left[i] * u.left[i];
      rmsR += u.right[i] * u.right[i];
    }
    const len = u.left.length - 2000;
    expect(Math.sqrt(rmsL / len)).toBeCloseTo(0.5 / Math.SQRT2, 2);
    expect(Math.sqrt(rmsR / len)).toBeCloseTo(0.25 / Math.SQRT2, 2);
  });
});
