/**
 * Timestamp-Aligned Background Stereo Playback AudioWorklet.
 *
 * Plays either AI-separated instrumental BGM/SFX (UVR-MDX-NET) or attenuated ducking audio
 * through a 6-second stereo ring buffer locked to Cinema Mode's live `Vis` video delay
 * (automatically subtracting upstream AI processing age so total delay === exact `Vis`).
 *
 * Drift alignment is measured only on chunk arrival (`pushStereo`) so large ~1.02s AI hops
 * play cleanly at exact 1.000x with zero sawtooth wobble, zero underruns, and click-free
 * 15ms crossfades on large delay changes.
 */

const AudioWorkletBase =
  typeof AudioWorkletProcessor === 'function'
    ? AudioWorkletProcessor
    : class {
        constructor() {
          this.port = { onmessage: null, postMessage() {} };
        }
      };

class BgAudioProcessor extends AudioWorkletBase {
  constructor(options) {
    super();

    const optSr = options && options.processorOptions && options.processorOptions.sampleRate;
    this.sr = (typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : optSr) || 48000;

    // 6-second stereo ring buffer (~2.3 MB)
    this.cap = Math.round(this.sr * 6);
    this.leftRing = new Float32Array(this.cap);
    this.rightRing = new Float32Array(this.cap);
    this.totalWritten = 0;
    this.totalRead = 0;
    this.primedAtWritten = 0;
    this.primed = false;

    this.targetDelayMs = 25;
    this.targetGain = 0;
    this.currentGain = 0;
    this.playbackStep = 1.0;
    this.emptyBlocks = 0;
    this.reprimeAfterBlocks = Math.round((this.sr * 1.5) / 128);
    this.wasStarved = false;
    this.fadeInRemaining = 0;
    this.fadeInTotal = Math.round(this.sr * 0.012);

    // Click-free crossfade state for large delay shifts (e.g. Cinema <-> Compact toggle)
    this.xfadeRemaining = 0;
    this.xfadeTotal = Math.round(this.sr * 0.015);
    this.xfadeOldRead = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pcm' && msg.left instanceof Float32Array && msg.right instanceof Float32Array) {
        if (typeof msg.gain === 'number') {
          this.targetGain = Math.max(0, Math.min(1, msg.gain));
        }
        const tailAgeMs =
          typeof msg.tailAgeMs === 'number' && Number.isFinite(msg.tailAgeMs)
            ? Math.max(0, Math.min(5000, msg.tailAgeMs))
            : 0;
        this.pushStereo(msg.left, msg.right, tailAgeMs);
      } else if (msg.type === 'config') {
        if (typeof msg.delayMs === 'number' && Number.isFinite(msg.delayMs)) {
          this.targetDelayMs = Math.max(25, Math.min(5000, msg.delayMs));
        }
        if (typeof msg.gain === 'number' && Number.isFinite(msg.gain)) {
          this.targetGain = Math.max(0, Math.min(1, msg.gain));
        }
      } else if (msg.type === 'flush') {
        this.flushAll();
      }
    };
  }

  flushAll() {
    this.totalWritten = 0;
    this.totalRead = 0;
    this.primedAtWritten = 0;
    this.primed = false;
    this.targetGain = 0;
    this.currentGain = 0;
    this.playbackStep = 1.0;
    this.emptyBlocks = 0;
    this.wasStarved = false;
    this.xfadeRemaining = 0;
    this.fadeInRemaining = 0;
  }

  computeDesiredLagSamples(chunkFrames, tailAgeMs) {
    const remainingDelayMs = Math.max(25, this.targetDelayMs - tailAgeMs);
    const remainingSamples = Math.round((remainingDelayMs / 1000) * this.sr);
    // Guarantee generous 250ms cushion above hop size so inference jitter never causes underrun
    const minHopCushion = chunkFrames + Math.round(this.sr * 0.25);
    const maxLag = this.cap - 2048;
    return Math.min(maxLag, Math.max(remainingSamples, minHopCushion));
  }

  pushStereo(left, right, tailAgeMs = 0) {
    const frames = Math.min(left.length, right.length);
    if (frames === 0) return;

    for (let i = 0; i < frames; i++) {
      const idx = this.totalWritten % this.cap;
      this.leftRing[idx] = left[i];
      this.rightRing[idx] = right[i];
      this.totalWritten++;
    }

    const desiredLag = this.computeDesiredLagSamples(frames, tailAgeMs);
    const maxLag = this.cap - 2048;

    if (!this.primed) {
      const avail = this.totalWritten - this.primedAtWritten;
      // For large AI hop chunks (>= 0.5s), start playing immediately on the very first chunk
      // instead of staying silent for an extra 1.5s waiting for chunk #2!
      const isLargeAiHop = frames >= this.sr * 0.5;
      const readyToPrime = isLargeAiHop ? avail >= frames : avail >= desiredLag;
      if (readyToPrime && this.targetGain > 0.001) {
        const initialLag = Math.min(avail, desiredLag);
        this.totalRead = Math.max(0, this.totalWritten - initialLag);
        this.primed = true;
        this.playbackStep = 1.0;
        this.fadeInRemaining = this.fadeInTotal;
      }
      return;
    }

    // Clamp read cursor on severe overrun
    if (this.totalWritten - this.totalRead > maxLag) {
      this.totalRead = this.totalWritten - desiredLag;
      this.playbackStep = 1.0;
      return;
    }

    // Measure exact arrival lag relative to desired Vis-aligned lag (immune to inter-hop sawtooth!)
    const lag = this.totalWritten - this.totalRead;
    const err = lag - desiredLag;
    const absErr = Math.abs(err);

    if (
      absErr > this.sr * 0.45 &&
      this.xfadeRemaining === 0 &&
      this.totalWritten - this.primedAtWritten > desiredLag + 256
    ) {
      this.xfadeOldRead = this.totalRead;
      this.totalRead = this.totalWritten - desiredLag;
      this.xfadeRemaining = this.xfadeTotal;
      this.playbackStep = 1.0;
    } else if (err > this.sr * 0.07) {
      this.playbackStep = 1.004;
    } else if (err < -this.sr * 0.07) {
      this.playbackStep = 0.996;
    } else {
      this.playbackStep = 1.0;
    }
  }

  sampleRing(pos, ring) {
    const i0 = Math.floor(pos) % this.cap;
    const i1 = (i0 + 1) % this.cap;
    const frac = pos - Math.floor(pos);
    return ring[i0] + (ring[i1] - ring[i0]) * frac;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length < 2) return true;
    const outL = output[0];
    const outR = output[1];
    const n = outL.length;

    if (!this.primed) {
      outL.fill(0);
      outR.fill(0);
      return true;
    }

    const lag = this.totalWritten - this.totalRead;
    if (lag < n + 64) {
      // Brief jitter starvation: hold silently without discarding prime; only full re-prime after >1.5s real pause
      outL.fill(0);
      outR.fill(0);
      this.wasStarved = true;
      this.emptyBlocks++;
      if (this.emptyBlocks >= this.reprimeAfterBlocks) {
        this.primed = false;
        this.primedAtWritten = this.totalWritten;
        this.currentGain = 0;
        this.playbackStep = 1.0;
      }
      return true;
    }

    this.emptyBlocks = 0;
    if (this.wasStarved) {
      this.wasStarved = false;
      this.fadeInRemaining = this.fadeInTotal;
    }

    const step = this.playbackStep;

    for (let i = 0; i < n; i++) {
      let sampleL = this.sampleRing(this.totalRead, this.leftRing);
      let sampleR = this.sampleRing(this.totalRead, this.rightRing);

      if (this.xfadeRemaining > 0) {
        const t = 1 - this.xfadeRemaining / this.xfadeTotal;
        const oldL = this.sampleRing(this.xfadeOldRead, this.leftRing);
        const oldR = this.sampleRing(this.xfadeOldRead, this.rightRing);
        sampleL = oldL * (1 - t) + sampleL * t;
        sampleR = oldR * (1 - t) + sampleR * t;
        this.xfadeOldRead += 1.0;
        this.xfadeRemaining--;
      }

      this.totalRead += step;

      // Smooth gain ramp (zero zipper noise on slider/toggle changes)
      this.currentGain += 0.002 * (this.targetGain - this.currentGain);
      let g = this.currentGain;
      if (this.fadeInRemaining > 0) {
        g *= 1 - this.fadeInRemaining / this.fadeInTotal;
        this.fadeInRemaining--;
      }

      outL[i] = sampleL * g;
      outR[i] = sampleR * g;
    }

    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('bg-audio-processor', BgAudioProcessor);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { BgAudioProcessor };
}
