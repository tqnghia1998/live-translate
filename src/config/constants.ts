export type TranslationDirection = 'zh-to-en' | 'en-to-zh' | 'bidirectional';
export type TtsProvider = 'local' | 'apple';

export const SONIOX_CONFIG = {
  /** Real-Time Speech-to-Text Translation WebSocket endpoint */
  STT_WS_URL: 'wss://stt-rt.soniox.com/transcribe-websocket',
  /** Default TTS provider (`local` Matcha ONNX or `apple` on-device AVSpeechSynthesizer) */
  DEFAULT_TTS_PROVIDER: 'local' as TtsProvider,
  /** Real-Time STT translation model */
  STT_MODEL: 'stt-rt-v6',
  /** ISO 639-1 language codes */
  LANG_ZH: 'zh' as const,
  LANG_EN: 'en' as const,
  /** Endpoint detection tuning for continuous speech with minimal trailing latency */
  MAX_ENDPOINT_DELAY_MS: 300,
  ENDPOINT_LATENCY_ADJUSTMENT_LEVEL: 2,
  /** Natural speaking rate (0.7..1.3, default 1.1x) */
  DEFAULT_TTS_SPEED: 1.1,
  /**
   * Send {"type": "ping"} keepalive every 10s when audio pauses
   * (Soniox stt-rt-v6 closes idle sockets at 20s with 408 request_timeout).
   */
  KEEPALIVE_INTERVAL_MS: 10 * 1000,
  /** Reconnect delay bounds */
  RECONNECT_BASE_MS: 1000,
  RECONNECT_MAX_MS: 15000,
} as const;

export const AUDIO_CONFIG = {
  /** Soniox STT input format: 16kHz, 16-bit signed LE, mono (`pcm_s16le`) */
  INPUT_SAMPLE_RATE: 16000,
  INPUT_CHANNELS: 1,
  INPUT_BYTES_PER_SAMPLE: 2,
  /** 20ms frame -> 320 samples -> 640 bytes (streamed immediately as binary WebSocket frames) */
  FRAME_DURATION_MS: 20,
  FRAME_SAMPLES: 320,
  FRAME_BYTES: 640,

  /** Local TTS output format: 24kHz, 16-bit signed LE, mono (`pcm_s16le`) */
  OUTPUT_SAMPLE_RATE: 24000,
  OUTPUT_CHANNELS: 1,
  OUTPUT_BYTES_PER_SAMPLE: 2,

  /** VAD silence gate configuration */
  VAD_PREROLL_FRAMES: 5, // 5 * 20ms = 100ms circular pre-roll buffer
  VAD_HANGOVER_FRAMES: 75, // 75 * 20ms = 1.5s inactivity before suppressing digital silence
  VAD_RMS_THRESHOLD: 0.0035, // Sensitive threshold for soft speech onsets
  VAD_DIGITAL_SILENCE_EPSILON: 0.00015, // Only suppress pure digital silence in continuous mode

  /** Default ducking preset (15% original volume, within 10–20%) */
  DEFAULT_DUCK_VOLUME: 0.15,
} as const;
