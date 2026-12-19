import { TranslationDirection } from '../config/constants';

export type SonioxLanguageCode = 'zh' | 'en';
export type SingleDirection = 'zh-to-en' | 'en-to-zh';

export type ConnectionState =
  | 'disconnected'
  | 'prewarming'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface SonioxEndpointConfig {
  apiKey: string;
  /** Soniox tts-rt-v2 speaking speed multiplier (0.7..1.3, default 1.0) */
  ttsSpeed?: number;
  sttModel?: string;
  ttsModel?: string;
  sttWsUrl?: string;
  ttsWsUrl?: string;
}

export interface HandshakeTelemetry {
  provider: 'soniox';
  regionLabel: string;
  /** STT WebSocket DNS + TLS + Upgrade time (ms) */
  sttHandshakeMs: number;
  /** TTS WebSocket DNS + TLS + Upgrade time (ms) */
  ttsHandshakeMs: number;
  /** Max of STT / TTS handshake time (ms) */
  handshakeMs: number;
  /** Total time from connect() until both sockets are ready (ms) */
  totalReadyMs: number;
  tcpNoDelayApplied: boolean;
  perMessageDeflate: false;
}

export type SonioxTranslationConfig =
  | {
      type: 'one_way';
      target_language: SonioxLanguageCode;
    }
  | {
      type: 'two_way';
      language_a: SonioxLanguageCode;
      language_b: SonioxLanguageCode;
    };

export interface SonioxSttConfigMessage {
  model: string;
  audio_format: 'pcm_s16le' | 'auto';
  sample_rate: number;
  num_channels: number;
  enable_endpoint_detection: boolean;
  max_endpoint_delay_ms: number;
  endpoint_latency_adjustment_level: number;
  translation: SonioxTranslationConfig;
}

export interface SonioxSttToken {
  text: string;
  is_final?: boolean;
  translation_status?: 'original' | 'translation' | 'none' | string;
  language?: string;
  source_language?: string;
  start_ms?: number;
  end_ms?: number;
  confidence?: number;
}

export interface SonioxSttResponseMessage {
  tokens?: SonioxSttToken[];
  final_audio_proc_ms?: number;
  total_audio_proc_ms?: number;
  finished?: boolean;
  error_code?: number;
  error_message?: string;
  error_type?: string;
}

export interface TranslatedFinalChunkEvent {
  text: string;
  targetLanguage: SonioxLanguageCode;
  direction: SingleDirection;
  /** Earliest source-audio stream timestamp (ms) of the original tokens finalized with this chunk */
  sourceStartMs?: number;
}

export interface TranslatedAudioEvent {
  pcm24k: Buffer;
  direction: SingleDirection;
  streamId?: string;
  /** True only for the first PCM chunk emitted for a TTS phrase/stream (false on continuation chunks) */
  isFirstChunk?: boolean;
  latencyMs?: number;
}

export interface TranscriptEvent {
  /** Newly finalized text chunk (append once) */
  finalText: string;
  /** Current provisional non-final text tail (replaces previous interim tail) */
  interimText: string;
  /** Convenience combined text */
  text: string;
  direction: SingleDirection;
  isFinal: boolean;
  /** Exact audio stream timestamp (ms) of the earliest original token in this event */
  firstTokenStartMs?: number;
  latencyMs?: number;
}

export interface PoolStatusEvent {
  mode: TranslationDirection;
  state: ConnectionState;
  sttConnected: boolean;
  ttsConnected: boolean;
  regionLabel?: string;
  handshakeMs?: number;
  message?: string;
}
