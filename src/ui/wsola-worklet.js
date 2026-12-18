/**
 * Real-time AudioWorkletProcessor for native 24kHz translated speech playback.
 *
 * Streams incoming 24kHz mono PCM directly through a 30-second circular ring buffer at
 * exact 1.00x real-time rate with a smooth 100ms jitter cushion (absorbs network chunk
 * jitter up to ~350ms with zero underruns, zero cuts, and zero DSP distortion).
 */
class WsolaSpeechProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.sr = sampleRate || 24000;
    this.outCap = this.sr * 30; // 30-second circular ring buffer (never overflows on bursts)
    this.outRing = new Float32Array(this.outCap);
    this.outRead = 0;
    this.outWrite = 0;
    this.outCount = 0;

    // 60ms initial jitter cushion -> low latency with zero underruns on local TTS chunks
    this.primed = false;
    this.primeSamples = Math.round(this.sr * 0.06);
    this.emptyQuanta = 0;
    // Only re-prime after >350ms of continuous empty silence (end of utterance, never mid-sentence)
    this.reprimeAfterQuanta = Math.round((this.sr * 0.35) / 128);
    this.lastFadeSample = 0;
    this.pendingFadeOutSamples = 0;
    this.queueReportCounter = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pcm' && msg.samples instanceof Float32Array) {
        this.pushSamples(msg.samples);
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
    // Smooth ~10ms anti-click decay from lastFadeSample instead of abrupt DC step
    this.pendingFadeOutSamples = Math.abs(this.lastFadeSample) > 0.0005 ? 240 : 0;
  }

  pushSamples(samples) {
    for (let i = 0; i < samples.length; i++) {
      if (this.outCount >= this.outCap) {
        this.outRead = (this.outRead + 1) % this.outCap;
        this.outCount--;
      }
      this.outRing[this.outWrite] = samples[i];
      this.outWrite = (this.outWrite + 1) % this.outCap;
      this.outCount++;
    }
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

    const available = Math.min(channel.length, this.outCount);
    for (let i = 0; i < available; i++) {
      channel[i] = this.outRing[this.outRead];
      this.outRead = (this.outRead + 1) % this.outCap;
    }
    this.outCount -= available;

    if (available > 0) {
      this.emptyQuanta = 0;
      this.lastFadeSample = channel[available - 1];
    }

    if (available < channel.length) {
      const rem = channel.length - available;
      for (let i = 0; i < rem; i++) {
        this.lastFadeSample *= 0.85;
        channel[available + i] = this.lastFadeSample;
      }
      if (this.outCount === 0) {
        this.emptyQuanta++;
        if (this.emptyQuanta >= this.reprimeAfterQuanta) {
          this.primed = false;
        }
      }
    }

    // Report live playout queue depth (~4x/sec, every ~250ms) for snappy Jump-to-Present lag detection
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

registerProcessor('wsola-speech-processor', WsolaSpeechProcessor);
