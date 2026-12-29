import { EventEmitter } from 'node:events';
import { SpeakerVoiceAssigner, SpeakerVoiceSlot } from '../audio/speakerPitch';
import {
  clampInworldTtsSpeed,
  clampTtsSpeed,
  DEFAULT_TARGET_LANGUAGE,
  INWORLD_CONFIG,
  INWORLD_VOICE_POOLS,
  isSupportedLanguage,
  normalizeInworldModel,
  normalizeTranslationTerms,
  normalizeTtsProvider,
  SONIOX_CONFIG,
  SONIOX_VOICE_POOLS,
  SupportedLanguage,
} from '../config/constants';
import { createTtsClient } from '../tts/factory';
import type { TtsClientLike, TtsUsageEvent } from '../tts/types';
import { appendRollingContext, SonioxSttClient, WebSocketFactory } from './sttClient';
import { SonioxTtsClientOptions } from './ttsClient';
import {
  ConnectionState,
  HandshakeTelemetry,
  PoolStatusEvent,
  SameLangWindowEvent,
  SonioxEndpointConfig,
  SpeakerSegmentEvent,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslatedFinalChunkEvent,
  TranslationPipelineLike,
} from './types';

export type { TtsClientLike };

export type TtsClientFactory = (options: SonioxTtsClientOptions) => TtsClientLike;

export interface SonioxPipelineOptions extends SonioxEndpointConfig {
  targetLanguage: SupportedLanguage;
  ttsEnabled?: boolean;
  keepaliveIntervalMs?: number;
  wsFactory?: WebSocketFactory;
  ttsClientFactory?: TtsClientFactory;
}

/**
 * Orchestrates Soniox Real-Time STT Translation (`stt-rt-v6`) paired with
 * Soniox Real-Time TTS (`tts-rt-v2`).
 *
 * Supports make-before-break hot-swapping when changing languages, glossary terms,
 * diarization, or the Soniox API key during a live recording so zero audio frames are dropped.
 */
export class SonioxTranslationPipeline extends EventEmitter implements TranslationPipelineLike {
  private config: SonioxEndpointConfig;
  private targetLanguage: SupportedLanguage;
  private ttsEnabled: boolean;
  /** In Cinema Mode (~2.5s video delay), pass through the speaker's real delayed voice for same-target-language speech instead of waiting for STT finalization + TTS dubbing. */
  private cinemaRawPassthrough = false;
  private readonly keepaliveIntervalMs?: number;
  private readonly wsFactory?: WebSocketFactory;
  private readonly customTtsClientFactory?: TtsClientFactory;
  private readonly speakerAssigner: SpeakerVoiceAssigner;

  private sttClient: SonioxSttClient | null = null;
  private ttsClient: TtsClientLike | null = null;
  private pendingTtsClient: TtsClientLike | null = null;
  private started = false;
  private lastTelemetry: HandshakeTelemetry | null = null;
  private pendingConnect: Promise<HandshakeTelemetry> | null = null;
  private startupSettingsSwap: {
    sttChanged: boolean;
    ttsChanged: boolean;
    sonioxKeyChanged: boolean;
    done: Promise<void>;
  } | null = null;
  private lifecycleEpoch = 0;
  private sttSeq = 0;
  private ttsSeq = 0;
  private langSwitchSeq = 0;

  private sttReconnectTimer: NodeJS.Timeout | null = null;
  private ttsReconnectTimer: NodeJS.Timeout | null = null;
  private sttReconnectAttempts = 0;
  private ttsReconnectAttempts = 0;

  // Continuous real-time speech-onset -> first translated speech latency tracking
  private pendingSpeechOnsetMs: number | null = null;
  private latestFinalSourceWallMs: number | null = null;
  private awaitingNewUtterance = true;
  private lastAudioOutAtMs = 0;
  private sentAudioStreamMs = 0;
  private lastAudioFrameWallMs = 0;
  private audioClockSamples: Array<{ streamMs: number; wallMs: number }> = [];
  private runtimeSpeedOverride: number | null = null;
  /** In-memory rolling tail of finalized original speech injected on STT reconnect/hot-swap. */
  private rollingOriginalContext = '';

  constructor(options: SonioxPipelineOptions) {
    super();
    this.ttsEnabled = options.ttsEnabled ?? true;
    this.config = {
      apiKey: options.apiKey,
      ttsProvider: normalizeTtsProvider(options.ttsProvider),
      inworldApiKey: options.inworldApiKey,
      inworldModel: normalizeInworldModel(options.inworldModel),
      inworldWsUrl: options.inworldWsUrl || INWORLD_CONFIG.TTS_WS_URL,
      inworldVoiceId: options.inworldVoiceId?.trim() || undefined,
      ttsSpeed: options.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
      multiSpeakerVoices: options.multiSpeakerVoices ?? true,
      translationTerms: normalizeTranslationTerms(options.translationTerms),
      sttModel: options.sttModel || SONIOX_CONFIG.STT_MODEL,
      ttsModel: options.ttsModel || SONIOX_CONFIG.TTS_MODEL,
      sttWsUrl: options.sttWsUrl,
      ttsWsUrl: options.ttsWsUrl,
    };
    this.speakerAssigner = new SpeakerVoiceAssigner(this.config.multiSpeakerVoices !== false);
    this.targetLanguage = isSupportedLanguage(options.targetLanguage)
      ? options.targetLanguage
      : DEFAULT_TARGET_LANGUAGE;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs;
    this.wsFactory = options.wsFactory;
    this.customTtsClientFactory = options.ttsClientFactory;
  }

