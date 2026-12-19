/**
 * Real-time AudioWorkletProcessor for native 24kHz translated speech playback.
 *
 * Streams incoming 24kHz mono PCM directly through a 30-second circular ring buffer at
 * exact 1.00x real-time rate with a smooth 60ms prime cushion.
 */
class PcmSpeechProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.sr = sampleRate || 24000;
    this.outCap = this.sr * 30;
    this.outRing = new Float32Array(this.outCap);
    this.outRead = 0;
    this.outWrite = 0;
    this.outCount = 0;

    // 80ms initial jitter cushion -> glitch-free playback across streaming TTS audio chunks
    this.primed = false;
    this.primeSamples = Math.round(this.sr * 0.08);
    this.emptyQuanta = 0;
    // Only re-prime after >600ms of continuous empty silence (end of utterance, never mid-sentence)
    this.reprimeAfterQuanta = Math.round((this.sr * 0.6) / 128);
    this.lastFadeSample = 0;
    this.pendingFadeOutSamples = 0;
    this.queueReportCounter = 0;
    // Lossless adaptive pause trimming: when queue > 120ms, trim only dead silence (> 25ms at < -46 dBFS)
    this.pauseTrimThresholdSamples = Math.round(this.sr * 0.12);
    this.minSilenceKeepSamples = Math.round(this.sr * 0.025);
    this.silenceAmpThreshold = 0.005;
    this.consecutiveSilentSamples = 0;
    // Protects intentional early-phrase lip-sync alignment silence from being trimmed
    this.protectedSilenceSamples = 0;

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
    this.primed = false;
    this.emptyQuanta = 0;
    this.consecutiveSilentSamples = 0;
    this.protectedSilenceSamples = 0;
    // Smooth ~10ms anti-click decay from lastFadeSample instead of abrupt DC step
    this.pendingFadeOutSamples = Math.abs(this.lastFadeSample) > 0.0005 ? 240 : 0;
    this.port.postMessage({ type: 'queue', queueMs: 0 });
  }

  pushSamples(samples, synthLatencyMs, alignPadMs) {
    // Measure raw un-padded pre-push wait so LiveLipSyncMath always tracks true pipeline latency
    const prePushWaitMs = Math.round((this.outCount / this.sr) * 1000);
    const effectiveWaitMs = this.primed ? prePushWaitMs : Math.max(80, prePushWaitMs);

    // Early-phrase lip-sync alignment: if a short clause arrived earlier than Cinema Vis while queue is low,
    // prepend bounded silence (<= 450ms) so the voice starts right when the speaker's lips move on screen.
    if (
      typeof alignPadMs === 'number' &&
      alignPadMs > 25 &&
      prePushWaitMs < 120
    ) {
      const clampedPadMs = Math.min(450, Math.round(alignPadMs));
      const padSamples = Math.round((clampedPadMs / 1000) * this.sr);
      for (let i = 0; i < padSamples; i++) {
        if (this.outCount >= this.outCap) {
          this.outRead = (this.outRead + 1) % this.outCap;
          this.outCount--;
        }
        this.outRing[this.outWrite] = 0;
        this.outWrite = (this.outWrite + 1) % this.outCap;
        this.outCount++;
      }
      this.protectedSilenceSamples += padSamples;
    }

    for (let i = 0; i < samples.length; i++) {
      if (this.outCount >= this.outCap) {
        this.outRead = (this.outRead + 1) % this.outCap;
        this.outCount--;
      }
      this.outRing[this.outWrite] = samples[i];
      this.outWrite = (this.outWrite + 1) % this.outCap;
      this.outCount++;
    }

    this.port.postMessage({
      type: 'enqueue',
      waitMs: effectiveWaitMs,
      queueMs: Math.round((this.outCount / this.sr) * 1000),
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
        this.emptyQuanta = 0;
        this.pendingFadeOutSamples = 0;
      } else {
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

      // When playout queue exceeds 120ms and we are inside a sustained silent gap (> 25ms),
      // gently trim excess dead silence (never speech, never speed/pitch change, never alignment pad).
      if (
        this.protectedSilenceSamples === 0 &&
        this.outCount > this.pauseTrimThresholdSamples &&
        this.consecutiveSilentSamples >= this.minSilenceKeepSamples
      ) {
        let skipped = 0;
        while (
          skipped < 4 &&
          this.outCount > this.pauseTrimThresholdSamples &&
          Math.abs(this.outRing[this.outRead]) < this.silenceAmpThreshold
        ) {
          this.outRead = (this.outRead + 1) % this.outCap;
          this.outCount--;
          skipped++;
        }
      }

      const sample = this.outRing[this.outRead];
      this.outRead = (this.outRead + 1) % this.outCap;
      this.outCount--;
      if (this.protectedSilenceSamples > 0) {
        this.protectedSilenceSamples--;
      }
      channel[i] = sample;
      written++;

      if (Math.abs(sample) < this.silenceAmpThreshold) {
        this.consecutiveSilentSamples++;
      } else {
        this.consecutiveSilentSamples = 0;
      }
    }

    if (written > 0) {
      this.emptyQuanta = 0;
      this.lastFadeSample = channel[written - 1];
    }

    if (written < channel.length) {
      const rem = channel.length - written;
      for (let i = 0; i < rem; i++) {
        this.lastFadeSample *= 0.85;
        channel[written + i] = this.lastFadeSample;
      }
      if (this.outCount === 0) {
        this.emptyQuanta++;
        if (this.emptyQuanta >= this.reprimeAfterQuanta) {
          this.primed = false;
          this.consecutiveSilentSamples = 0;
          this.port.postMessage({ type: 'queue', queueMs: 0 });
        }
      }
    }

    // Report live playout queue depth (~4x/sec) for lip-sync telemetry
    this.queueReportCounter++;
    if (this.queueReportCounter >= 47) {
      this.queueReportCounter = 0;
      this.port.postMessage({
        type: 'queue',
        queueMs: Math.round((this.outCount / this.sr) * 1000),
      });
    }

    return true;
  }
}

registerProcessor('pcm-speech-processor', PcmSpeechProcessor);
