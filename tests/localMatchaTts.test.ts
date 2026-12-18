import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { LocalMatchaTtsClient, resampleFloat32ToPcm24k } from '../src/soniox/localTtsClient';
import { SonioxTranslationPipeline } from '../src/soniox/pipeline';
import type { WebSocketLike } from '../src/soniox/sttClient';

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 1;
  sent: Array<string | Buffer> = [];
  closed = false;
  _socket = { setNoDelay: () => {}, setKeepAlive: () => {} };

  constructor(public readonly url: string) {
    super();
    queueMicrotask(() => this.emit('open'));
  }

  send(data: string | Buffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', 1000, Buffer.from(''));
  }

  receiveJson(payload: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(payload), false);
  }
}

describe('LocalMatchaTtsClient (sherpa-onnx Matcha-TTS)', () => {
  it('resamples 22050Hz and 16000Hz Float32 PCM cleanly to 24000Hz Int16LE PCM', () => {
    const src22k = new Float32Array(2205); // 100ms at 22.05kHz
    src22k.fill(0.5);
    const outFrom22k = resampleFloat32ToPcm24k(src22k, 22050);
    // 100ms at 24kHz = 2400 samples = 4800 bytes
    expect(outFrom22k.length).toBe(4800);
    // Middle sample should be ~0.5 * 32767 = 16384
    expect(Math.abs(outFrom22k.readInt16LE(2400) - 16384)).toBeLessThan(10);

    const src16k = new Float32Array(1600); // 100ms at 16kHz
    src16k.fill(-0.25);
    const outFrom16k = resampleFloat32ToPcm24k(src16k, 16000);
    expect(outFrom16k.length).toBe(4800);
    expect(Math.abs(outFrom16k.readInt16LE(2400) - -8192)).toBeLessThan(10);
  });

  it('skips Soniox TTS WebSocket completely in local mode and synthesizes 24kHz PCM via Matcha', async () => {
    const sockets: FakeWebSocket[] = [];
    const synthesizedTexts: string[] = [];

    const pipeline = new SonioxTranslationPipeline({
      apiKey: 'snx-local-key',
      direction: 'zh-to-en',
      ttsProvider: 'local',
      wsFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      localTtsFactory: (opts) =>
        new LocalMatchaTtsClient({
          ...opts,
          debounceMs: 20,
          ttsLoader: async () => ({
            sampleRate: 22050,
            async generateAsync(req) {
              synthesizedTexts.push(req.text);
              const samples = new Float32Array(2205); // 100ms
              samples.fill(0.3);
              return { samples, sampleRate: 22050 };
            },
          }),
        }),
    });

    const emittedAudio: Buffer[] = [];
    pipeline.on('audio', (evt) => emittedAudio.push(evt.pcm24k));

    const telemetry = await pipeline.start();
    expect(telemetry.ttsProvider).toBe('local');
    expect(telemetry.regionLabel).toBe('soniox:stt-v6+matcha-local');

    // CRITICAL: ONLY 1 WebSocket (STT) opened; ZERO connections to wss://tts-rt.soniox.com!
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toContain('stt-rt.soniox.com');

    // Emit finalized translated sentence -> triggers SmartPhraseBuffer punctuation flush -> Matcha synthesis
    sockets[0].receiveJson({
      tokens: [
        { text: '你好！', is_final: true, translation_status: 'original', language: 'zh' },
        { text: 'Hello world!', is_final: true, translation_status: 'translation', language: 'en' },
      ],
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(synthesizedTexts).toEqual(['Hello world!']);
    expect(emittedAudio).toHaveLength(1);
    expect(emittedAudio[0].length).toBe(4800); // 100ms @ 24kHz Int16LE

    pipeline.stop();
  });
});
