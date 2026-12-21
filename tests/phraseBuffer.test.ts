import { describe, expect, it, vi } from 'vitest';
import { SmartPhraseBuffer, stripFillerWords } from '../src/soniox/phraseBuffer';

describe('SmartPhraseBuffer (Low-Latency Phrase Buffering & Filler Filter)', () => {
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

    // 5th word without trailing space -> stays buffered until word completes (prevents mid-word splits)
    buf.push(' five', 'en');
    expect(flushed).toHaveLength(0);

    // Space completes the 5th word -> flushes cleanly on word boundary
    buf.push(' ', 'en');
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

  it('strips English and Chinese uh-like filler words while preserving real words', () => {
    expect(stripFillerWords('Uh, hello there!')).toBe('Hello there!');
    expect(stripFillerWords('So, um, we need to go, uhh, right now.')).toBe(
      'So, we need to go, right now.'
    );
    expect(stripFillerWords('Hmm, er, ah, let me check.')).toBe('Let me check.');
    expect(stripFillerWords('Uh...')).toBe('');
    expect(stripFillerWords('Um, hmm.')).toBe('');
    // Real words, acronyms, units & affirmatives must stay intact
    expect(stripFillerWords('Her umbrella is ahead of the error on earth.')).toBe(
      'Her umbrella is ahead of the error on earth.'
    );
    expect(stripFillerWords('Uh-huh, I went to the ER for 5 mm.')).toBe(
      'Uh-huh, I went to the ER for 5 mm.'
    );
    expect(stripFillerWords('Mm-hmm.')).toBe('Mm-hmm.');
    // Chinese hesitation fillers stripped cleanly while preserving affirmative 嗯 and real words
    expect(stripFillerWords('呃，我们现在出发吧！')).toBe('我们现在出发吧！');
    expect(stripFillerWords('嗯。')).toBe('嗯。');
    expect(stripFillerWords('阿姨去了阿根廷。')).toBe('阿姨去了阿根廷。');

    const flushed: string[] = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 6,
      debounceMs: 280,
      onFlush: (phrase) => flushed.push(phrase),
    });
    buf.push('Uh, ', 'en');
    buf.push('um... ', 'en');
    buf.push('welcome back!', 'en');
    expect(flushed).toEqual(['welcome back!']);
    buf.destroy();
  });

  it('keeps short interjections like "Oh," joined with the clause instead of splitting into two TTS streams', () => {
    const flushed: string[] = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 7,
      minClauseWords: 3,
      debounceMs: 220,
      onFlush: (phrase) => flushed.push(phrase),
    });

    buf.push("Oh, so you're an influencer?", 'en');
    expect(flushed).toEqual(["Oh, so you're an influencer?"]);
    buf.destroy();
  });

  it('never chops sub-word streaming tokens mid-word when reaching maxWords', () => {
    const flushed: string[] = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 3,
      debounceMs: 300,
      onFlush: (phrase) => flushed.push(phrase),
    });

    // Soniox streams sub-word tokens (" go" + "ing"); flushing on word 3 without trailing space would chop "going"
    buf.push('Today', 'en');
    buf.push(" we're", 'en');
    buf.push(' go', 'en');
    expect(flushed).toEqual([]);

    buf.push('ing', 'en');
    expect(flushed).toEqual([]);

    // Next word starts -> cleanly flushes completed 3 words and preserves "to" in buffer
    buf.push(' to', 'en');
    expect(flushed).toEqual(["Today we're going"]);
    expect(buf.getBufferedText()).toBe('to');

    buf.push(' test.', 'en');
    expect(flushed).toEqual(["Today we're going", 'to test.']);
    buf.destroy();
  });

  it('suppresses exact verbatim consecutive duplicate full sentences while keeping short repeats', () => {
    const flushed: string[] = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 12,
      debounceMs: 300,
      onFlush: (phrase) => flushed.push(phrase),
    });

    buf.push('We should definitely check this out right now.', 'en');
    buf.push('We should definitely check this out right now.', 'en');
    // Short intentional repeat (< 4 words) must stay untouched
    buf.push('Wait a second.', 'en');
    buf.push('Wait a second.', 'en');

    expect(flushed).toEqual([
      'We should definitely check this out right now.',
      'Wait a second.',
      'Wait a second.',
    ]);
    buf.destroy();
  });

  it('flushes buffered words immediately when diarized speaker changes so two speakers never blend', () => {
    const flushed: Array<{ phrase: string; speaker?: string }> = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 12,
      debounceMs: 300,
      onFlush: (phrase, _lang, _onset, speaker) => flushed.push({ phrase, speaker }),
    });

    buf.push('So what do you think', 'en', undefined, '1');
    expect(flushed).toHaveLength(0);

    // Speaker 2 starts speaking -> Speaker 1 flushes cleanly before Speaker 2 buffers
    buf.push('I completely agree.', 'en', undefined, '2');
    expect(flushed).toEqual([
      { phrase: 'So what do you think', speaker: '1' },
      { phrase: 'I completely agree.', speaker: '2' },
    ]);
    buf.destroy();
  });

  it('never splits decimals, thousands, times, abbreviations, domains, or ellipses mid-token', () => {
    const flushed: string[] = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 16,
      minClauseWords: 2,
      debounceMs: 5000,
      onFlush: (phrase) => flushed.push(phrase),
    });

    buf.push('Sonic 3.6 costs $10,000 at 10:30 with Dr. Smith on github.com... ready!', 'en');
    // Decimals, thousands, times, abbreviations, domains stay intact; complete ellipsis flushes cleanly at boundary
    expect(flushed).toEqual([
      'Sonic 3.6 costs $10,000 at 10:30 with Dr. Smith on github.com...',
      'ready!',
    ]);
    buf.destroy();
  });

  it('keys verbatim duplicate suppression per speaker so Speaker B echoing Speaker A is not silenced', () => {
    const flushed: Array<{ text: string; speaker?: string }> = [];
    const buf = new SmartPhraseBuffer({
      maxWords: 12,
      debounceMs: 5000,
      onFlush: (text, _lang, _onset, speaker) => flushed.push({ text, speaker }),
    });

    buf.push('Yes, I completely agree with that.', 'en', undefined, '1');
    // Same speaker repeats verbatim within window -> suppressed
    buf.push('Yes, I completely agree with that.', 'en', undefined, '1');
    // Different speaker echoes the same sentence -> allowed!
    buf.push('Yes, I completely agree with that.', 'en', undefined, '2');

    expect(flushed).toEqual([
      { text: 'Yes, I completely agree with that.', speaker: '1' },
      { text: 'Yes, I completely agree with that.', speaker: '2' },
    ]);
    buf.destroy();
  });
});
