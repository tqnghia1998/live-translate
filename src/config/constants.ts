export type SupportedLanguage = 'en' | 'zh' | 'id' | 'vi';
export type TranslationMode = 'modular' | 'gemini-sts';
export type TtsProvider = 'soniox' | 'cartesia' | 'elevenlabs';
export type ActiveVoiceProvider = TtsProvider | 'gemini-sts';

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

/** API-verified multilingual male & female Cartesia `sonic-3.6` voice pools (EN/ZH/ID/VI) */
export const CARTESIA_VOICE_POOLS = {
  female: [
    '86faee7e-bf54-4293-bd90-076138544609', // Paige
    'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4', // Skylar
    '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc', // Jacqueline
    '62ae83ad-4f6a-430b-af41-a9bede9286ca', // Gemma
  ],
  male: [
    '47c38ca4-5f35-497b-b1a3-415245fb35e1', // Daniel
    '30894953-bcce-41fe-892c-15ce19c843ff', // Parker
    'ef191366-f52f-447a-a398-ed8c0f2943a1', // Archie
    'b24f41fd-00a3-4cd8-992a-a0c9f13f3ef1', // Clive
  ],
} as const;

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

export const CARTESIA_CONFIG = {
  /** Cartesia Real-Time TTS WebSocket endpoint */
  TTS_WS_URL: 'wss://api.cartesia.ai/tts/websocket',
  /** Cartesia API version header / query param */
  API_VERSION: '2026-08-14',
  /** Latest ultra-low-latency multilingual expressive model (44+ languages) */
  TTS_MODEL: 'sonic-3.6',
  /** Featured expressive multilingual Cartesia library voice (Paige — supports en/zh/id/vi) */
  DEFAULT_VOICE_ID: '86faee7e-bf54-4293-bd90-076138544609',
  /** WebSocket ping keepalive interval when idle */
  KEEPALIVE_INTERVAL_MS: 15 * 1000,
} as const;

/** Standard premade multilingual ElevenLabs voice pools (female & male) */
export const ELEVENLABS_VOICE_POOLS = {
  female: [
    'EXAVITQu4vr4xnSDxMaL', // Sarah
    '21m00Tcm4TlvDq8ikWAM', // Rachel
    'Xb7hH8MSUJpSbSDYk0k2', // Alice
    'FGY2WhTYpPnrIDTdsKH5', // Laura
  ],
  male: [
    'CwhRBWXzGAHq8TQ4Fs17', // Roger
    'IKne3meq5aSn9XLyUdCD', // Charlie
    'JBFqnCBsd6RMkjVDRZzb', // George
    'TX3LPaxmHKxFdv7VOQHJ', // Liam
  ],
} as const;

export const ELEVENLABS_MODELS = [
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5 (Fastest · 75ms)' },
  { id: 'eleven_turbo_v2_5', label: 'Turbo v2.5 (Balanced)' },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2 (Richest)' },
] as const;

export const ELEVENLABS_CONFIG = {
  DEFAULT_BASE_URL: 'https://api.elevenlabs.io',
  DEFAULT_MODEL: 'eleven_flash_v2_5',
  DEFAULT_VOICE_ID: 'EXAVITQu4vr4xnSDxMaL', // Sarah
  OUTPUT_FORMAT: 'pcm_24000',
  REQUEST_TIMEOUT_MS: 20_000,
  MIN_TTS_SPEED: 0.7,
  MAX_TTS_SPEED: 1.2,
} as const;

export const GEMINI_VOICES = [
  'Kore',
  'Puck',
  'Charon',
  'Fenrir',
  'Aoede',
  'Leda',
  'Orus',
  'Zephyr',
] as const;

export const GEMINI_CONFIG = {
  DEFAULT_BASE_URL: 'https://generativelanguage.googleapis.com',
  WS_PATH: '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  DEFAULT_MODEL: 'gemini-2.5-flash-native-audio-preview-12-2025',
  DEFAULT_VOICE: 'Kore',
  KEEPALIVE_INTERVAL_MS: 30 * 1000,
  RECONNECT_BASE_MS: 1000,
  RECONNECT_MAX_MS: 15000,
} as const;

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

export function clampTtsSpeed(value: number): number {
  return Math.max(0.7, Math.min(1.3, value));
}

export function clampElevenLabsSpeed(value: number): number {
  if (!Number.isFinite(value)) return SONIOX_CONFIG.DEFAULT_TTS_SPEED;
  return Math.max(ELEVENLABS_CONFIG.MIN_TTS_SPEED, Math.min(ELEVENLABS_CONFIG.MAX_TTS_SPEED, value));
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

export function isValidCartesiaApiKey(raw: string | undefined): boolean {
  const key = (raw || '').trim();
  return key.length > 0 && key !== 'your_cartesia_api_key_here';
}

export function isValidElevenLabsApiKey(raw: string | undefined): boolean {
  const key = (raw || '').trim();
  return key.length > 0 && key !== 'your_elevenlabs_api_key_here';
}

export function isValidElevenLabsVoiceId(raw: string | undefined): boolean {
  const trimmed = (raw || '').trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(trimmed);
}

export function isValidGeminiApiKey(raw: string | undefined): boolean {
  const key = (raw || '').trim();
  return key.length > 0 && key !== 'your_gemini_api_key_here';
}

/**
 * Normalizes a custom HTTP(S) / WS(S) API base URL (strips trailing slashes, rejects
 * invalid URLs, credentials, query/hash, or non-loopback plain HTTP).
 */
export function normalizeApiBaseUrl(raw: string | undefined, fallback: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid https:// base URL.');
  }
  const proto = parsed.protocol.toLowerCase();
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (!['https:', 'http:', 'wss:', 'ws:'].includes(proto)) {
    throw new Error('Base URL must use https:// (or http:// on localhost).');
  }
  if ((proto === 'http:' || proto === 'ws:') && !isLoopback) {
    throw new Error('Remote base URLs must use https://.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Base URL must not include credentials, query strings, or fragments.');
  }
  const httpProto = proto === 'wss:' ? 'https:' : proto === 'ws:' ? 'http:' : proto;
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${httpProto}//${parsed.host}${cleanPath}`;
}

