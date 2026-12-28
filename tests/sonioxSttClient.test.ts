import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { sonioxTranslation } from '../src/share/translation';
import type { WebSocketLike } from '../src/soniox/sttClient';

class FakeSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];

  constructor() {
    super();
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.emit('open');
    });
  }

  send(data: string | Buffer | Uint8Array): void {
    if (typeof data === 'string') this.sent.push(JSON.parse(data));
  }

  receive(message: unknown): void {
    this.emit('message', JSON.stringify(message));
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', code, reason);
  }

  terminate(): void {
    this.close(1006);
  }
}

describe('Soniox STT protocol errors in shared streams', () => {
  it('reconnects STT with rolling context after an error message without a server close', async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const status = vi.fn();
    const session = sonioxTranslation({ apiKey: 'test-key' }, {
      wsFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    })('en', vi.fn(), status);

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
      const stt = sockets.find((socket) => socket.sent[0]?.model === 'stt-rt-v6')!;
      const tts = sockets.find((socket) => socket !== stt)!;
      stt.receive({
        tokens: [{ text: 'Bonjour.', is_final: true, translation_status: 'original', language: 'fr' }],
      });
      stt.receive({ error_code: 503, error_message: 'Service temporarily unavailable' });

      expect(status).toHaveBeenLastCalledWith('connecting');
      await vi.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(3);
      expect(sockets[2].sent[0]).toMatchObject({ context: { text: 'Bonjour.' } });
      expect(tts.readyState).toBe(1);
      expect(status).not.toHaveBeenCalledWith('unavailable');
      expect(status).toHaveBeenLastCalledWith('ready', { ttsProvider: 'soniox' });
    } finally {
      session.stop();
      vi.useRealTimers();
    }
  });
});
