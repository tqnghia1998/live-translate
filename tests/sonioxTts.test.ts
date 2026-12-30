import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from 'ws';
import type { WebSocketLike } from '../src/soniox/sttClient';
import { SonioxTtsClient } from '../src/soniox/ttsClient';
import type { TranslatedAudioEvent } from '../src/soniox/types';

class FakeTtsWebSocket extends EventEmitter implements WebSocketLike {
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

describe('SonioxTtsClient (pipelined tts-rt-v2 WebSocket)', () => {
  it('rejects a stalled WebSocket handshake without an uncaught socket error', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const client = new SonioxTtsClient({
      apiKey: 'test-key',
      initialLanguage: 'en',
      wsUrl: `ws://127.0.0.1:${address.port}`,
    });
    try {
      await expect(client.connect(100)).rejects.toThrow('Timed out connecting to Soniox TTS');
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('connects with Bearer auth + TCP_NODELAY, sends per-clause stream_id + text_end:true, and enforces voice & speed bounds', async () => {
    let ws!: FakeTtsWebSocket;
    const client = new SonioxTtsClient({
      apiKey: 'snx-tts-key-123',
      initialLanguage: 'en',
      speed: 2.0, // Should clamp to 1.3
      wsFactory: (url, opts) => {
        ws = new FakeTtsWebSocket(url, opts);
        return ws;
      },
    });

    const info = await client.connect();
    expect(info.tcpNoDelayApplied).toBe(true);
    expect(ws.url).toBe('wss://tts-rt.soniox.com/tts-websocket');
    expect(ws.options.headers).toEqual({ Authorization: 'Bearer snx-tts-key-123' });
    expect(ws.options.perMessageDeflate).toBe(false);
    expect(ws.noDelaySet).toBe(true);

    // Send an English clause ending in punctuation -> flushes immediately
    client.sendTextChunk('Hello there.', 'en');
    expect(ws.sent).toHaveLength(2);
    const startEn = JSON.parse(ws.sent[0] as string);
    const textEn = JSON.parse(ws.sent[1] as string);
    expect(startEn).toEqual({
      model: 'tts-rt-v2',
      stream_id: 'tts-1',
      language: 'en',
      voice: 'Brooke',
      audio_format: 'pcm_s16le',
      sample_rate: 24000,
      speed: 1.3,
      reduce_silence: true,
    });
    expect(textEn).toEqual({
      stream_id: 'tts-1',
      text: 'Hello there.',
      text_end: true,
    });

    // Update speed live and send clauses in ZH, ID, VI -> verify official Soniox voices
    client.setSpeed(1.15);
    client.sendTextChunk('你好世界。', 'zh');
    client.sendTextChunk('Halo selamat datang!', 'id');
    client.sendTextChunk('Xin chào bạn!', 'vi');
    expect(ws.sent).toHaveLength(8);

    const startZh = JSON.parse(ws.sent[2] as string);
    const startId = JSON.parse(ws.sent[4] as string);
    const startVi = JSON.parse(ws.sent[6] as string);

    expect(startZh).toMatchObject({ voice: 'Meilin', language: 'zh', speed: 1.15, stream_id: 'tts-2' });
    expect(startId).toMatchObject({ voice: 'Sari', language: 'id', speed: 1.15, stream_id: 'tts-3' });
    expect(startVi).toMatchObject({ voice: 'Huong', language: 'vi', speed: 1.15, stream_id: 'tts-4' });

    client.close();
    expect(ws.closed).toBe(true);
  });

  it('pipelines concurrent streams on one socket and emits audio strictly in FIFO order', async () => {
    let ws!: FakeTtsWebSocket;
    const client = new SonioxTtsClient({
      apiKey: 'snx-order-key',
      initialLanguage: 'en',
      wsFactory: (url, opts) => {
        ws = new FakeTtsWebSocket(url, opts);
        return ws;
      },
    });

    await client.connect();

    const emitted: TranslatedAudioEvent[] = [];
    client.on('audio', (evt: TranslatedAudioEvent) => emitted.push(evt));

    const onset = Date.now() - 500;
    client.sendTextChunk('First clause.', 'en', onset);
    client.sendTextChunk('Second clause.', 'en', onset + 100);

    const pcm2 = Buffer.from([20, 21, 22, 23]);
    const pcm1a = Buffer.from([10, 11, 12, 13]);
    const pcm1b = Buffer.from([14, 15, 16, 17]);

    // tts-2 finishes BEFORE tts-1 -> must stay buffered until tts-1 completes
    ws.receiveJson({
      stream_id: 'tts-2',
      audio: pcm2.toString('base64'),
      audio_end: true,
    });
    expect(emitted).toHaveLength(0);

    // tts-1 streams its first chunk -> emits immediately with latencyMs
    ws.receiveJson({
      stream_id: 'tts-1',
      audio: pcm1a.toString('base64'),
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].streamId).toBe('tts-1');
    expect(emitted[0].pcm24k).toEqual(pcm1a);
    expect(emitted[0].latencyMs).toBeGreaterThanOrEqual(450);

    // tts-1 completes -> tts-1 final chunk emits, followed immediately by buffered tts-2
    ws.receiveJson({
      stream_id: 'tts-1',
      audio: pcm1b.toString('base64'),
      audio_end: true,
    });
    expect(emitted).toHaveLength(3);
    expect(emitted[0].isFirstChunk).toBe(true);
    expect(emitted[1].streamId).toBe('tts-1');
    expect(emitted[1].isFirstChunk).toBe(false);
    expect(emitted[1].latencyMs).toBeUndefined();
    expect(emitted[1].pcm24k).toEqual(pcm1b);
    expect(emitted[2].streamId).toBe('tts-2');
    expect(emitted[2].isFirstChunk).toBe(true);
    expect(emitted[2].pcm24k).toEqual(pcm2);

    client.close();
  });

  it('trims leading and trailing dead silence while preserving speech samples', async () => {
    let ws!: FakeTtsWebSocket;
    const client = new SonioxTtsClient({
      apiKey: 'snx-trim-key',
      initialLanguage: 'en',
      wsFactory: (url, opts) => {
        ws = new FakeTtsWebSocket(url, opts);
        return ws;
      },
    });
    await client.connect();

    const emitted: TranslatedAudioEvent[] = [];
    client.on('audio', (evt: TranslatedAudioEvent) => emitted.push(evt));

    client.sendTextChunk('Trim silence test.', 'en');

    // Build 100ms leading silence + 100ms speech (2400 samples @ 4000) + 150ms trailing silence
    const lead = 2400; // 100ms
    const speech = 2400; // 100ms
    const trail = 3600; // 150ms
    const total = lead + speech + trail;
    const pcm = Buffer.alloc(total * 2);
    for (let i = lead; i < lead + speech; i++) {
      pcm.writeInt16LE(4000, i * 2);
    }

    ws.receiveJson({
      stream_id: 'tts-1',
      audio: pcm.toString('base64'),
      audio_end: true,
    });

    expect(emitted).toHaveLength(1);
    const outSamples = emitted[0].pcm24k.length / 2;
    // Original 8400 samples (350ms) -> trimmed to ~10ms lead + 100ms speech + 20ms trail = 3120 samples (130ms)
    expect(outSamples).toBe(240 + speech + 480);
    client.close();
  });

  it('sends {"keep_alive":true} during silence and emits idleTimeout on 408', async () => {
    vi.useFakeTimers();
    try {
      let ws!: FakeTtsWebSocket;
      const client = new SonioxTtsClient({
        apiKey: 'snx-keepalive-key',
        initialLanguage: 'en',
        wsFactory: (url, opts) => {
          ws = new FakeTtsWebSocket(url, opts);
          return ws;
        },
      });

      const connectPromise = client.connect();
      await vi.advanceTimersByTimeAsync(10);
      await connectPromise;

      await vi.advanceTimersByTimeAsync(12_500);
      expect(ws.sent.some((m) => m === '{"keep_alive":true}')).toBe(true);

      const timeouts: string[] = [];
      const errors: Error[] = [];
      const closes: Array<{ manual: boolean }> = [];
      client.on('idleTimeout', (msg: string) => timeouts.push(msg));
      client.on('error', (err: Error) => errors.push(err));
      client.on('close', (info: { manual: boolean }) => closes.push(info));

      ws.receiveJson({
        error_code: 408,
        error_type: 'request_timeout',
        error_message: 'Idle timeout',
      });

      expect(timeouts).toHaveLength(1);
      expect(errors).toHaveLength(0);
      // 408 must close with manual:false so pipeline automatically reconnects TTS (never permanently bricked!)
      expect(closes).toEqual([expect.objectContaining({ manual: false })]);

      client.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
