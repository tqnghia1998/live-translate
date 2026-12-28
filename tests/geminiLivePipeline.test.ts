import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { GEMINI_CONFIG, resolveGeminiWsUrl } from '../src/config/constants';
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

    // Verify setup frame (including session resumption & sliding-window compression)
    const setupMsg = sockets[0].sent[0] as { setup: Record<string, unknown> };
    expect(setupMsg.setup.model).toBe('models/gemini-2.5-flash-native-audio-preview-12-2025');
    expect(setupMsg.setup.sessionResumption).toEqual({});
    expect(setupMsg.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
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

  it.each(['retry', 'stop', 'supersede'] as const)(
    'handles a failed GoAway replacement when the next action is %s',
    async (action) => {
      vi.useFakeTimers();
      const sockets: FakeGeminiSocket[] = [];
      const pipeline = new GeminiLivePipeline({
        apiKey: '',
        geminiApiKey: 'gem-test-key',
        targetLanguage: 'en',
        wsFactory: () => {
          const ws = new FakeGeminiSocket();
          sockets.push(ws);
          return ws;
        },
      });
      const onError = vi.fn();
      const onStatus = vi.fn();
      pipeline.on('error', onError);
      pipeline.on('status', onStatus);

      const completeSetup = (ws: FakeGeminiSocket) => {
        ws.emit('open');
        ws.emit('message', JSON.stringify({ setupComplete: {} }));
      };

      try {
        const start = pipeline.start();
        completeSetup(sockets[0]);
        await start;
        sockets[0].emit('message', JSON.stringify({ goAway: { timeLeft: '30s' } }));
        expect(sockets).toHaveLength(2);
        sockets[1].emit('open');
        sockets[1].close(1011, 'Replacement handshake failed');

        if (action === 'stop') {
          pipeline.stop();
        } else if (action === 'supersede') {
          const switchLanguage = pipeline.setTargetLanguage('vi');
          completeSetup(sockets[2]);
          await switchLanguage;
        }

        await vi.advanceTimersByTimeAsync(GEMINI_CONFIG.RECONNECT_BASE_MS);
        expect(sockets).toHaveLength(action === 'stop' ? 2 : 3);
        if (action === 'retry') {
          expect(onError).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: expect.stringContaining('Replacement handshake failed') })
          );
          expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'reconnecting' }));
          completeSetup(sockets[2]);
          await vi.advanceTimersByTimeAsync(0);
          expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'connected' }));
        } else {
          expect(onError).not.toHaveBeenCalled();
          expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ state: 'reconnecting' }));
        }
        expect(pipeline.isWarmed()).toBe(action !== 'stop');
      } finally {
        pipeline.stop();
        vi.useRealTimers();
      }
    }
  );

  it('persists resumable handles across goAway/drops, clears stale handles on rejection, and resets on language/app switch', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeGeminiSocket[] = [];
      let rejectNextSetup = false;

      const pipeline = new GeminiLivePipeline({
        apiKey: '',
        translationMode: 'gemini-sts',
        geminiApiKey: 'gem-resume-key',
        targetLanguage: 'en',
        wsFactory: () => {
          const ws = new FakeGeminiSocket();
          sockets.push(ws);
          queueMicrotask(() => {
            ws.emit('open');
            queueMicrotask(() => {
              if (rejectNextSetup) {
                rejectNextSetup = false;
                ws.close(1011, 'Session handle expired');
              } else {
                ws.emit('message', JSON.stringify({ setupComplete: {} }));
              }
            });
          });
          return ws;
        },
      });

      const errors: Error[] = [];
      pipeline.on('error', (err: Error) => errors.push(err));

      const startPromise = pipeline.start();
      await vi.advanceTimersByTimeAsync(10);
      await startPromise;
      expect((sockets[0].sent[0] as { setup: Record<string, unknown> }).setup.sessionResumption).toEqual({});

      // Non-resumable update must NOT overwrite a good handle
      sockets[0].emit(
        'message',
        JSON.stringify({ sessionResumptionUpdate: { newHandle: 'handle-v1', resumable: true } })
      );
      sockets[0].emit(
        'message',
        JSON.stringify({ sessionResumptionUpdate: { newHandle: 'handle-bad', resumable: false } })
      );

      // Server sends serverContent + goAway together -> delivers final caption AND rotates with handle-v1
      const finalInputs: string[] = [];
      pipeline.on('inputTranscript', (e: TranscriptEvent) => {
        if (e.isFinal) finalInputs.push(e.finalText);
      });
      sockets[0].emit(
        'message',
        JSON.stringify({
          serverContent: { inputTranscription: { text: 'Last words', finished: true } },
          goAway: { timeLeft: '30s' },
        })
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(finalInputs).toEqual(['Last words']);
      expect(sockets).toHaveLength(2);
      expect((sockets[1].sent[0] as { setup: Record<string, unknown> }).setup.sessionResumption).toEqual({
        handle: 'handle-v1',
      });

      // Unexpected close after receiving handle-v2 retries with handle-v2
      sockets[1].emit(
        'message',
        JSON.stringify({ sessionResumptionUpdate: { newHandle: 'handle-v2', resumable: true } })
      );
      rejectNextSetup = true;
      sockets[1].close(1006, 'Network drop');
      await vi.advanceTimersByTimeAsync(1200);
      expect(sockets).toHaveLength(3);
      expect((sockets[2].sent[0] as { setup: Record<string, unknown> }).setup.sessionResumption).toEqual({
        handle: 'handle-v2',
      });

      // Rejected stale handle clears automatically so the next retry opens a fresh session
      await vi.advanceTimersByTimeAsync(2500);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain('Session handle expired');
      expect(sockets).toHaveLength(4);
      expect((sockets[3].sent[0] as { setup: Record<string, unknown> }).setup.sessionResumption).toEqual({});

      // App switch (resetSpeakerVoices) clears any active handle before language switch
      sockets[3].emit(
        'message',
        JSON.stringify({ sessionResumptionUpdate: { newHandle: 'handle-v3', resumable: true } })
      );
      pipeline.resetSpeakerVoices();
      const langSwitch = pipeline.setTargetLanguage('zh');
      await vi.advanceTimersByTimeAsync(20);
      await langSwitch;
      expect(sockets).toHaveLength(5);
      expect((sockets[4].sent[0] as { setup: Record<string, unknown> }).setup.sessionResumption).toEqual({});

      // Direct language switch also clears any handle from the prior target language
      sockets[4].emit(
        'message',
        JSON.stringify({ sessionResumptionUpdate: { newHandle: 'handle-v4', resumable: true } })
      );
      const langSwitch2 = pipeline.setTargetLanguage('vi');
      await vi.advanceTimersByTimeAsync(20);
      await langSwitch2;
      expect(sockets).toHaveLength(6);
      expect((sockets[5].sent[0] as { setup: Record<string, unknown> }).setup.sessionResumption).toEqual({});

      pipeline.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
