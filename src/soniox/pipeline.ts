import { EventEmitter } from 'node:events';
import { SpeakerVoiceAssigner, SpeakerVoiceSlot } from '../audio/speakerPitch';
import {
  CARTESIA_CONFIG,
  CARTESIA_VOICE_POOLS,
  clampTtsSpeed,
  DEFAULT_TARGET_LANGUAGE,
  ELEVENLABS_CONFIG,
  ELEVENLABS_VOICE_POOLS,
  isSupportedLanguage,
  isValidCartesiaApiKey,
  isValidElevenLabsApiKey,
  normalizeTranslationTerms,
  SONIOX_CONFIG,
  SONIOX_VOICE_POOLS,
  SupportedLanguage,
  TtsProvider,
} from '../config/constants';
import { CartesiaTtsClient } from '../tts/cartesiaTtsClient';
import { ElevenLabsTtsClient } from '../tts/elevenLabsTtsClient';
import { appendRollingContext, SonioxSttClient, WebSocketFactory } from './sttClient';
import { SonioxTtsClient, SonioxTtsClientOptions } from './ttsClient';
import {
  ConnectionState,
  HandshakeTelemetry,
  PoolStatusEvent,
  SameLangWindowEvent,
  SonioxEndpointConfig,
  SonioxLanguageCode,
  SpeakerSegmentEvent,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslatedFinalChunkEvent,
  TranslationPipelineLike,
} from './types';

export interface TtsClientLike extends EventEmitter {
  isReady(): boolean;
  connect(): Promise<{ handshakeMs: number; tcpNoDelayApplied?: boolean }>;
  sendTextChunk(
    text: string,
    language?: SonioxLanguageCode,
    onsetWallMs?: number,
    speaker?: string
  ): boolean;
  flushPendingBuffer(): void;
  clearPendingBuffer?(): void;
  setSpeed?(speed: number): void;
  stopSpeaking(): void;
  close(): void;
}

export type TtsClientFactory = (options: SonioxTtsClientOptions) => TtsClientLike;

export interface SonioxPipelineOptions extends SonioxEndpointConfig {
  targetLanguage: SupportedLanguage;
  ttsEnabled?: boolean;
  keepaliveIntervalMs?: number;
  wsFactory?: WebSocketFactory;
  ttsClientFactory?: TtsClientFactory;
}