  isMultiSpeakerEnabled(): boolean {
    return this.config.multiSpeakerVoices !== false;
  }

  resetSpeakerVoices(): void {
    // Keep PCM ring stream clock aligned with the still-open Soniox STT socket (e.g. app switch),
    // while clearing speaker profiles, stale STT speaker carry-over, and old-app pending TTS text!
    this.speakerAssigner.resetSpeakersOnly();
    this.sttClient?.resetSpeakerState();
    this.ttsClient?.clearPendingBuffer?.();
    this.latestFinalSourceWallMs = null;
    this.pendingSpeechOnsetMs = null;
    this.awaitingNewUtterance = true;
    this.rollingOriginalContext = '';
  }

  getSpeakerVoiceSnapshot(): SpeakerVoiceSlot[] {
    return this.speakerAssigner.getSnapshot();
  }

  getTargetLanguage(): SupportedLanguage {
    return this.targetLanguage;
  }

  getLastTelemetry(): HandshakeTelemetry | null {
    return this.lastTelemetry;
  }

  isWarmed(): boolean {
    return this.started && this.sttClient?.isReady() === true && this.ttsClient?.isReady() === true;
  }

  /**
   * Update settings smoothly:
   * - Speed changes apply live on the open TTS socket with 0ms interruption.
   * - Diarization or glossary changes hot-swap ONLY the STT socket (TTS stays uninterrupted!).
   * - Soniox API key changes perform a make-before-break hot-swap of both sockets without dropping audio.
   */
  async updateConfig(patch: Partial<SonioxEndpointConfig>): Promise<void> {
    const prevKey = (this.config.apiKey || '').trim();
    const prevMultiSpeaker = this.isMultiSpeakerEnabled();
    const prevTermsKey = JSON.stringify(normalizeTranslationTerms(this.config.translationTerms));
    const prevTtsProvider = normalizeTtsProvider(this.config.ttsProvider);
    const prevInworldKey = (this.config.inworldApiKey || '').trim();
    const prevInworldModel = normalizeInworldModel(this.config.inworldModel);
    const prevInworldVoice = (this.config.inworldVoiceId || '').trim();

    this.config = {
      ...this.config,
      ...patch,
      ...(patch.ttsProvider !== undefined
        ? { ttsProvider: normalizeTtsProvider(patch.ttsProvider) }
        : {}),
      ...(patch.inworldModel !== undefined
        ? { inworldModel: normalizeInworldModel(patch.inworldModel) }
        : {}),
      ...(patch.inworldVoiceId !== undefined
        ? { inworldVoiceId: patch.inworldVoiceId?.trim() || undefined }
        : {}),
      ...(patch.translationTerms !== undefined
        ? { translationTerms: normalizeTranslationTerms(patch.translationTerms) }
        : {}),
    };

    const nextKey = (this.config.apiKey || '').trim();
    const nextMultiSpeaker = this.isMultiSpeakerEnabled();
    const nextTermsKey = JSON.stringify(normalizeTranslationTerms(this.config.translationTerms));
    const nextTtsProvider = normalizeTtsProvider(this.config.ttsProvider);
    const nextInworldKey = (this.config.inworldApiKey || '').trim();
    const nextInworldModel = normalizeInworldModel(this.config.inworldModel);
    const nextInworldVoice = (this.config.inworldVoiceId || '').trim();

    const sonioxKeyChanged = Boolean(nextKey) && nextKey !== prevKey;
    const multiSpeakerChanged = nextMultiSpeaker !== prevMultiSpeaker;
    const translationTermsChanged = nextTermsKey !== prevTermsKey;
    const ttsProviderChanged = nextTtsProvider !== prevTtsProvider;
    const inworldChanged =
      nextTtsProvider === 'inworld' &&
      (nextInworldKey !== prevInworldKey ||
        nextInworldModel !== prevInworldModel ||
        nextInworldVoice !== prevInworldVoice);
    const sonioxTtsKeyChanged = nextTtsProvider === 'soniox' && sonioxKeyChanged;

    if (multiSpeakerChanged) {
      this.speakerAssigner.setEnabled(nextMultiSpeaker);
      if (!nextMultiSpeaker) {
        this.speakerAssigner.reset();
      }
    }

    if (patch.ttsSpeed !== undefined) {
      this.runtimeSpeedOverride = null;
      this.ttsClient?.setSpeed?.(patch.ttsSpeed);
      this.pendingTtsClient?.setSpeed?.(patch.ttsSpeed);
    }

    if (this.started) {
      const sttChanged = sonioxKeyChanged || multiSpeakerChanged || translationTermsChanged;
      const ttsChanged = ttsProviderChanged || inworldChanged || sonioxTtsKeyChanged;
      if (!sttChanged && !ttsChanged) return;

      if (this.pendingConnect) {
        if (this.startupSettingsSwap) {
          this.startupSettingsSwap.sttChanged ||= sttChanged;
          this.startupSettingsSwap.ttsChanged ||= ttsChanged;
          this.startupSettingsSwap.sonioxKeyChanged ||= sonioxKeyChanged;
          return this.startupSettingsSwap.done;
        }
        const epoch = this.lifecycleEpoch;
        const swap = {
          sttChanged,
          ttsChanged,
          sonioxKeyChanged,
          done: this.pendingConnect.then(async () => {
            if (this.startupSettingsSwap === swap) this.startupSettingsSwap = null;
            if (epoch !== this.lifecycleEpoch || !this.started) return;
            await this.applyConnectionSettings(
              swap.sonioxKeyChanged,
              swap.sttChanged,
              swap.ttsChanged
            );
          }, () => {
            if (this.startupSettingsSwap === swap) this.startupSettingsSwap = null;
            // The settings are saved; the next Start will use them after a failed startup.
          }),
        };
        this.startupSettingsSwap = swap;
        return swap.done;
      }
      await this.applyConnectionSettings(sonioxKeyChanged, sttChanged, ttsChanged);
    }
  }

