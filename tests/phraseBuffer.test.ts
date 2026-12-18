import { describe, expect, it, vi } from 'vitest';
import { SmartPhraseBuffer } from '../src/soniox/phraseBuffer';

describe('SmartPhraseBuffer (Low-Latency AVSpeechSynthesizer Buffering)', () => {
  it('flushes immediately on sentence and clause punctuation without waiting for silence', () => {
    const flushed: Array<{ phrase: string; lang: string }> = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 6,
      debounceMs: 300,
      onFlush: (phrase, lang) => flushed.push({ phrase, lang }),
    });

    buf.push('Hello', 'en');
    buf.push(' there,', 'en');
    expect(flushed).toEqual([{ phrase: 'Hello there,', lang: 'en' }]);

    buf.push(' how are you? Fine', 'en');
    expect(flushed).toEqual([
      { phrase: 'Hello there,', lang: 'en' },
      { phrase: 'how are you?', lang: 'en' },
    ]);
    expect(buf.getBufferedText().trim()).toBe('Fine');
    buf.destroy();
  });

  it('flushes spaced languages at 5-word threshold and CJK at 28-character threshold', () => {
    const flushed: Array<{ phrase: string; lang: string }> = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 5,
      maxCjkChars: 28,
      debounceMs: 300,
      onFlush: (phrase, lang) => flushed.push({ phrase, lang }),
    });

    // 4 words -> still buffered
    buf.push('one two three four', 'en');
    expect(flushed).toHaveLength(0);

    // 5th word -> flushes immediately
    buf.push(' five', 'en');
    expect(flushed).toEqual([{ phrase: 'one two three four five', lang: 'en' }]);

    // Chinese punctuation flush
    buf.push('你好世界，欢迎来到这里', 'zh');
    expect(flushed[1]).toEqual({ phrase: '你好世界，', lang: 'zh' });

    // Chinese 28-char threshold flush without punctuation
    buf.push('这是一段没有标点符号但是长度足够触发自动刷新的中文文本用来测试', 'zh');
    expect(flushed).toHaveLength(3);
    expect(flushed[2].lang).toBe('zh');
    buf.destroy();
  });

  it('flushes trailing words after 280ms debounce when no new tokens arrive', async () => {
    vi.useFakeTimers();
    try {
      const flushed: string[] = [];
      const buf = new SmartPhraseBuffer({
        maxWords: 6,
        debounceMs: 280,
        onFlush: (phrase) => flushed.push(phrase),
      });

      buf.push('just two', 'en');
      expect(flushed).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(200);
      expect(flushed).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(100);
      expect(flushed).toEqual(['just two']);
      buf.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
