import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { resolveGeminiWsUrl } from '../src/config/constants';
import { GeminiLivePipeline } from '../src/gemini/geminiLivePipeline';
import type { WebSocketLike } from '../src/soniox/sttClient';
import type { TranscriptEvent, TranslatedAudioEvent } from '../src/soniox/types';

class FakeGeminiSocket extends EventEmitter implements WebSocketLike {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  _socket = { setNoDelay: vi.fn() };

  send(data: string | Buffer): void {
    this.sent.push(JSON.parse(String(data)) as Record<string, unknown>);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }

  terminate(): void {
    this.readyState = 3;
    this.emit('close', 1006, Buffer.alloc(0));
  }
}

function makeNonSilentPcm(samples = 240, value = 2000): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(value, i * 2);
  return buf;
}

describe('GeminiLivePipeline', () => {
  it('completes BidiGenerateContent setup, streams 16kHz PCM batches, and emits 24kHz audio + captions', async () => {
    const sockets: FakeGeminiSocket[] = [];
    const urls: string[] = [];

    const pipeline = new GeminiLivePipeline({
      apiKey: '',
      translationMode: 'gemini-sts',
      geminiApiKey: 'gem-test-key',
      geminiBaseUrl: 'https://gemini-proxy.example/custom',
      geminiModel: 'gemini-2.5-flash-native-audio-preview-12-2025',
      geminiVoice: 'Puck',
      targetLanguage: 'en',
      wsFactory: (url) => {
        urls.push(url);
        const ws = new FakeGeminiSocket();
        sockets.push(ws);
        queueMicrotask(() => {
          ws.emit('open');
          queueMicrotask(() => ws.emit('message', JSON.stringify({ setupComplete: {} })));
        });
        return ws;
      },
    });

    const audioEvents: TranslatedAudioEvent[] = [];
    const sourceTranscripts: TranscriptEvent[] = [];
    const translatedTranscripts: TranscriptEvent[] = [];
    pipeline.on('audio', (e: TranslatedAudioEvent) => audioEvents.push(e));
    pipeline.on('inputTranscript', (e: TranscriptEvent) => sourceTranscripts.push(e));
    pipeline.on('outputTranscript', (e: TranscriptEvent) => translatedTranscripts.push(e));

    const telemetry = await pipeline.start();
    expect(telemetry.provider).toBe('gemini-sts');
    expect(pipeline.isWarmed()).toBe(true);
    expect(urls[0]).toBe(
      'wss://gemini-proxy.example/custom/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=gem-test-key'
    );
    expect(sockets[0]._socket.setNoDelay).toHaveBeenCalledWith(true);

    // Verify setup frame
    const setupMsg = sockets[0].sent[0] as { setup: Record<string, unknown> };
    expect(setupMsg.setup.model).toBe('models/gemini-2.5-flash-native-audio-preview-12-2025');
    expect(setupMsg.setup.inputAudioTranscription).toEqual({});
    expect(setupMsg.setup.outputAudioTranscription).toEqual({});

    // Stream 5 × 20ms (640B) frames -> flushed as one 100ms realtimeInput chunk
    pipeline.markSpeechOnset();
    for (let i = 0; i < 5; i++) {
      pipeline.sendAudioFrame(Buffer.alloc(640, 1));
    }
    expect(sockets[0].sent).toHaveLength(2);
    const rt = sockets[0].sent[1] as { realtimeInput: { mediaChunks: Array<{ mimeType: string; data: string }> } };
    expect(rt.realtimeInput.mediaChunks[0].mimeType).toBe('audio/pcm;rate=16000');
    expect(Buffer.from(rt.realtimeInput.mediaChunks[0].data, 'base64').length).toBe(3200);

    // Server sends input + output transcription and two 24kHz PCM audio chunks
    const chunk1 = makeNonSilentPcm(240, 2200);
    const chunk2 = makeNonSilentPcm(240, 1900);
    sockets[0].emit(
      'message',
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: '你好世界', finished: true },
          outputTranscription: { text: 'Hello world.' },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk1.toString('base64') } }],
          },
        },
      })
    );
    sockets[0].emit(
      'message',
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk2.toString('base64') } }],
          },
          turnComplete: true,
        },
      })
    );

    expect(sourceTranscripts[0].finalText).toBe('你好世界');
    expect(translatedTranscripts.some((t) => t.isFinal && t.finalText === 'Hello world.')).toBe(true);
    expect(audioEvents).toHaveLength(2);
    expect(audioEvents[0].isFirstChunk).toBe(true);
    expect(audioEvents[0].text).toBe('Hello world.');
    expect(audioEvents[1].isFirstChunk).toBe(false);
    expect(audioEvents[1].streamId).toBe(audioEvents[0].streamId);

    // Changing target language reconnects with updated interpreter instruction
    await pipeline.setTargetLanguage('vi');
    expect(sockets).toHaveLength(2);
    const secondSetup = sockets[1].sent[0] as { setup: { systemInstruction: { parts: Array<{ text: string }> } } };
    expect(secondSetup.setup.systemInstruction.parts[0].text).toContain('Vietnamese');

    pipeline.stop();
    expect(pipeline.isWarmed()).toBe(false);
  });

  it('normalizes default and custom Gemini Live WebSocket URLs', () => {
    expect(resolveGeminiWsUrl(undefined, 'k123')).toBe(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=k123'
    );
    expect(resolveGeminiWsUrl('http://127.0.0.1:9000/gw', 'k123')).toBe(
      'ws://127.0.0.1:9000/gw/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=k123'
    );
  });

  it('redacts Gemini API keys from error messages and close reasons', async () => {
    const secret = 'AIzaSyTestSecretKey_12345';
    const pipeline = new GeminiLivePipeline({
      apiKey: '',
      translationMode: 'gemini-sts',
      geminiApiKey: secret,
      targetLanguage: 'en',
      wsFactory: () => {
        const ws = new FakeGeminiSocket();
        queueMicrotask(() => {
          ws.emit('error', new Error(`WebSocket failed for wss://x/ws?key=${secret}`));
          ws.close(1008, `Invalid API key ${secret}`);
        });
        return ws;
      },
    });
    await expect(pipeline.start()).rejects.toThrow(/\[REDACTED\]/);
    await expect(pipeline.start()).rejects.not.toThrow(secret);
    expect(pipeline.isWarmed()).toBe(false);
  });
});
