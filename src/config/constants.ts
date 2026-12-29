export type SupportedLanguage = 'en' | 'zh' | 'id' | 'vi';

export interface LanguageOption {
  code: SupportedLanguage;
  label: string;
  shortLabel: string;
  ttsVoice: string;
}

export const SUPPORTED_LANGUAGES: readonly LanguageOption[] = [
  { code: 'en', label: 'English', shortLabel: 'EN', ttsVoice: 'Brooke' },
  { code: 'zh', label: 'Chinese', shortLabel: 'ZH', ttsVoice: 'Meilin' },
  { code: 'id', label: 'Indonesian', shortLabel: 'ID', ttsVoice: 'Sari' },
  { code: 'vi', label: 'Vietnamese', shortLabel: 'VI', ttsVoice: 'Huong' },
] as const;

export const LANGUAGE_VOICES: Record<SupportedLanguage, string> = {
  en: 'Brooke',
  zh: 'Meilin',
  id: 'Sari',
  vi: 'Huong',
};

/** API-verified male & female voice pools per target language for Soniox `tts-rt-v2` multi-speaker dubbing */
export const SONIOX_VOICE_POOLS: Record<
  SupportedLanguage,
  { female: readonly string[]; male: readonly string[] }
> = {
  en: {
    female: ['Brooke', 'Nina', 'Emma', 'Grace'],
    male: ['Logan', 'Daniel', 'Mateo', 'Oliver'],
  },
  zh: {
    female: ['Meilin', 'Colleen', 'Sloane'],
    male: ['Wei', 'Haoran', 'Zihan'],
  },
  id: {
    female: ['Sari', 'Colleen', 'Grace'],
    male: ['Bayu', 'Rizky', 'Wahyu', 'Gilang'],
  },
  vi: {
    female: ['Huong', 'Linh', 'Mai'],
    male: ['Logan', 'Daniel', 'Wei'],
  },
};

export const DEFAULT_TARGET_LANGUAGE: SupportedLanguage = 'en';

export function isSupportedLanguage(code: unknown): code is SupportedLanguage {
  return code === 'en' || code === 'zh' || code === 'id' || code === 'vi';
}

export function normalizeLanguageCode(
  raw: string | undefined,
  fallback: SupportedLanguage = DEFAULT_TARGET_LANGUAGE
): SupportedLanguage {
  if (!raw) return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === 'zh' || lower.startsWith('zh-') || lower.startsWith('cmn') || lower.startsWith('yue')) {
    return 'zh';
  }
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  if (lower === 'id' || lower.startsWith('id-') || lower === 'in') return 'id';
  if (lower === 'vi' || lower.startsWith('vi-') || lower === 'vn') return 'vi';
  return fallback;
}

export const SONIOX_CONFIG = {
  /** Real-Time Speech-to-Text Translation WebSocket endpoint */
  STT_WS_URL: 'wss://stt-rt.soniox.com/transcribe-websocket',
  /** Real-Time Text-to-Speech WebSocket endpoint */
  TTS_WS_URL: 'wss://tts-rt.soniox.com/tts-websocket',
  /** Real-Time STT translation model */
  STT_MODEL: 'stt-rt-v6',
  /** Real-Time TTS synthesis model */
  TTS_MODEL: 'tts-rt-v2',
  /** Default speaking speed multiplier (Soniox tts-rt-v2 valid range: 0.7..1.3; presets: 1.0, 1.15, 1.3) */
  DEFAULT_TTS_SPEED: 1.15,
  /** Balanced semantic endpoint detection: coherent full-sentence translation without 4s run-on stalls (Soniox range: 500..3000ms, level 0..3) */
  MAX_ENDPOINT_DELAY_MS: 500,
  ENDPOINT_LATENCY_ADJUSTMENT_LEVEL: 1,
  /**
   * Send keepalive every 10s when audio pauses
   * (Soniox closes idle sockets at 20s with 408 request_timeout).
   */
  KEEPALIVE_INTERVAL_MS: 10 * 1000,
  /** Reconnect delay bounds */
  RECONNECT_BASE_MS: 1000,
  RECONNECT_MAX_MS: 15000,
  /** Rolling original transcript tail injected into `context.text` on reconnect/hot-swap (well under Soniox's ~10k-char cap) */
  CONTEXT_MAX_CHARS: 2000,
} as const;