  private async applyConnectionSettings(
    _sonioxKeyChanged: boolean,
    sttChanged: boolean,
    ttsChanged: boolean,
  ): Promise<void> {
    if (sttChanged && ttsChanged) {
      await this.hotSwapBothClients();
      return;
    }
    if (sttChanged) {
      await this.hotSwapSttClient();
      return;
    }
    if (ttsChanged) {
      await this.hotSwapTtsClient();
    }
  }

  setTtsEnabled(enabled: boolean): void {
    this.ttsEnabled = enabled;
    if (!enabled) {
      this.latestFinalSourceWallMs = null;
      this.pendingSpeechOnsetMs = null;
      this.ttsClient?.stopSpeaking();
    }
  }

  setCinemaRawPassthrough(enabled: boolean): void {
    this.cinemaRawPassthrough = enabled;
  }

  /**
   * Temporarily override TTS synthesis speed without mutating persisted settings
   * (used to smoothly drain >1.1s live playout backlogs with 0ms interruption).
   */
  setRuntimeSpeedOverride(speed: number | null): void {
    const clampForActive = (v: number): number => {
      const caps = this.ttsClient?.capabilities;
      if (caps) {
        if (!caps.supportsSpeed) return 1.0;
        return Number(Math.max(caps.minSpeed, Math.min(caps.maxSpeed, v)).toFixed(2));
      }
      return normalizeTtsProvider(this.config.ttsProvider) === 'inworld'
        ? clampInworldTtsSpeed(v)
        : clampTtsSpeed(v);
    };
    this.runtimeSpeedOverride =
      typeof speed === 'number' && Number.isFinite(speed) ? clampForActive(speed) : null;
    const effective =
      this.runtimeSpeedOverride ?? this.config.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED;
    this.ttsClient?.setSpeed?.(effective);
    this.pendingTtsClient?.setSpeed?.(effective);
  }

  async prewarm(): Promise<HandshakeTelemetry> {
    if (this.isWarmed() && this.lastTelemetry) {
      return this.lastTelemetry;
    }
    if (this.pendingConnect) {
      return this.pendingConnect;
    }

    const epoch = ++this.lifecycleEpoch;
    this.started = true;
    this.emitStatus('prewarming', 'Pre-warming Soniox STT + TTS WebSockets...');
    const p = this.connectBoth(epoch)
      .then((telemetry) => {
        if (this.started && epoch === this.lifecycleEpoch) {
          this.emitStatus('connected');
        }
        return telemetry;
      })
      .catch((err) => {
        if (epoch === this.lifecycleEpoch) {
          this.stop();
        }
        throw err;
      })
      .finally(() => {
        if (this.pendingConnect === p) {
          this.pendingConnect = null;
        }
      });
    this.pendingConnect = p;
    return p;
  }

  async start(): Promise<HandshakeTelemetry> {
    if (this.isWarmed() && this.lastTelemetry) {
      this.emitStatus('connected');
      return this.lastTelemetry;
    }
    if (this.pendingConnect) {
      return this.pendingConnect;
    }

    const epoch = ++this.lifecycleEpoch;
    this.started = true;
    this.emitStatus('connecting', 'Connecting to Soniox STT + TTS...');
    const p = this.connectBoth(epoch)
      .then((telemetry) => {
        if (this.started && epoch === this.lifecycleEpoch) {
          this.emitStatus('connected');
        }
        return telemetry;
      })
      .catch((err) => {
        if (epoch === this.lifecycleEpoch) {
          this.stop();
        }
        throw err;
      })
      .finally(() => {
        if (this.pendingConnect === p) {
          this.pendingConnect = null;
        }
      });
    this.pendingConnect = p;
    return p;
  }

  /**
   * Switch target language smoothly during a live recording using make-before-break:
   * keeps streaming audio on the active STT socket until the new socket is open & configured,
   * then swaps atomically while keeping the persistent TTS WebSocket open.
   */
  async setTargetLanguage(nextLanguage: SupportedLanguage): Promise<void> {
    const normalized = isSupportedLanguage(nextLanguage) ? nextLanguage : DEFAULT_TARGET_LANGUAGE;
    if (this.targetLanguage === normalized) return;
    const prevLanguage = this.targetLanguage;
    const seq = ++this.langSwitchSeq;
    this.targetLanguage = normalized;

    if (!this.started) {
      this.emitStatus('disconnected');
      return;
    }

    try {
      await this.hotSwapSttClient();
    } catch (err) {
      if (seq === this.langSwitchSeq) {
        this.targetLanguage = prevLanguage;
      }
      throw err;
    }
  }

