const SILENCE_THRESHOLD_INT16 = 220; // ~ -43.5 dBFS (pure digital silence/breath floor)
const MIN_TRIM_SAMPLES = 480; // 20ms at 24kHz (leaves tiny synthetic test buffers untouched)
const LEAD_KEEP_SAMPLES = 240; // 10ms natural lead-in
const LEAD_FADE_SAMPLES = 96; // 4ms anti-click fade-in
const TRAIL_KEEP_SAMPLES = 480; // 20ms natural trailing breath
const TRAIL_FADE_SAMPLES = 144; // 6ms anti-click fade-out

/**
 * Strip a RIFF/WAVE header if a provider prefixes PCM chunks with one.
 * Safe no-op for raw headerless PCM buffers.
 */
export function stripWavHeaderIfPresent(pcm: Buffer): Buffer {
  if (
    pcm.length > 44 &&
    pcm[0] === 0x52 && // 'R'
    pcm[1] === 0x49 && // 'I'
    pcm[2] === 0x46 && // 'F'
    pcm[3] === 0x46 && // 'F'
    pcm[8] === 0x57 && // 'W'
    pcm[9] === 0x41 && // 'A'
    pcm[10] === 0x56 && // 'V'
    pcm[11] === 0x45 // 'E'
  ) {
    let offset = 12;
    while (offset + 8 <= pcm.length) {
      const id = pcm.toString('ascii', offset, offset + 4);
      const size = pcm.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (id === 'data') {
        return pcm.subarray(dataStart);
      }
      const next = dataStart + size + (size & 1);
      if (next <= offset || next > pcm.length) break;
      offset = next;
    }
    return pcm.subarray(44);
  }
  return pcm;
}

export function trimLeadingSilencePcm16(pcm: Buffer): { out: Buffer | null; voiceStarted: boolean } {
  const n = Math.floor(pcm.length / 2);
  let firstSound = -1;
  for (let i = 0; i < n; i++) {
    if (Math.abs(pcm.readInt16LE(i * 2)) > SILENCE_THRESHOLD_INT16) {
      firstSound = i;
      break;
    }
  }
  if (firstSound < 0) return { out: null, voiceStarted: false };
  if (n < MIN_TRIM_SAMPLES) return { out: pcm, voiceStarted: true };
  const start = Math.max(0, firstSound - LEAD_KEEP_SAMPLES);
  if (start === 0) return { out: pcm, voiceStarted: true };
  const trimmed = Buffer.from(pcm.subarray(start * 2));
  const fadeLen = Math.min(LEAD_FADE_SAMPLES, Math.floor(trimmed.length / 2));
  for (let i = 0; i < fadeLen; i++) {
    const gain = i / fadeLen;
    trimmed.writeInt16LE(Math.round(trimmed.readInt16LE(i * 2) * gain), i * 2);
  }
  return { out: trimmed, voiceStarted: true };
}

export function trimTrailingSilencePcm16(pcm: Buffer): Buffer | null {
  const n = Math.floor(pcm.length / 2);
  if (n < MIN_TRIM_SAMPLES) return pcm;
  let lastSound = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (Math.abs(pcm.readInt16LE(i * 2)) > SILENCE_THRESHOLD_INT16) {
      lastSound = i;
      break;
    }
  }
  if (lastSound < 0) return null;
  const end = Math.min(n, lastSound + 1 + TRAIL_KEEP_SAMPLES);
  if (end >= n) return pcm;
  const trimmed = Buffer.from(pcm.subarray(0, end * 2));
  const outSamples = Math.floor(trimmed.length / 2);
  const fadeLen = Math.min(TRAIL_FADE_SAMPLES, outSamples);
  for (let i = 0; i < fadeLen; i++) {
    const idx = outSamples - fadeLen + i;
    const gain = (fadeLen - 1 - i) / fadeLen;
    trimmed.writeInt16LE(Math.round(trimmed.readInt16LE(idx * 2) * gain), idx * 2);
  }
  return trimmed;
}
