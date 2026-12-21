import { AUDIO_CONFIG } from '../config/constants';

export type InputSampleFormat = 'f32le' | 's16le';

/**
 * Streaming audio resampler & frame packer.
 *
 * Converts arbitrary input PCM (e.g., 48kHz / 44.1kHz stereo Float32LE from CoreAudio/WASAPI)
 * into strict 16kHz, 16-bit signed integer, mono, little-endian 20ms frames (320 samples / 640 bytes)
 * required by Soniox Real-Time STT (`stt-rt-v6`).
 */
export class AudioResampler {
  private readonly inputSampleRate: number;
  private readonly inputChannels: number;
  private readonly inputFormat: InputSampleFormat;
  private readonly outputSampleRate: number;
  private readonly frameSamples: number;

  // Fractional source sample position relative to buffered mono input
  private phase = 0;
  private monoRemainder: Float32Array = new Float32Array(0);
  // 1-pole low-pass filter state to suppress aliasing above output Nyquist (8kHz)
  private lpState = 0;
  private readonly lpAlpha: number;
  // Leftover incomplete input sample bytes across chunk boundaries
  private byteRemainder: Buffer = Buffer.alloc(0);
  // Output Int16 accumulator for strict 20ms (320-sample / 640-byte) framing
  private outBuffer: Int16Array;
  private outCount = 0;

  constructor(options: {
    inputSampleRate: number;
    inputChannels: number;
    inputFormat?: InputSampleFormat;
    outputSampleRate?: number;
    frameSamples?: number;
  }) {
    this.inputSampleRate = options.inputSampleRate;
    this.inputChannels = Math.max(1, options.inputChannels);
    this.inputFormat = options.inputFormat ?? 'f32le';
    this.outputSampleRate = options.outputSampleRate ?? AUDIO_CONFIG.INPUT_SAMPLE_RATE;
    this.frameSamples = options.frameSamples ?? AUDIO_CONFIG.FRAME_SAMPLES;
    this.outBuffer = new Int16Array(this.frameSamples);

    // Simple 1-pole IIR anti-aliasing filter tuned to ~0.42 * outputSampleRate (~6.7kHz for 16kHz)
    if (this.inputSampleRate > this.outputSampleRate) {
      const cutoff = 0.42 * this.outputSampleRate;
      const rc = 1 / (2 * Math.PI * cutoff);
      const dt = 1 / this.inputSampleRate;
      this.lpAlpha = dt / (rc + dt);
    } else {
      this.lpAlpha = 1.0;
    }
  }

  reset(): void {
    this.phase = 0;
    this.monoRemainder = new Float32Array(0);
    this.lpState = 0;
    this.byteRemainder = Buffer.alloc(0);
    this.outCount = 0;
  }

  /**
   * Process an arbitrary incoming PCM chunk and return zero or more exact 640-byte 20ms frames.
   */
  process(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) return [];

    const combined =
      this.byteRemainder.length > 0 ? Buffer.concat([this.byteRemainder, chunk]) : chunk;

    const bytesPerSample = this.inputFormat === 'f32le' ? 4 : 2;
    const bytesPerFrame = bytesPerSample * this.inputChannels;
    const fullFrames = Math.floor(combined.length / bytesPerFrame);
    const consumedBytes = fullFrames * bytesPerFrame;

    this.byteRemainder =
      consumedBytes < combined.length
        ? Buffer.from(combined.subarray(consumedBytes))
        : Buffer.alloc(0);

    if (fullFrames === 0) return [];

    // 1. Downmix to mono Float32 + anti-aliasing low-pass filter
    const newMono = new Float32Array(fullFrames);
    const invChannels = 1 / this.inputChannels;

    for (let f = 0; f < fullFrames; f++) {
      let sum = 0;
      const baseOffset = f * bytesPerFrame;
      for (let ch = 0; ch < this.inputChannels; ch++) {
        const offset = baseOffset + ch * bytesPerSample;
        if (this.inputFormat === 'f32le') {
          const val = combined.readFloatLE(offset);
          sum += Number.isFinite(val) ? val : 0;
        } else {
          sum += combined.readInt16LE(offset) / 32768;
        }
      }
      const rawMono = sum * invChannels;
      if (this.lpAlpha < 1.0) {
        this.lpState += this.lpAlpha * (rawMono - this.lpState);
        newMono[f] = this.lpState;
      } else {
        newMono[f] = rawMono;
      }
    }

    // Concatenate with mono remainder from previous chunk for seamless interpolation
    const mono =
      this.monoRemainder.length > 0
        ? concatFloat32(this.monoRemainder, newMono)
        : newMono;

    // 2. Resample using exact fractional phase accumulator + linear interpolation
    const step = this.inputSampleRate / this.outputSampleRate;
    const emittedFrames: Buffer[] = [];

    let pos = this.phase;
    const maxPos = mono.length - 1;

    while (pos < maxPos) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = mono[idx];
      const s1 = mono[idx + 1];
      const interpolated = s0 + (s1 - s0) * frac;

      // Clamp to [-1, 1] and quantize to Int16
      const clamped = Math.max(-1, Math.min(1, interpolated));
      this.outBuffer[this.outCount++] =
        clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this.outCount === this.frameSamples) {
        const frameBuf = Buffer.allocUnsafe(this.frameSamples * 2);
        for (let i = 0; i < this.frameSamples; i++) {
          frameBuf.writeInt16LE(this.outBuffer[i], i * 2);
        }
        emittedFrames.push(frameBuf);
        this.outCount = 0;
      }

      pos += step;
    }

    // Retain trailing sample(s) for continuity into next chunk
    const consumedIdx = Math.min(Math.floor(pos), mono.length);
    this.monoRemainder =
      consumedIdx < mono.length ? mono.slice(consumedIdx) : new Float32Array(0);
    this.phase = pos - consumedIdx;

    return emittedFrames;
  }

  /**
   * Compute normalized RMS amplitude [0..1] of a 16-bit signed LE PCM buffer.
   */
  static computeRms(pcm16: Buffer): number {
    const sampleCount = Math.floor(pcm16.length / 2);
    if (sampleCount === 0) return 0;
    let sumSq = 0;
    for (let i = 0; i < sampleCount; i++) {
      const sample = pcm16.readInt16LE(i * 2) / 32768;
      sumSq += sample * sample;
    }
    return Math.sqrt(sumSq / sampleCount);
  }
}

function concatFloat32(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
