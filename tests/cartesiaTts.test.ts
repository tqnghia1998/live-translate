import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { ClientOptions } from 'ws';
import { CARTESIA_CONFIG } from '../src/config/constants';
import type { WebSocketLike } from '../src/soniox/sttClient';
import type { TranslatedAudioEvent } from '../src/soniox/types';
import { CartesiaTtsClient } from '../src/tts/cartesiaTtsClient';

class FakeCartesiaWebSocket extends EventEmitter implements WebSocketLike {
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

describe('CartesiaTtsClient (Sonic 3.6 pipelined full-sentence WebSocket)', () => {
  it('connects with X-API-Key + Cartesia-Version + TCP_NODELAY and sends self-contained sentences on fresh context_ids', async () => {
    let ws!: FakeCartesiaWebSocket;
    const client = new CartesiaTtsClient({
      apiKey: 'sk_car_test_123',
      initialLanguage: 'en',
      speed: 1.15,
      debounceMs: 50,
      wsFactory: (url, opts) => {
        ws = new FakeCartesiaWebSocket(url, opts);
        return ws;
      },
    });

    const res = await client.connect();
    expect(res.tcpNoDelayApplied).toBe(true);
    expect(ws.url).toContain('wss://api.cartesia.ai/tts/websocket');
    expect(ws.url).toContain(`cartesia_version=${CARTESIA_CONFIG.API_VERSION}`);
    expect(ws.options.perMessageDeflate).toBe(false);
    expect(ws.options.headers).toEqual({
      'X-API-Key': 'sk_car_test_123',
      'Cartesia-Version': CARTESIA_CONFIG.API_VERSION,
    });
    expect(ws.noDelaySet).toBe(true);

    // Short comma clause (< minClauseWords=4) stays buffered to keep the whole sentence intact!
    client.sendTextChunk('Hello everyone, ', 'en');
    expect(ws.sent).toHaveLength(0);

    // Sentence end flushes the full coherent sentence on ctx-1 with continue:false
    client.sendTextChunk('welcome back!', 'en');
    expect(ws.sent).toHaveLength(1);

    const frame1 = JSON.parse(ws.sent[0] as string);
    expect(frame1).toEqual({
      model_id: 'sonic-3.6',
      transcript: 'Hello everyone, welcome back!',
      voice: { mode: 'id', id: CARTESIA_CONFIG.DEFAULT_VOICE_ID },
      language: 'en',
      output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: 24000 },
      context_id: 'ctx-1',
      continue: false,
      generation_config: { speed: 1.15, volume: 1.0 },
    });

    // Next sentence in Vietnamese -> opens fresh ctx-2 with language 'vi' and updated speed
    client.setSpeed(1.3);
    client.sendTextChunk('Xin chào bạn!', 'vi');
    expect(ws.sent).toHaveLength(2);
    const frame2 = JSON.parse(ws.sent[1] as string);
    expect(frame2).toMatchObject({
      transcript: 'Xin chào bạn!',
      context_id: 'ctx-2',
      continue: false,
      language: 'vi',
      generation_config: { speed: 1.3, volume: 1.0 },
    });

    client.close();
    expect(ws.closed).toBe(true);
  });

  it('enforces strict FIFO context order, stamps isFirstChunk once, and sends cancel:true on stopSpeaking', async () => {
    let ws!: FakeCartesiaWebSocket;
    const client = new CartesiaTtsClient({
      apiKey: 'sk_car_fifo_key',
      initialLanguage: 'en',
      wsFactory: (url, opts) => {
        ws = new FakeCartesiaWebSocket(url, opts);
        return ws;
      },
    });

    await client.connect();
    const emitted: TranslatedAudioEvent[] = [];
    client.on('audio', (evt: TranslatedAudioEvent) => emitted.push(evt));

    const onset = Date.now() - 300;
    client.sendTextChunk('First sentence.', 'en', onset);
    client.sendTextChunk('Second sentence.', 'en', onset);

    const pcm1a = Buffer.from([1, 2, 3, 4]);
    const pcm1b = Buffer.from([5, 6, 7, 8]);
    const pcm2 = Buffer.from([9, 10, 11, 12]);

    // ctx-2 finishes BEFORE ctx-1 -> must buffer until ctx-1 finishes
    ws.receiveJson({ type: 'chunk', context_id: 'ctx-2', data: pcm2.toString('base64') });
    ws.receiveJson({ type: 'done', context_id: 'ctx-2', done: true });
    expect(emitted).toHaveLength(0);

    // ctx-1 emits 2 chunks then done -> ctx-1 chunks emit first, then ctx-2!
    ws.receiveJson({ type: 'chunk', context_id: 'ctx-1', data: pcm1a.toString('base64') });
    ws.receiveJson({ type: 'chunk', context_id: 'ctx-1', data: pcm1b.toString('base64') });
    ws.receiveJson({ type: 'done', context_id: 'ctx-1', done: true });

    expect(emitted).toHaveLength(3);
    expect(emitted[0].streamId).toBe('ctx-1');
    expect(emitted[0].pcm24k).toEqual(pcm1a);
    expect(emitted[0].isFirstChunk).toBe(true);
    expect(emitted[0].text).toBe('First sentence.');
    expect(emitted[0].latencyMs).toBeGreaterThanOrEqual(250);

    expect(emitted[1].streamId).toBe('ctx-1');
    expect(emitted[1].pcm24k).toEqual(pcm1b);
    expect(emitted[1].isFirstChunk).toBe(false);
    expect(emitted[1].text).toBeUndefined();
    expect(emitted[1].latencyMs).toBeUndefined();

    expect(emitted[2].streamId).toBe('ctx-2');
    expect(emitted[2].pcm24k).toEqual(pcm2);
    expect(emitted[2].isFirstChunk).toBe(true);
    expect(emitted[2].text).toBe('Second sentence.');

    // Concurrency cap (max 2 in-flight): 3 back-to-back sentences send 2 immediately and queue #3 until done
    const beforeBurst = ws.sent.length;
    client.sendTextChunk('Third sentence one two three four five,', 'en');
    client.sendTextChunk('Fourth sentence.', 'en');
    client.sendTextChunk('Fifth sentence.', 'en');
    expect(ws.sent.length).toBe(beforeBurst + 2);
    // Dangling comma is normalized to '.' for Cartesia Sonic 3.6 stability
    expect(JSON.parse(ws.sent[beforeBurst] as string)).toMatchObject({
      context_id: 'ctx-3',
      transcript: 'Third sentence one two three four five.',
    });

    // Finishing ctx-3 immediately dispatches queued ctx-5
    ws.receiveJson({ type: 'done', context_id: 'ctx-3', done: true });
    expect(ws.sent.length).toBe(beforeBurst + 3);
    expect(JSON.parse(ws.sent[ws.sent.length - 1] as string)).toMatchObject({
      context_id: 'ctx-5',
      transcript: 'Fifth sentence.',
    });

    // Interrupting active contexts sends cancel:true for remaining in-flight contexts (ctx-4 & ctx-5)
    const beforeCancelCount = ws.sent.length;
    client.stopSpeaking();
    expect(ws.sent.length).toBe(beforeCancelCount + 2);
    expect(JSON.parse(ws.sent[ws.sent.length - 2] as string)).toEqual({
      context_id: 'ctx-4',
      cancel: true,
    });
    expect(JSON.parse(ws.sent[ws.sent.length - 1] as string)).toEqual({
      context_id: 'ctx-5',
      cancel: true,
    });

    client.close();
  });

  it('silently emits idleTimeout + close on 408 timeout (preserving reconnect) and creditsExhausted on 402', async () => {
    let ws!: FakeCartesiaWebSocket;
    const client = new CartesiaTtsClient({
      apiKey: 'sk_car_recover_key',
      initialLanguage: 'en',
      wsFactory: (url, opts) => {
        ws = new FakeCartesiaWebSocket(url, opts);
        return ws;
      },
    });
    await client.connect();

    const creditsEvents: string[] = [];
    const idleEvents: string[] = [];
    const closeEvents: Array<{ code: number; manual: boolean }> = [];
    client.on('creditsExhausted', (msg: string) => creditsEvents.push(msg));
    client.on('idleTimeout', (msg: string) => idleEvents.push(msg));
    client.on('close', (info: { code: number; manual: boolean }) => closeEvents.push(info));

    ws.receiveJson({ type: 'error', status_code: 402, error: 'Payment required (402)' });
    expect(creditsEvents).toHaveLength(1);

    ws.receiveJson({ type: 'error', status_code: 408, error: 'Idle timeout' });
    expect(idleEvents).toHaveLength(1);
    expect(closeEvents).toHaveLength(1);
    expect(closeEvents[0].manual).toBe(false);
    expect(client.isReady()).toBe(false);
  });
});