export function resolveGeminiWsUrl(baseUrl: string | undefined, apiKey: string): string {
  const normalized = normalizeApiBaseUrl(baseUrl, GEMINI_CONFIG.DEFAULT_BASE_URL);
  const parsed = new URL(normalized);
  const wsProto = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const wsPath = basePath.includes('BidiGenerateContent')
    ? basePath
    : `${basePath}${GEMINI_CONFIG.WS_PATH}`;
  return `${wsProto}//${parsed.host}${wsPath}?key=${encodeURIComponent(apiKey.trim())}`;
}

export function parseTranslationModeEnv(raw: string | undefined): TranslationMode {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'gemini-sts' || lower === 'gemini' || lower === 'sts') return 'gemini-sts';
  return 'modular';
}

export function parseTtsSpeedEnv(raw: string | undefined): number {
  const parsed = Number((raw || '').trim());
  if (Number.isFinite(parsed) && parsed >= 0.7 && parsed <= 1.3) return parsed;
  return SONIOX_CONFIG.DEFAULT_TTS_SPEED;
}

export function parseTtsProviderEnv(
  raw: string | undefined,
  cartesiaKey: string,
  elevenLabsKey = ''
): TtsProvider {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'elevenlabs' || lower === 'eleven') return 'elevenlabs';
  if (lower === 'cartesia') return 'cartesia';
  if (lower === 'soniox') return 'soniox';
  if (isValidElevenLabsApiKey(elevenLabsKey)) return 'elevenlabs';
  return isValidCartesiaApiKey(cartesiaKey) ? 'cartesia' : 'soniox';
}

export function isEndpointConfigured(cfg: {
  translationMode?: TranslationMode;
  apiKey?: string;
  geminiApiKey?: string;
}): boolean {
  if (cfg.translationMode === 'gemini-sts') {
    return isValidGeminiApiKey(cfg.geminiApiKey);
  }
  return isValidSonioxApiKey(cfg.apiKey);
}

export function resolveSonioxEndpointEnv(env: NodeJS.ProcessEnv = process.env) {
  const rawSonioxKey = (env.SONIOX_API_KEY || '').trim();
  const rawCartesiaKey = (env.CARTESIA_API_KEY || '').trim();
  const rawElevenLabsKey = (env.ELEVENLABS_API_KEY || '').trim();
  const rawGeminiKey = (env.GEMINI_API_KEY || '').trim();
  const apiKey = isValidSonioxApiKey(rawSonioxKey) ? rawSonioxKey : '';
  const cartesiaApiKey = isValidCartesiaApiKey(rawCartesiaKey) ? rawCartesiaKey : '';
  const elevenLabsApiKey = isValidElevenLabsApiKey(rawElevenLabsKey) ? rawElevenLabsKey : '';
  const geminiApiKey = isValidGeminiApiKey(rawGeminiKey) ? rawGeminiKey : '';
  let elevenLabsBaseUrl: string = ELEVENLABS_CONFIG.DEFAULT_BASE_URL;
  try {
    elevenLabsBaseUrl = normalizeApiBaseUrl(env.ELEVENLABS_BASE_URL, ELEVENLABS_CONFIG.DEFAULT_BASE_URL);
  } catch {}
  let geminiBaseUrl: string = GEMINI_CONFIG.DEFAULT_BASE_URL;
  try {
    geminiBaseUrl = normalizeApiBaseUrl(env.GEMINI_BASE_URL, GEMINI_CONFIG.DEFAULT_BASE_URL);
  } catch {}
  return {
    translationMode: parseTranslationModeEnv(env.TRANSLATION_MODE),
    apiKey,
    ttsProvider: parseTtsProviderEnv(env.TTS_PROVIDER, cartesiaApiKey, elevenLabsApiKey),
    cartesiaApiKey,
    cartesiaVoiceId: (env.CARTESIA_VOICE_ID || '').trim() || CARTESIA_CONFIG.DEFAULT_VOICE_ID,
    elevenLabsApiKey,
    elevenLabsBaseUrl,
    elevenLabsModel: (env.ELEVENLABS_MODEL || '').trim() || ELEVENLABS_CONFIG.DEFAULT_MODEL,
    elevenLabsVoiceId: (env.ELEVENLABS_VOICE_ID || '').trim() || ELEVENLABS_CONFIG.DEFAULT_VOICE_ID,
    geminiApiKey,
    geminiBaseUrl,
    geminiModel: (env.GEMINI_MODEL || '').trim() || GEMINI_CONFIG.DEFAULT_MODEL,
    geminiVoice: (env.GEMINI_VOICE || '').trim() || GEMINI_CONFIG.DEFAULT_VOICE,
    ttsSpeed: parseTtsSpeedEnv(env.SONIOX_TTS_SPEED),
    multiSpeakerVoices: true,
    sttModel: SONIOX_CONFIG.STT_MODEL,
    ttsModel: SONIOX_CONFIG.TTS_MODEL,
    cartesiaModel: CARTESIA_CONFIG.TTS_MODEL,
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
