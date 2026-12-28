import { describe, expect, it } from 'vitest';
import { estimatePitchHzFromSamples, SpeakerVoiceAssigner } from '../src/audio/speakerPitch';

/** Synthesize a voiced harmonic tone (fundamental + 2nd/3rd harmonics) at 16 kHz Int16LE mono */
function makeVoicedPcm16k(freqHz: number, durationMs: number, amp = 0.25): Buffer {
  const sampleRate = 16_000;
  const count = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const wave =
      amp *
      (0.65 * Math.sin(2 * Math.PI * freqHz * t) +
        0.25 * Math.sin(2 * Math.PI * freqHz * 2 * t) +
        0.1 * Math.sin(2 * Math.PI * freqHz * 3 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(wave * 32767))), i * 2);
  }
  return buf;
}

/** Synthesize a male voice whose <130 Hz fundamental was attenuated by a mic/YouTube high-pass EQ */
function makeWeakFundamentalMalePcm16k(freqHz: number, durationMs: number, amp = 0.28): Buffer {
  const sampleRate = 16_000;
  const count = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const wave =
      amp *
      (0.18 * Math.sin(2 * Math.PI * freqHz * t) +
        0.65 * Math.sin(2 * Math.PI * freqHz * 2 * t) +
        0.25 * Math.sin(2 * Math.PI * freqHz * 3 * t) +
        0.12 * Math.sin(2 * Math.PI * freqHz * 4 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(wave * 32767))), i * 2);
  }
  return buf;
}

/** Synthesize a male voice whose fundamental was 100% removed by a phone/Zoom 150 Hz high-pass filter */
function makeMissingFundamentalMalePcm16k(freqHz: number, durationMs: number, amp = 0.28): Buffer {
  const sampleRate = 16_000;
  const count = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const wave =
      amp *
      (0.55 * Math.sin(2 * Math.PI * freqHz * 2 * t) +
        0.38 * Math.sin(2 * Math.PI * freqHz * 3 * t) +
        0.22 * Math.sin(2 * Math.PI * freqHz * 4 * t) +
        0.16 * Math.sin(2 * Math.PI * freqHz * 5 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(wave * 32767))), i * 2);
  }
  return buf;
}

function mixBuffers(a: Buffer, b: Buffer): Buffer {
  const len = Math.min(a.length, b.length);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i += 2) {
    const sum = a.readInt16LE(i) + b.readInt16LE(i);
    out.writeInt16LE(Math.max(-32767, Math.min(32767, sum)), i);
  }
  return out;
}

