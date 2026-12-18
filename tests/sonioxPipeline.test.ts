import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from 'ws';
import { SonioxTranslationPipeline } from '../src/soniox/pipeline';
import type { WebSocketLike } from '../src/soniox/sttClient';
import type {
  SonioxLanguageCode,
  TranscriptEvent,
  TranslatedAudioEvent,
} from '../src/soniox/types';

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  sent: Array<string | Buffer | Uint8Array> = [];
  noDelaySet = false;
  keepAliveSet = false;
  closed = false;
  readonly _socket = {
    setNoDelay: (noDelay?: boolean) => {
      this.noDelaySet = Boolean(noDelay);
    },
    setKeepAlive: (enable?: boolean) => {
      this.keepAliveSet = Boolean(enable);
    },
  };

  constructor(
    public readonly url: string,
    public readonly options: ClientOptions
  ) {
    super();
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.emit('open');
    });
  }

  send(data: string | Buffer | Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }

  receiveJson(payload: unknown): void {
    this.emit('message', JSON.stringify(payload), false);
  }
}

class FakeLocalMatchaTts extends EventEmitter {
  ready = false;
  chunks: Array<{ text: string; language?: SonioxLanguageCode }> = [];
  flushed = 0;
  stopped = 0;
  closed = 0;

  isReady(): boolean {
    return this.ready;
  }
  async connect() {
    this.ready = true;
    return { handshakeMs: 8 };
  }
  sendTextChunk(text: string, language?: SonioxLanguageCode): boolean {
    this.chunks.push({ text, language });
    return true;
  }
  flushPendingBuffer(): void {
    this.flushed++;
  }
  stopSpeaking(): void {
    this.stopped++;
  }
  close(): void {
    this.ready = false;
    this.closed++;
  }
  emitAudio(pcm24k: Buffer, direction: 'zh-to-en' | 'en-to-zh' = 'zh-to-en'): void {
    this.emit('audio', { pcm24k, direction });
  }
}

class FakeAppleTts extends EventEmitter {
  ready = false;
  spoken: Array<{ text: string; language?: SonioxLanguageCode }> = [];
  stopped = 0;
  closed = 0;

  isReady(): boolean {
    return this.ready;
  }
  getVoiceInfo() {
    return {
      language: 'en-US',
      voiceName: 'Samantha',
      voiceIdentifier: 'com.apple.voice.enhanced.en-US.Samantha',
      quality: 'enhanced' as const,
      isCompactOnly: false,
    };
  }
  async connect() {
    this.ready = true;
    return { handshakeMs: 12, voiceInfo: this.getVoiceInfo() };
  }
  sendTextChunk(text: string, language?: SonioxLanguageCode): boolean {
    this.spoken.push({ text, language });
    return true;
  }
  stopSpeaking(): void {
    this.stopped++;
  }
  close(): void {
    this.ready = false;
    this.closed++;
  }
}

