import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { PcmSpeechProcessor } = require('../src/ui/pcm-worklet.js');

const SR = 24000;

function makeTone(durationMs: number, amp = 0.25): Float32Array {
  const n = Math.round((durationMs / 1000) * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * 440 * i) / SR);
  }
  return out;
}

describe('PcmSpeechProcessor (24kHz Speech Playout Worklet)', () => {
  it('protects alignment padding using monotonic cursor intervals even when preceding head speech is already queued', () => {
    const proc = new PcmSpeechProcessor();
    const messages: Array<Record<string, unknown>> = [];
    proc.port.postMessage = (msg: Record<string, unknown>) => messages.push(msg);

    // Push 100ms of speech (already < 120ms threshold), then push another chunk with 200ms alignPadMs
    proc.pushSamples(makeTone(100), 2000, 0);
    proc.pushSamples(makeTone(100), 2000, 200);

    // Verify protectedRanges captured the exact 200ms pad interval AFTER the first 100ms of speech
    expect(proc.protectedRanges.length).toBe(1);
    const [range] = proc.protectedRanges;
    expect(range.start).toBe(Math.round(0.1 * SR));
    expect(range.end - range.start).toBe(Math.round(0.2 * SR));

    // Render all 400ms (100ms speech + 200ms protected pad + 100ms speech): ZERO samples should be trimmed!
    const out = new Float32Array(128);
    let totalTrimmedMs = 0;
    for (let i = 0; i < 90; i++) {
      proc.process([], [[out]]);
    }
    for (const m of messages) {
      if (m.type === 'queue' && typeof m.trimmedMs === 'number') {
        totalTrimmedMs += m.trimmedMs;
      }
    }
    expect(totalTrimmedMs).toBe(0);
    // Protected range is cleaned up once readCursor passes it
    expect(proc.protectedRanges.length).toBe(0);
  });

  it('auto-flushes very short utterances (< 80ms prime threshold) after 12 silent quanta instead of hanging silently', () => {
    const proc = new PcmSpeechProcessor();
    // Push a tiny 40ms word ("No.") — below the 80ms prime threshold
    proc.pushSamples(makeTone(40, 0.3), 1800, 0);
    expect(proc.primed).toBe(false);

    const out = new Float32Array(128);
    let maxAbs = 0;
    for (let i = 0; i < 30; i++) {
      proc.process([], [[out]]);
      for (let j = 0; j < out.length; j++) {
        const a = Math.abs(out[j]);
        if (a > maxAbs) maxAbs = a;
      }
    }
    expect(maxAbs).toBeGreaterThan(0.15);
  });

  it('reports accurate trimmedMs telemetry when 5:1 pause trimming compresses long unprotected silence', () => {
    const proc = new PcmSpeechProcessor();
    const messages: Array<Record<string, unknown>> = [];
    proc.port.postMessage = (msg: Record<string, unknown>) => messages.push(msg);

    // Push 100ms speech + 500ms unprotected silence + 100ms speech
    const speech = makeTone(100, 0.3);
    const silence = new Float32Array(Math.round(0.5 * SR));
    const combined = new Float32Array(speech.length * 2 + silence.length);
    combined.set(speech, 0);
    combined.set(silence, speech.length);
    combined.set(speech, speech.length + silence.length);
    proc.pushSamples(combined, 2000, 0);

    const out = new Float32Array(128);
    for (let i = 0; i < 120; i++) {
      proc.process([], [[out]]);
    }

    const totalTrimmedMs = messages
      .filter((m) => m.type === 'queue' && typeof m.trimmedMs === 'number')
      .reduce((acc, m) => acc + (m.trimmedMs as number), 0);
    // 500ms silence > 45ms threshold -> 5:1 compression trims ~360ms
    expect(totalTrimmedMs).toBeGreaterThan(250);
    expect(totalTrimmedMs).toBeLessThan(480);

    // flush resets queue cleanly and outputs silence
    proc.port.onmessage?.({ data: { type: 'flush' } });
    expect(proc.outCount).toBe(0);
    expect(proc.primed).toBe(false);
  });
});
