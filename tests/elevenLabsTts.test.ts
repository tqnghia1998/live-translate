import { describe, expect, it, vi } from 'vitest';
import { isValidElevenLabsVoiceId, normalizeApiBaseUrl } from '../src/config/constants';
import { ElevenLabsTtsClient } from '../src/tts/elevenLabsTtsClient';
import type { TranslatedAudioEvent } from '../src/soniox/types';

function makePcmChunk(value = 1800, samples = 240): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(value, i * 2);
  return buf;
}

describe('ElevenLabsTtsClient', () => {
  it('streams 24kHz PCM via custom base URL, preserves FIFO order, handles odd-byte splits, and tags isFirstChunk only on chunk 1', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const resolvers: Array<() => void> = [];

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const idx = calls.length;
      calls.push({ url, headers, body });

      // Stream 1 resolves AFTER Stream 2 to prove FIFO ordering
      const pcmA = makePcmChunk(idx === 0 ? 1500 : 2500, 120);
      const pcmB = makePcmChunk(idx === 0 ? 1600 : 2600, 120);
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          if (idx === 0) {
            await new Promise<void>((r) => { resolvers.push(r); });
          }
          // Intentionally split at an odd byte boundary to verify 16-bit alignment
          controller.enqueue(new Uint8Array(pcmA.subarray(0, 101)));
          controller.enqueue(new Uint8Array(pcmA.subarray(101)));
          controller.enqueue(new Uint8Array(pcmB));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    const client = new ElevenLabsTtsClient({
      apiKey: 'el-test-key',
      initialLanguage: 'en',
      baseUrl: 'https://proxy.example.com/elevenlabs/',
      model: 'eleven_flash_v2_5',
      voiceId: 'voice-default',
      speed: 1.3, // clamped to 1.2 for ElevenLabs
      voiceResolver: (spk) => (spk === '2' ? 'voice-spk-2' : undefined),
      debounceMs: 20,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const events: TranslatedAudioEvent[] = [];
    client.on('audio', (evt: TranslatedAudioEvent) => events.push(evt));

    await client.connect();
    expect(client.isReady()).toBe(true);

    client.sendTextChunk('First sentence.', 'en', Date.now() - 250, '1');
    client.sendTextChunk('Second sentence.', 'en', Date.now() - 120, '2');

    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0].url).toBe(
      'https://proxy.example.com/elevenlabs/v1/text-to-speech/voice-default/stream?output_format=pcm_24000'
    );
    expect(calls[1].url).toBe(
      'https://proxy.example.com/elevenlabs/v1/text-to-speech/voice-spk-2/stream?output_format=pcm_24000'
    );
    expect(calls[0].headers['xi-api-key']).toBe('el-test-key');
    expect((calls[0].body.voice_settings as { speed: number }).speed).toBe(1.2);
    // previous_text is scoped per voice so speaker 2 is not conditioned on speaker 1's words
    expect(calls[1].body.previous_text).toBeUndefined();

    // Stream 2 has finished, but FIFO must hold it behind Stream 1
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toHaveLength(0);

    // Release Stream 1 -> Stream 1 chunks emit first, then Stream 2 chunks
    resolvers[0]();
    await vi.waitFor(() => {
      const ids = new Set(events.map((e) => e.streamId));
      expect(ids.size).toBe(2);
    });

    // A follow-up sentence on speaker 1 receives speaker 1's prior sentence as previous_text
    client.setSpeed(0.5);
    client.sendTextChunk('Third sentence.', 'en', Date.now() - 60, '1');
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].body.previous_text).toBe('First sentence.');
    expect((calls[2].body.voice_settings as { speed: number }).speed).toBe(0.7);

    const firstStreamEvents = events.filter((e) => e.streamId === 'el-1');
    const secondStreamEvents = events.filter((e) => e.streamId === 'el-2');
    expect(firstStreamEvents.length).toBeGreaterThanOrEqual(2);
    expect(secondStreamEvents.length).toBeGreaterThanOrEqual(1);
    expect(events.indexOf(firstStreamEvents[firstStreamEvents.length - 1])).toBeLessThan(
      events.indexOf(secondStreamEvents[0])
    );

    // isFirstChunk must be true ONLY on chunk 1 of each stream
    expect(firstStreamEvents[0].isFirstChunk).toBe(true);
    expect(firstStreamEvents[0].text).toBe('First sentence.');
    for (const cont of firstStreamEvents.slice(1)) {
      expect(cont.isFirstChunk).toBe(false);
      expect(cont.latencyMs).toBeUndefined();
    }
    expect(secondStreamEvents[0].isFirstChunk).toBe(true);
    expect(secondStreamEvents[0].text).toBe('Second sentence.');

    // All emitted PCM buffers must remain 16-bit even-byte aligned
    for (const evt of events) {
      expect(evt.pcm24k.length % 2).toBe(0);
    }

    client.close();
  });

  it('emits creditsExhausted on HTTP 402 and validates custom base URLs', async () => {
    const fetchFn = vi.fn(async () => new Response('quota_exceeded', { status: 402 }));
    const client = new ElevenLabsTtsClient({
      apiKey: 'el-test-key',
      initialLanguage: 'vi',
      debounceMs: 10,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const exhausted = vi.fn();
    client.on('creditsExhausted', exhausted);
    await client.connect();
    client.sendTextChunk('Xin chao.', 'vi');
    await vi.waitFor(() => expect(exhausted).toHaveBeenCalledTimes(1));
    client.close();

    expect(normalizeApiBaseUrl('https://custom.api.example/v1-proxy/', 'https://api.elevenlabs.io')).toBe(
      'https://custom.api.example/v1-proxy'
    );
    expect(normalizeApiBaseUrl('http://127.0.0.1:8080/', 'https://api.elevenlabs.io')).toBe(
      'http://127.0.0.1:8080'
    );
    expect(() => normalizeApiBaseUrl('http://remote.insecure.example', 'https://api.elevenlabs.io')).toThrow(/https/i);
    expect(() => normalizeApiBaseUrl('https://user:pass@api.elevenlabs.io', 'https://api.elevenlabs.io')).toThrow(/credentials/i);
    expect(isValidElevenLabsVoiceId('EXAVITQu4vr4xnSDxMaL')).toBe(true);
    expect(isValidElevenLabsVoiceId('../admin')).toBe(false);
    expect(isValidElevenLabsVoiceId('bad/voice?x=1')).toBe(false);
    expect(() => new ElevenLabsTtsClient({ apiKey: 'el-test-key', initialLanguage: 'en', voiceId: '../admin' })).toThrow(/Voice ID/i);
  });
});