describe('Soniox Real-Time STT Translation + Local/Apple TTS Pipeline', () => {
  it('defaults to Matcha Local TTS, opens ONLY the STT WebSocket with Bearer auth & TCP_NODELAY, and filters finalized translated tokens', async () => {
    const sockets: FakeWebSocket[] = [];
    let localTts!: FakeLocalMatchaTts;
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-test-key-123',
      direction: 'zh-to-en',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
      localTtsFactory: () => {
        localTts = new FakeLocalMatchaTts();
        return localTts;
      },
    });

    const sourceCaps: TranscriptEvent[] = [];
    const translatedCaps: TranscriptEvent[] = [];
    const audioOut: TranslatedAudioEvent[] = [];

    pipeline.on('inputTranscript', (e) => sourceCaps.push(e));
    pipeline.on('outputTranscript', (e) => translatedCaps.push(e));
    pipeline.on('audio', (e) => audioOut.push(e));

    const telemetry = await pipeline.start();
    expect(telemetry.ttsProvider).toBe('local');
    expect(telemetry.regionLabel).toBe('soniox:stt-v6+matcha-local');
    expect(telemetry.tcpNoDelayApplied).toBe(true);
    expect(telemetry.perMessageDeflate).toBe(false);

    // CRITICAL: ONLY 1 WebSocket (STT) opened; ZERO cloud TTS WebSockets!
    expect(sockets).toHaveLength(1);
    const sttWs = sockets[0];
    expect(sttWs.url).toContain('stt-rt.soniox.com');
    expect(sttWs.options.headers).toEqual({ Authorization: 'Bearer snx-test-key-123' });
    expect(sttWs.options.perMessageDeflate).toBe(false);
    expect(sttWs.noDelaySet).toBe(true);

    // Verify STT initial config message
    const sttConfig = JSON.parse(sttWs.sent[0] as string);
    expect(sttConfig).toEqual({
      model: 'stt-rt-v6',
      audio_format: 'pcm_s16le',
      sample_rate: 16000,
      num_channels: 1,
      enable_endpoint_detection: true,
      max_endpoint_delay_ms: 300,
      endpoint_latency_adjustment_level: 2,
      translation: {
        type: 'one_way',
        target_language: 'en',
      },
    });

    // Forward raw binary PCM audio frame directly to STT
    const pcm16k = Buffer.alloc(640, 7);
    pipeline.markSpeechOnset(Date.now() - 400);
    pipeline.sendAudioFrame(pcm16k);
    expect(Buffer.isBuffer(sttWs.sent[1])).toBe(true);
    expect((sttWs.sent[1] as Buffer).length).toBe(640);

    // Emit mixed tokens: original + non-final translation + final translation
    sttWs.receiveJson({
      tokens: [
        { text: '你好', is_final: true, translation_status: 'original', language: 'zh' },
        { text: '世界', is_final: false, translation_status: 'original', language: 'zh' },
        { text: 'Hello ', is_final: true, translation_status: 'translation', language: 'en' },
        { text: 'world', is_final: false, translation_status: 'translation', language: 'en' },
      ],
    });

    // Original tokens emitted to UI source captions only, NEVER sent to TTS!
    expect(sourceCaps).toHaveLength(1);
    expect(sourceCaps[0].finalText).toBe('你好');
    expect(sourceCaps[0].interimText).toBe('世界');

    // ONLY finalized translated token ("Hello ") forwarded to local Matcha TTS!
    expect(localTts.chunks).toEqual([{ text: 'Hello ', language: 'en' }]);

    // Translated captions received both final + interim
    expect(translatedCaps).toHaveLength(1);
    expect(translatedCaps[0].finalText).toBe('Hello ');
    expect(translatedCaps[0].interimText).toBe('world');

    // Local Matcha PCM output propagates with speech-onset latency telemetry
    const rawPcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    localTts.emitAudio(rawPcm);
    expect(audioOut).toHaveLength(1);
    expect(audioOut[0].pcm24k).toEqual(rawPcm);
    expect(audioOut[0].latencyMs).toBeGreaterThanOrEqual(350);

    // Endpoint flushes pending local Matcha phrase buffer
    sttWs.receiveJson({
      tokens: [{ text: '<end>', is_final: true, translation_status: 'none' }],
    });
    expect(localTts.flushed).toBe(1);

    // Graceful stop closes both STT socket and local Matcha TTS
    pipeline.stop();
    expect(sttWs.closed).toBe(true);
    expect(localTts.stopped).toBeGreaterThanOrEqual(1);
    expect(localTts.closed).toBe(1);
  });

  it('supports two_way bidirectional STT config and sends {"type":"ping"} keepalive when audio pauses', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const pipeline = new SonioxTranslationPipeline({
        apiKey: 'snx-keepalive-key',
        direction: 'bidirectional',
        wsFactory: (url, opts) => {
          const ws = new FakeWebSocket(url, opts);
          sockets.push(ws);
          return ws;
        },
        localTtsFactory: () => new FakeLocalMatchaTts(),
      });

      const startPromise = pipeline.start();
      await vi.advanceTimersByTimeAsync(10);
      await startPromise;

      expect(sockets).toHaveLength(1);
      const sttWs = sockets[0];
      const sttConfig = JSON.parse(sttWs.sent[0] as string);
      expect(sttConfig.translation).toEqual({
        type: 'two_way',
        language_a: 'zh',
        language_b: 'en',
      });

      // Default keepalive fires well inside Soniox's 20s server idle timeout (at ~10-12s)
      await vi.advanceTimersByTimeAsync(13_000);
      expect(sttWs.sent.some((m) => m === '{"type":"ping"}')).toBe(true);

      // Even if a 408 request_timeout arrives (e.g., after laptop sleep), it reconnects silently without emitting error
      const errors: Error[] = [];
      pipeline.on('error', (e) => errors.push(e));
      sttWs.receiveJson({
        error_code: 408,
        error_type: 'request_timeout',
        error_message: 'Request timeout.',
      });
      expect(errors).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1500);
      expect(sockets).toHaveLength(2);

      pipeline.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('switches cleanly between Matcha Local and Apple Built-In without opening any cloud TTS WebSocket', async () => {
    const sockets: FakeWebSocket[] = [];
    const localInstances: FakeLocalMatchaTts[] = [];
    const appleInstances: FakeAppleTts[] = [];

    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-switch-key',
      direction: 'zh-to-en',
      ttsProvider: 'apple',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
      localTtsFactory: () => {
        const inst = new FakeLocalMatchaTts();
        localInstances.push(inst);
        return inst;
      },
      appleTtsFactory: () => {
        const inst = new FakeAppleTts();
        appleInstances.push(inst);
        return inst;
      },
    });

    const telemetry = await pipeline.start();
    expect(telemetry.ttsProvider).toBe('apple');
    expect(telemetry.regionLabel).toBe('soniox:stt-v6+apple-tts');
    expect(sockets).toHaveLength(1);
    expect(appleInstances).toHaveLength(1);
    expect(localInstances).toHaveLength(0);

    // Finalized translated tokens route to Apple TTS
    sockets[0].receiveJson({
      tokens: [
        { text: '你好', is_final: true, translation_status: 'original', language: 'zh' },
        { text: 'Hello there!', is_final: true, translation_status: 'translation', language: 'en' },
      ],
    });
    expect(appleInstances[0].spoken).toEqual([{ text: 'Hello there!', language: 'en' }]);

    // Switch live from apple -> local: tears down Apple TTS and starts Matcha Local (still 1 STT WS!)
    await pipeline.setTtsProvider('local');
    expect(appleInstances[0].stopped).toBeGreaterThanOrEqual(1);
    expect(appleInstances[0].closed).toBe(1);
    expect(localInstances).toHaveLength(1);
    expect(sockets).toHaveLength(1);

    sockets[0].receiveJson({
      tokens: [{ text: 'Now local!', is_final: true, translation_status: 'translation', language: 'en' }],
    });
    expect(localInstances[0].chunks).toEqual([{ text: 'Now local!', language: 'en' }]);

    // Switch back from local -> apple: tears down Matcha Local cleanly
    await pipeline.setTtsProvider('apple');
    expect(localInstances[0].stopped).toBeGreaterThanOrEqual(1);
    expect(localInstances[0].closed).toBe(1);
    expect(appleInstances).toHaveLength(2);
    expect(sockets).toHaveLength(1);

    pipeline.stop();
  });
});
