export interface SmartPhraseBufferOptions {
  /** Word threshold for spaced languages (default: 5 words, within 4–6 words) */
  maxWords?: number;
  /** Character threshold for non-spaced CJK languages (default: 28 chars, within 25–35 chars) */
  maxCjkChars?: number;
  /** Minimum words before splitting on mid-sentence comma/semicolon (default: 2) */
  minClauseWords?: number;
  /** Minimum CJK chars before splitting on mid-sentence comma/semicolon (default: 4) */
  minClauseCjkChars?: number;
  /** Debounce timeout (ms) when no new tokens arrive (default: 280ms, within 250–350ms) */
  debounceMs?: number;
  /** Callback invoked immediately when a phrase is ready to speak */
  onFlush: (phrase: string, language: string, onsetWallMs?: number) => void;
}

const SENTENCE_END_RE = /[.!?。！？]/;
const CLAUSE_PUNCTUATION_RE = /[.!?。！？,，、;；:：]/;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * English hesitation/filler sounds (strictly word-bounded so real words like
 * "umbrella", "ahead", "error", "her", "earth", "hum", "am" are never touched).
 */
const EN_FILLER_RE =
  /(?:^|(?<=[\s,;:(\-"'“‘]))(?:u+h+(?:-?h+u+h+|-?u+h+)?|u+h*m+|e+r+m*|a+h+|e+h+|h+m+|m{2,}(?:-?h+m+)?|m+h+m+|u+g+h+)(?=$|[\s.,!?;:\-)"'”’…])[,;:\-…]*/gi;

/**
 * Chinese hesitation/filler particles at clause boundaries or separated by pauses
 * (preserves real words like 阿姨, 阿根廷, 怎么了).
 */
const ZH_FILLER_RE =
  /(?:^|(?<=[，,、。！？!?;；:：\s]))(?:[呃额嗯唔唉哎诶]+(?=$|[，,、。！？!?;；:：…\s])|[啊哦呐]+(?=$|[，,、。！？!?;；:：…\s]))[，,、…\s]*/g;

/**
 * Strip hesitation / "uh"-like filler words (EN + ZH) before TTS synthesis,
 * cleaning up leftover punctuation/spacing and returning `""` for filler-only utterances.
 */
export function stripFillerWords(text: string): string {
  if (!text) return '';

  let cleaned = text.replace(EN_FILLER_RE, '').replace(ZH_FILLER_RE, '');

  // Clean up spacing & orphaned/doubled punctuation left after filler removal
  cleaned = cleaned
    .replace(/\s+([.,!?;:，。！？；：、])/g, '$1')
    .replace(/([,;:])(?:\s*[,;:])+/g, '$1')
    .replace(/([，、；：])(?:\s*[，、；：])+/g, '$1')
    .replace(/^[\s,;:，、…\-–—]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // If nothing meaningful remains (only punctuation/symbols), suppress the utterance
  if (!/[\p{L}\p{N}]/u.test(cleaned)) {
    return '';
  }

  // Re-capitalize sentence start if original started uppercase and removing a leading filler left lowercase
  if (/^[A-Z]/.test(text.trim()) && /^[a-z]/.test(cleaned)) {
    cleaned = cleaned[0].toUpperCase() + cleaned.slice(1);
  }

  return cleaned;
}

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
 * Low-latency phrase buffer for Soniox Real-Time TTS (`tts-rt-v2`).
 *
 * Prevents choppy word-by-word micro-pauses while keeping trailing latency low by flushing
 * immediately whenever:
 * 1. Sentence-ending or clause punctuation arrives (., !, ?, 。, ！, ？, ,, 、, ;, :)
 * 2. Buffer reaches 4–6 words (default 5) or ~25–35 chars (default 28) for CJK languages
 * 3. A short debounce timer (240ms) fires with no new tokens arriving
 */
export class SmartPhraseBuffer {
  private readonly maxWords: number;
  private readonly maxCjkChars: number;
  private readonly minClauseWords: number;
  private readonly minClauseCjkChars: number;
  private readonly debounceMs: number;
  private readonly onFlush: (phrase: string, language: string, onsetWallMs?: number) => void;

  private buffer = '';
  private bufferOnsetWallMs: number | undefined;
  private activeLanguage = 'en';
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(options: SmartPhraseBufferOptions) {
    this.maxWords = options.maxWords ?? 5;
    this.maxCjkChars = options.maxCjkChars ?? 28;
    this.minClauseWords = options.minClauseWords ?? 2;
    this.minClauseCjkChars = options.minClauseCjkChars ?? 4;
    this.debounceMs = options.debounceMs ?? 280;
    this.onFlush = options.onFlush;
  }

  /**
   * Append finalized translated text and flush complete phrases immediately when rules trigger.
   */
  push(chunk: string, language: string, onsetWallMs?: number): void {
    if (!chunk) return;

    // If target language switched mid-stream (e.g. bidirectional call), flush prior language first
    if (this.buffer.trim().length > 0 && language !== this.activeLanguage) {
      this.flushNow();
    }
    this.activeLanguage = language;
    if (this.buffer.trim().length === 0 && onsetWallMs !== undefined) {
      this.bufferOnsetWallMs = onsetWallMs;
    }
    this.buffer += chunk;

    // 1. Flush immediately at sentence boundaries, and at mid-sentence commas once the clause
    //    is substantial enough (avoids splitting "Oh, so you're..." into two fragmented TTS calls)
    let searchFrom = 0;
    while (searchFrom < this.buffer.length) {
      const slice = this.buffer.slice(searchFrom);
      const match = CLAUSE_PUNCTUATION_RE.exec(slice);
      if (!match || match.index === undefined) break;
      const punctChar = match[0];
      const splitAt = searchFrom + match.index + punctChar.length;
      const rawPhrase = this.buffer.slice(0, splitAt).trim();
      const cleanedCandidate = stripFillerWords(rawPhrase);
      const isSentenceEnd = SENTENCE_END_RE.test(punctChar);

      // If it's only a filler (e.g. "Uh,"), strip it cleanly right away and advance
      if (cleanedCandidate.length === 0) {
        this.buffer = this.buffer.slice(splitAt);
        this.bufferOnsetWallMs = undefined;
        searchFrom = 0;
        continue;
      }

      if (!isSentenceEnd) {
        const cjkClause = isNonSpacedLanguage(this.activeLanguage, cleanedCandidate);
        const charLen = cleanedCandidate.replace(/[\s.,!?;:，。！？；：、]/g, '').length;
        const tooShort = cjkClause
          ? charLen < this.minClauseCjkChars
          : countWords(cleanedCandidate) < this.minClauseWords;
        if (tooShort) {
          searchFrom = splitAt;
          continue;
        }
      }

      this.buffer = this.buffer.slice(splitAt);
      const phraseOnset = this.bufferOnsetWallMs;
      this.bufferOnsetWallMs = undefined;
      searchFrom = 0;
      this.clearTimer();
      this.onFlush(cleanedCandidate, this.activeLanguage, phraseOnset);
    }

    const trimmed = this.buffer.trim();
    if (!trimmed) {
      this.buffer = '';
      this.bufferOnsetWallMs = undefined;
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
    const phrase = stripFillerWords(this.buffer.trim());
    const phraseOnset = this.bufferOnsetWallMs;
    this.buffer = '';
    this.bufferOnsetWallMs = undefined;
    if (phrase.length > 0) {
      this.onFlush(phrase, this.activeLanguage, phraseOnset);
    }
  }

  /** Discard any buffered text without speaking (used on stop / provider switch). */
  clear(): void {
    this.clearTimer();
    this.buffer = '';
    this.bufferOnsetWallMs = undefined;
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
