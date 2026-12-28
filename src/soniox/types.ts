import {
  ActiveVoiceProvider,
  SupportedLanguage,
  TranslationMode,
  TranslationTerm,
  TtsProvider,
} from '../config/constants';

export type SonioxLanguageCode = SupportedLanguage;
export type SingleDirection = string;

export type ConnectionState =
  | 'disconnected'
  | 'prewarming'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface SonioxEndpointConfig {
  /** Pipeline mode: 'modular' (Soniox STT + selectable TTS) or 'gemini-sts' (Gemini Live Speech-to-Speech) */
  translationMode?: TranslationMode;
  apiKey: string;
  /** Active TTS engine in modular mode: 'soniox', 'cartesia', or 'elevenlabs' */
  ttsProvider?: TtsProvider;
  /** Optional Cartesia API key when ttsProvider === 'cartesia' */
  cartesiaApiKey?: string;
  /** Optional Cartesia multilingual voice UUID */
  cartesiaVoiceId?: string;
  /** Optional ElevenLabs API key when ttsProvider === 'elevenlabs' */
  elevenLabsApiKey?: string;
  /** Optional ElevenLabs custom base URL (default https://api.elevenlabs.io) */
  elevenLabsBaseUrl?: string;
  /** Optional ElevenLabs model ID (default eleven_flash_v2_5) */
  elevenLabsModel?: string;
  /** Optional ElevenLabs voice ID (default Sarah) */
  elevenLabsVoiceId?: string;
  /** Optional Gemini API key when translationMode === 'gemini-sts' */
  geminiApiKey?: string;
  /** Optional Gemini custom base URL (default https://generativelanguage.googleapis.com) */
  geminiBaseUrl?: string;
  /** Optional Gemini Live native audio model ID */
  geminiModel?: string;
  /** Optional Gemini Live prebuilt voice name (default Kore) */
  geminiVoice?: string;
  /** Speaking speed multiplier (0.7..1.3, default 1.15) */
  ttsSpeed?: number;
  /** Detect different speakers via Soniox diarization and assign pitch-matched distinct voices (default true) */
  multiSpeakerVoices?: boolean;
  /** Optional Soniox `context.translation_terms` glossary pairs (source -> target) */
  translationTerms?: SonioxTranslationTerm[];
  sttModel?: string;
  ttsModel?: string;
  cartesiaModel?: string;
  sttWsUrl?: string;
  ttsWsUrl?: string;
  cartesiaWsUrl?: string;
}

export interface HandshakeTelemetry {
  provider: 'soniox' | 'gemini-sts';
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

export interface SonioxTranslationConfig {
  type: 'one_way';
  target_language: SonioxLanguageCode;
}

export type SonioxTranslationTerm = TranslationTerm;

export interface SonioxSttContext {
  text?: string;
  translation_terms?: SonioxTranslationTerm[];
}

export interface SonioxSttConfigMessage {
  model: string;
  audio_format: 'pcm_s16le' | 'auto';
  sample_rate: number;
  num_channels: number;
  enable_endpoint_detection: boolean;
  enable_speaker_diarization?: boolean;
  max_endpoint_delay_ms: number;
  endpoint_latency_adjustment_level: number;
  translation: SonioxTranslationConfig;
  context?: SonioxSttContext;
}

export interface SonioxSttToken {
  text: string;
  is_final?: boolean;
  translation_status?: 'original' | 'translation' | 'none' | string;
  language?: string;
  source_language?: string;
  speaker?: string;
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

export interface SpeakerSegmentEvent {
  speaker: string;
  startMs: number;
  endMs: number;
}

export interface TranslatedFinalChunkEvent {
  text: string;
  targetLanguage: SonioxLanguageCode;
  direction: SingleDirection;
  /** Diarized speaker ID (e.g. "1", "2") when speaker diarization is enabled */
  speaker?: string;
  /** Earliest source-audio stream timestamp (ms) of the original tokens finalized with this chunk */
  sourceStartMs?: number;
  /** True when emitted via same-target-language passthrough (`translation_status === "none"`) */
  isSameTargetLang?: boolean;
}

export interface SameLangWindowEvent {
  startMs?: number;
  endMs?: number;
  isFinal: boolean;
}

export interface TranslatedAudioEvent {
  pcm24k: Buffer;
  direction: SingleDirection;
  streamId?: string;
  /** True only for the first PCM chunk emitted for a TTS phrase/stream (false on continuation chunks) */
  isFirstChunk?: boolean;
  /** Spoken sentence/clause text for this stream (attached on chunk 1 for audio-locked subtitles) */
  text?: string;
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
  /** Diarized speaker ID when speaker diarization is enabled */
  speaker?: string;
  /** Exact audio stream timestamp (ms) of the earliest original token in this event */
  firstTokenStartMs?: number;
  /** Estimated wall-clock epoch (ms) when those source words were spoken (for delayed Cinema subtitle sync) */
  sourceCapturedAtMs?: number;
  /** True when emitted from same-target-language passthrough (`translation_status === "none"`) */
  isSameTargetLang?: boolean;
  latencyMs?: number;
}

export interface PoolStatusEvent {
  targetLanguage: SupportedLanguage;
  state: ConnectionState;
  sttConnected: boolean;
  ttsConnected: boolean;
  regionLabel?: string;
  handshakeMs?: number;
  message?: string;
}

export interface TranslationRuntimeControls {
  rawPassthrough?: boolean;
  ttsEnabled?: boolean;
  ttsSpeed?: number;
  speedOverride?: number | null;
  multiSpeakerVoices?: boolean;
}

/**
 * Shared contract implemented by both direct `SonioxTranslationPipeline` and
 * server-backed `RemoteTranslationPipeline` so desktop orchestration and server
 * control forwarding stay in lockstep.
 */
export interface TranslationPipelineLike {
  on(event: string | symbol, listener: (...args: any[]) => void): this;
  once(event: string | symbol, listener: (...args: any[]) => void): this;
  off(event: string | symbol, listener: (...args: any[]) => void): this;
  removeListener(event: string | symbol, listener: (...args: any[]) => void): this;
  removeAllListeners(eventName?: string | symbol): this;
  getTargetLanguage(): SupportedLanguage;
  getActiveTtsProvider(): ActiveVoiceProvider;
  isWarmed(): boolean;
  start(): Promise<HandshakeTelemetry | void>;
  stop(): void;
  sendAudioFrame(frame: Buffer): void;
  markSpeechOnset(): void;
  setTargetLanguage(language: SupportedLanguage): Promise<void>;
  setCinemaRawPassthrough(enabled: boolean): void;
  setTtsEnabled(enabled: boolean): void;
  setRuntimeSpeedOverride(speed: number | null): void;
  updateConfig(patch: Partial<SonioxEndpointConfig>): Promise<void>;
  resetSpeakerVoices(): void;
}