  markSpeechOnset(timestampMs = Date.now()): void {
    const ttsQuietMs = timestampMs - this.lastAudioOutAtMs;
    if (this.lastAudioOutAtMs > 0 && ttsQuietMs < 600) {
      return;
    }
    if (!this.awaitingNewUtterance && ttsQuietMs >= 600) {
      this.awaitingNewUtterance = true;
    }
    if (this.awaitingNewUtterance && this.pendingSpeechOnsetMs === null) {
      this.pendingSpeechOnsetMs = timestampMs;
    }
  }

  sendAudioFrame(pcm16kFrame: Buffer): void {
    if (this.sttClient?.isReady()) {
      this.speakerAssigner.pushAudioFrame(pcm16kFrame);
      this.sttClient.sendAudioFrame(pcm16kFrame);
    }
  }

  stop(): void {
    this.lifecycleEpoch++;
    this.sttSeq++;
    this.ttsSeq++;
    this.started = false;
    this.pendingConnect = null;
    this.startupSettingsSwap = null;
    this.pendingSpeechOnsetMs = null;
    this.latestFinalSourceWallMs = null;
    this.awaitingNewUtterance = true;
    this.lastAudioOutAtMs = 0;
    this.sentAudioStreamMs = 0;
    this.lastAudioFrameWallMs = 0;
    this.audioClockSamples = [];
    this.runtimeSpeedOverride = null;
    this.rollingOriginalContext = '';
    this.speakerAssigner.reset();
    this.clearSttReconnectTimer();
    this.sttReconnectAttempts = 0;

    if (this.sttClient) {
      this.sttClient.removeAllListeners();
      this.sttClient.close();
      this.sttClient = null;
    }
    this.teardownTtsClient();
    this.ttsReconnectAttempts = 0;
    this.emitStatus('disconnected');
  }

  private resetSttClockState(): void {
    this.pendingSpeechOnsetMs = null;
    this.latestFinalSourceWallMs = null;
    this.awaitingNewUtterance = true;
    this.sentAudioStreamMs = 0;
    this.lastAudioFrameWallMs = 0;
    this.audioClockSamples = [];
    this.speakerAssigner.reset();
  }

  private async hotSwapSttClient(): Promise<void> {
    const epoch = this.lifecycleEpoch;
    const seq = ++this.sttSeq;
    this.clearSttReconnectTimer();

    const nextStt = new SonioxSttClient({
      apiKey: this.config.apiKey,
      targetLanguage: this.targetLanguage,
      enableSpeakerDiarization: this.isMultiSpeakerEnabled(),
      contextText: this.rollingOriginalContext || undefined,
      translationTerms: this.config.translationTerms,
      model: this.config.sttModel,
      wsUrl: this.config.sttWsUrl,
      keepaliveIntervalMs: this.keepaliveIntervalMs,
      wsFactory: this.wsFactory,
    });

    try {
      await nextStt.connect();
    } catch (err) {
      nextStt.removeAllListeners();
      nextStt.close();
      throw err;
    }

    if (!this.started || epoch !== this.lifecycleEpoch || seq !== this.sttSeq) {
      nextStt.removeAllListeners();
      nextStt.close();
      return;
    }

    const prevStt = this.sttClient;
    this.resetSttClockState();
    this.attachSttEvents(nextStt);
    this.sttClient = nextStt;
    this.sttReconnectAttempts = 0;

    // Discard only pending un-dispatched text fragments from the old language;
    // keep the persistent TTS WebSocket open so already-synthesizing words finish cleanly.
    this.ttsClient?.clearPendingBuffer?.();

    if (prevStt) {
      prevStt.removeAllListeners();
      prevStt.close();
    }

    if (!this.ttsClient?.isReady() && !this.pendingTtsClient && !this.ttsReconnectTimer) {
      await this.openTtsClient(epoch);
    }
    if (this.started && epoch === this.lifecycleEpoch) {
      this.emitStatus(this.ttsClient?.isReady() ? 'connected' : 'reconnecting');
    }
  }

  private createTtsClient(): TtsClientLike {
    const effectiveSpeed =
      this.runtimeSpeedOverride ?? this.config.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED;
    const provider = normalizeTtsProvider(this.config.ttsProvider);

    if (this.customTtsClientFactory) {
      return this.customTtsClientFactory({
        apiKey: this.config.apiKey,
        initialLanguage: this.targetLanguage,
        speed: effectiveSpeed,
        model: this.config.ttsModel,
        wsUrl: this.config.ttsWsUrl,
        keepaliveIntervalMs: this.keepaliveIntervalMs,
        wsFactory: this.wsFactory,
      });
    }

    const voiceResolver =
      provider === 'inworld'
        ? (speakerId: string) => {
            const slot = this.speakerAssigner.resolveSlot(speakerId);
            if (!slot) return undefined;
            if (slot.index === 0 && this.config.inworldVoiceId) {
              return this.config.inworldVoiceId;
            }
            const pool = INWORLD_VOICE_POOLS[slot.gender];
            return pool[slot.index % pool.length];
          }
        : (speakerId: string, lang: SupportedLanguage) => {
            const slot = this.speakerAssigner.resolveSlot(speakerId);
            if (!slot) return undefined;
            const pool = SONIOX_VOICE_POOLS[lang]?.[slot.gender] ?? SONIOX_VOICE_POOLS.en[slot.gender];
            return pool[slot.index % pool.length];
          };

    return createTtsClient({
      provider,
      apiKey: this.config.apiKey,
      inworldApiKey: this.config.inworldApiKey,
      inworldModel: this.config.inworldModel,
      inworldWsUrl: this.config.inworldWsUrl,
      inworldVoiceId: this.config.inworldVoiceId,
      initialLanguage: this.targetLanguage,
      speed: effectiveSpeed,
      model: this.config.ttsModel,
      voiceResolver,
      wsUrl: this.config.ttsWsUrl,
      keepaliveIntervalMs: this.keepaliveIntervalMs,
      wsFactory: this.wsFactory,
    });
  }

