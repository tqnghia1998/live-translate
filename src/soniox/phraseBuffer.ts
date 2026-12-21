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
  onFlush: (phrase: string, language: string, onsetWallMs?: number, speaker?: string) => void;
}

const SENTENCE_END_RE = /[.!?。！？]/;
const CLAUSE_PUNCTUATION_RE = /[.!?。！？,，、;；:：]/;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * English hesitation/filler sounds — strictly word-bounded so real words/units/affirmatives
 * ("uh-huh", "mhm", "uh-oh", "ER", "err", "mm", "umbrella", "ahead", "her", "earth", "hum", "am")
 * are NEVER stripped or corrupted.
 */
const EN_FILLER_RE =
  /(?:^|(?<=[\s,;:(—–"'“‘]))(?:u+h+(?!-?(?:huh|oh)\b)(?:-?u+h+)?|u+h*m+|e+r+m+|a+h+|e+h+|h+m+|u+g+h+)(?=$|[\s.,!?;:\-)"'”’…])[,;:\-…]*/gi;

// Case-sensitive English "er," hesitation (never matches uppercase "ER" or "err")
const EN_ER_FILLER_RE =
  /(?:^|(?<=[\s,;:(—–"'“‘]))[Ee]r(?=[,;:\-…])[,;:\-…]*/g;

/**
 * Chinese hesitation/filler particles at clause boundaries or separated by pauses.
 * Preserves standalone affirmative "嗯" (yes/okay) and real words like 阿姨, 阿根廷, 怎么了.
 */
const ZH_FILLER_RE =
  /(?:^|(?<=[，,、。！？!?;；:：\s]))(?:[呃额唔唉哎诶]+(?=$|[，,、。！？!?;；:：…\s])|[啊哦呐]+(?=$|[，,、。！？!?;；:：…\s]))[，,、…\s]*/g;

const ABBREVIATION_TAIL_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|No|Vol|Inc|Ltd|Co)\.$/i;

/**
 * Strip hesitation / "uh"-like filler words (EN + ZH) before TTS synthesis,
 * cleaning up leftover punctuation/spacing and returning `""` for filler-only utterances.
 * When `language` is passed as `id`, `ja`, or `vi`, avoids stripping language-specific words.
 */
export function stripFillerWords(text: string, language?: string): string {
  if (!text) return '';

  const baseLang = (language || '').toLowerCase().split('-')[0];
  let cleaned = text;
  if (!baseLang || baseLang === 'en') {
    cleaned = cleaned.replace(EN_FILLER_RE, '').replace(EN_ER_FILLER_RE, '');
  }
  if (!baseLang || baseLang === 'zh' || baseLang === 'cmn' || baseLang === 'yue') {
    cleaned = cleaned.replace(ZH_FILLER_RE, '');
  }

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
  const cjkMatches = text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g);
  return Boolean(cjkMatches && cjkMatches.length >= text.replace(/\s+/g, '').length * 0.3);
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
  private readonly onFlush: (
    phrase: string,
    language: string,
    onsetWallMs?: number,
    speaker?: string
  ) => void;

  private buffer = '';
  private bufferOnsetWallMs: number | undefined;
  private activeLanguage = 'en';
  private activeSpeaker: string | undefined;
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastFlushedNorm = '';
  private lastFlushedAtMs = 0;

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
  push(chunk: string, language: string, onsetWallMs?: number, speaker?: string): void {
    if (!chunk) return;

    // If target language or diarized speaker switched mid-stream, flush prior phrase first so two speakers never blend
    const speakerSwitched =
      Boolean(speaker) && Boolean(this.activeSpeaker) && speaker !== this.activeSpeaker;
    if (this.buffer.trim().length > 0 && (language !== this.activeLanguage || speakerSwitched)) {
      this.flushNow();
    }
    this.activeLanguage = language;
    if (speaker) {
      this.activeSpeaker = speaker;
    }
    if (this.bufferOnsetWallMs === undefined && onsetWallMs !== undefined) {
      this.bufferOnsetWallMs = onsetWallMs;
    }
    this.buffer += chunk;

    // 1. Flush immediately at real sentence boundaries, and at mid-sentence commas once the clause
    //    is substantial enough — protecting decimals (3.6), thousands (10,000), times (10:30),
    //    abbreviations (Dr., e.g.), domains (github.com), ellipses (...), and closing quotes.
    let searchFrom = 0;
    while (searchFrom < this.buffer.length) {
      const slice = this.buffer.slice(searchFrom);
      const match = CLAUSE_PUNCTUATION_RE.exec(slice);
      if (!match || match.index === undefined) break;
      const punctPos = searchFrom + match.index;
      const punctChar = match[0];
      let splitAt = punctPos + punctChar.length;

      // Consume consecutive punctuation (e.g. "..." or "!?") and trailing closing quotes/brackets
      while (splitAt < this.buffer.length && /[.!?。！？"'”’»）)]/.test(this.buffer[splitAt])) {
        splitAt++;
      }

      const prevChar = punctPos > 0 ? this.buffer[punctPos - 1] : '';
      const nextChar = splitAt < this.buffer.length ? this.buffer[splitAt] : '';

      // Skip intra-token punctuation: decimals (3.6), thousands (10,000), times (10:30), domains (github.com)
      if (
        (punctChar === '.' || punctChar === ',' || punctChar === ':') &&
        /\d/.test(prevChar) &&
        /\d/.test(nextChar)
      ) {
        searchFrom = splitAt;
        continue;
      }
      if (punctChar === '.' && /[a-z0-9]/i.test(prevChar) && /[a-z0-9]/i.test(nextChar)) {
        searchFrom = splitAt;
        continue;
      }

      const rawPhrase = this.buffer.slice(0, splitAt).trim();
      // Skip common abbreviations like "Dr." / "Mr." / "e.g."
      if (punctChar === '.' && ABBREVIATION_TAIL_RE.test(rawPhrase)) {
        searchFrom = splitAt;
        continue;
      }

      const cleanedCandidate = stripFillerWords(rawPhrase, this.activeLanguage);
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
      const phraseSpeaker = this.activeSpeaker;
      // Do NOT reuse Clause 1's onset for Clause 2+ from the same batch — Clause 2 was spoken
      // later and reusing Clause 1's timestamp double-counts Clause 1's duration (+1.5–2.5s spike!).
      this.bufferOnsetWallMs = undefined;
      if (this.buffer.trim().length === 0) {
        this.activeSpeaker = undefined;
      }
      searchFrom = 0;
      this.clearTimer();
      this.emitPhrase(cleanedCandidate, this.activeLanguage, phraseOnset, phraseSpeaker);
    }

    const trimmed = this.buffer.trim();
    if (!trimmed) {
      this.buffer = '';
      this.bufferOnsetWallMs = undefined;
      this.clearTimer();
      return;
    }

    // 2. Flush when buffer reaches word or CJK character threshold — NEVER chop a spaced word in half!
    const cjk = isNonSpacedLanguage(this.activeLanguage, trimmed);
    if (cjk) {
      if (trimmed.length >= this.maxCjkChars) {
        this.flushNow();
        return;
      }
    } else {
      const words = trimmed.split(/\s+/).filter(Boolean);
      const endsWithSpace = /\s$/.test(this.buffer);
      if (words.length >= this.maxWords && endsWithSpace) {
        this.flushNow();
        return;
      }
      if (words.length > this.maxWords) {
        // Keep the trailing (possibly mid-token) word buffered until space/punctuation/debounce completes it!
        const lastSpaceIdx = this.buffer.search(/\s+\S+$/);
        if (lastSpaceIdx > 0) {
          const completePart = this.buffer.slice(0, lastSpaceIdx).trim();
          const remainder = this.buffer.slice(lastSpaceIdx).trimStart();
          const cleaned = stripFillerWords(completePart, this.activeLanguage);
          const phraseOnset = this.bufferOnsetWallMs;
          this.buffer = remainder;
          this.bufferOnsetWallMs = onsetWallMs;
          this.clearTimer();
          if (cleaned.length > 0) {
            this.emitPhrase(cleaned, this.activeLanguage, phraseOnset, this.activeSpeaker);
          }
          this.resetTimer();
          return;
        }
      }
    }

    // 3. Arm/reset short debounce timer (280ms) for trailing words when speaker pauses
    this.resetTimer();
  }

  /** Flush any buffered trailing text immediately. */
  flushNow(): void {
    this.clearTimer();
    const phrase = stripFillerWords(this.buffer.trim(), this.activeLanguage);
    const phraseOnset = this.bufferOnsetWallMs;
    const phraseSpeaker = this.activeSpeaker;
    this.buffer = '';
    this.bufferOnsetWallMs = undefined;
    this.activeSpeaker = undefined;
    if (phrase.length > 0) {
      this.emitPhrase(phrase, this.activeLanguage, phraseOnset, phraseSpeaker);
    }
  }

  /** Discard any buffered text without speaking (used on stop / provider switch). */
  clear(): void {
    this.clearTimer();
    this.buffer = '';
    this.bufferOnsetWallMs = undefined;
    this.activeSpeaker = undefined;
    this.lastFlushedNorm = '';
    this.lastFlushedAtMs = 0;
  }

  private emitPhrase(
    phrase: string,
    language: string,
    onsetWallMs?: number,
    speaker?: string
  ): void {
    const now = Date.now();
    const norm = phrase
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    const cjk = isNonSpacedLanguage(language, norm);
    const substantive = cjk
      ? norm.replace(/\s+/g, '').length >= 8
      : countWords(norm) >= 4;

    // Suppress exact verbatim duplicate full sentences by the SAME speaker within 4s
    // (preserves dialogue where Speaker 2 echoes Speaker 1's sentence!)
    const dedupKey = `${speaker || ''}:${norm}`;
    if (substantive && dedupKey === this.lastFlushedNorm && now - this.lastFlushedAtMs <= 4000) {
      return;
    }
    this.lastFlushedNorm = dedupKey;
    this.lastFlushedAtMs = now;
    this.onFlush(phrase, language, onsetWallMs, speaker);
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
