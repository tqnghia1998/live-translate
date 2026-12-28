import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SonioxEndpointConfig } from '../src/soniox/types';
import { sonioxTranslation, type TranslationSession } from '../src/share/translation';

class FakeSocket extends EventEmitter {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  withholdCloseReply = false;

  send(data: string | Buffer): void {
    if (typeof data === 'string') this.sent.push(JSON.parse(data));
  }

  receive(message: unknown): void {
    this.emit('message', JSON.stringify(message));
  }

  close(code = 1000, reason = ''): void {
    if (this.withholdCloseReply) {
      if (this.readyState !== 3) this.readyState = 2;
      return;
    }
    this.finishClose(code, reason);
  }

  terminate(): void {
    this.finishClose(1006, '');
  }

  private finishClose(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }
}

const geminiConfig = { apiKey: '', translationMode: 'gemini-sts', geminiApiKey: 'test-key' } as const;

describe('shared provider lifecycle', () => {
  let session: TranslationSession | undefined;

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    session?.stop();
    session = undefined;
    vi.useRealTimers();
  });

  function start(config: SonioxEndpointConfig, personal = false) {
    const sockets: FakeSocket[] = [];
    const status = vi.fn();
    const audio = vi.fn();
    session = sonioxTranslation(config, {
      wsFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        queueMicrotask(() => {
          if (socket.readyState !== 0) return;
          socket.readyState = 1;
          socket.emit('open');
        });
        return socket;
      },
    })('en', audio, status, personal ? { transcript: vi.fn(), sameLangWindow: vi.fn() } : undefined);
    return { sockets, status, audio };
  }

  it.each([false, true])('keeps the Gemini resumption handle after a drop (personal=%s)', async (personal) => {
    const { sockets, status } = start(geminiConfig, personal);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'gemini-sts' });
    sockets[0].receive({ sessionResumptionUpdate: { newHandle: 'resume-here', resumable: true } });

    sockets[0].emit('error', new Error('read ECONNRESET'));
    await vi.advanceTimersByTimeAsync(10);
    expect(status).not.toHaveBeenCalledWith('unavailable');
    expect(sockets[0].readyState).toBe(1);
    sockets[0].close(1006);
    expect(status).toHaveBeenLastCalledWith('connecting');

    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].sent[0]).toMatchObject({ setup: { sessionResumption: { handle: 'resume-here' } } });
    expect(status).toHaveBeenLastCalledWith('connecting');
    sockets[1].receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'gemini-sts' });
  });

  it.each([false, true])('keeps Soniox rolling STT context and the TTS socket (personal=%s)', async (personal) => {
    const { sockets, status } = start({ apiKey: 'test-key' }, personal);
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
    const stt = sockets.find((socket) => socket.sent[0]?.model === 'stt-rt-v6')!;
    const tts = sockets.find((socket) => socket !== stt)!;
    stt.receive({
      tokens: [{ text: 'Bonjour.', is_final: true, translation_status: 'original', language: 'fr' }],
    });
    stt.emit('error', new Error('read ECONNRESET'));
    await vi.advanceTimersByTimeAsync(10);
    expect(status).not.toHaveBeenCalledWith('unavailable');
    stt.close(1006);
    expect(status).toHaveBeenLastCalledWith('connecting');

    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(3);
    expect(sockets[2].sent[0]).toMatchObject({ context: { text: 'Bonjour.' } });
    expect(tts.readyState).toBe(1);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
  });

  it('reconnects after a Gemini session error without waiting for the provider to close', async () => {
    const { sockets, status } = start(geminiConfig);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'gemini-sts' });
    sockets[0].receive({ sessionResumptionUpdate: { newHandle: 'resume-here', resumable: true } });

    sockets[0].receive({ error: { code: 503, status: 'UNAVAILABLE', message: 'Try again later' } });
    expect(status).toHaveBeenLastCalledWith('connecting');
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].sent[0]).toMatchObject({ setup: { sessionResumption: { handle: 'resume-here' } } });
    sockets[1].receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'gemini-sts' });
    expect(status).not.toHaveBeenCalledWith('unavailable');
  });

  it.each([503, 408])('replaces only TTS after a Soniox session error (%s) without a peer close reply', async (errorCode) => {
    const { sockets, status } = start({ apiKey: 'test-key' });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
    const stt = sockets.find((socket) => socket.sent[0]?.model === 'stt-rt-v6')!;
    const tts = sockets.find((socket) => socket !== stt)!;
    tts.withholdCloseReply = true;

    tts.receive({ error_code: errorCode });
    expect(status).toHaveBeenLastCalledWith('connecting');
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(3);
    expect(stt.readyState).toBe(1);
    expect(tts.readyState).toBe(3);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
    expect(status).not.toHaveBeenCalledWith('unavailable');
  });

  it('does not reconnect after a terminal Soniox TTS session error', async () => {
    const { sockets, status } = start({ apiKey: 'test-key' });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
    const tts = sockets.find((socket) => socket.sent.length === 0)!;

    tts.receive({ error_code: 401, error_message: 'Credential rejected' });
    expect(status).toHaveBeenLastCalledWith('unavailable');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(2);
  });

  it.each([408, 503])('keeps the TTS socket and releases FIFO audio after a clause error (%s)', async (errorCode) => {
    const { sockets, status, audio } = start({ apiKey: 'test-key' });
    await vi.advanceTimersByTimeAsync(0);
    const stt = sockets.find((socket) => socket.sent[0]?.model === 'stt-rt-v6')!;
    const tts = sockets.find((socket) => socket !== stt)!;
    for (const text of ['First clause.', 'Second clause.']) {
      stt.receive({ tokens: [{ text, is_final: true, translation_status: 'translation', language: 'en' }] });
    }
    const streamIds = tts.sent.filter((frame) => frame.text_end).map((frame) => frame.stream_id);
    expect(streamIds).toHaveLength(2);

    const pcm24k = Buffer.from([0, 4, 0, 4]);
    tts.receive({ stream_id: streamIds[1], audio: pcm24k.toString('base64'), audio_end: true });
    expect(audio).not.toHaveBeenCalled();
    tts.receive({ stream_id: streamIds[0], error_code: errorCode });
    expect(audio).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ streamId: streamIds[1], pcm24k }));

    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(2);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
  });

  it('still replaces a pipeline when its initial setup fails transiently', async () => {
    const { sockets, status } = start(geminiConfig);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].close(1011, 'Temporary setup failure');
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('unavailable');

    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(status).toHaveBeenLastCalledWith('connecting');
  });

  it('stops retrying when an established session is closed for authentication failure', async () => {
    const { sockets, status } = start(geminiConfig);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'gemini-sts' });

    sockets[0].close(1008, 'API key rejected');
    expect(status).toHaveBeenLastCalledWith('unavailable');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(1);
  });
});