  private async hotSwapTtsClient(): Promise<void> {
    const epoch = this.lifecycleEpoch;
    const seq = ++this.ttsSeq;
    this.clearTtsReconnectTimer();

    const { client: nextTts, handshakeMs } = await this.connectTts();
    if (!this.isCurrentTtsAttempt(epoch, seq)) {
      nextTts.removeAllListeners();
      nextTts.stopSpeaking();
      nextTts.close();
      return;
    }

    const prevTts = this.ttsClient;
    this.attachTtsEvents(nextTts);
    this.ttsClient = nextTts;
    this.ttsReconnectAttempts = 0;

    if (prevTts) {
      prevTts.removeAllListeners();
      prevTts.stopSpeaking();
      prevTts.close();
    }

    if (this.lastTelemetry) {
      this.lastTelemetry = {
        ...this.lastTelemetry,
        regionLabel: this.getRegionLabel(),
        ttsHandshakeMs: handshakeMs,
        handshakeMs: Math.max(this.lastTelemetry.sttHandshakeMs, handshakeMs),
      };
      this.emit('telemetry', this.lastTelemetry);
    }

    this.emitStatus(this.sttClient?.isReady() ? 'connected' : 'reconnecting');
  }

  private isCurrentTtsAttempt(epoch: number, seq: number): boolean {
    return this.started && epoch === this.lifecycleEpoch && seq === this.ttsSeq;
  }

  private cancelPendingTtsConnect(): void {
    const client = this.pendingTtsClient;
    this.pendingTtsClient = null;
    client?.close();
  }

  private async connectTts(): Promise<{ client: TtsClientLike; handshakeMs: number }> {
    this.cancelPendingTtsConnect();
    const client = this.createTtsClient();
    this.pendingTtsClient = client;
    try {
      const { handshakeMs } = await client.connect();
      return { client, handshakeMs };
    } catch (err) {
      if (this.pendingTtsClient === client) client.close();
      throw err;
    } finally {
      if (this.pendingTtsClient === client) this.pendingTtsClient = null;
    }
  }

  private async hotSwapBothClients(): Promise<void> {
    const epoch = this.lifecycleEpoch;
    const sttSeq = ++this.sttSeq;
    const ttsSeq = ++this.ttsSeq;
    this.clearSttReconnectTimer();
    this.clearTtsReconnectTimer();
    this.cancelPendingTtsConnect();

    const nextStt = new SonioxSttClient({
      apiKey: this.config.apiKey,
      targetLanguage: this.targetLanguage,
      enableSpeakerDiarization: this.isMultiSpeakerEnabled(),
      translationTerms: this.config.translationTerms,
      model: this.config.sttModel,
      wsUrl: this.config.sttWsUrl,
      keepaliveIntervalMs: this.keepaliveIntervalMs,
      wsFactory: this.wsFactory,
    });

    const [sttSettled, ttsSettled] = await Promise.allSettled([
      nextStt.connect(),
      this.connectTts(),
    ]);

    if (sttSettled.status === 'rejected' || ttsSettled.status === 'rejected') {
      nextStt.removeAllListeners();
      nextStt.close();
      if (ttsSettled.status === 'fulfilled') {
        ttsSettled.value.client.removeAllListeners();
        ttsSettled.value.client.close();
      }
      if (this.isCurrentTtsAttempt(epoch, ttsSeq) && !this.ttsClient?.isReady()) {
        this.scheduleTtsReconnect();
      }
      throw sttSettled.status === 'rejected' ? sttSettled.reason : (ttsSettled as PromiseRejectedResult).reason;
    }

    const nextTts = ttsSettled.value.client;
    if (
      !this.started ||
      epoch !== this.lifecycleEpoch ||
      sttSeq !== this.sttSeq ||
      ttsSeq !== this.ttsSeq
    ) {
      nextStt.removeAllListeners();
      nextStt.close();
      nextTts.removeAllListeners();
      nextTts.close();
      return;
    }

    const prevStt = this.sttClient;
    const prevTts = this.ttsClient;

    this.resetSttClockState();
    this.rollingOriginalContext = '';
    this.attachSttEvents(nextStt);
    this.attachTtsEvents(nextTts);
    this.sttClient = nextStt;
    this.ttsClient = nextTts;
    this.sttReconnectAttempts = 0;
    this.ttsReconnectAttempts = 0;

    if (prevStt) {
      prevStt.removeAllListeners();
      prevStt.close();
    }
    if (prevTts) {
      prevTts.removeAllListeners();
      prevTts.close();
    }
    if (this.lastTelemetry) {
      this.lastTelemetry = {
        ...this.lastTelemetry,
        regionLabel: this.getRegionLabel(),
      };
      this.emit('telemetry', this.lastTelemetry);
    }
    this.emitStatus('connected');
  }

