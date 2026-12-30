/**
 * Real-time AudioWorkletProcessor for native 24kHz translated speech playback.
 *
 * Streams incoming 24kHz mono PCM directly through a 30-second circular ring buffer at
 * exact 1.00x real-time rate with a smooth 80ms prime cushion (auto-flushing short <80ms
 * utterances after 64ms so single words never get stranded), exact cursor-tracked alignment
 * silence protection, and 64ms-cadence playout/pause-trim telemetry for lockstep subtitles.
 */

const PcmWorkletBase =
  typeof AudioWorkletProcessor === 'function'
    ? AudioWorkletProcessor
    : class {
        constructor() {
          this.port = { onmessage: null, postMessage() {} };
        }
      };

class PcmSpeechProcessor extends PcmWorkletBase {
  constructor(options) {
    super();

    const optSr = options && options.processorOptions && options.processorOptions.sampleRate;
    this.sr = (typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : optSr) || 24000;
    this.outCap = this.sr * 30;
    this.outRing = new Float32Array(this.outCap);
    this.outRead = 0;
    this.outWrite = 0;
    this.outCount = 0;

    // Monotonic sample cursors for exact alignment-silence range tracking (never burns on head speech!)
    this.readCursor = 0;
    this.writeCursor = 0;
    this.protectedRanges = [];

    // 80ms initial jitter cushion -> glitch-free playback across streaming TTS audio chunks
    this.primed = false;
    this.primeSamples = Math.round(this.sr * 0.08);
    this.unprimedQuanta = 0;
    // Flush short <80ms utterances (e.g. "OK." at 1.3x) after ~64ms so they never strand silently
    this.maxUnprimedQuanta = 12;
    this.emptyQuanta = 0;
    // Only re-prime after >600ms of continuous empty silence (end of utterance, never mid-sentence)
    this.reprimeAfterQuanta = Math.round((this.sr * 0.6) / 128);
    this.lastFadeSample = 0;
    this.pendingFadeOutSamples = 0;
    this.fadeInTotal = Math.round(this.sr * 0.004); // 4ms anti-click prime ramp
    this.fadeInRemaining = 0;
    this.queueReportCounter = 0;
    this.pendingTrimmedSamples = 0;

    // Lossless adaptive pause trimming: when queue > 120ms, trim only dead silence (> 25ms at < -47 dBFS)
    // detected via a short decay envelope + 4-sample lookahead so soft speech tails never alias/buzz;
    // under deeper bursts (> 600ms), tighten silence keep to 10ms and skip 7:1 to recover sync faster!
    this.pauseTrimThresholdSamples = Math.round(this.sr * 0.12);
    this.deepBacklogThresholdSamples = Math.round(this.sr * 0.6);
    this.minSilenceKeepSamples = Math.round(this.sr * 0.025);
    this.deepMinSilenceKeepSamples = Math.round(this.sr * 0.01);
    this.silenceAmpThreshold = 0.0045;
    this.silenceEnv = 0;
    this.consecutiveSilentSamples = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pcm' && msg.samples instanceof Float32Array) {
        this.pushSamples(msg.samples, msg.synthLatencyMs, msg.alignPadMs);
      } else if (msg.type === 'flush') {
        this.flushAll();
      }
    };
  }

  flushAll() {
    this.outRead = 0;
    this.outWrite = 0;
    this.outCount = 0;
    this.readCursor = this.writeCursor;
    this.protectedRanges = [];
    this.primed = false;
    this.unprimedQuanta = 0;
    this.emptyQuanta = 0;
    this.silenceEnv = 0;
    this.consecutiveSilentSamples = 0;
    this.fadeInRemaining = 0;
    this.pendingTrimmedSamples = 0;
    // Smooth ~10ms anti-click decay from lastFadeSample instead of abrupt DC step
    this.pendingFadeOutSamples = Math.abs(this.lastFadeSample) > 0.0005 ? 240 : 0;
    this.port.postMessage({ type: 'queue', queueMs: 0, trimmedMs: 0, primed: false });
  }

  countRemainingProtectedSamples() {
    let total = 0;
    const head = this.readCursor;
    while (this.protectedRanges.length > 0 && this.protectedRanges[0].end <= head) {
      this.protectedRanges.shift();
    }
    for (let i = 0; i < this.protectedRanges.length; i++) {
      const r = this.protectedRanges[i];
      const start = r.start > head ? r.start : head;
      if (r.end > start) {
        total += r.end - start;
      }
    }
    return total;
  }

  isCursorProtected(cursor) {
    while (this.protectedRanges.length > 0 && this.protectedRanges[0].end <= cursor) {
      this.protectedRanges.shift();
    }
    if (this.protectedRanges.length === 0) return false;
    const headRange = this.protectedRanges[0];
    return cursor >= headRange.start && cursor < headRange.end;
  }

  pushSamples(samples, synthLatencyMs, alignPadMs) {
    // Measure raw un-padded speech backlog (excluding our own protected alignment silence ranges)
    const protectedCount = this.countRemainingProtectedSamples();
    const speechBacklogSamples = Math.max(0, this.outCount - protectedCount);
    const prePushWaitMs = Math.round((speechBacklogSamples / this.sr) * 1000);
    const effectiveWaitMs = this.primed ? prePushWaitMs : Math.max(80, prePushWaitMs);

    // Early-phrase lip-sync alignment: if a short/startup clause arrived earlier than Cinema Vis while queue is low,
    // prepend bounded silence (<= 550ms) protected strictly over its exact [padStart, padEnd) cursor interval.
    let appliedPadMs = 0;
    if (typeof alignPadMs === 'number' && alignPadMs > 25 && prePushWaitMs < 120) {
      const clampedPadMs = Math.min(550, Math.round(alignPadMs));
      const padSamples = Math.round((clampedPadMs / 1000) * this.sr);
      const padStart = this.writeCursor;
      for (let i = 0; i < padSamples; i++) {
        if (this.outCount >= this.outCap) {
          this.outRead = (this.outRead + 1) % this.outCap;
          this.outCount--;
          this.readCursor++;
        }
        this.outRing[this.outWrite] = 0;
        this.outWrite = (this.outWrite + 1) % this.outCap;
        this.outCount++;
        this.writeCursor++;
      }
      this.protectedRanges.push({ start: padStart, end: this.writeCursor });
      appliedPadMs = clampedPadMs;
    }

    for (let i = 0; i < samples.length; i++) {
      if (this.outCount >= this.outCap) {
        this.outRead = (this.outRead + 1) % this.outCap;
        this.outCount--;
        this.readCursor++;
      }
      this.outRing[this.outWrite] = samples[i];
      this.outWrite = (this.outWrite + 1) % this.outCap;
      this.outCount++;
      this.writeCursor++;
    }

    this.unprimedQuanta = 0;

    this.port.postMessage({
      type: 'enqueue',
      waitMs: effectiveWaitMs,
      queueMs: Math.round((this.outCount / this.sr) * 1000),
      appliedPadMs,
      primed: this.primed,
      synthLatencyMs: typeof synthLatencyMs === 'number' ? synthLatencyMs : undefined,
    });
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const channel = output[0];

    if (!this.primed) {
      if (this.outCount >= this.primeSamples) {
        this.primed = true;
        this.unprimedQuanta = 0;
        this.emptyQuanta = 0;
        this.pendingFadeOutSamples = 0;
        this.fadeInRemaining = this.fadeInTotal;
      } else if (this.outCount > 0) {
        this.unprimedQuanta++;
        if (this.unprimedQuanta >= this.maxUnprimedQuanta) {
          // Short <80ms utterance (e.g. "OK."): flush instead of stranding silently!
          this.primed = true;
          this.unprimedQuanta = 0;
          this.emptyQuanta = 0;
          this.pendingFadeOutSamples = 0;
          this.fadeInRemaining = this.fadeInTotal;
        }
      } else {
        this.unprimedQuanta = 0;
      }

      if (!this.primed) {
        if (this.pendingFadeOutSamples > 0) {
          for (let i = 0; i < channel.length; i++) {
            if (this.pendingFadeOutSamples > 0) {
              this.lastFadeSample *= 0.96;
              channel[i] = this.lastFadeSample;
              this.pendingFadeOutSamples--;
            } else {
              this.lastFadeSample = 0;
              channel[i] = 0;
            }
          }
        } else {
          channel.fill(0);
        }
        return true;
      }
    }

    let written = 0;
    for (let i = 0; i < channel.length; i++) {
      if (this.outCount === 0) break;

      // When playout queue exceeds 120ms and we are inside an UNPROTECTED sustained silent gap,
      // trim excess dead silence (5:1 normal, 8:1 under >600ms backlog) and report trimmedMs for subtitles!
      const deepBacklog = this.outCount > this.deepBacklogThresholdSamples;
      const keepSilence = deepBacklog ? this.deepMinSilenceKeepSamples : this.minSilenceKeepSamples;
      const maxSkip = deepBacklog ? 7 : 4;
      if (
        !this.isCursorProtected(this.readCursor) &&
        this.outCount > this.pauseTrimThresholdSamples &&
        this.consecutiveSilentSamples >= keepSilence
      ) {
        let skipped = 0;
        while (
          skipped < maxSkip &&
          this.outCount > this.pauseTrimThresholdSamples &&
          !this.isCursorProtected(this.readCursor) &&
          Math.abs(this.outRing[this.outRead]) < this.silenceAmpThreshold &&
          Math.abs(this.outRing[(this.outRead + 1) % this.outCap]) < this.silenceAmpThreshold &&
          Math.abs(this.outRing[(this.outRead + 2) % this.outCap]) < this.silenceAmpThreshold &&
          Math.abs(this.outRing[(this.outRead + 3) % this.outCap]) < this.silenceAmpThreshold
        ) {
          this.outRead = (this.outRead + 1) % this.outCap;
          this.outCount--;
          this.readCursor++;
          this.pendingTrimmedSamples++;
          skipped++;
        }
      }

      let sample = this.outRing[this.outRead];
      this.outRead = (this.outRead + 1) % this.outCap;
      this.outCount--;
      this.readCursor++;

      const absSample = Math.abs(sample);
      this.silenceEnv = absSample > this.silenceEnv ? absSample : this.silenceEnv * 0.985;
      if (this.silenceEnv < this.silenceAmpThreshold) {
        this.consecutiveSilentSamples++;
      } else {
        this.consecutiveSilentSamples = 0;
      }

      if (this.fadeInRemaining > 0) {
        sample *= 1 - this.fadeInRemaining / this.fadeInTotal;
        this.fadeInRemaining--;
      }
      channel[i] = sample;
      written++;
    }

    if (written > 0) {
      this.emptyQuanta = 0;
      this.lastFadeSample = channel[written - 1];
    }

    if (written < channel.length) {
      const rem = channel.length - written;
      for (let i = 0; i < rem; i++) {
        this.lastFadeSample *= 0.97;
        channel[written + i] = this.lastFadeSample;
      }
      if (this.outCount === 0) {
        this.emptyQuanta++;
        if (this.emptyQuanta >= this.reprimeAfterQuanta) {
          this.primed = false;
          this.consecutiveSilentSamples = 0;
          const trimmedMs = Math.round((this.pendingTrimmedSamples / this.sr) * 1000);
          this.pendingTrimmedSamples = 0;
          this.port.postMessage({ type: 'queue', queueMs: 0, trimmedMs, primed: false });
        }
      }
    }

    // Report live playout queue depth + trimmed silence (~15x/sec = 64ms cadence) for tight lip-sync & subtitles
    this.queueReportCounter++;
    if (this.queueReportCounter >= 12) {
      this.queueReportCounter = 0;
      const trimmedMs = Math.round((this.pendingTrimmedSamples / this.sr) * 1000);
      this.pendingTrimmedSamples = 0;
      this.port.postMessage({
        type: 'queue',
        queueMs: Math.round((this.outCount / this.sr) * 1000),
        trimmedMs,
        primed: this.primed,
      });
    }

    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('pcm-speech-processor', PcmSpeechProcessor);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PcmSpeechProcessor };
}