function pcm16ToFloat32(buf: Buffer): Float32Array {
  const n = Math.floor(buf.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

describe('SpeakerPitch & SpeakerVoiceAssigner (Bandpass YIN F0 + VTL Formant Gender Matching)', () => {
  it('estimates male (~115 Hz) and female (~220 Hz) fundamental pitch without octave halving and ignores silence', () => {
    const male = estimatePitchHzFromSamples(pcm16ToFloat32(makeVoicedPcm16k(115, 300)));
    const female = estimatePitchHzFromSamples(pcm16ToFloat32(makeVoicedPcm16k(220, 300)));
    const silent = estimatePitchHzFromSamples(new Float32Array(4800));

    expect(male).not.toBeNull();
    expect(male!).toBeGreaterThan(108);
    expect(male!).toBeLessThan(122);

    expect(female).not.toBeNull();
    expect(female!).toBeGreaterThan(210);
    expect(female!).toBeLessThan(230);

    expect(silent).toBeNull();
  });

  it('prevents octave-doubling on male voices with weak fundamental / dominant 2nd harmonic', () => {
    const weakFundMale = estimatePitchHzFromSamples(
      pcm16ToFloat32(makeWeakFundamentalMalePcm16k(115, 450))
    );
    expect(weakFundMale).not.toBeNull();
    expect(weakFundMale!).toBeGreaterThan(105);
    expect(weakFundMale!).toBeLessThan(128);
  });

  it('resists low-frequency BGM bass rumble (55 Hz) underneath a 220 Hz female speaker', () => {
    const female = makeVoicedPcm16k(220, 450, 0.24);
    // Pure 55 Hz sub-bass / AC hum / kick rumble at nearly equal amplitude
    const count = Math.round((450 / 1000) * 16_000);
    const subBass = Buffer.alloc(count * 2);
    for (let i = 0; i < count; i++) {
      const s = 0.22 * Math.sin(2 * Math.PI * 55 * (i / 16_000));
      subBass.writeInt16LE(Math.round(s * 32767), i * 2);
    }
    const mixed = mixBuffers(female, subBass);

    const f0 = estimatePitchHzFromSamples(pcm16ToFloat32(mixed));
    expect(f0).not.toBeNull();
    expect(f0!).toBeGreaterThan(205);
    expect(f0!).toBeLessThan(235);
  });

  it('recovers true male pitch (~115 Hz) via odd harmonics even when the fundamental is 100% filtered out', () => {
    const missingFundMale = estimatePitchHzFromSamples(
      pcm16ToFloat32(makeMissingFundamentalMalePcm16k(115, 450))
    );
    expect(missingFundMale).not.toBeNull();
    expect(missingFundMale!).toBeGreaterThan(105);
    expect(missingFundMale!).toBeLessThan(128);
  });

  it('assigns distinct pitch-matched male and female voice slots per speaker and keeps them locked across turns', () => {
    const assigner = new SpeakerVoiceAssigner(true);

    // 0..600ms: Speaker 1 (male ~115 Hz)
    assigner.pushAudioFrame(makeVoicedPcm16k(115, 600));
    // 600..1200ms: Speaker 2 (female ~225 Hz)
    assigner.pushAudioFrame(makeVoicedPcm16k(225, 600));
    // 1200..1800ms: Speaker 3 (second male ~125 Hz)
    assigner.pushAudioFrame(makeVoicedPcm16k(125, 600));

    assigner.observeSpeakerSegment('1', 0, 600);
    assigner.observeSpeakerSegment('2', 600, 1200);
    assigner.observeSpeakerSegment('3', 1200, 1800);

    const slot1 = assigner.resolveSlot('1');
    const slot2 = assigner.resolveSlot('2');
    const slot3 = assigner.resolveSlot('3');

    expect(slot1).toMatchObject({ speakerId: '1', gender: 'male', index: 0 });
    expect(slot2).toMatchObject({ speakerId: '2', gender: 'female', index: 0 });
    expect(slot3).toMatchObject({ speakerId: '3', gender: 'male', index: 1 });

    // Repeat lookup stays locked to exact same slot
    expect(assigner.resolveSlot('1')).toEqual(slot1);
    expect(assigner.resolveSlot('2')).toEqual(slot2);

    // Disabled mode returns null (falls back to single default voice)
    assigner.setEnabled(false);
    expect(assigner.resolveSlot('1')).toBeNull();
  });

  it('upgrades a provisional fallback slot once real voiced pitch arrives, then stays locked', () => {
    const assigner = new SpeakerVoiceAssigner(true);

    // Speaker 1 speaks before any voiced F0 is measured -> provisional female fallback
    const provisional = assigner.resolveSlot('1');
    expect(provisional).toMatchObject({ speakerId: '1', gender: 'female', pitchConfirmed: false });

    // Next utterance carries real 115 Hz male voice -> upgrades cleanly to male and locks
    assigner.pushAudioFrame(makeVoicedPcm16k(115, 600));
    assigner.observeSpeakerSegment('1', 0, 600);
    const confirmed = assigner.resolveSlot('1');
    expect(confirmed).toMatchObject({ speakerId: '1', gender: 'male', index: 0, pitchConfirmed: true });
  });

  it('does not burn gender voice pool indices on unconfirmed provisional slots', () => {
    const assigner = new SpeakerVoiceAssigner(true);

    // Mirror the On_OX2oZgZE sequence:
    // spk1 provisional F -> confirmed F (199 Hz) => F#0
    expect(assigner.resolveSlot('1')).toMatchObject({ gender: 'female', index: 0, pitchConfirmed: false });
    assigner.pushAudioFrame(makeVoicedPcm16k(199, 600));
    assigner.observeSpeakerSegment('1', 0, 600);
    expect(assigner.resolveSlot('1')).toMatchObject({ gender: 'female', index: 0, pitchConfirmed: true });

    // spk2 provisional M -> confirmed F (210 Hz) => F#1 (must NOT burn M#0!)
    expect(assigner.resolveSlot('2')).toMatchObject({ gender: 'male', index: 0, pitchConfirmed: false });
    assigner.pushAudioFrame(makeVoicedPcm16k(210, 600));
    assigner.observeSpeakerSegment('2', 600, 1200);
    expect(assigner.resolveSlot('2')).toMatchObject({ gender: 'female', index: 1, pitchConfirmed: true });

    // spk3 provisional F -> confirmed M (145 Hz) => M#0 (must NOT skip to M#1 or burn F#2!)
    expect(assigner.resolveSlot('3')).toMatchObject({ gender: 'female', index: 0, pitchConfirmed: false });
    assigner.pushAudioFrame(makeVoicedPcm16k(145, 600));
    assigner.observeSpeakerSegment('3', 1200, 1800);
    expect(assigner.resolveSlot('3')).toMatchObject({ gender: 'male', index: 0, pitchConfirmed: true });

    // A later confirmed female gets F#2 (not F#3)
    assigner.pushAudioFrame(makeVoicedPcm16k(225, 600));
    assigner.observeSpeakerSegment('4', 1800, 2400);
    expect(assigner.resolveSlot('4')).toMatchObject({ gender: 'female', index: 2, pitchConfirmed: true });
  });

  it('self-corrects an early short high-pitched exclamation once normal male speech accumulates', () => {
    const assigner = new SpeakerVoiceAssigner(true);

    // Short 120ms rising exclamation ("Oh?!") at 195 Hz -> tentative female
    assigner.pushAudioFrame(makeVoicedPcm16k(195, 120));
    assigner.observeSpeakerSegment('1', 0, 120);
    expect(assigner.resolveSlot('1')?.gender).toBe('female');

    // Followed by a normal 650ms male sentence at 120 Hz -> auto-corrects to male!
    assigner.pushAudioFrame(makeVoicedPcm16k(120, 650));
    assigner.observeSpeakerSegment('1', 120, 770);
    const corrected = assigner.resolveSlot('1');
    expect(corrected).toMatchObject({ speakerId: '1', gender: 'male', pitchConfirmed: true });
  });

  it('recovers immediately when diarization merges opposite genders under one speaker ID while reusing cached slots', () => {
    const assigner = new SpeakerVoiceAssigner(true);

    // 0..700ms: Female interviewer (215 Hz) under speaker "1" -> female #0
    assigner.pushAudioFrame(makeVoicedPcm16k(215, 700));
    assigner.observeSpeakerSegment('1', 0, 700);
    const turn1 = assigner.resolveSlot('1');
    expect(turn1).toMatchObject({ speakerId: '1', gender: 'female', index: 0 });

    // 700..1400ms: Male interviewee (120 Hz) accidentally merged under speaker "1" -> male #0
    assigner.pushAudioFrame(makeVoicedPcm16k(120, 700));
    assigner.observeSpeakerSegment('1', 700, 1400);
    const turn2 = assigner.resolveSlot('1');
    expect(turn2).toMatchObject({ speakerId: '1', gender: 'male', index: 0 });

    // 1400..1580ms: Brief rising 192 Hz single-word inflection ("freedom?" / "自由") from the same male -> stays male #0 (no flapping!)
    assigner.pushAudioFrame(makeVoicedPcm16k(192, 180));
    assigner.observeSpeakerSegment('1', 1400, 1580);
    expect(assigner.resolveSlot('1')).toMatchObject({ speakerId: '1', gender: 'male', index: 0 });

    // 1580..2280ms: Female interviewer speaks again (215 Hz) under speaker "1" -> reuses female #0!
    assigner.pushAudioFrame(makeVoicedPcm16k(215, 700));
    assigner.observeSpeakerSegment('1', 1580, 2280);
    expect(assigner.resolveSlot('1')).toMatchObject({ speakerId: '1', gender: 'female', index: 0 });
  });

  it('resetSpeakersOnly clears speaker slots while preserving PCM stream timestamps across app switches', () => {
    const assigner = new SpeakerVoiceAssigner(true);

    // Push 2 seconds of audio (0..2000ms)
    assigner.pushAudioFrame(makeVoicedPcm16k(220, 2000));
    assigner.observeSpeakerSegment('1', 0, 1000);
    expect(assigner.resolveSlot('1')?.gender).toBe('female');

    // App switch clears speakers without resetting stream time (still at 2000ms+)
    assigner.resetSpeakersOnly();
    expect(assigner.getSnapshot()).toHaveLength(0);

    // Next app's audio arrives at stream time 2000..2600ms (male 118 Hz)
    assigner.pushAudioFrame(makeVoicedPcm16k(118, 600));
    assigner.observeSpeakerSegment('1', 2000, 2600);
    expect(assigner.resolveSlot('1')).toMatchObject({ speakerId: '1', gender: 'male', pitchConfirmed: true });
  });
});
