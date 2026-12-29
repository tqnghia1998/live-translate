import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTranslationControls } from '../src/soniox/controls';
import { RemoteTranslationPipeline } from '../src/share/remotePipeline';
import { openStream, sendStream } from '../src/share/socket';

vi.mock('../src/share/socket', () => ({ openStream: vi.fn(), sendStream: vi.fn() }));

class FakeSocket extends EventEmitter {
  readyState = 1;
  terminate = vi.fn(() => {
    this.readyState = 3;
    this.emit('close', 1006, Buffer.alloc(0));
  });

  provider(status: 'connecting' | 'ready') {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'provider', status })), false);
  }
}

describe('RemoteTranslationPipeline watchdogs', () => {
  let socket: FakeSocket;
  let pipeline: RemoteTranslationPipeline;
  let failures: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    socket = new FakeSocket();
    vi.mocked(openStream).mockReturnValue(socket as unknown as ReturnType<typeof openStream>);
    pipeline = new RemoteTranslationPipeline({ origin: 'http://localhost', token: 'test' }, 'en', {});
    failures = vi.fn();
    pipeline.on('error', failures);
  });

  afterEach(() => {
    pipeline.stop();
    vi.useRealTimers();
  });

  it('enforces the 15 s setup deadline even with pings and connecting updates', async () => {
    const rejected = expect(pipeline.start()).rejects.toThrow('Translation server disconnected.');
    const updates = setInterval(() => {
      socket.emit('ping');
      socket.provider('connecting');
    }, 1000);
    try {
      vi.advanceTimersByTime(14_999);
      expect(socket.terminate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(socket.terminate).toHaveBeenCalledTimes(1);
      await rejected;
      expect(failures).not.toHaveBeenCalled();
    } finally {
      clearInterval(updates);
    }
  });

  it('allows a provider handshake and retry with pings, but bounds each continuous outage', async () => {
    const started = pipeline.start();
    socket.provider('ready');
    await started;
    const updates = setInterval(() => {
      socket.emit('ping');
      if (!pipeline.isWarmed()) socket.provider('connecting');
    }, 1000);
    try {
      socket.provider('connecting');
      vi.advanceTimersByTime(31_000);
      expect(socket.terminate).not.toHaveBeenCalled();
      socket.provider('ready');
      expect(pipeline.isWarmed()).toBe(true);

      vi.advanceTimersByTime(250);
      socket.provider('connecting');
      vi.advanceTimersByTime(44_999);
      expect(socket.terminate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(socket.terminate).toHaveBeenCalledTimes(1);
      expect(failures).toHaveBeenCalledTimes(1);
    } finally {
      clearInterval(updates);
    }
  });

  it('still terminates an authenticated stream after 4.5 s without pings during recovery', async () => {
    const started = pipeline.start();
    socket.provider('ready');
    await started;
    vi.advanceTimersByTime(1000);
    socket.provider('connecting');
    socket.emit('ping');
    vi.advanceTimersByTime(4000);
    socket.provider('connecting');
    vi.advanceTimersByTime(499);
    expect(socket.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(failures).toHaveBeenCalledTimes(1);
  });

  it('forwards per-user glossary translationTerms on start and live configure, and validates them on server parse', async () => {
    vi.mocked(sendStream).mockClear();
    const terms = [{ source: '熔断', target: 'circuit breaking' }];
    const withGlossary = new RemoteTranslationPipeline(
      { origin: 'http://localhost', token: 'test' },
      'en',
      { translationTerms: terms },
    );
    const started = withGlossary.start();
    const startFactory = vi.mocked(openStream).mock.calls.at(-1)?.[2] as () => Record<string, unknown>;
    expect(startFactory().translationTerms).toEqual(terms);

    socket.provider('ready');
    await started;

    const updated = [
      { source: '熔断', target: 'circuit breaking' },
      { source: '限流', target: 'rate limiting' },
    ];
    await withGlossary.updateConfig({ translationTerms: updated });
    expect(vi.mocked(sendStream)).toHaveBeenCalledWith(socket, {
      type: 'configure',
      translationTerms: updated,
    });

    // Server-side parser sanitizes, deduplicates, and caps glossary entries
    const parsed = parseTranslationControls({
      translationTerms: [
        { source: ' 熔断 ', target: 'old' },
        { source: '熔断', target: 'circuit breaking' },
        { source: '', target: 'ignored' },
      ],
    });
    expect(parsed.translationTerms).toEqual([{ source: '熔断', target: 'circuit breaking' }]);
    withGlossary.stop();
  });
});
