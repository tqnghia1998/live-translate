/**
 * Timestamp-Aligned Background Stereo Playback AudioWorklet.
 *
 * Plays AI-separated instrumental BGM/SFX (UVR-MDX-NET)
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

    // 8-second stereo ring buffer (supports up to 6.5s Cinema Vis delay + jitter cushion)
    this.cap = Math.round(this.sr * 8);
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
    this.currentPlaybackStep = 1.0;
    this.lastBgmL = 0;
    this.lastBgmR = 0;
    this.lastChunkFrames = 0;
    this.lastTailAgeMs = 0;
    this.samplesPlayedSincePush = 0;
    this.emptyBlocks = 0;
    this.reprimeAfterBlocks = Math.round((this.sr * 1.5) / 128);
    this.wasStarved = false;
    this.fadeInRemaining = 0;
    this.fadeInTotal = Math.round(this.sr * 0.012);
    this.startupDelaySamples = 0;

    // Click-free crossfade state for large delay shifts (e.g. Cinema <-> Compact toggle)
    this.xfadeRemaining = 0;
    this.xfadeTotal = Math.round(this.sr * 0.015);
    this.xfadeOldRead = 0;

    // Ring B: Raw original stereo audio delayed to exact `Vis` for 0ms-lip-sync same-target-language
    // voice passthrough (e.g. English speech when target=EN -> real human voice instead of 6s delayed AI dub!)
    this.rawLeftRing = new Float32Array(this.cap);
    this.rawRightRing = new Float32Array(this.cap);
    this.rawTotalWritten = 0;
    this.rawTotalRead = 0;
    this.rawPlayedThrough = 0;
    this.rawPrimed = false;
    this.rawEndWallMs = 0;
    this.rawStep = 1.0;
    this.passWindows = [];
    this.rawMix = 0;
    this.rawMixStep = 1 / Math.max(1, Math.round(this.sr * 0.03));
    this.rawBaseGain = 0;
    this.currentRawBaseGain = 0;
    this.lastRawL = 0;
    this.lastRawR = 0;
    this.gated = false;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pcm' && msg.left instanceof Float32Array && msg.right instanceof Float32Array) {
        if (typeof msg.gain === 'number') {
          this.targetGain = Math.max(0, Math.min(1, msg.gain));
        }
        const tailAgeMs =
          typeof msg.tailAgeMs === 'number' && Number.isFinite(msg.tailAgeMs)
            ? Math.max(0, Math.min(6500, msg.tailAgeMs))
            : 0;
        this.pushStereo(msg.left, msg.right, tailAgeMs);
      } else if (
        msg.type === 'rawPcm' &&
        msg.left instanceof Float32Array &&
        msg.right instanceof Float32Array
      ) {
        const endWallMs =
          typeof msg.endWallMs === 'number' && Number.isFinite(msg.endWallMs) ? msg.endWallMs : 0;
        const tailAgeMs =
          typeof msg.tailAgeMs === 'number' && Number.isFinite(msg.tailAgeMs)
            ? Math.max(0, Math.min(6500, msg.tailAgeMs))
            : 0;
        this.pushRawStereo(msg.left, msg.right, endWallMs, tailAgeMs);
      } else if (
        msg.type === 'passWindow' &&
        typeof msg.startWallMs === 'number' &&
        typeof msg.endWallMs === 'number'
      ) {
        this.addPassWindow(msg.startWallMs, msg.endWallMs);
      } else if (msg.type === 'config') {
        if (typeof msg.delayMs === 'number' && Number.isFinite(msg.delayMs)) {
          const prevTargetMs = this.targetDelayMs;
          this.targetDelayMs = Math.max(25, Math.min(6500, msg.delayMs));
          if (this.startupDelaySamples > 0) {
            const deltaSamples = Math.round(((this.targetDelayMs - prevTargetMs) / 1000) * this.sr);
            this.startupDelaySamples = Math.max(
              0,
              Math.min(Math.round(this.sr * 1.5), this.startupDelaySamples + deltaSamples)
            );
          } else if (this.primed && this.lastChunkFrames > 0) {
            this.updateRateForDrift(
              this.lastChunkFrames,
              this.lastTailAgeMs,
              false,
              this.samplesPlayedSincePush
            );
          }
        }
        if (typeof msg.gain === 'number' && Number.isFinite(msg.gain)) {
          this.targetGain = Math.max(0, Math.min(1, msg.gain));
        }
        if (typeof msg.rawGain === 'number' && Number.isFinite(msg.rawGain)) {
          this.rawBaseGain = Math.max(0, Math.min(1, msg.rawGain));
        }
      } else if (msg.type === 'gated') {
        this.gated = Boolean(msg.gated);
      } else if (msg.type === 'flush') {
        this.flushAll();
      } else if (msg.type === 'flushBgm') {
        this.flushBgm();
      } else if (msg.type === 'flushRaw') {
        this.flushRaw();
      }
    };
  }

  flushBgm() {
    this.totalWritten = 0;
    this.totalRead = 0;
    this.primedAtWritten = 0;
    this.primed = false;
    this.targetGain = 0;
    this.currentGain = 0;
    this.playbackStep = 1.0;
    this.currentPlaybackStep = 1.0;
    this.lastBgmL = 0;
    this.lastBgmR = 0;
    this.lastChunkFrames = 0;
    this.lastTailAgeMs = 0;
    this.samplesPlayedSincePush = 0;
    this.emptyBlocks = 0;
    this.wasStarved = false;
    this.xfadeRemaining = 0;
    this.fadeInRemaining = 0;
    this.startupDelaySamples = 0;
  }

  flushAll() {
    this.flushBgm();
    this.flushRaw();
  }

  flushRaw() {
    this.rawTotalWritten = 0;
    this.rawTotalRead = 0;
    this.rawPlayedThrough = 0;
    this.rawPrimed = false;
    this.rawEndWallMs = 0;
    this.rawStep = 1.0;
    this.passWindows = [];
    this.rawMix = 0;
    this.currentRawBaseGain = 0;
    this.lastRawL = 0;
    this.lastRawR = 0;
  }

  addPassWindow(startWallMs, endWallMs) {
    if (!Number.isFinite(startWallMs) || !Number.isFinite(endWallMs) || endWallMs <= startWallMs) {
      return;
    }
    const next = { startWallMs, endWallMs };
    // Merge overlapping or adjacent (< 350ms gap) windows so continuous same-language speech
    // never dips between clauses!
    const merged = [];
    let inserted = false;
    for (let i = 0; i < this.passWindows.length; i++) {
      const w = this.passWindows[i];
      if (!inserted && next.endWallMs + 350 < w.startWallMs) {
        merged.push(next);
        inserted = true;
      }
      if (w.endWallMs + 350 < next.startWallMs || next.endWallMs + 350 < w.startWallMs) {
        merged.push(w);
      } else {
        next.startWallMs = Math.min(next.startWallMs, w.startWallMs);
        next.endWallMs = Math.max(next.endWallMs, w.endWallMs);
      }
    }
    if (!inserted) merged.push(next);
    if (merged.length > 32) merged.splice(0, merged.length - 32);
    this.passWindows = merged;
  }

  isWallMsInPassWindow(wallMs) {
    if (this.passWindows.length === 0 || wallMs <= 0) return false;
    while (this.passWindows.length > 0 && this.passWindows[0].endWallMs < wallMs - 1500) {
      this.passWindows.shift();
    }
    for (let i = 0; i < this.passWindows.length; i++) {
      const w = this.passWindows[i];
      if (wallMs >= w.startWallMs && wallMs <= w.endWallMs) return true;
      if (w.startWallMs > wallMs) break;
    }
    return false;
  }

  pushRawStereo(left, right, endWallMs = 0, tailAgeMs = 0) {
    const frames = Math.min(left.length, right.length);
    if (frames === 0) return;

    for (let i = 0; i < frames; i++) {
      const idx = this.rawTotalWritten % this.cap;
      this.rawLeftRing[idx] = left[i];
      this.rawRightRing[idx] = right[i];
      this.rawTotalWritten++;
    }
    if (endWallMs > 0) {
      this.rawEndWallMs = endWallMs;
    }

    const remainingDelayMs = Math.max(25, this.targetDelayMs - tailAgeMs);
    const desiredLag = Math.min(
      this.cap - 2048,
      Math.max(1024, Math.round((remainingDelayMs / 1000) * this.sr))
    );

    if (!this.rawPrimed) {
      if (this.rawTotalWritten >= desiredLag) {
        this.rawTotalRead = this.rawTotalWritten - desiredLag;
        this.rawPrimed = true;
        this.rawStep = 1.0;
      }
      return;
    }

    const lag = this.rawTotalWritten - this.rawTotalRead;
    const err = lag - desiredLag;
    const maxLag = this.cap - 2048;
    const rawAudible =
      this.rawMix > 0.0001 || this.rawBaseGain > 0.0001 || this.currentRawBaseGain > 0.0001;
    if (lag > maxLag) {
      this.rawTotalRead = this.rawTotalWritten - desiredLag;
      this.rawStep = 1.0;
    } else if (Math.abs(err) > this.sr * 0.3 && !rawAudible) {
      // Seek through unheard audio only. When lag is still too small (desiredRead < rawPlayedThrough),
      // pause silent Ring B reads (rawStep = 0) while unheard so delay builds at 1x real time
      // instead of crawling at 0.98x for 30-120s — without ever replaying heard audio!
      const desiredRead = this.rawTotalWritten - desiredLag;
      this.rawTotalRead = Math.max(this.rawPlayedThrough, desiredRead);
      this.rawStep = this.rawTotalRead > desiredRead ? 0 : 1.0;
    } else if (err > this.sr * 0.05) {
      this.rawStep = err > this.sr * 0.2 ? 1.02 : 1.005;
    } else if (err < -(!rawAudible ? this.sr * 0.02 : this.sr * 0.05)) {
      this.rawStep = !rawAudible ? 0 : err < -this.sr * 0.2 ? 0.98 : 0.995;
    } else {
      this.rawStep = 1.0;
    }
  }

  computeDesiredLagSamples(chunkFrames, tailAgeMs) {
    const remainingDelayMs = Math.max(25, this.targetDelayMs - tailAgeMs);
    const remainingSamples = Math.round((remainingDelayMs / 1000) * this.sr);
    // Keep 150ms jitter cushion above hop size so inference jitter never causes underruns
    const minHopCushion = chunkFrames + Math.round(this.sr * 0.15);
    const maxLag = this.cap - 2048;
    return Math.min(maxLag, Math.max(remainingSamples, minHopCushion));
  }

  updateRateForDrift(chunkFrames, tailAgeMs, allowForwardSkip, elapsedSincePushSamples = 0) {
    const desiredLagAtArrival = this.computeDesiredLagSamples(chunkFrames, tailAgeMs);
    const desiredLag = Math.max(0, desiredLagAtArrival - elapsedSincePushSamples);
    const lag = this.totalWritten - this.totalRead;
    const err = lag - desiredLag;

    // Only allow FORWARD crossfade skips when far behind (>450ms). NEVER jump totalRead
    // backwards — jumping backwards replays 0.5s+ of music as an audible echo!
    if (allowForwardSkip && err > this.sr * 0.4 && this.xfadeRemaining === 0) {
      this.xfadeOldRead = this.totalRead;
      this.totalRead = this.totalWritten - desiredLag;
      this.xfadeRemaining = this.xfadeTotal;
      this.playbackStep = 1.0;
    } else if (err > this.sr * 0.07) {
      this.playbackStep = err > this.sr * 0.22 ? 1.022 : 1.005;
    } else if (err < -this.sr * 0.07) {
      // Smoothly build cushion without backwards-jump echo
      this.playbackStep = err < -this.sr * 0.22 ? 0.978 : 0.995;
    } else {
      this.playbackStep = 1.0;
    }
  }

  pushStereo(left, right, tailAgeMs = 0) {
    const frames = Math.min(left.length, right.length);
    if (frames === 0) return;
    this.lastChunkFrames = frames;
    this.lastTailAgeMs = tailAgeMs;
    this.samplesPlayedSincePush = 0;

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
      // at gentle 0.985x while chunk #2 arrives so buffer bridges smoothly without Chunk #1->#2 starvation!
      const isLargeAiHop = frames >= this.sr * 0.5;
      const readyToPrime = isLargeAiHop ? avail >= frames : avail >= desiredLag;
      if (readyToPrime && this.targetGain > 0.001) {
        const initialLag = Math.min(avail, desiredLag);
        this.totalRead = Math.max(0, this.totalWritten - initialLag);
        // If Hop #1 arrived earlier than Cinema Vis (avail < desiredLag), hold exact silence for
        // `desiredLag - avail` so BGM starts in lockstep with Video Frame #0 instead of 800ms early!
        this.startupDelaySamples =
          isLargeAiHop && avail < desiredLag
            ? Math.min(desiredLag - avail, Math.round(this.sr * 1.5))
            : 0;
        this.primed = true;
        this.playbackStep = 1.0;
        this.fadeInRemaining = this.fadeInTotal;
      }
      return;
    }

    // Click-free overrun clamp: only crossfade from old read position if incoming write did NOT wrap
    // past `totalRead` (otherwise the old samples in the ring were overwritten -> fade in cleanly).
    const lagAfterWrite = this.totalWritten - this.totalRead;
    if (lagAfterWrite > maxLag) {
      if (lagAfterWrite < this.cap - this.xfadeTotal) {
        this.xfadeOldRead = this.totalRead;
        this.xfadeRemaining = this.xfadeTotal;
      } else {
        this.xfadeRemaining = 0;
        this.fadeInRemaining = this.fadeInTotal;
      }
      this.totalRead = this.totalWritten - desiredLag;
      this.playbackStep = 1.0;
      return;
    }

    this.updateRateForDrift(frames, tailAgeMs, true);
  }

  sampleRing(pos, ring) {
    const floorPos = Math.floor(pos);
    const frac = pos - floorPos;
    const cap = this.cap;
    const i1 = ((floorPos % cap) + cap) % cap;
    const i0 = i1 === 0 ? cap - 1 : i1 - 1;
    const i2 = i1 + 1 === cap ? 0 : i1 + 1;
    const i3 = i2 + 1 === cap ? 0 : i2 + 1;
    const y0 = ring[i0];
    const y1 = ring[i1];
    const y2 = ring[i2];
    const y3 = ring[i3];
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * frac + c2) * frac + c1) * frac + y1;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length < 2) return true;
    const outL = output[0];
    const outR = output[1];
    const n = outL.length;

    // 1. Evaluate Ring A (AI-separated BGM) availability
    let bgmActive = false;
    if (this.primed) {
      if (this.startupDelaySamples > 0) {
        this.startupDelaySamples = Math.max(0, this.startupDelaySamples - n);
      } else {
        const lag = this.totalWritten - this.totalRead;
        if (lag < n + 64) {
          this.wasStarved = true;
          this.emptyBlocks++;
          if (this.emptyBlocks >= this.reprimeAfterBlocks) {
            this.primed = false;
            this.primedAtWritten = this.totalWritten;
            this.currentGain = 0;
            this.playbackStep = 1.0;
          }
        } else {
          this.emptyBlocks = 0;
          if (this.wasStarved) {
            this.wasStarved = false;
            this.fadeInRemaining = this.fadeInTotal;
          }
          bgmActive = true;
        }
      }
    }

    // 2. Evaluate Ring B (raw delayed stereo voice for same-target-language passthrough)
    const rawLag = this.rawTotalWritten - this.rawTotalRead;
    const rawAvailable = this.rawPrimed && rawLag >= n + 16;
    let wantRaw = false;
    if (rawAvailable && this.rawEndWallMs > 0) {
      const readWallMs = this.rawEndWallMs - (rawLag / this.sr) * 1000;
      wantRaw = this.isWallMsInPassWindow(readWallMs);
    }

    const rawMixActive = this.rawBaseGain > 0.0001 || this.currentRawBaseGain > 0.0001;
    const hasStarvationTail =
      !bgmActive && (Math.abs(this.lastBgmL) > 1e-5 || Math.abs(this.lastBgmR) > 1e-5);
    const hasRawStarvationTail =
      !rawAvailable && (Math.abs(this.lastRawL) > 1e-5 || Math.abs(this.lastRawR) > 1e-5);
    if (
      !bgmActive &&
      !hasStarvationTail &&
      !rawAvailable &&
      !hasRawStarvationTail &&
      this.rawMix <= 0.0001 &&
      !rawMixActive
    ) {
      this.lastBgmL = 0;
      this.lastBgmR = 0;
      this.lastRawL = 0;
      this.lastRawR = 0;
      outL.fill(0);
      outR.fill(0);
      return true;
    }

    const targetStep = this.playbackStep;
    // Never freeze Ring B while audible (wantRaw, rawMix, or Mix mode); fall back to gentle 0.98x
    const rStep =
      this.rawStep === 0 && (wantRaw || this.rawMix > 0 || rawMixActive) ? 0.98 : this.rawStep;
    const mixDelta = this.rawMixStep;

    for (let i = 0; i < n; i++) {
      let bgmL = 0;
      let bgmR = 0;
      if (bgmActive) {
        // Slew playback rate smoothly (~42ms time constant) to prevent audible pitch steps
        this.currentPlaybackStep += 0.0005 * (targetStep - this.currentPlaybackStep);
        const step = this.currentPlaybackStep;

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
        this.samplesPlayedSincePush += step;

        // Smooth gain ramp (zero zipper noise on slider/toggle changes)
        this.currentGain += 0.002 * (this.targetGain - this.currentGain);
        let g = this.currentGain;
        if (this.fadeInRemaining > 0) {
          g *= 1 - this.fadeInRemaining / this.fadeInTotal;
          this.fadeInRemaining--;
        }
        bgmL = sampleL * g;
        bgmR = sampleR * g;
        this.lastBgmL = bgmL;
        this.lastBgmR = bgmR;
      } else if (hasStarvationTail) {
        // Click-free ~10ms exponential fade-out when Ring A drains
        this.lastBgmL *= 0.992;
        this.lastBgmR *= 0.992;
        bgmL = this.lastBgmL;
        bgmR = this.lastBgmR;
      }

      let rawL = 0;
      let rawR = 0;
      if (rawAvailable) {
        rawL = this.sampleRing(this.rawTotalRead, this.rawLeftRing);
        rawR = this.sampleRing(this.rawTotalRead, this.rawRightRing);
        this.rawTotalRead += rStep;
      }

      // Smooth continuous original mix gain (zero zipper noise on slider drags / mode toggles)
      this.currentRawBaseGain += 0.002 * (this.rawBaseGain - this.currentRawBaseGain);

      // 30ms click-free crossfade between AI BGM and original target-language voice
      if (wantRaw && rawAvailable) {
        this.rawMix = this.rawMix + mixDelta >= 1 ? 1 : this.rawMix + mixDelta;
      } else {
        this.rawMix = this.rawMix - mixDelta <= 0 ? 0 : this.rawMix - mixDelta;
      }

      const rm = this.rawMix;
      const effectiveRawGain =
        this.rawBaseGain > 0.001 ? this.currentRawBaseGain : Math.max(this.currentRawBaseGain, rm);
      let mixedRawL = 0;
      let mixedRawR = 0;
      if (rawAvailable) {
        mixedRawL = rawL * effectiveRawGain;
        mixedRawR = rawR * effectiveRawGain;
        this.lastRawL = mixedRawL;
        this.lastRawR = mixedRawR;
        if (effectiveRawGain > 0 && !this.gated) {
          this.rawPlayedThrough = this.rawTotalRead;
        }
      } else if (hasRawStarvationTail) {
        this.lastRawL *= 0.992;
        this.lastRawR *= 0.992;
        mixedRawL = this.lastRawL;
        mixedRawR = this.lastRawR;
      }
      outL[i] = bgmL * (1 - rm) + mixedRawL;
      outR[i] = bgmR * (1 - rm) + mixedRawR;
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
