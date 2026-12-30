import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { ClientOptions } from 'ws';
import { SonioxTranslationPipeline } from '../src/soniox/pipeline';
import type { WebSocketLike } from '../src/soniox/sttClient';
import type { TranslatedAudioEvent } from '../src/soniox/types';
import { UsageTracker } from '../src/soniox/usageTracker';
import { createTtsClient } from '../src/tts/factory';
import { InworldTtsClient } from '../src/tts/inworldTtsClient';
import { stripWavHeaderIfPresent } from '../src/tts/pcmTrim';
import type { TtsUsageEvent } from '../src/tts/types';

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  sent: Array<string | Buffer | Uint8Array> = [];
  noDelaySet = false;
  keepAliveSet = false;
  pingCount = 0;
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

  ping(): void {
    this.pingCount += 1;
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

function makeLoudPcm(samples = 16, amplitude = 8000): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(amplitude, i * 2);
  }
  return buf;
}

function wrapInWavHeader(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

describe('Pluggable TTS + Inworld Realtime TTS-2', () => {
  it('rejects a stalled WebSocket handshake without an uncaught socket error', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const client = new InworldTtsClient({
      apiKey: 'test-key',
      initialLanguage: 'en',
      wsUrl: `ws://127.0.0.1:${address.port}`,
    });
    try {
      await expect(client.connect(100)).rejects.toThrow('Timed out connecting to Inworld TTS');
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('connects with Basic auth + TCP_NODELAY, pipelines create/send_text/close_context, and maps BCP-47 languages & speed bounds', async () => {
    let ws!: FakeWebSocket;
    const client = new InworldTtsClient({
      apiKey: 'Basic my-inworld-b64-key',
      initialLanguage: 'en',
      speed: 2.0, // Should clamp to 1.5
      model: 'inworld-tts-2-flash',
      voiceId: 'Olivia',
      wsFactory: (url, opts) => {
        ws = new FakeWebSocket(url, opts);
        return ws;
      },
    });

    const info = await client.connect();
    expect(info.tcpNoDelayApplied).toBe(true);
    expect(ws.url).toBe('wss://api.inworld.ai/tts/v1/voice:streamBidirectional');
    expect(ws.options.headers).toEqual({ Authorization: 'Basic my-inworld-b64-key' });
    expect(ws.options.perMessageDeflate).toBe(false);
    expect(ws.noDelaySet).toBe(true);

    client.sendTextChunk('Hello world.', 'en');
    expect(ws.sent).toHaveLength(3);
    const createEn = JSON.parse(ws.sent[0] as string);
    const textEn = JSON.parse(ws.sent[1] as string);
    const closeEn = JSON.parse(ws.sent[2] as string);

    expect(createEn).toEqual({
      contextId: 'inworld-1',
      create: {
        voiceId: 'Olivia',
        modelId: 'inworld-tts-2-flash',
        language: 'en-US',
        autoMode: false,
        audioConfig: {
          audioEncoding: 'PCM',
          sampleRateHertz: 24000,
          speakingRate: 1.5,
        },
      },
    });
    expect(textEn).toEqual({
      contextId: 'inworld-1',
      send_text: { text: 'Hello world.' },
    });
    expect(closeEn).toEqual({
      contextId: 'inworld-1',
      close_context: {},
    });

    client.setSpeed(1.2);
    client.sendTextChunk('Xin chào bạn!', 'vi');
    client.sendTextChunk('你好世界。', 'zh');
    client.sendTextChunk('Halo apa kabar!', 'id');

    const createVi = JSON.parse(ws.sent[3] as string);
    const createZh = JSON.parse(ws.sent[6] as string);
    const createId = JSON.parse(ws.sent[9] as string);
    expect(createVi.create.language).toBe('vi-VN');
    expect(createVi.create.audioConfig.speakingRate).toBe(1.2);
    expect(createZh.create.language).toBe('zh-CN');
    expect(createId.create.language).toBe('id-ID');

    client.close();
    expect(ws.closed).toBe(true);
  });

  it('enforces strict FIFO ordering across concurrent contexts, strips WAV headers, emits usage chars, and sends cancel_context on stopSpeaking', async () => {
    let ws!: FakeWebSocket;
    const client = new InworldTtsClient({
      apiKey: 'raw-inworld-key',
      initialLanguage: 'en',
      model: 'inworld-tts-2',
      wsFactory: (url, opts) => {
        ws = new FakeWebSocket(url, opts);
        return ws;
      },
    });
    await client.connect();
    expect(ws.options.headers).toEqual({ Authorization: 'Basic raw-inworld-key' });

    const audioEvents: TranslatedAudioEvent[] = [];
    const usageEvents: TtsUsageEvent[] = [];
    client.on('audio', (e: TranslatedAudioEvent) => audioEvents.push(e));
    client.on('usage', (u: TtsUsageEvent) => usageEvents.push(u));

    client.sendTextChunk('First sentence.', 'en');
    client.sendTextChunk('Second sentence.', 'en');

    const pcm1 = makeLoudPcm(12, 6000);
    const pcm2 = makeLoudPcm(12, 9000);

    // Context 2 finishes before context 1 (wrapped in a WAV header to verify defensive stripping)
    ws.receiveJson({
      result: {
        contextId: 'inworld-2',
        audioChunk: {
          audioContent: wrapInWavHeader(pcm2).toString('base64'),
          usage: { processedCharactersCount: 16, modelId: 'inworld-tts-2' },
        },
        status: { code: 0, message: '' },
      },
    });
    ws.receiveJson({
      result: { contextId: 'inworld-2', contextClosed: {}, status: { code: 0, message: '' } },
    });

    // Must remain buffered behind context 1
    expect(audioEvents).toHaveLength(0);
    expect(usageEvents).toEqual([{ provider: 'inworld', model: 'inworld-tts-2', chars: 16 }]);

    // Now context 1 arrives and closes -> both emit strictly in order
    ws.receiveJson({
      result: {
        contextId: 'inworld-1',
        audioChunk: {
          audioContent: pcm1.toString('base64'),
          usage: { processedCharactersCount: 15, modelId: 'inworld-tts-2' },
        },
        status: { code: 0, message: '' },
      },
    });
    ws.receiveJson({
      result: { contextId: 'inworld-1', contextClosed: {}, status: { code: 0, message: '' } },
    });

    expect(audioEvents).toHaveLength(2);
    expect(audioEvents[0].streamId).toBe('inworld-1');
    expect(audioEvents[0].isFirstChunk).toBe(true);
    expect(audioEvents[0].pcm24k).toEqual(pcm1);
    expect(audioEvents[1].streamId).toBe('inworld-2');
    expect(audioEvents[1].isFirstChunk).toBe(true);
    expect(audioEvents[1].pcm24k).toEqual(pcm2);

    // Queue a 3rd context and interrupt via stopSpeaking() -> sends cancel_context
    client.sendTextChunk('Interrupt me.', 'en');
    const sentBeforeStop = ws.sent.length;
    client.stopSpeaking();
    const cancelMsg = JSON.parse(ws.sent[sentBeforeStop] as string);
    expect(cancelMsg).toEqual({ contextId: 'inworld-3', cancel_context: {} });

    client.close();
  });

  it('defaults createTtsClient to Soniox and selects Inworld when configured', () => {
    const defaultClient = createTtsClient({
      apiKey: 'snx-key',
      initialLanguage: 'en',
    });
    expect(defaultClient.provider).toBe('soniox');
    expect(defaultClient.capabilities).toEqual({ supportsSpeed: true, minSpeed: 0.7, maxSpeed: 1.3 });

    const inworldClient = createTtsClient({
      provider: 'inworld',
      apiKey: 'snx-key',
      inworldApiKey: 'inw-key',
      inworldModel: 'inworld-tts-2',
      initialLanguage: 'en',
    });
    expect(inworldClient.provider).toBe('inworld');
    expect(inworldClient.model).toBe('inworld-tts-2');
    expect(inworldClient.capabilities).toEqual({ supportsSpeed: true, minSpeed: 0.5, maxSpeed: 1.5 });
  });

  it('hot-swaps ONLY the TTS socket when switching between Soniox TTS and Inworld TTS-2 live', async () => {
    const sockets: FakeWebSocket[] = [];
    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-key',
      targetLanguage: 'en',
      wsFactory: (url, opts) => {
        const ws = new FakeWebSocket(url, opts);
        sockets.push(ws);
        return ws;
      },
    });

    const telemetry = await pipeline.start();
    expect(telemetry.regionLabel).toBe('soniox:stt-v6+tts-v2');
    expect(sockets).toHaveLength(2);
    const sttSocket = sockets[0];
    const sonioxTtsSocket = sockets[1];
    expect(sttSocket.url).toContain('stt-rt.soniox.com');
    expect(sonioxTtsSocket.url).toContain('tts-rt.soniox.com');

    // Switch live to Inworld TTS-2 Flash -> STT stays open, only TTS swaps
    await pipeline.updateConfig({
      ttsProvider: 'inworld',
      inworldApiKey: 'inw-live-key',
      inworldModel: 'inworld-tts-2-flash',
    });

    expect(sockets).toHaveLength(3);
    expect(sttSocket.closed).toBe(false);
    expect(sonioxTtsSocket.closed).toBe(true);
    expect(sockets[2].url).toBe('wss://api.inworld.ai/tts/v1/voice:streamBidirectional');
    expect(pipeline.getLastTelemetry()?.regionLabel).toBe('soniox:stt-v6+inworld-tts-2-flash');

    pipeline.stop();
  });

  it('tracks Soniox STT + Inworld char costs accurately without double-billing Soniox TTS', () => {
    const tracker = new UsageTracker(null);
    tracker.setTtsEngine('inworld', 'inworld-tts-2-flash');
    tracker.recordInputAudioBytes(32_000 * 3600); // 1 hr STT ($0.18)
    tracker.recordOutputAudioBytes(48_000 * 3600); // 1 hr Inworld PCM ($0 Soniox TTS)
    tracker.recordInworldChars(100_000, 'inworld-tts-2-flash'); // 0.1M * $15 = $1.50
    const snap = tracker.getSnapshot();
    expect(snap.session.outputAudioSec).toBeCloseTo(3600, 3);
    expect(snap.session.estimatedCostUsd).toBeCloseTo(1.68, 6);
    expect(snap.rates.ttsPerHourUsd).toBe(0.81);
  });

  it('strips WAV headers cleanly and leaves raw PCM untouched', () => {
    const pcm = makeLoudPcm(8, 4000);
    expect(stripWavHeaderIfPresent(wrapInWavHeader(pcm))).toEqual(pcm);
    expect(stripWavHeaderIfPresent(pcm)).toEqual(pcm);
  });
});