  private getRegionLabel(): string {
    if (normalizeTtsProvider(this.config.ttsProvider) === 'inworld') {
      return `soniox:stt-v6+${normalizeInworldModel(this.config.inworldModel)}`;
    }
    return 'soniox:stt-v6+tts-v2';
  }

  private teardownTtsClient(): void {
    this.clearTtsReconnectTimer();
    this.cancelPendingTtsConnect();
    if (this.ttsClient) {
      this.ttsClient.removeAllListeners();
      this.ttsClient.stopSpeaking();
      this.ttsClient.close();
      this.ttsClient = null;
    }
  }

  private async connectBoth(epoch: number): Promise<HandshakeTelemetry> {
    const startMs = performance.now();
    const [sttSettled, ttsSettled] = await Promise.allSettled([
      this.openSttClient(epoch),
      this.openTtsClient(epoch),
    ]);
    if (sttSettled.status === 'rejected' || ttsSettled.status === 'rejected') {
      // Clean up whichever side succeeded so half-open sockets never leak!
      if (epoch === this.lifecycleEpoch) {
        if (this.sttClient) {
          this.sttClient.removeAllListeners();
          this.sttClient.close();
          this.sttClient = null;
        }
        this.teardownTtsClient();
      }
      throw sttSettled.status === 'rejected' ? sttSettled.reason : (ttsSettled as PromiseRejectedResult).reason;
    }

    const sttRes = sttSettled.value;
    const ttsRes = ttsSettled.value;
    const totalReadyMs = Math.round(performance.now() - startMs);

    const telemetry: HandshakeTelemetry = {
      provider: 'soniox',
      regionLabel: this.getRegionLabel(),
      sttHandshakeMs: sttRes.handshakeMs,
      ttsHandshakeMs: ttsRes.handshakeMs,
      handshakeMs: Math.max(sttRes.handshakeMs, ttsRes.handshakeMs),
      totalReadyMs,
      tcpNoDelayApplied: sttRes.tcpNoDelayApplied,
      perMessageDeflate: false,
    };
    if (this.started && epoch === this.lifecycleEpoch) {
      this.lastTelemetry = telemetry;
      this.emit('telemetry', telemetry);
    }
    return telemetry;
  }

  private async openSttClient(
    epoch: number
  ): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    const seq = ++this.sttSeq;
    this.clearSttReconnectTimer();
    if (this.sttClient) {
      this.sttClient.removeAllListeners();
      this.sttClient.close();
      this.sttClient = null;
    }

    const client = new SonioxSttClient({
      apiKey: this.config.apiKey,
      targetLanguage: this.targetLanguage,
      enableSpeakerDiarization: this.isMultiSpeakerEnabled(),
      contextText: this.rollingOriginalContext || undefined,
      translationTerms: this.config.translationTerms,
      model: this.config.sttModel,
      wsUrl: this.config.sttWsUrl,
      keepaliveIntervalMs: this.keepaliveIntervalMs,
      wsFactory: this.wsFactory,
    });

    let res: { handshakeMs: number; tcpNoDelayApplied: boolean };
    try {
      res = await client.connect();
    } catch (err) {
      client.removeAllListeners();
      client.close();
      throw err;
    }

    if (!this.started || epoch !== this.lifecycleEpoch || seq !== this.sttSeq) {
      client.removeAllListeners();
      client.close();
      return res;
    }

