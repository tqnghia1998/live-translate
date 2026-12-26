export type SupportedLanguage = 'en' | 'zh' | 'id' | 'vi';
export type TtsProvider = 'soniox' | 'cartesia';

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
} as const;

export function clampTtsSpeed(value: number): number {
  return Math.max(0.7, Math.min(1.3, value));
}

export function isValidSonioxApiKey(raw: string | undefined): boolean {
  const key = (raw || '').trim();
  return key.length > 0 && key !== 'your_soniox_api_key_here';
}

export function isValidCartesiaApiKey(raw: string | undefined): boolean {
  const key = (raw || '').trim();
  return key.length > 0 && key !== 'your_cartesia_api_key_here';
}

export function parseTtsSpeedEnv(raw: string | undefined): number {
  const parsed = Number((raw || '').trim());
  if (Number.isFinite(parsed) && parsed >= 0.7 && parsed <= 1.3) return parsed;
  return SONIOX_CONFIG.DEFAULT_TTS_SPEED;
}

export function parseTtsProviderEnv(raw: string | undefined, cartesiaKey: string): TtsProvider {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'cartesia') return 'cartesia';
  if (lower === 'soniox') return 'soniox';
  return isValidCartesiaApiKey(cartesiaKey) ? 'cartesia' : 'soniox';
}

export function resolveSonioxEndpointEnv(env: NodeJS.ProcessEnv = process.env) {
  const rawSonioxKey = (env.SONIOX_API_KEY || '').trim();
  const rawCartesiaKey = (env.CARTESIA_API_KEY || '').trim();
  const apiKey = isValidSonioxApiKey(rawSonioxKey) ? rawSonioxKey : '';
  const cartesiaApiKey = isValidCartesiaApiKey(rawCartesiaKey) ? rawCartesiaKey : '';
  return {
    apiKey,
    ttsProvider: parseTtsProviderEnv(env.TTS_PROVIDER, cartesiaApiKey),
    cartesiaApiKey,
    cartesiaVoiceId: (env.CARTESIA_VOICE_ID || '').trim() || CARTESIA_CONFIG.DEFAULT_VOICE_ID,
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
