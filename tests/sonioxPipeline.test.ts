import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from 'ws';
import { CARTESIA_VOICE_POOLS } from '../src/config/constants';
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
    public readonly options: ClientOptions,
    autoOpen = true
  ) {
    super();
    if (autoOpen) {
      queueMicrotask(() => this.triggerOpen());
    }
  }

  triggerOpen(): void {
    if (this.closed || this.readyState === 1) return;
    this.readyState = 1;
    this.emit('open');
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

class FakeTtsClient extends EventEmitter {
  ready = false;
  chunks: Array<{ text: string; language?: SonioxLanguageCode }> = [];
  lastOnsetWallMs?: number;
  flushed = 0;
  cleared = 0;
  stopped = 0;
  closed = 0;
  lastSpeed: number | null = null;

  isReady(): boolean {
    return this.ready;
  }
  async connect() {
    this.ready = true;
    return { handshakeMs: 42, tcpNoDelayApplied: true };
  }
  sendTextChunk(text: string, language?: SonioxLanguageCode, onsetWallMs?: number): boolean {
    this.chunks.push({ text, language });
    if (typeof onsetWallMs === 'number') {
      this.lastOnsetWallMs = onsetWallMs;
    }
    return true;
  }
  flushPendingBuffer(): void {
    this.flushed++;
  }
  clearPendingBuffer(): void {
    this.cleared++;
  }
  setSpeed(speed: number): void {
    this.lastSpeed = speed;
  }
  stopSpeaking(): void {
    this.stopped++;
  }
  close(): void {
    this.ready = false;
    this.closed++;
  }
  emitAudio(pcm24k: Buffer, direction = 'to-en'): void {
    const latencyMs =
      typeof this.lastOnsetWallMs === 'number'
        ? Math.max(0, Date.now() - this.lastOnsetWallMs)
        : undefined;
    this.emit('audio', { pcm24k, direction, isFirstChunk: true, latencyMs });
  }
}

describe('Soniox Dual-WebSocket Pipeline (stt-rt-v6 + tts-rt-v2)', () => {
  it('opens STT + TTS WebSockets with Bearer auth & TCP_NODELAY and forwards only finalized translated tokens to TTS', async () => {
    const sockets: FakeWebSocket[] = [];
    let ttsClient!: FakeTtsClient;
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-test-key-123',
      targetLanguage: 'en',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
      ttsClientFactory: () => {
        ttsClient = new FakeTtsClient();
        return ttsClient;
      },
    });

    const sourceCaps: TranscriptEvent[] = [];
    const translatedCaps: TranscriptEvent[] = [];
    const audioOut: TranslatedAudioEvent[] = [];

    pipeline.on('inputTranscript', (e) => sourceCaps.push(e));
    pipeline.on('outputTranscript', (e) => translatedCaps.push(e));
    pipeline.on('audio', (e) => audioOut.push(e));

    const telemetry = await pipeline.start();
    expect(telemetry.regionLabel).toBe('soniox:stt-v6+tts-v2');
    expect(telemetry.tcpNoDelayApplied).toBe(true);
    expect(telemetry.perMessageDeflate).toBe(false);
    expect(telemetry.ttsHandshakeMs).toBe(42);

    expect(sockets).toHaveLength(1);
    const sttWs = sockets[0];
    expect(sttWs.url).toContain('stt-rt.soniox.com');
    expect(sttWs.options.headers).toEqual({ Authorization: 'Bearer snx-test-key-123' });
    expect(sttWs.options.perMessageDeflate).toBe(false);
    expect(sttWs.noDelaySet).toBe(true);

    const sttConfig = JSON.parse(sttWs.sent[0] as string);
    expect(sttConfig).toEqual({
      model: 'stt-rt-v6',
      audio_format: 'pcm_s16le',
      sample_rate: 16000,
      num_channels: 1,
      enable_endpoint_detection: true,
      enable_speaker_diarization: true,
      max_endpoint_delay_ms: 500,
      endpoint_latency_adjustment_level: 1,
      translation: {
        type: 'one_way',
        target_language: 'en',
      },
    });

    const pcm16k = Buffer.alloc(640, 7);
    pipeline.markSpeechOnset(Date.now() - 400);
    pipeline.sendAudioFrame(pcm16k);
    expect(Buffer.isBuffer(sttWs.sent[1])).toBe(true);
    expect((sttWs.sent[1] as Buffer).length).toBe(640);

    sttWs.receiveJson({
      tokens: [
        { text: '你好', is_final: true, translation_status: 'original', language: 'zh' },
        { text: '世界', is_final: false, translation_status: 'original', language: 'zh' },
        { text: 'Hello ', is_final: true, translation_status: 'translation', language: 'en' },
        { text: 'world', is_final: false, translation_status: 'translation', language: 'en' },
      ],
    });

    expect(sourceCaps).toHaveLength(1);
    expect(sourceCaps[0].finalText).toBe('你好');
    expect(sourceCaps[0].interimText).toBe('世界');
    expect(ttsClient.chunks).toEqual([{ text: 'Hello ', language: 'en' }]);
    expect(translatedCaps).toHaveLength(1);
    expect(translatedCaps[0].finalText).toBe('Hello ');
    expect(translatedCaps[0].interimText).toBe('world');

    // When the speaker switches into the target language itself (e.g. English inside a Chinese video),
    // Soniox emits `translation_status: "none"` with `language: "en"` (no `"translation"` duplicate).
    // Those target-language tokens MUST pass through to TTS & translated captions while `original` Chinese stays source-only!
    sttWs.receiveJson({
      tokens: [
        { text: 'this is English,', is_final: true, translation_status: 'none', language: 'en', start_ms: 1200 },
        { text: ' 然后回到中文', is_final: true, translation_status: 'original', language: 'zh', start_ms: 2100 },
      ],
    });
    expect(ttsClient.chunks).toEqual([
      { text: 'Hello ', language: 'en' },
      { text: 'this is English,', language: 'en' },
    ]);
    expect(translatedCaps).toHaveLength(2);
    expect(translatedCaps[1].finalText).toBe('this is English,');

    const rawPcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    ttsClient.emitAudio(rawPcm);
    expect(audioOut).toHaveLength(1);
    expect(audioOut[0].pcm24k).toEqual(rawPcm);
    expect(audioOut[0].latencyMs).toBeGreaterThanOrEqual(350);

    sttWs.receiveJson({
      tokens: [{ text: '<end>', is_final: true, translation_status: 'none' }],
    });
    expect(ttsClient.flushed).toBe(1);

    // Live speed update propagates with 0ms interruption and no socket tear-down
    await pipeline.updateConfig({ ttsSpeed: 1.15 });
    expect(ttsClient.lastSpeed).toBe(1.15);
    expect(sockets).toHaveLength(1);

    pipeline.stop();
    expect(sttWs.closed).toBe(true);
    expect(ttsClient.stopped).toBeGreaterThanOrEqual(1);
    expect(ttsClient.closed).toBe(1);
  });

  it('performs make-before-break language switching while recording without dropping audio or closing TTS', async () => {
    const sockets: FakeWebSocket[] = [];
    const ttsInstances: FakeTtsClient[] = [];
    let holdSecondSocketOpen = false;

    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-hotswap-key',
      targetLanguage: 'en',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts, !holdSecondSocketOpen);
        sockets.push(ws);
        return ws;
      },
      ttsClientFactory: () => {
        const c = new FakeTtsClient();
        ttsInstances.push(c);
        return c;
      },
    });

    await pipeline.start();
    expect(sockets).toHaveLength(1);
    const oldStt = sockets[0];
    const tts = ttsInstances[0];

    // Begin live switch to Vietnamese while holding the new socket open in-flight
    holdSecondSocketOpen = true;
    const switchPromise = pipeline.setTargetLanguage('vi');

    // While new STT socket is connecting, old STT socket MUST remain open & keep receiving audio frames!
    expect(sockets).toHaveLength(2);
    const newStt = sockets[1];
    expect(oldStt.closed).toBe(false);
    const duringSwitchFrame = Buffer.alloc(640, 3);
    pipeline.sendAudioFrame(duringSwitchFrame);
    expect(oldStt.sent).toContain(duringSwitchFrame);

    // Once new STT socket opens, swap atomically, close old STT, keep TTS open!
    newStt.triggerOpen();
    await switchPromise;
    expect(oldStt.closed).toBe(true);
    expect(tts.closed).toBe(0);
    expect(tts.cleared).toBe(1);

    const nextConfig = JSON.parse(newStt.sent[0] as string);
    expect(nextConfig.translation).toEqual({ type: 'one_way', target_language: 'vi' });

    // Audio now streams directly to the new Vietnamese STT socket
    const afterSwitchFrame = Buffer.alloc(640, 9);
    pipeline.sendAudioFrame(afterSwitchFrame);
    expect(newStt.sent).toContain(afterSwitchFrame);

    // Finalized Vietnamese token forwards with language 'vi'
    newStt.receiveJson({
      tokens: [{ text: 'Xin chào!', is_final: true, translation_status: 'translation', language: 'vi' }],
    });
    expect(tts.chunks).toEqual([{ text: 'Xin chào!', language: 'vi' }]);

    pipeline.stop();
  });

  it('supports Japanese/Indonesian/Vietnamese target languages, sends 10s ping keepalive, and silently recovers from 408 timeout', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const pipeline = new SonioxTranslationPipeline({
        apiKey: 'snx-keepalive-key',
        targetLanguage: 'ja',
        wsFactory: (url, opts) => {
          const ws = new FakeWebSocket(url, opts);
          sockets.push(ws);
          return ws;
        },
        ttsClientFactory: () => new FakeTtsClient(),
      });

      const startPromise = pipeline.start();
      await vi.advanceTimersByTimeAsync(10);
      await startPromise;

      expect(sockets).toHaveLength(1);
      const sttWs = sockets[0];
      const sttConfig = JSON.parse(sttWs.sent[0] as string);
      expect(sttConfig.translation).toEqual({
        type: 'one_way',
        target_language: 'ja',
      });

      await vi.advanceTimersByTimeAsync(13_000);
      expect(sttWs.sent.some((m) => m === '{"type":"ping"}')).toBe(true);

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

  it('hot-swaps TTS provider live from Soniox to Cartesia Sonic 3 without interrupting STT', async () => {
    const sockets: FakeWebSocket[] = [];
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-test-key',
      targetLanguage: 'en',
      ttsProvider: 'soniox',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
    });

    await pipeline.start();
    // Socket 0 = Soniox STT, Socket 1 = Soniox TTS
    expect(sockets).toHaveLength(2);
    const sttWs = sockets[0];
    const sonioxTtsWs = sockets[1];
    expect(sttWs.url).toContain('stt-rt.soniox.com');
    expect(sonioxTtsWs.url).toContain('tts-rt.soniox.com');

    // Hot-swap to Cartesia Sonic 3 while recording
    await pipeline.updateConfig({
      ttsProvider: 'cartesia',
      cartesiaApiKey: 'sk_car_live_123',
    });

    // STT socket stayed open untouched; old Soniox TTS closed; new Cartesia TTS opened!
    expect(sockets).toHaveLength(3);
    const cartesiaTtsWs = sockets[2];
    expect(sttWs.closed).toBe(false);
    expect(sonioxTtsWs.closed).toBe(true);
    expect(cartesiaTtsWs.url).toContain('api.cartesia.ai/tts/websocket');
    expect(pipeline.getActiveTtsProvider()).toBe('cartesia');

    // Finalized translation now routes directly into Cartesia Sonic 3!
    sttWs.receiveJson({
      tokens: [{ text: 'Hello world!', is_final: true, translation_status: 'translation', language: 'en' }],
    });
    expect(cartesiaTtsWs.sent).toHaveLength(1);
    expect(JSON.parse(cartesiaTtsWs.sent[0] as string)).toMatchObject({
      model_id: 'sonic-3.6',
      transcript: 'Hello world!',
      language: 'en',
    });

    pipeline.stop();
    expect(sttWs.closed).toBe(true);
    expect(cartesiaTtsWs.closed).toBe(true);
  });

  it('routes diarized male and female speakers to distinct pitch-matched Cartesia voices on one socket', async () => {
    const sockets: FakeWebSocket[] = [];
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-diar-key',
      ttsProvider: 'cartesia',
      cartesiaApiKey: 'sk_car_diar_key',
      targetLanguage: 'en',
      multiSpeakerVoices: true,
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
    });

    await pipeline.start();
    const sttWs = sockets[0];
    const cartesiaWs = sockets[1];

    // Feed 600ms of 115 Hz male voice (0..600ms) followed by 600ms of 220 Hz female voice (600..1200ms)
    const makeTone = (hz: number, ms: number) => {
      const n = Math.round((ms / 1000) * 16000);
      const b = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) {
        const s = 0.25 * Math.sin((2 * Math.PI * hz * i) / 16000);
        b.writeInt16LE(Math.round(s * 32767), i * 2);
      }
      return b;
    };
    pipeline.sendAudioFrame(makeTone(115, 600));
    pipeline.sendAudioFrame(makeTone(220, 600));

    // Soniox emits speaker 1 (male 0..600ms) and speaker 2 (female 600..1200ms)
    sttWs.receiveJson({
      tokens: [
        { text: '你好', is_final: true, translation_status: 'original', language: 'zh', speaker: '1', start_ms: 0, end_ms: 600 },
        { text: 'What do you do?', is_final: true, translation_status: 'translation', language: 'en', speaker: '1' },
      ],
    });
    sttWs.receiveJson({
      tokens: [
        { text: '我工作了', is_final: true, translation_status: 'original', language: 'zh', speaker: '2', start_ms: 600, end_ms: 1200 },
        { text: 'I work freelance.', is_final: true, translation_status: 'translation', language: 'en', speaker: '2' },
      ],
    });

    expect(cartesiaWs.sent).toHaveLength(2);
    const frame1 = JSON.parse(cartesiaWs.sent[0] as string);
    const frame2 = JSON.parse(cartesiaWs.sent[1] as string);

    expect(frame1.voice.id).toBe(CARTESIA_VOICE_POOLS.male[0]); // Daniel
    expect(frame2.voice.id).toBe(CARTESIA_VOICE_POOLS.female[0]); // Paige

    // Disabling multiSpeakerVoices live hot-swaps STT without diarization while keeping TTS open
    await pipeline.updateConfig({ multiSpeakerVoices: false });
    expect(sockets).toHaveLength(3);
    const nextSttConfig = JSON.parse(sockets[2].sent[0] as string);
    expect(nextSttConfig.enable_speaker_diarization).toBeUndefined();
    expect(cartesiaWs.closed).toBe(false);

    pipeline.stop();
  });

  it('automatically falls back from Cartesia to Soniox TTS when Cartesia returns HTTP 402 (out of credits)', async () => {
    const sockets: FakeWebSocket[] = [];
    const fallbacks: string[] = [];
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-fallback-key',
      ttsProvider: 'cartesia',
      cartesiaApiKey: 'sk_car_empty_credits',
      targetLanguage: 'en',
      wsFactory: (url, opts) => {
        const isCartesia = url.includes('cartesia.ai');
        const ws = new FakeWebSocket(url, opts, !isCartesia);
        sockets.push(ws);
        if (isCartesia) {
          queueMicrotask(() => {
            ws.emit('error', new Error('Unexpected server response: 402'));
          });
        }
        return ws;
      },
    });
    pipeline.on('fallback', (msg: string) => fallbacks.push(msg));

    const telemetry = await pipeline.start();
    expect(pipeline.getActiveTtsProvider()).toBe('soniox');
    expect(telemetry.regionLabel).toBe('soniox:stt-v6+tts-v2');
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]).toContain('402');
    // Socket 0 = Soniox STT, Socket 1 = failed Cartesia TTS, Socket 2 = fallback Soniox TTS
    expect(sockets).toHaveLength(3);
    expect(sockets[2].url).toContain('tts-rt.soniox.com');

    pipeline.stop();
  });

  it('never lets speculative interim speaker labels overwrite finalized translation speaker identity', async () => {
    const sockets: FakeWebSocket[] = [];
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-interim-speaker-key',
      targetLanguage: 'en',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
      ttsClientFactory: () => new FakeTtsClient(),
    });
    const outEvents: Array<{ finalText: string; speaker?: string }> = [];
    pipeline.on('outputTranscript', (e) => outEvents.push({ finalText: e.finalText, speaker: e.speaker }));
    await pipeline.start();
    const sttWs = sockets[0];

    // Speaker 1 finalized, followed by Speaker 2 INTERIM ONLY -> finalized translation must keep Speaker 1!
    sttWs.receiveJson({
      tokens: [
        { text: '你好', is_final: true, translation_status: 'original', language: 'zh', speaker: '1', start_ms: 100 },
        { text: '等一下', is_final: false, translation_status: 'original', language: 'zh', speaker: '2', start_ms: 500 },
        { text: 'Hello.', is_final: true, translation_status: 'translation', language: 'en' },
      ],
    });
    expect(outEvents[0].speaker).toBe('1');
    pipeline.stop();
  });

  it('routes same-target-language speech to real-time sameLangWindow and skips TTS when Cinema raw passthrough is enabled', async () => {
    const sockets: FakeWebSocket[] = [];
    let ttsClient!: FakeTtsClient;
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-raw-pass-key',
      targetLanguage: 'en',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
      ttsClientFactory: () => {
        ttsClient = new FakeTtsClient();
        return ttsClient;
      },
    });
    pipeline.setCinemaRawPassthrough(true);

    const passWindows: Array<{ startWallMs: number; endWallMs: number }> = [];
    const translatedCaps: TranscriptEvent[] = [];
    pipeline.on('sameLangWindow', (w) => passWindows.push(w));
    pipeline.on('outputTranscript', (e) => translatedCaps.push(e));

    await pipeline.start();
    const sttWs = sockets[0];

    // Feed 1.0s of 16kHz audio so audioStreamMs -> wallMs timeline is populated
    const chunk20ms = Buffer.alloc(640);
    for (let i = 0; i < 50; i++) {
      pipeline.sendAudioFrame(chunk20ms);
    }

    // 1. Interim English speech arrives -> immediately emits sameLangWindow (ahead of Cinema Vis!)
    sttWs.receiveJson({
      tokens: [
        { text: 'If you ask', is_final: false, translation_status: 'none', language: 'en', start_ms: 200, end_ms: 600 },
      ],
    });
    expect(passWindows).toHaveLength(1);
    expect(passWindows[0].endWallMs).toBeGreaterThan(passWindows[0].startWallMs);
    expect(ttsClient.chunks).toHaveLength(0);

    // 2. Finalized English speech -> emits final sameLangWindow + subtitle caption, still SKIPS TTS!
    sttWs.receiveJson({
      tokens: [
        { text: 'If you ask people.', is_final: true, translation_status: 'none', language: 'en', start_ms: 200, end_ms: 900 },
      ],
    });
    expect(passWindows).toHaveLength(2);
    expect(passWindows[1].endWallMs).toBeGreaterThan(passWindows[1].startWallMs);
    expect(translatedCaps.some((c) => c.finalText.includes('If you ask people.'))).toBe(true);
    expect(ttsClient.chunks).toHaveLength(0);

    // 3. Translated Chinese -> English speech STILL routes normally to TTS!
    sttWs.receiveJson({
      tokens: [
        { text: '你好吗', is_final: true, translation_status: 'original', language: 'zh', start_ms: 950, end_ms: 1000 },
        { text: 'How are you?', is_final: true, translation_status: 'translation', language: 'en' },
      ],
    });
    expect(ttsClient.chunks).toEqual([{ text: 'How are you?', language: 'en' }]);

    pipeline.stop();
  });
});
