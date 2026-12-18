import { describe, expect, it } from 'vitest';
import { SilenceGate } from '../src/audio/vad';
import { AUDIO_CONFIG } from '../src/config/constants';

function makePcmFrame(amplitudeInt16: number, marker?: number): Buffer {
  const buf = Buffer.alloc(AUDIO_CONFIG.FRAME_BYTES);
  for (let i = 0; i < AUDIO_CONFIG.FRAME_SAMPLES; i++) {
    buf.writeInt16LE(i === 0 && marker !== undefined ? marker : amplitudeInt16, i * 2);
  }
  return buf;
}

describe('SilenceGate (VAD with 100ms pre-roll ring buffer)', () => {
  it('suppresses pure silence and flushes exact 100ms (5 frames) pre-roll on speech onset', () => {
    const gate = new SilenceGate({
      rmsThreshold: 0.01,
      preRollFrames: 5,
      hangoverFrames: 3,
    });

    // Feed 8 silent frames with distinct markers in sample 0 (tiny values below threshold)
    for (let i = 1; i <= 8; i++) {
      const silent = makePcmFrame(0, i);
      const res = gate.processFrame(silent);
      expect(res.framesToSend).toHaveLength(0);
      expect(res.isSpeechActive).toBe(false);
      expect(res.speechStarted).toBe(false);
    }

    // Feed speech frame
    const speech = makePcmFrame(4000);
    const onset = gate.processFrame(speech);
    expect(onset.speechStarted).toBe(true);
    expect(onset.isSpeechActive).toBe(true);
    // Should flush the last 5 pre-roll frames (markers 4,5,6,7,8) + current speech frame = 6 frames
    expect(onset.framesToSend).toHaveLength(6);
    expect(onset.framesToSend.slice(0, 5).map((b) => b.readInt16LE(0))).toEqual([4, 5, 6, 7, 8]);
    expect(onset.framesToSend[5]).toBe(speech);
  });

  it('holds gate open during hangover and closes cleanly afterward', () => {
    const gate = new SilenceGate({
      rmsThreshold: 0.01,
      preRollFrames: 2,
      hangoverFrames: 2,
    });

    const speech = makePcmFrame(5000);
    const silent = makePcmFrame(0);

    expect(gate.processFrame(speech).speechStarted).toBe(true);

    // Hangover frame 1 -> still open
    const h1 = gate.processFrame(silent);
    expect(h1.isSpeechActive).toBe(true);
    expect(h1.speechEnded).toBe(false);
    expect(h1.framesToSend).toHaveLength(1);

    // Hangover frame 2 -> gate closes on this frame
    const h2 = gate.processFrame(silent);
    expect(h2.isSpeechActive).toBe(false);
    expect(h2.speechEnded).toBe(true);
    expect(h2.framesToSend).toHaveLength(1);

    // Next silent frame -> suppressed again
    const after = gate.processFrame(silent);
    expect(after.isSpeechActive).toBe(false);
    expect(after.framesToSend).toHaveLength(0);
  });

  it('defaults to 1.5s (75 frames) digital silence suppression hangover', () => {
    const gate = new SilenceGate();
    const speech = makePcmFrame(5000);
    const silent = makePcmFrame(0);

    expect(gate.processFrame(speech).speechStarted).toBe(true);

    // First 74 silent frames keep gate open
    for (let i = 0; i < 74; i++) {
      const res = gate.processFrame(silent);
      expect(res.isSpeechActive).toBe(true);
      expect(res.speechEnded).toBe(false);
    }

    // 75th silent frame (1.5s) closes gate
    const closing = gate.processFrame(silent);
    expect(closing.isSpeechActive).toBe(false);
    expect(closing.speechEnded).toBe(true);

    // 76th silent frame suppressed
    expect(gate.processFrame(silent).framesToSend).toHaveLength(0);
  });

  it('triggers immediately on quiet speech in continuous low-lag mode while suppressing digital zero silence', () => {
    const gate = new SilenceGate({ continuousMode: true, preRollFrames: 2, hangoverFrames: 2 });
    const zeroSilence = makePcmFrame(0);
    const quietConsonant = makePcmFrame(25); // RMS ~0.00076 (below standard 0.0035 VAD, above digital zero)

    expect(gate.processFrame(zeroSilence).framesToSend).toHaveLength(0);
    const res = gate.processFrame(quietConsonant);
    expect(res.speechStarted).toBe(true);
    expect(res.framesToSend.length).toBeGreaterThanOrEqual(2);
  });
});
