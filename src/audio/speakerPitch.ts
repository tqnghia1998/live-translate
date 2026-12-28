export type SpeakerGender = 'female' | 'male';

export interface SpeakerVoiceSlot {
  speakerId: string;
  gender: SpeakerGender;
  /** Zero-based index within the gender's voice pool (cycles modulo pool length) */
  index: number;
  medianPitchHz?: number;
  /** True once gender was confirmed by real voiced F0 samples (provisional fallback may upgrade once) */
  pitchConfirmed?: boolean;
}

export interface VoicedFrameObservation {
  f0Hz: number;
  weight: number;
}

const SAMPLE_RATE = 16_000;
const RING_SECONDS = 15;
const RING_CAPACITY = SAMPLE_RATE * RING_SECONDS; // 240,000 samples (~960 KB Float32)

// YIN pitch bounds for human speech fundamental frequency (F0)
const MIN_LAG = 50; // 16000 / 50 = 320 Hz
const MAX_LAG = 228; // 16000 / 228 = 70.2 Hz
const FRAME_SIZE = 640; // 40ms analysis window (> 2 full periods even for 80 Hz deep bass male)
const HOP_SIZE = 320; // 20ms hop
const MIN_FRAME_RMS = 0.012;
const YIN_THRESHOLD = 0.15;

// Acoustic male/female vocal F0 valley (adult male 85–160 Hz including young tenors; adult female 170–260 Hz)
const MALE_FEMALE_SPLIT_HZ = 165;
// Hysteresis deadband (±9 Hz) for rolling-window correction of an early noisy opening utterance
const RECLASSIFY_MALE_BELOW_HZ = 156;
const RECLASSIFY_FEMALE_ABOVE_HZ = 174;
// High-confidence single-utterance override thresholds (recovers immediately when Soniox diarization
// merges a male and female speaker under the same speaker ID in interviews/movies/vlogs,
// while ignoring brief 1-word rising inflections like "Yeah?" / "自由"!)
const STRONG_TURN_MIN_FRAMES = 12; // >= ~280ms of clean voiced speech at 20ms hop
const STRONG_TURN_MALE_MAX_HZ = 142;
const STRONG_TURN_FEMALE_MIN_HZ = 198;
const MAX_STORED_FRAMES = 45;

// Zero-padded 1024-pt FFT on the 640-sample Hann-windowed frame -> 15.625 Hz bin spacing
// Used for odd-harmonic missing-fundamental verification (completely immune to mic EQ / proximity!)
const FFT_SIZE = 1024;
const FFT_BIN_HZ = SAMPLE_RATE / FFT_SIZE;
const HANN_WINDOW = (() => {
  const w = new Float32Array(FRAME_SIZE);
  for (let i = 0; i < FRAME_SIZE; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FRAME_SIZE - 1)));
  }
  return w;
})();