export type TtsProviderId = 'soniox' | 'inworld';
export type InworldTtsModel = 'inworld-tts-2-flash' | 'inworld-tts-2';

export const INWORLD_CONFIG = {
  /** Real-Time Bidirectional Text-to-Speech WebSocket endpoint */
  TTS_WS_URL: 'wss://api.inworld.ai/tts/v1/voice:streamBidirectional',
  /** Fast, lowest-latency model (20ms P90 TTFB, ~$15/1M chars) */
  TTS_MODEL_FLASH: 'inworld-tts-2-flash' as InworldTtsModel,
  /** Flagship highest-quality multilingual model (100ms P90 TTFB, ~$25/1M chars) */
  TTS_MODEL_STANDARD: 'inworld-tts-2' as InworldTtsModel,
  DEFAULT_TTS_MODEL: 'inworld-tts-2-flash' as InworldTtsModel,
  DEFAULT_VOICE: 'Ashley',
  KEEPALIVE_INTERVAL_MS: 30 * 1000,
  MIN_SPEED: 0.5,
  MAX_SPEED: 1.5,
} as const;

/** Cross-lingual built-in Inworld Realtime TTS-2 voices (all voices speak EN/ZH/ID/VI natively) */
export const INWORLD_VOICE_POOLS: {
  female: readonly string[];
  male: readonly string[];
} = {
  female: ['Ashley', 'Olivia', 'Sarah', 'Wendy'],
  male: ['Dennis', 'Alex', 'Edward', 'Mark'],
};

export const LANGUAGE_BCP47: Record<SupportedLanguage, string> = {
  en: 'en-US',
  zh: 'zh-CN',
  id: 'id-ID',
  vi: 'vi-VN',
};

export function normalizeTtsProvider(raw: unknown): TtsProviderId {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'inworld' ? 'inworld' : 'soniox';
}

export function normalizeInworldModel(raw: unknown): InworldTtsModel {
  return typeof raw === 'string' && raw.trim() === INWORLD_CONFIG.TTS_MODEL_STANDARD
    ? INWORLD_CONFIG.TTS_MODEL_STANDARD
    : INWORLD_CONFIG.TTS_MODEL_FLASH;
}

export function isValidInworldApiKey(raw: string | undefined): boolean {
  const key = (raw || '').trim();
  return key.length > 0 && key !== 'your_inworld_api_key_here';
}

export function normalizeInworldAuthHeader(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('basic ')) {
    return `Basic ${trimmed.slice(6).trim()}`;
  }
  return `Basic ${trimmed}`;
}

export function clampTtsSpeed(value: number): number {
  return Math.max(0.7, Math.min(1.3, value));
}

export function clampInworldTtsSpeed(value: number): number {
  return Number(Math.max(INWORLD_CONFIG.MIN_SPEED, Math.min(INWORLD_CONFIG.MAX_SPEED, value)).toFixed(2));
}

export interface TranslationTerm {
  source: string;
  target: string;
}

export const MAX_TRANSLATION_TERMS = 100;

/** Trim, deduplicate (last wins), and cap Soniox `context.translation_terms`. */
export function normalizeTranslationTerms(
  terms: readonly TranslationTerm[] | undefined,
  maxTerms = MAX_TRANSLATION_TERMS
): TranslationTerm[] {
  if (!Array.isArray(terms) || terms.length === 0 || maxTerms <= 0) return [];
  const bySource = new Map<string, TranslationTerm>();
  for (const term of terms) {
    const source = typeof term?.source === 'string' ? term.source.trim() : '';
    const target = typeof term?.target === 'string' ? term.target.trim() : '';
    if (!source || !target) continue;
    bySource.set(source, { source, target });
  }
  const list = Array.from(bySource.values());
  return list.length > maxTerms ? list.slice(0, maxTerms) : list;
}

