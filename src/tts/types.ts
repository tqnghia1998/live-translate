import type { EventEmitter } from 'node:events';
import type { InworldTtsModel, SupportedLanguage, TtsProviderId } from '../config/constants';
import type { WebSocketFactory } from '../soniox/sttClient';

export interface TtsCapabilities {
  readonly supportsSpeed: boolean;
  readonly minSpeed: number;
  readonly maxSpeed: number;
}

export const SONIOX_TTS_CAPABILITIES: TtsCapabilities = {
  supportsSpeed: true,
  minSpeed: 0.7,
  maxSpeed: 1.3,
};

export const INWORLD_TTS_CAPABILITIES: TtsCapabilities = {
  supportsSpeed: true,
  minSpeed: 0.5,
  maxSpeed: 1.5,
};

export interface TtsUsageEvent {
  provider: TtsProviderId;
  model: string;
  chars: number;
}

export type VoiceResolver = (speakerId: string, language: SupportedLanguage) => string | undefined;

export interface TtsClientLike extends EventEmitter {
  readonly provider?: TtsProviderId;
  readonly model?: string;
  readonly capabilities?: TtsCapabilities;

  isReady(): boolean;
  connect(): Promise<{ handshakeMs: number; tcpNoDelayApplied?: boolean }>;
  sendTextChunk(
    text: string,
    language?: SupportedLanguage,
    onsetWallMs?: number,
    speaker?: string
  ): boolean;
  flushPendingBuffer(): void;
  clearPendingBuffer?(): void;
  setSpeed?(speed: number): void;
  stopSpeaking(): void;
  close(): void;
}

export interface CreateTtsClientOptions {
  provider?: TtsProviderId;
  apiKey: string;
  inworldApiKey?: string;
  inworldModel?: InworldTtsModel;
  inworldWsUrl?: string;
  inworldVoiceId?: string;
  initialLanguage: SupportedLanguage;
  speed?: number;
  model?: string;
  wsUrl?: string;
  voices?: Partial<Record<SupportedLanguage, string>>;
  voiceResolver?: VoiceResolver;
  debounceMs?: number;
  keepaliveIntervalMs?: number;
  wsFactory?: WebSocketFactory;
}