    this.resetSttClockState();
    this.attachSttEvents(client);
    this.sttClient = client;
    this.sttReconnectAttempts = 0;
    return res;
  }

  private async openTtsClient(epoch: number, seq = ++this.ttsSeq): Promise<{ handshakeMs: number }> {
    this.teardownTtsClient();
    const { client, handshakeMs } = await this.connectTts();

    if (!this.isCurrentTtsAttempt(epoch, seq)) {
      client.removeAllListeners();
      client.stopSpeaking();
      client.close();
      return { handshakeMs };
    }
    this.attachTtsEvents(client);
    this.ttsClient = client;
    this.ttsReconnectAttempts = 0;
    return { handshakeMs };
  }

  private attachSttEvents(client: SonioxSttClient): void {
    client.on('inputAudio', (evt: { bytes: number }) => {
      const now = Date.now();
      const frameMs = evt.bytes / 32;
      const startStreamMs = this.sentAudioStreamMs;
      this.sentAudioStreamMs += frameMs;
      const wallJumpMs =
        this.lastAudioFrameWallMs > 0 ? Math.abs(now - this.lastAudioFrameWallMs - frameMs) : 0;
      this.lastAudioFrameWallMs = now;
      const lastAnchor = this.audioClockSamples[this.audioClockSamples.length - 1];
      // Record clock anchor on BOTH >=100ms stream advance AND any wall-clock discontinuity >60ms
      // (e.g. VAD silence suppression, video pause, or app switch handoff) so post-pause words
      // never map against pre-pause timestamps!
      if (!lastAnchor || startStreamMs - lastAnchor.streamMs >= 100 || wallJumpMs > 60) {
        this.audioClockSamples.push({ streamMs: startStreamMs, wallMs: now - frameMs });
        if (this.audioClockSamples.length > 300) {
          this.audioClockSamples.shift();
        }
      }
      this.emit('inputAudio', evt);
    });

    client.on('speakerSegment', (seg: SpeakerSegmentEvent) => {
      this.speakerAssigner.observeSpeakerSegment(seg.speaker, seg.startMs, seg.endMs);
    });

    client.on('sameLangWindow', (win: SameLangWindowEvent) => {
      const now = Date.now();
      const startWall =
        typeof win.startMs === 'number'
          ? this.lookupWallMsForAudioStreamMs(win.startMs)
          : null;
      const endWall =
        typeof win.endMs === 'number'
          ? this.lookupWallMsForAudioStreamMs(win.endMs)
          : null;
      const startWallMs = startWall ?? now - 1100;
      const endWallMs = Math.max(startWallMs + 200, endWall ?? now);
      this.emit('sameLangWindow', {
        startWallMs: startWallMs - 180,
        endWallMs: endWallMs + (win.isFinal ? 380 : 550),
      });
    });

    client.on('inputTranscript', (evt: TranscriptEvent) => {
      const now = Date.now();
      if (evt.finalText.length > 0) {
        this.rollingOriginalContext = appendRollingContext(
          this.rollingOriginalContext,
          evt.finalText,
          SONIOX_CONFIG.CONTEXT_MAX_CHARS
        );
      }
      const exactWordWallMs =
        typeof evt.firstTokenStartMs === 'number'
          ? this.lookupWallMsForAudioStreamMs(evt.firstTokenStartMs)
          : null;

      // Keep the EARLIEST unconsumed finalized source-word timestamp for the current clause so
      // mid-sentence words never overwrite the true sentence start time.
      if (evt.finalText.length > 0 && exactWordWallMs !== null) {
        if (
          this.latestFinalSourceWallMs === null ||
          now - this.latestFinalSourceWallMs > 4500
        ) {
          this.latestFinalSourceWallMs = exactWordWallMs;
        }
        // Only trust FINALIZED exact speech start to replace coarse VAD onset (never interim tail words!)
        if (this.awaitingNewUtterance) {
          this.pendingSpeechOnsetMs = exactWordWallMs;
        }
      }
      this.emit('inputTranscript', {
        ...evt,
        sourceCapturedAtMs: exactWordWallMs ?? undefined,
      });
    });

    client.on('outputTranscript', (evt: TranscriptEvent) => {
      const sourceCapturedAtMs =
        evt.isSameTargetLang && typeof evt.firstTokenStartMs === 'number'
          ? (this.lookupWallMsForAudioStreamMs(evt.firstTokenStartMs) ?? undefined)
          : undefined;
      this.emit('outputTranscript', sourceCapturedAtMs !== undefined ? { ...evt, sourceCapturedAtMs } : evt);
    });

    // Forward finalized translated tokens immediately to TTS with exact spoken-onset wall time
    client.on('translatedFinalChunk', (evt: TranslatedFinalChunkEvent) => {
      if (!this.ttsEnabled) return;
      // In Cinema Mode, same-target-language speech (e.g. English intro when target=EN) is passed
      // through directly from the delayed original audio ring at exact 0ms lip-sync!
      if (evt.isSameTargetLang && this.cinemaRawPassthrough) {
        return;
      }
      const now = Date.now();
      let chunkOnsetWallMs: number | undefined;
      if (this.latestFinalSourceWallMs !== null) {
        const age = now - this.latestFinalSourceWallMs;
        if (age >= 80 && age <= 4500) {
          chunkOnsetWallMs = this.latestFinalSourceWallMs;
        } else if (age > 4500) {
          this.latestFinalSourceWallMs = null;
        }
      }
      if (chunkOnsetWallMs === undefined && typeof evt.sourceStartMs === 'number') {
        const mapped = this.lookupWallMsForAudioStreamMs(evt.sourceStartMs);
        if (mapped !== null && now - mapped >= 80 && now - mapped <= 4500) {
          chunkOnsetWallMs = mapped;
        }
      }
      if (chunkOnsetWallMs === undefined && this.pendingSpeechOnsetMs !== null) {
        const age = now - this.pendingSpeechOnsetMs;
        if (age >= 80 && age <= 4500) {
          chunkOnsetWallMs = this.pendingSpeechOnsetMs;
        }
      }
      if (chunkOnsetWallMs !== undefined) {
        this.pendingSpeechOnsetMs = null;
        this.latestFinalSourceWallMs = null;
        this.awaitingNewUtterance = false;
      }
      if (this.ttsClient?.isReady()) {
        this.ttsClient.sendTextChunk(evt.text, evt.targetLanguage, chunkOnsetWallMs, evt.speaker);
      }
    });

    client.on('endpoint', () => {
      this.awaitingNewUtterance = true;
      this.pendingSpeechOnsetMs = null;
      this.latestFinalSourceWallMs = null;
      this.ttsClient?.flushPendingBuffer();
    });

    client.on('idleTimeout', () => {
      if (this.sttClient !== client) return;
      // Silent background reconnect (e.g. after system sleep/wake); no error toast
      this.sttReconnectAttempts = 0;
    });

    client.on('error', (err: Error) => {
      if (this.sttClient === client) {
        this.emit('error', err);
      }
    });

    client.on('close', (info: { manual: boolean }) => {
      if (this.sttClient !== client) return;
      this.sttClient = null;
      if (this.started && !info.manual) {
        this.scheduleSttReconnect();
      }
    });
  }

  private attachTtsEvents(client: TtsClientLike): void {
    client.on('audio', (evt: TranslatedAudioEvent) => {
      const now = Date.now();
      let latencyMs: number | undefined;
      if (evt.isFirstChunk === false) {
        latencyMs = undefined;
      } else if (typeof evt.latencyMs === 'number') {
        latencyMs = evt.latencyMs;
        this.lastAudioOutAtMs = now;
      } else {
        // Never steal `pendingSpeechOnsetMs` (which may already belong to the NEXT utterance!)
        // for a split continuation clause that intentionally carries no onset timestamp.
        this.lastAudioOutAtMs = now;
      }
      this.emit('audio', { ...evt, latencyMs });
    });

    client.on('usage', (evt: TtsUsageEvent) => {
      if (this.ttsClient === client) {
        this.emit('ttsUsage', evt);
      }
    });

    client.on('idleTimeout', () => {
      if (this.ttsClient === client) {
        this.ttsReconnectAttempts = 0;
      }
    });

    client.on('error', (err: Error) => {
      if (this.ttsClient === client) {
        this.emit('error', err);
      }
    });

    client.on('close', (info: { manual: boolean }) => {
      if (this.ttsClient === client) {
        this.ttsClient = null;
        if (this.started && !info.manual) {
          this.scheduleTtsReconnect();
        }
      }
    });
  }

  private lookupWallMsForAudioStreamMs(targetStreamMs: number): number | null {
    const samples = this.audioClockSamples;
    if (samples.length === 0) return null;
    let best = samples[0];
    for (let i = samples.length - 1; i >= 0; i--) {
      if (samples[i].streamMs <= targetStreamMs) {
        best = samples[i];
        break;
      }
    }
    return best.wallMs + (targetStreamMs - best.streamMs);
  }

  private scheduleSttReconnect(): void {
    if (!this.started) return;
    const epoch = this.lifecycleEpoch;
    this.clearSttReconnectTimer();
    this.sttReconnectAttempts += 1;
    const delay = Math.min(
      SONIOX_CONFIG.RECONNECT_BASE_MS * Math.pow(2, this.sttReconnectAttempts - 1),
      SONIOX_CONFIG.RECONNECT_MAX_MS
    );
    this.emitStatus('reconnecting', `Reconnecting Soniox STT in ${Math.round(delay / 1000)}s...`);

    this.sttReconnectTimer = setTimeout(() => {
      if (!this.started || epoch !== this.lifecycleEpoch) return;
      this.openSttClient(epoch)
        .then(() => {
          if (!this.started || epoch !== this.lifecycleEpoch) return;
          this.emitStatus(this.ttsClient?.isReady() ? 'connected' : 'reconnecting');
        })
        .catch((err) => {
          if (!this.started || epoch !== this.lifecycleEpoch) return;
          this.emit('error', err instanceof Error ? err : new Error(String(err)));
          this.scheduleSttReconnect();
        });
    }, delay);
  }

  private scheduleTtsReconnect(): void {
    if (!this.started) return;
    const epoch = this.lifecycleEpoch;
    const seq = this.ttsSeq;
    this.clearTtsReconnectTimer();
    this.ttsReconnectAttempts += 1;
    const delay = Math.min(
      SONIOX_CONFIG.RECONNECT_BASE_MS * Math.pow(2, this.ttsReconnectAttempts - 1),
      SONIOX_CONFIG.RECONNECT_MAX_MS
    );
    this.ttsReconnectTimer = setTimeout(() => {
      if (this.isCurrentTtsAttempt(epoch, seq)) this.reconnectTts(epoch);
    }, delay);
    const providerLabel =
      normalizeTtsProvider(this.config.ttsProvider) === 'inworld' ? 'Inworld' : 'Soniox';
    this.emitStatus(
      'reconnecting',
      `Reconnecting ${providerLabel} TTS in ${Math.round(delay / 1000)}s...`
    );
  }

  private reconnectTts(epoch: number): void {
    const seq = ++this.ttsSeq;
    this.openTtsClient(epoch, seq)
      .then(() => {
        if (!this.isCurrentTtsAttempt(epoch, seq)) return;
        this.emitStatus(this.sttClient?.isReady() ? 'connected' : 'reconnecting');
      }, (err) => {
        if (!this.isCurrentTtsAttempt(epoch, seq)) return;
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
        if (this.isCurrentTtsAttempt(epoch, seq)) this.scheduleTtsReconnect();
      });
  }

  private clearSttReconnectTimer(): void {
    if (this.sttReconnectTimer) {
      clearTimeout(this.sttReconnectTimer);
      this.sttReconnectTimer = null;
    }
  }

  private clearTtsReconnectTimer(): void {
    if (this.ttsReconnectTimer) {
      clearTimeout(this.ttsReconnectTimer);
      this.ttsReconnectTimer = null;
    }
  }

  private emitStatus(state: ConnectionState, message?: string): void {
    const evt: PoolStatusEvent = {
      targetLanguage: this.targetLanguage,
      state,
      sttConnected: this.sttClient?.isReady() === true,
      ttsConnected: this.ttsClient?.isReady() === true,
      regionLabel: this.lastTelemetry?.regionLabel ?? this.getRegionLabel(),
      handshakeMs: this.lastTelemetry?.handshakeMs,
      message,
    };
    this.emit('status', evt);
  }
}