/**
 * Parse one glossary mapping per line (`source -> target`, `=>`, `→`, or `=`).
 * Blank lines and `#` comments are ignored.
 */
export function parseTranslationTermsText(
  raw: string | undefined,
  maxTerms = MAX_TRANSLATION_TERMS
): TranslationTerm[] {
  if (!raw || maxTerms <= 0) return [];
  const parsed: TranslationTerm[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match =
      /\s*(?:->|=>|→)\s*/.exec(line) ?? /\s*=\s*/.exec(line);
    if (!match || match.index === 0) continue;
    const source = line.slice(0, match.index).trim();
    const target = line.slice(match.index + match[0].length).trim();
    if (!source || !target) continue;
    parsed.push({ source, target });
  }
  return normalizeTranslationTerms(parsed, maxTerms);
}

export function formatTranslationTermsText(terms: readonly TranslationTerm[] | undefined): string {
  return normalizeTranslationTerms(terms)
    .map((t) => `${t.source} -> ${t.target}`)
    .join('\n');
}

export function isValidSonioxApiKey(raw: string | undefined): boolean {
  const key = (raw || '').trim();
  return key.length > 0 && key !== 'your_soniox_api_key_here';
}

export function parseTtsSpeedEnv(raw: string | undefined): number {
  const parsed = Number((raw || '').trim());
  if (Number.isFinite(parsed) && parsed >= 0.7 && parsed <= 1.3) return parsed;
  return SONIOX_CONFIG.DEFAULT_TTS_SPEED;
}

export function resolveSonioxEndpointEnv(env: NodeJS.ProcessEnv = process.env) {
  const rawSonioxKey = (env.SONIOX_API_KEY || '').trim();
  const apiKey = isValidSonioxApiKey(rawSonioxKey) ? rawSonioxKey : '';
  const rawInworldKey = (env.INWORLD_API_KEY || '').trim();
  const inworldApiKey = isValidInworldApiKey(rawInworldKey) ? rawInworldKey : '';
  return {
    apiKey,
    ttsProvider: normalizeTtsProvider(env.TTS_PROVIDER),
    inworldApiKey,
    inworldModel: normalizeInworldModel(env.INWORLD_TTS_MODEL),
    inworldVoiceId: (env.INWORLD_VOICE_ID || '').trim() || undefined,
    ttsSpeed: parseTtsSpeedEnv(env.SONIOX_TTS_SPEED),
    multiSpeakerVoices: true,
    sttModel: SONIOX_CONFIG.STT_MODEL,
    ttsModel: SONIOX_CONFIG.TTS_MODEL,
  };
}

export const AUDIO_CONFIG = {
  /** Soniox STT input format: 16kHz, 16-bit signed LE, mono (`pcm_s16le`) */
  INPUT_SAMPLE_RATE: 16000,
  INPUT_CHANNELS: 1,
  INPUT_BYTES_PER_SAMPLE: 2,
  /** 20ms frame -> 320 samples -> 640 bytes (streamed immediately as binary WebSocket frames) */
  FRAME_DURATION_MS: 20,
  FRAME_SAMPLES: 320,
  FRAME_BYTES: 640,

  /** Soniox TTS output format: 24kHz, 16-bit signed LE, mono (`pcm_s16le`) */
  OUTPUT_SAMPLE_RATE: 24000,
  OUTPUT_CHANNELS: 1,
  OUTPUT_BYTES_PER_SAMPLE: 2,

  /** VAD silence gate configuration */
  VAD_PREROLL_FRAMES: 5, // 5 * 20ms = 100ms circular pre-roll buffer
  VAD_HANGOVER_FRAMES: 75, // 75 * 20ms = 1.5s inactivity before suppressing digital silence
  VAD_RMS_THRESHOLD: 0.0035, // Sensitive threshold for soft speech onsets
  VAD_DIGITAL_SILENCE_EPSILON: 0.00015, // Only suppress pure digital silence in continuous mode
} as const;