const BIT_REV = (() => {
  const rev = new Uint16Array(FFT_SIZE);
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let r = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  return rev;
})();

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function designButterworthBiquad(
  type: 'highpass' | 'lowpass',
  cutoffHz: number,
  sampleRate = SAMPLE_RATE
): BiquadCoeffs {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / Math.SQRT2; // Q = 1 / sqrt(2) (Butterworth)
  const a0 = 1 + alpha;
  if (type === 'highpass') {
    return {
      b0: (1 + cosW0) / 2 / a0,
      b1: -(1 + cosW0) / a0,
      b2: (1 + cosW0) / 2 / a0,
      a1: (-2 * cosW0) / a0,
      a2: (1 - alpha) / a0,
    };
  }
  return {
    b0: (1 - cosW0) / 2 / a0,
    b1: (1 - cosW0) / a0,
    b2: (1 - cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

// 4th-order 80 Hz high-pass (24 dB/oct) + 2nd-order 850 Hz low-pass speech-fundamental bandpass:
// strongly rejects <65 Hz bass/BGM/rumble and >900 Hz hiss/music while keeping human F0 (75–320 Hz)
// and its first 2–3 harmonics crisp for YIN.
const HP_80_HZ = designButterworthBiquad('highpass', 80);
const LP_850_HZ = designButterworthBiquad('lowpass', 850);

function applyBiquad(input: Float32Array, c: BiquadCoeffs): Float32Array {
  const out = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function bandpassForPitch(samples: Float32Array): Float32Array {
  return applyBiquad(applyBiquad(applyBiquad(samples, HP_80_HZ), HP_80_HZ), LP_850_HZ);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function weightedPercentile(values: number[], weights: number[], percentile: number): number {
  const pairs = values.map((v, i) => ({ v, w: Math.max(1e-4, weights[i] ?? 1) }));
  pairs.sort((a, b) => a.v - b.v);
  let totalW = 0;
  for (const p of pairs) totalW += p.w;
  const target = totalW * clamp(percentile, 0, 1);
  let acc = 0;
  for (const p of pairs) {
    acc += p.w;
    if (acc >= target) return p.v;
  }
  return pairs[pairs.length - 1].v;
}

/** In-place radix-2 Cooley-Tukey FFT (length = FFT_SIZE = 1024) */
function fftInPlace(re: Float32Array, im: Float32Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REV[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wReStep = Math.cos(angle);
    const wImStep = Math.sin(angle);
    for (let start = 0; start < FFT_SIZE; start += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const uRe = re[start + k];
        const uIm = im[start + k];
        const vRe = re[start + k + half] * wRe - im[start + k + half] * wIm;
        const vIm = re[start + k + half] * wIm + im[start + k + half] * wRe;
        re[start + k] = uRe + vRe;
        im[start + k] = uIm + vIm;
        re[start + k + half] = uRe - vRe;
        im[start + k + half] = uIm - vIm;
        const nextWRe = wRe * wReStep - wIm * wImStep;
        wIm = wRe * wImStep + wIm * wReStep;
        wRe = nextWRe;
      }
    }
  }
}

function peakMagNear(re: Float32Array, im: Float32Array, freqHz: number): number {
  const center = Math.round(freqHz / FFT_BIN_HZ);
  const lo = Math.max(1, center - 1);
  const hi = Math.min(FFT_SIZE / 2 - 1, center + 1);
  let best = 0;
  for (let k = lo; k <= hi; k++) {
    const m = Math.hypot(re[k], im[k]);
    if (m > best) best = m;
  }
  return best;
}

/**
 * Physics-based octave-doubling detector (100% invariant to mic EQ / proximity / high-pass filters):
 * If YIN picked a candidate `f0 >= 160 Hz`, checks whether strong odd sub-harmonics exist at
 * `0.5*f0`, `1.5*f0`, and `2.5*f0`. A true female voice at `f0` has harmonics only at `1*f0, 2*f0, 3*f0`
 * (zero energy at `1.5*f0` and `2.5*f0`), whereas a male at `f0/2` whose fundamental was filtered out
 * by a phone/YouTube mic STILL has strong odd harmonics at `1.5*f0` (= 3*F0) and `2.5*f0` (= 5*F0)!
 */
function hasOddSubharmonics(
  filteredSamples: Float32Array,
  offset: number,
  candidateF0: number,
  re: Float32Array,
  im: Float32Array
): boolean {
  if (candidateF0 < 160 || candidateF0 > 315) return false;

  for (let i = 0; i < FRAME_SIZE; i++) {
    re[i] = filteredSamples[offset + i] * HANN_WINDOW[i];
    im[i] = 0;
  }
  for (let i = FRAME_SIZE; i < FFT_SIZE; i++) {
    re[i] = 0;
    im[i] = 0;
  }
  fftInPlace(re, im);

  const e1 = peakMagNear(re, im, candidateF0);
  if (e1 <= 1e-6) return false;
  const e2 = peakMagNear(re, im, candidateF0 * 2);
  const e3 = peakMagNear(re, im, candidateF0 * 3);
  const evenSum = e1 + e2 + e3;
  // Normalize odd harmonics against max(e1, e2) so open vowels (F1 near 2*f0) never falsely halve female voices
  const refPeak = Math.max(e1, e2);

  const o0 = peakMagNear(re, im, candidateF0 * 0.5);
  const o1 = peakMagNear(re, im, candidateF0 * 1.5);
  const o2 = peakMagNear(re, im, candidateF0 * 2.5);
  const oddSum = o0 + o1 + o2;

  const strongOddCount =
    (o0 > refPeak * 0.25 ? 1 : 0) + (o1 > refPeak * 0.25 ? 1 : 0) + (o2 > refPeak * 0.2 ? 1 : 0);

  // Either strong fundamental actually exists at 0.5*f0 (after 80 Hz HPF!), OR multiple odd harmonics (3*F0, 5*F0) prove f0 = 2*F0
  return (
    (o0 > refPeak * 0.55 && oddSum / evenSum > 0.35) ||
    (strongOddCount >= 2 && oddSum / evenSum > 0.38)
  );
}

function findDeepestLocalMinInRange(
  cmndf: Float32Array,
  fromTau: number,
  toTau: number
): number {
  let best = -1;
  let bestVal = Infinity;
  const lo = Math.max(MIN_LAG, fromTau);
  const hi = Math.min(MAX_LAG - 1, toTau);
  for (let tau = lo; tau <= hi; tau++) {
    const v = cmndf[tau];
    if (v <= cmndf[tau - 1] && v <= cmndf[tau + 1] && v < bestVal) {
      bestVal = v;
      best = tau;
    }
  }
  return best;
}

/**
 * Analyzes a mono 16 kHz Float32 speech window and extracts voiced frame observations
 * using bandpass-filtered YIN CMNDF + sub-harmonic & odd-harmonic anti-octave-doubling guards.
 */
export function analyzeVoiceSamples(samples: Float32Array): {
  f0Hz: number | null;
  frames: VoicedFrameObservation[];
} {
  if (samples.length < FRAME_SIZE) {
    return { f0Hz: null, frames: [] };
  }

  const filtered = bandpassForPitch(samples);
  const halfWindow = FRAME_SIZE - MAX_LAG; // 412 samples (25.75ms -> >2 periods even at 80 Hz)
  const diff = new Float32Array(MAX_LAG + 1);
  const cmndf = new Float32Array(MAX_LAG + 1);
  const fftRe = new Float32Array(FFT_SIZE);
  const fftIm = new Float32Array(FFT_SIZE);
  const frames: VoicedFrameObservation[] = [];

  for (let offset = 0; offset + FRAME_SIZE <= samples.length; offset += HOP_SIZE) {
    let rawSumSq = 0;
    let filtSumSq = 0;
    let filtMean = 0;
    for (let i = 0; i < FRAME_SIZE; i++) {
      const r = samples[offset + i];
      const f = filtered[offset + i];
      rawSumSq += r * r;
      filtSumSq += f * f;
      filtMean += f;
    }
    const rawRms = Math.sqrt(rawSumSq / FRAME_SIZE);
    const filtRms = Math.sqrt(filtSumSq / FRAME_SIZE);
    if (rawRms < MIN_FRAME_RMS || filtRms < MIN_FRAME_RMS * 0.45) continue;
    filtMean /= FRAME_SIZE;

    // Difference function d(tau) = sum((x[j] - x[j + tau])^2) on bandpass-filtered speech
    diff[0] = 0;
    cmndf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= MAX_LAG; tau++) {
      let acc = 0;
      for (let j = 0; j < halfWindow; j++) {
        const a = filtered[offset + j] - filtMean;
        const b = filtered[offset + j + tau] - filtMean;
        const d = a - b;
        acc += d * d;
      }
      diff[tau] = acc;
      runningSum += acc;
      cmndf[tau] = runningSum > 0 ? (acc * tau) / runningSum : 1;
    }

    // Find first local minimum below YIN_THRESHOLD within human speech pitch range
    let bestTau = -1;
    for (let tau = MIN_LAG; tau < MAX_LAG; tau++) {
      if (cmndf[tau] < YIN_THRESHOLD) {
        while (tau + 1 < MAX_LAG && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        bestTau = tau;
        break;
      }
    }

    if (bestTau < MIN_LAG || bestTau >= MAX_LAG) continue;

    // Guard 1 (Time-domain YIN): if 2*bestTau (or 3*bestTau) has a dramatically deeper CMNDF dip,
    // bestTau was the 2nd/3rd harmonic of a male voice with attenuated fundamental.
    const baseVal = cmndf[bestTau];
    if (bestTau * 2 <= MAX_LAG - 2) {
      const tau2 = findDeepestLocalMinInRange(
        cmndf,
        Math.round(bestTau * 1.85),
        Math.round(bestTau * 2.15)
      );
      if (
        tau2 > 0 &&
        ((baseVal > 0.045 && cmndf[tau2] < baseVal * 0.65) ||
          (baseVal > 0.01 && cmndf[tau2] < baseVal * 0.55 && diff[tau2] < diff[bestTau] * 0.7))
      ) {
        bestTau = tau2;
      }
    }
    if (baseVal > 0.045 && bestTau * 3 <= MAX_LAG - 2) {
      const tau3 = findDeepestLocalMinInRange(
        cmndf,
        Math.round(bestTau * 2.85),
        Math.round(bestTau * 3.15)
      );
      if (tau3 > 0 && cmndf[tau3] < cmndf[bestTau] * 0.5) {
        bestTau = tau3;
      }
    }

    // Parabolic interpolation around bestTau for sub-sample frequency precision
    const s0 = cmndf[bestTau - 1];
    const s1 = cmndf[bestTau];
    const s2 = cmndf[bestTau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    const refinedTau = Math.abs(denom) > 1e-6 ? bestTau + (s2 - s0) / denom : bestTau;
    let f0 = SAMPLE_RATE / refinedTau;
    if (f0 < 72 || f0 > 315) continue;

    // Guard 2 (Frequency-domain odd-harmonic check on BANDPASS-FILTERED speech):
    // catches missing-fundamental male voices even when a phone/YouTube high-pass filter erased <140 Hz,
    // without letting unfiltered <70 Hz BGM bass falsely halve female voices!
    if (f0 >= 160 && hasOddSubharmonics(filtered, offset, f0, fftRe, fftIm)) {
      const halved = f0 / 2;
      if (halved >= 72) {
        f0 = halved;
      }
    }

    // Weight by periodicity sharpness (clean modal vowels have razor-deep YIN dips,
    // while noisy BGM bleed and irregular creaky-voice tails have shallower dips).
    const periodicity = clamp(1 - s1 / YIN_THRESHOLD, 0.1, 1.0);
    frames.push({
      f0Hz: f0,
      weight: periodicity,
    });
  }

  if (frames.length < 2) {
    return { f0Hz: null, frames: [] };
  }

  // Weighted 45th percentile tracks each speaker's natural chest baseline while ignoring upward
  // emphasis/question spikes and quiet creaky tails.
  const f0Hz = weightedPercentile(
    frames.map((f) => f.f0Hz),
    frames.map((f) => f.weight),
    0.45
  );
  return { f0Hz, frames };
}

/**
 * Estimates fundamental vocal pitch (F0 in Hz) of a mono 16 kHz Float32 speech window
 * using bandpass-filtered YIN CMNDF with anti-octave-doubling protection.
 * Returns `null` when the segment is silent or unvoiced.
 */
export function estimatePitchHzFromSamples(samples: Float32Array): number | null {
  return analyzeVoiceSamples(samples).f0Hz;
}

/**
 * Rolling 15-second 16 kHz PCM ring buffer indexed by Soniox stream time (ms)
 * so finalized token spans `[start_ms, end_ms]` can be pitch-analyzed in < 0.25ms.
 */
export class PcmPitchRingBuffer {
  private readonly ring = new Float32Array(RING_CAPACITY);
  private totalSamples = 0;

  pushFrame(pcm16k: Buffer): void {
    const sampleCount = Math.floor(pcm16k.length / 2);
    if (sampleCount === 0) return;

    for (let i = 0; i < sampleCount; i++) {
      const idx = (this.totalSamples + i) % RING_CAPACITY;
      this.ring[idx] = pcm16k.readInt16LE(i * 2) / 32768;
    }
    this.totalSamples += sampleCount;
  }

  analyzeSegment(
    startStreamMs: number,
    endStreamMs: number
  ): { f0Hz: number | null; frames: VoicedFrameObservation[] } {
    if (this.totalSamples < FRAME_SIZE) return { f0Hz: null, frames: [] };

    const endSample = Math.min(this.totalSamples, Math.round((endStreamMs / 1000) * SAMPLE_RATE));
    const oldestAvailable = Math.max(0, this.totalSamples - RING_CAPACITY);
    let startSample = Math.max(oldestAvailable, Math.round((startStreamMs / 1000) * SAMPLE_RATE));

    // Cap analysis slice to at most 0.9s (latest portion) so CPU remains negligible (< 4ms)
    const maxWindowSamples = Math.round(0.9 * SAMPLE_RATE);
    if (endSample - startSample > maxWindowSamples) {
      startSample = endSample - maxWindowSamples;
    }

    const len = endSample - startSample;
    if (len < FRAME_SIZE) return { f0Hz: null, frames: [] };

    const slice = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      slice[i] = this.ring[(startSample + i) % RING_CAPACITY];
    }
    return analyzeVoiceSamples(slice);
  }

  estimatePitchHz(startStreamMs: number, endStreamMs: number): number | null {
    return this.analyzeSegment(startStreamMs, endStreamMs).f0Hz;
  }

  reset(): void {
    this.totalSamples = 0;
  }
}

interface SpeakerProfile {
  frames: VoicedFrameObservation[];
  /** Recent consecutive burst frames across adjacent short WS messages for diarization-merge detection */
  burstFrames: VoicedFrameObservation[];
  lastBurstEndStreamMs: number;
  activeSlot: SpeakerVoiceSlot | null;
  /** Cached slot per gender for this speakerId so diarization merges reuse consistent voices */
  slotByGender: Partial<Record<SpeakerGender, SpeakerVoiceSlot>>;
}

function computeProfilePitchHz(profile: SpeakerProfile): number | null {
  if (profile.frames.length === 0) return null;
  return weightedPercentile(
    profile.frames.map((f) => f.f0Hz),
    profile.frames.map((f) => f.weight),
    0.45
  );
}

/**
 * Maps Soniox diarized speaker IDs ("1", "2", ...) to consistent, pitch-matched
 * male/female voice slots for the duration of a recording session.
 */
export class SpeakerVoiceAssigner {
  private readonly pcmRing = new PcmPitchRingBuffer();
  private readonly profiles = new Map<string, SpeakerProfile>();
  private nextIndexByGender: Record<SpeakerGender, number> = { female: 0, male: 0 };
  private totalAssigned = 0;
  private enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  pushAudioFrame(pcm16k: Buffer): void {
    if (!this.enabled) return;
    this.pcmRing.pushFrame(pcm16k);
  }

  /**
   * Analyze a finalized source-speech span for `speakerId` so their vocal pitch (F0)
   * is ready before their translated sentences are dispatched to TTS.
   *
   * Uses a rolling voiced-frame window + high-confidence per-turn override so:
   * - Single speakers stay rock-steady with zero flip-flopping on brief laughs/questions.
   * - Early noisy opening words automatically self-correct on the next sentence.
   * - Diarization merges (e.g., YouTube street interviews where Soniox reuses speaker "1"
   *   for a new person of the opposite gender) switch immediately to the right gender!
   */
  observeSpeakerSegment(speakerId: string, startStreamMs: number, endStreamMs: number): number | null {
    if (!this.enabled || !speakerId) return null;
    const profile = this.getOrCreateProfile(speakerId);

    const analysis = this.pcmRing.analyzeSegment(startStreamMs, endStreamMs);
    if (analysis.frames.length === 0 || analysis.f0Hz === null) return null;

    const turnF0 = analysis.f0Hz;

    // Accumulate consecutive short Soniox WS messages (<= 1.5s apart) into a contiguous turn burst
    // so STRONG_TURN_MIN_FRAMES works reliably even when Soniox streams 1–3 words per message!
    if (startStreamMs - profile.lastBurstEndStreamMs > 1500) {
      profile.burstFrames = [];
    }
    for (const f of analysis.frames) {
      profile.burstFrames.push(f);
    }
    if (profile.burstFrames.length > MAX_STORED_FRAMES) {
      profile.burstFrames.splice(0, profile.burstFrames.length - MAX_STORED_FRAMES);
    }
    profile.lastBurstEndStreamMs = Math.max(profile.lastBurstEndStreamMs, endStreamMs);

    const burstCount = profile.burstFrames.length;
    const burstF0 =
      burstCount >= STRONG_TURN_MIN_FRAMES
        ? weightedPercentile(
            profile.burstFrames.map((f) => f.f0Hz),
            profile.burstFrames.map((f) => f.weight),
            0.45
          )
        : turnF0;

    // Check for high-confidence opposite-gender turn (diarization merge or scene cut)
    if (profile.activeSlot?.pitchConfirmed && burstCount >= STRONG_TURN_MIN_FRAMES) {
      const strongMaleTurn =
        profile.activeSlot.gender === 'female' && burstF0 <= STRONG_TURN_MALE_MAX_HZ;
      const strongFemaleTurn =
        profile.activeSlot.gender === 'male' && burstF0 >= STRONG_TURN_FEMALE_MIN_HZ;
      if (strongMaleTurn || strongFemaleTurn) {
        const nextGender: SpeakerGender = strongMaleTurn ? 'male' : 'female';
        // Reset rolling window to the new speaker's burst frames so the previous speaker doesn't drag it back
        profile.frames = profile.burstFrames.slice(-MAX_STORED_FRAMES);
        profile.activeSlot = this.getOrCreateGenderSlot(
          profile,
          speakerId,
          nextGender,
          Math.round(burstF0),
          true
        );
        return burstF0;
      }
    }

    for (const f of analysis.frames) {
      profile.frames.push(f);
    }
    if (profile.frames.length > MAX_STORED_FRAMES) {
      profile.frames.splice(0, profile.frames.length - MAX_STORED_FRAMES);
    }

    const pitchHz = computeProfilePitchHz(profile);
    if (pitchHz === null) return turnF0;
    const medianPitchHz = Math.round(pitchHz);

    if (profile.activeSlot) {
      const slot = profile.activeSlot;
      if (!slot.pitchConfirmed) {
        // Provisional fallback slot -> upgrade immediately once real voiced audio arrives
        const detectedGender: SpeakerGender = pitchHz < MALE_FEMALE_SPLIT_HZ ? 'male' : 'female';
        profile.activeSlot = this.getOrCreateGenderSlot(
          profile,
          speakerId,
          detectedGender,
          medianPitchHz,
          true
        );
      } else {
        slot.medianPitchHz = medianPitchHz;
        if (profile.frames.length >= 10) {
          const shouldFlipToMale = slot.gender === 'female' && pitchHz < RECLASSIFY_MALE_BELOW_HZ;
          const shouldFlipToFemale = slot.gender === 'male' && pitchHz > RECLASSIFY_FEMALE_ABOVE_HZ;
          if (shouldFlipToMale || shouldFlipToFemale) {
            const nextGender: SpeakerGender = shouldFlipToMale ? 'male' : 'female';
            profile.activeSlot = this.getOrCreateGenderSlot(
              profile,
              speakerId,
              nextGender,
              medianPitchHz,
              true
            );
          }
        }
      }
    }

    return turnF0;
  }

  /**
   * Returns a consistent voice slot for `speakerId`, pitch-matched to the speaker's voiced F0.
   * Returns `null` when multi-speaker voices are disabled or `speakerId` is absent.
   */
  resolveSlot(speakerId?: string): SpeakerVoiceSlot | null {
    if (!this.enabled || !speakerId) return null;
    const profile = this.getOrCreateProfile(speakerId);
    if (profile.activeSlot) {
      return profile.activeSlot;
    }

    const pitchHz = computeProfilePitchHz(profile);
    if (pitchHz !== null) {
      const slot = this.getOrCreateGenderSlot(
        profile,
        speakerId,
        pitchHz < MALE_FEMALE_SPLIT_HZ ? 'male' : 'female',
        Math.round(pitchHz),
        true
      );
      profile.activeSlot = slot;
      return slot;
    }

    // Provisional fallback when first utterance was unvoiced/too short:
    // do NOT store in `slotByGender` or increment pool counters until real F0 confirms gender.
    const provisional: SpeakerVoiceSlot = {
      speakerId,
      gender: this.totalAssigned % 2 === 0 ? 'female' : 'male',
      index: 0,
      medianPitchHz: undefined,
      pitchConfirmed: false,
    };
    profile.activeSlot = provisional;
    return provisional;
  }

  /**
   * Clear speaker assignments without resetting the PCM stream clock (used when switching
   * tapped apps while keeping the same Soniox STT WebSocket session alive).
   */
  resetSpeakersOnly(): void {
    this.profiles.clear();
    this.nextIndexByGender = { female: 0, male: 0 };
    this.totalAssigned = 0;
  }

  /** Full reset including PCM ring stream clock (used when STT WebSocket starts fresh). */
  reset(): void {
    this.pcmRing.reset();
    this.resetSpeakersOnly();
  }

  getSnapshot(): SpeakerVoiceSlot[] {
    const out: SpeakerVoiceSlot[] = [];
    for (const profile of this.profiles.values()) {
      if (profile.activeSlot) {
        out.push({ ...profile.activeSlot });
      }
    }
    return out;
  }

  private getOrCreateGenderSlot(
    profile: SpeakerProfile,
    speakerId: string,
    gender: SpeakerGender,
    medianPitchHz: number | undefined,
    pitchConfirmed: boolean
  ): SpeakerVoiceSlot {
    const existing = profile.slotByGender[gender];
    if (existing) {
      existing.medianPitchHz = medianPitchHz;
      existing.pitchConfirmed = existing.pitchConfirmed || pitchConfirmed;
      return existing;
    }
    const index = this.nextIndexByGender[gender]++;
    this.totalAssigned++;
    const slot: SpeakerVoiceSlot = {
      speakerId,
      gender,
      index,
      medianPitchHz,
      pitchConfirmed,
    };
    profile.slotByGender[gender] = slot;
    return slot;
  }

  private getOrCreateProfile(speakerId: string): SpeakerProfile {
    let profile = this.profiles.get(speakerId);
    if (!profile) {
      profile = {
        frames: [],
        burstFrames: [],
        lastBurstEndStreamMs: -10_000,
        activeSlot: null,
        slotByGender: {},
      };
      this.profiles.set(speakerId, profile);
    }
    return profile;
  }
}