/**
 * Orchestrates Soniox Real-Time STT Translation (`stt-rt-v6`) paired with either
 * Soniox Real-Time TTS (`tts-rt-v2`) or Cartesia Sonic 3 (`sonic-3`).
 *
 * Supports make-before-break hot-swapping when changing languages, TTS provider, or credentials
 * during a live recording so zero audio frames are dropped and playback continues seamlessly.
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
  private readonly exhaustedTtsClients = new WeakMap<TtsClientLike, 'cartesia' | 'elevenlabs'>();
  private ttsSettingsSwapSeq: number | null = null;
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
      translationMode: options.translationMode ?? 'modular',
      apiKey: options.apiKey,
      ttsProvider: options.ttsProvider ?? 'soniox',
      cartesiaApiKey: options.cartesiaApiKey ?? '',
      cartesiaVoiceId: options.cartesiaVoiceId || CARTESIA_CONFIG.DEFAULT_VOICE_ID,
      elevenLabsApiKey: options.elevenLabsApiKey ?? '',
      elevenLabsBaseUrl: options.elevenLabsBaseUrl || ELEVENLABS_CONFIG.DEFAULT_BASE_URL,
      elevenLabsModel: options.elevenLabsModel || ELEVENLABS_CONFIG.DEFAULT_MODEL,
      elevenLabsVoiceId: options.elevenLabsVoiceId || ELEVENLABS_CONFIG.DEFAULT_VOICE_ID,
      ttsSpeed: options.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
      multiSpeakerVoices: options.multiSpeakerVoices ?? true,
      translationTerms: normalizeTranslationTerms(options.translationTerms),
      sttModel: options.sttModel || SONIOX_CONFIG.STT_MODEL,
      ttsModel: options.ttsModel || SONIOX_CONFIG.TTS_MODEL,
      cartesiaModel: options.cartesiaModel || CARTESIA_CONFIG.TTS_MODEL,
      sttWsUrl: options.sttWsUrl,
      ttsWsUrl: options.ttsWsUrl,
      cartesiaWsUrl: options.cartesiaWsUrl,
    };
    this.speakerAssigner = new SpeakerVoiceAssigner(this.config.multiSpeakerVoices !== false);
    this.targetLanguage = isSupportedLanguage(options.targetLanguage)
      ? options.targetLanguage
      : DEFAULT_TARGET_LANGUAGE;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs;
    this.wsFactory = options.wsFactory;
    this.customTtsClientFactory = options.ttsClientFactory;
  }

  getActiveTtsProvider(): TtsProvider {
    if (this.config.ttsProvider === 'elevenlabs' && isValidElevenLabsApiKey(this.config.elevenLabsApiKey)) {
      return 'elevenlabs';
    }
    if (this.config.ttsProvider === 'cartesia' && isValidCartesiaApiKey(this.config.cartesiaApiKey)) {
      return 'cartesia';
    }
    return 'soniox';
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
   * - TTS provider / Cartesia key / voice changes hot-swap ONLY the TTS socket (STT stays uninterrupted!).
   * - Soniox API key changes perform a make-before-break hot-swap of both sockets without dropping audio.
   */
  async updateConfig(patch: Partial<SonioxEndpointConfig>): Promise<void> {
    const prevKey = (this.config.apiKey || '').trim();
    const prevProvider = this.getActiveTtsProvider();
    const prevCartesiaKey = (this.config.cartesiaApiKey || '').trim();
    const prevCartesiaVoice = (this.config.cartesiaVoiceId || '').trim();
    const prevElevenKey = (this.config.elevenLabsApiKey || '').trim();
    const prevElevenBase = (this.config.elevenLabsBaseUrl || '').trim();
    const prevElevenModel = (this.config.elevenLabsModel || '').trim();
    const prevElevenVoice = (this.config.elevenLabsVoiceId || '').trim();
    const prevMultiSpeaker = this.isMultiSpeakerEnabled();
    const prevTermsKey = JSON.stringify(normalizeTranslationTerms(this.config.translationTerms));

    this.config = {
      ...this.config,
      ...patch,
      ...(patch.translationTerms !== undefined
        ? { translationTerms: normalizeTranslationTerms(patch.translationTerms) }
        : {}),
    };

    const nextKey = (this.config.apiKey || '').trim();
    const nextProvider = this.getActiveTtsProvider();
    const nextCartesiaKey = (this.config.cartesiaApiKey || '').trim();
    const nextCartesiaVoice = (this.config.cartesiaVoiceId || '').trim();
    const nextElevenKey = (this.config.elevenLabsApiKey || '').trim();
    const nextElevenBase = (this.config.elevenLabsBaseUrl || '').trim();
    const nextElevenModel = (this.config.elevenLabsModel || '').trim();
    const nextElevenVoice = (this.config.elevenLabsVoiceId || '').trim();
    const nextMultiSpeaker = this.isMultiSpeakerEnabled();
    const nextTermsKey = JSON.stringify(normalizeTranslationTerms(this.config.translationTerms));

    const sonioxKeyChanged = Boolean(nextKey) && nextKey !== prevKey;
    const multiSpeakerChanged = nextMultiSpeaker !== prevMultiSpeaker;
    const translationTermsChanged = nextTermsKey !== prevTermsKey;
    const ttsChanged =
      nextProvider !== prevProvider ||
      (nextProvider === 'cartesia' &&
        (nextCartesiaKey !== prevCartesiaKey || nextCartesiaVoice !== prevCartesiaVoice)) ||
      (nextProvider === 'elevenlabs' &&
        (nextElevenKey !== prevElevenKey ||
          nextElevenBase !== prevElevenBase ||
          nextElevenModel !== prevElevenModel ||
          nextElevenVoice !== prevElevenVoice));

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
      const sttChanged = multiSpeakerChanged || translationTermsChanged;
      if (!sonioxKeyChanged && !sttChanged && !ttsChanged) return;

      if (this.pendingConnect) {
        // Startup owns both handshakes. Merge reconnect needs while it is still pending.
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
            if (epoch !== this.lifecycleEpoch || !this.started) return;
            this.startupSettingsSwap = null;
            await this.applyConnectionSettings(swap.sonioxKeyChanged, swap.sttChanged, swap.ttsChanged);
          }, () => {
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
    sonioxKeyChanged: boolean,
    sttChanged: boolean,
    ttsChanged: boolean,
  ): Promise<void> {
    if (sonioxKeyChanged) {
      await this.hotSwapBothClients();
      return;
    }
    // Claim TTS before awaiting STT so quota events are retained throughout the save.
    const epoch = this.lifecycleEpoch;
    const ttsSeq = ttsChanged ? this.beginTtsSettingsSwap() : null;
    if (sttChanged) {
      try {
        await this.hotSwapSttClient();
      } catch (err) {
        if (ttsSeq !== null) this.recoverFailedTtsSettingsSwap(epoch, ttsSeq);
        throw err;
      }
    }
    if (ttsSeq !== null && this.isCurrentTtsAttempt(epoch, ttsSeq)) {
      await this.hotSwapTtsClient(epoch, ttsSeq);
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
    this.runtimeSpeedOverride =
      typeof speed === 'number' && Number.isFinite(speed) ? clampTtsSpeed(speed) : null;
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

    if (
      !this.ttsClient?.isReady() &&
      this.ttsSettingsSwapSeq !== this.ttsSeq &&
      !this.pendingTtsClient &&
      !this.ttsReconnectTimer
    ) {
      await this.openTtsClient(epoch);
    }
    if (this.started && epoch === this.lifecycleEpoch) {
      this.emitStatus(this.ttsClient?.isReady() ? 'connected' : 'reconnecting');
    }
  }

  private createTtsClient(): TtsClientLike {
    const effectiveSpeed =
      this.runtimeSpeedOverride ?? this.config.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED;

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

    if (this.getActiveTtsProvider() === 'elevenlabs') {
      return new ElevenLabsTtsClient({
        apiKey: (this.config.elevenLabsApiKey || '').trim(),
        initialLanguage: this.targetLanguage,
        baseUrl: this.config.elevenLabsBaseUrl,
        model: this.config.elevenLabsModel,
        voiceId: this.config.elevenLabsVoiceId,
        speed: effectiveSpeed,
        voiceResolver: (speakerId) => {
          const slot = this.speakerAssigner.resolveSlot(speakerId);
          if (!slot) return undefined;
          const pool = ELEVENLABS_VOICE_POOLS[slot.gender];
          return pool[slot.index % pool.length];
        },
      });
    }

    if (this.getActiveTtsProvider() === 'cartesia') {
      return new CartesiaTtsClient({
        apiKey: (this.config.cartesiaApiKey || '').trim(),
        initialLanguage: this.targetLanguage,
        speed: effectiveSpeed,
        model: this.config.cartesiaModel,
        voiceId: this.config.cartesiaVoiceId,
        voiceResolver: (speakerId) => {
          const slot = this.speakerAssigner.resolveSlot(speakerId);
          if (!slot) return undefined;
          const pool = CARTESIA_VOICE_POOLS[slot.gender];
          return pool[slot.index % pool.length];
        },
        wsUrl: this.config.cartesiaWsUrl,
        keepaliveIntervalMs: this.keepaliveIntervalMs,
        wsFactory: this.wsFactory,
      });
    }

    return new SonioxTtsClient({
      apiKey: this.config.apiKey,
      initialLanguage: this.targetLanguage,
      speed: effectiveSpeed,
      model: this.config.ttsModel,
      voiceResolver: (speakerId, lang) => {
        const slot = this.speakerAssigner.resolveSlot(speakerId);
        if (!slot) return undefined;
        const pool = SONIOX_VOICE_POOLS[lang]?.[slot.gender] ?? SONIOX_VOICE_POOLS.en[slot.gender];
        return pool[slot.index % pool.length];
      },
      wsUrl: this.config.ttsWsUrl,
      keepaliveIntervalMs: this.keepaliveIntervalMs,
      wsFactory: this.wsFactory,
    });
  }

  private isCurrentTtsAttempt(epoch: number, seq: number): boolean {
    return this.started && epoch === this.lifecycleEpoch && seq === this.ttsSeq;
  }

  private cancelPendingTtsConnect(): void {
    const client = this.pendingTtsClient;
    this.pendingTtsClient = null;
    client?.close();
  }

  private async connectTts(): Promise<{ client: TtsClientLike; handshakeMs: number; provider: TtsProvider }> {
    this.cancelPendingTtsConnect();
    const provider = this.getActiveTtsProvider();
    const client = this.createTtsClient();
    this.pendingTtsClient = client;
    try {
      const { handshakeMs } = await client.connect();
      return { client, handshakeMs, provider };
    } catch (err) {
      if (this.pendingTtsClient === client) client.close();
      throw err;
    } finally {
      if (this.pendingTtsClient === client) this.pendingTtsClient = null;
    }
  }

  private async connectTtsWithFallback(epoch: number, seq: number): Promise<{
    client: TtsClientLike;
    handshakeMs: number;
    provider: TtsProvider;
  }> {
    while (true) {
      const provider = this.getActiveTtsProvider();
      const cartesiaKey = (this.config.cartesiaApiKey || '').trim();
      try {
        return await this.connectTts();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.isCurrentTtsAttempt(epoch, seq) || provider !== 'cartesia' || !/\b402\b/.test(msg)) {
          throw err;
        }
        if (
          this.getActiveTtsProvider() !== provider ||
          (this.config.cartesiaApiKey || '').trim() !== cartesiaKey
        ) {
          // Startup keeps ownership of the handshake. Consume only the queued TTS change
          // here; STT changes and any saves during the retry still apply after startup.
          const swap = this.startupSettingsSwap;
          if (!swap?.ttsChanged) throw err;
          swap.ttsChanged = false;
          continue;
        }
        if ((this.config.apiKey || '').trim()) {
          this.config = { ...this.config, ttsProvider: 'soniox' };
          this.emit(
            'fallback',
            'Cartesia credits exhausted (HTTP 402) — switched automatically to Soniox TTS (tts-rt-v2).'
          );
          if (this.isCurrentTtsAttempt(epoch, seq)) {
            return this.connectTts();
          }
        }
        throw err;
      }
    }
  }

  private beginTtsSettingsSwap(): number {
    const seq = ++this.ttsSeq;
    this.ttsSettingsSwapSeq = seq;
    this.clearTtsReconnectTimer();
    this.cancelPendingTtsConnect();
    return seq;
  }

  private async hotSwapTtsClient(epoch: number, seq: number): Promise<void> {
    const { client: nextTts, provider } = await this.connectTtsWithFallback(epoch, seq).catch((err) => {
      this.recoverFailedTtsSettingsSwap(epoch, seq);
      throw err;
    });

    if (this.ttsSettingsSwapSeq === seq) this.ttsSettingsSwapSeq = null;
    if (!this.isCurrentTtsAttempt(epoch, seq)) {
      nextTts.removeAllListeners();
      nextTts.close();
      return;
    }

    const prevTts = this.ttsClient;
    this.attachTtsEvents(nextTts, provider);
    this.ttsClient = nextTts;
    this.ttsReconnectAttempts = 0;

    if (prevTts) {
      prevTts.removeAllListeners();
      prevTts.close();
    }
    this.emitStatus('connected');
  }

  private async hotSwapBothClients(): Promise<void> {
    const epoch = this.lifecycleEpoch;
    const sttSeq = ++this.sttSeq;
    const ttsSeq = this.beginTtsSettingsSwap();
    this.clearSttReconnectTimer();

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
      this.connectTtsWithFallback(epoch, ttsSeq),
    ]);

    if (sttSettled.status === 'rejected' || ttsSettled.status === 'rejected') {
      nextStt.removeAllListeners();
      nextStt.close();
      if (ttsSettled.status === 'fulfilled') {
        ttsSettled.value.client.removeAllListeners();
        ttsSettled.value.client.close();
      }
      this.recoverFailedTtsSettingsSwap(epoch, ttsSeq);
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
      this.recoverFailedTtsSettingsSwap(epoch, ttsSeq);
      return;
    }
    this.ttsSettingsSwapSeq = null;

    const prevStt = this.sttClient;
    const prevTts = this.ttsClient;

    this.resetSttClockState();
    this.rollingOriginalContext = '';
    this.attachSttEvents(nextStt);
    this.attachTtsEvents(nextTts, ttsSettled.value.provider);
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
    this.emitStatus('connected');
  }

  private getRegionLabel(): string {
    const provider = this.getActiveTtsProvider();
    if (provider === 'elevenlabs') return `soniox:stt-v6+elevenlabs:${this.config.elevenLabsModel || ELEVENLABS_CONFIG.DEFAULT_MODEL}`;
    if (provider === 'cartesia') return 'soniox:stt-v6+cartesia:sonic-3.6';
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

  private recoverFailedTtsSettingsSwap(epoch: number, seq: number): void {
    if (this.ttsSettingsSwapSeq === seq) this.ttsSettingsSwapSeq = null;
    if (!this.isCurrentTtsAttempt(epoch, seq)) return;
    const exhaustedProvider = this.ttsClient && this.exhaustedTtsClients.get(this.ttsClient);
    if (exhaustedProvider) {
      if (exhaustedProvider === this.getActiveTtsProvider() && (this.config.apiKey || '').trim()) {
        this.fallBackFromExhaustedTts(exhaustedProvider);
        return;
      }
      // A newer provider choice wins, but the exhausted client cannot serve as its backup.
      this.teardownTtsClient();
    }
    if (!this.ttsClient?.isReady()) this.scheduleTtsReconnect();
  }

  private fallBackFromExhaustedTts(provider: 'cartesia' | 'elevenlabs'): void {
    const epoch = this.lifecycleEpoch;
    const seq = this.ttsSeq;
    const label = provider === 'elevenlabs' ? 'ElevenLabs' : 'Cartesia';
    this.config = { ...this.config, ttsProvider: 'soniox' };
    // A credit-exhausted client can still report ready, but cannot synthesize.
    this.teardownTtsClient();
    this.ttsReconnectAttempts = 0;
    this.emit(
      'fallback',
      `${label} credits exhausted — switched automatically to Soniox TTS (tts-rt-v2).`
    );
    if (this.isCurrentTtsAttempt(epoch, seq)) {
      this.reconnectTts(epoch);
      this.emitStatus('reconnecting', 'Connecting to Soniox TTS...');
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
    const { client, handshakeMs, provider } = await this.connectTtsWithFallback(epoch, seq);

    if (!this.isCurrentTtsAttempt(epoch, seq)) {
      client.removeAllListeners();
      client.stopSpeaking();
      client.close();
      return { handshakeMs };
    }
    this.attachTtsEvents(client, provider);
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

  private attachTtsEvents(client: TtsClientLike, provider: TtsProvider): void {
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

    client.on('creditsExhausted', () => {
      if (this.ttsClient !== client || !this.started) return;
      if (provider !== 'cartesia' && provider !== 'elevenlabs') return;
      if (this.ttsSettingsSwapSeq === this.ttsSeq) {
        this.exhaustedTtsClients.set(client, provider);
        return;
      }
      if (
        provider === this.getActiveTtsProvider() &&
        !this.pendingTtsClient &&
        (this.config.apiKey || '').trim()
      ) {
        this.fallBackFromExhaustedTts(provider);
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
    if (!this.started || this.ttsSettingsSwapSeq === this.ttsSeq) return;
    const epoch = this.lifecycleEpoch;
    const seq = this.ttsSeq;
    this.clearTtsReconnectTimer();
    this.ttsReconnectAttempts += 1;
    const delay = Math.min(
      SONIOX_CONFIG.RECONNECT_BASE_MS * Math.pow(2, this.ttsReconnectAttempts - 1),
      SONIOX_CONFIG.RECONNECT_MAX_MS
    );
    const activeTts = this.getActiveTtsProvider();
    const ttsLabel =
      activeTts === 'elevenlabs' ? 'ElevenLabs TTS' : activeTts === 'cartesia' ? 'Cartesia TTS' : 'Soniox TTS';
    this.ttsReconnectTimer = setTimeout(() => {
      if (this.isCurrentTtsAttempt(epoch, seq)) this.reconnectTts(epoch);
    }, delay);
    this.emitStatus('reconnecting', `Reconnecting ${ttsLabel} in ${Math.round(delay / 1000)}s...`);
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
