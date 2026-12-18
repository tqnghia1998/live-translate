export interface SmartPhraseBufferOptions {
  /** Word threshold for spaced languages (default: 5 words, within 4–6 words) */
  maxWords?: number;
  /** Character threshold for non-spaced CJK languages (default: 28 chars, within 25–35 chars) */
  maxCjkChars?: number;
  /** Debounce timeout (ms) when no new tokens arrive (default: 280ms, within 250–350ms) */
  debounceMs?: number;
  /** Callback invoked immediately when a phrase is ready to speak */
  onFlush: (phrase: string, language: string) => void;
}

const CLAUSE_PUNCTUATION_RE = /[.!?。！？,，、;；:：]/;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function isNonSpacedLanguage(lang: string, text: string): boolean {
  const base = lang.toLowerCase().split('-')[0];
  if (base === 'zh' || base === 'ja' || base === 'cmn' || base === 'yue' || base === 'th') {
    return true;
  }
  return CJK_CHAR_RE.test(text);
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Low-latency phrase buffer for Apple `AVSpeechSynthesizer` (or any utterance-based TTS).
 *
 * Prevents choppy word-by-word micro-pauses while keeping trailing latency low by flushing
 * immediately whenever:
 * 1. Sentence-ending or clause punctuation arrives (., !, ?, 。, ！, ？, ,, 、, ;, :)
 * 2. Buffer reaches 4–6 words (default 5) or ~25–35 chars (default 28) for CJK languages
 * 3. A short debounce timer (250–350ms, default 280ms) fires with no new tokens arriving
 */
export class SmartPhraseBuffer {
  private readonly maxWords: number;
  private readonly maxCjkChars: number;
  private readonly debounceMs: number;
  private readonly onFlush: (phrase: string, language: string) => void;

  private buffer = '';
  private activeLanguage = 'en';
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(options: SmartPhraseBufferOptions) {
    this.maxWords = options.maxWords ?? 5;
    this.maxCjkChars = options.maxCjkChars ?? 28;
    this.debounceMs = options.debounceMs ?? 280;
    this.onFlush = options.onFlush;
  }

  /**
   * Append finalized translated text and flush complete phrases immediately when rules trigger.
   */
  push(chunk: string, language: string): void {
    if (!chunk) return;

    // If target language switched mid-stream (e.g. bidirectional call), flush prior language first
    if (this.buffer.trim().length > 0 && language !== this.activeLanguage) {
      this.flushNow();
    }
    this.activeLanguage = language;
    this.buffer += chunk;

    // 1. Flush immediately at every clause/sentence punctuation boundary
    while (true) {
      const match = CLAUSE_PUNCTUATION_RE.exec(this.buffer);
      if (!match || match.index === undefined) break;
      const splitAt = match.index + match[0].length;
      const phrase = this.buffer.slice(0, splitAt).trim();
      this.buffer = this.buffer.slice(splitAt);
      if (phrase.length > 0) {
        this.clearTimer();
        this.onFlush(phrase, this.activeLanguage);
      }
    }

    const trimmed = this.buffer.trim();
    if (!trimmed) {
      this.buffer = '';
      this.clearTimer();
      return;
    }

    // 2. Flush immediately when buffer reaches word or CJK character threshold
    const cjk = isNonSpacedLanguage(this.activeLanguage, trimmed);
    if (cjk) {
      if (trimmed.length >= this.maxCjkChars) {
        this.flushNow();
        return;
      }
    } else if (countWords(trimmed) >= this.maxWords) {
      // Wait for trailing space only if current buffer doesn't end with space?
      // Flushing on >= maxWords immediately keeps trailing latency minimal on continuous speech.
      this.flushNow();
      return;
    }

    // 3. Arm/reset short debounce timer (280ms) for trailing words when speaker pauses
    this.resetTimer();
  }

  /** Flush any buffered trailing text immediately. */
  flushNow(): void {
    this.clearTimer();
    const phrase = this.buffer.trim();
    this.buffer = '';
    if (phrase.length > 0) {
      this.onFlush(phrase, this.activeLanguage);
    }
  }

  /** Discard any buffered text without speaking (used on stop / provider switch). */
  clear(): void {
    this.clearTimer();
    this.buffer = '';
  }

  destroy(): void {
    this.clear();
  }

  getBufferedText(): string {
    return this.buffer;
  }

  private resetTimer(): void {
    this.clearTimer();
    if (this.debounceMs <= 0) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flushNow();
    }, this.debounceMs);
  }

  private clearTimer(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }
}
