import { EventEmitter } from 'node:events';
import { SONIOX_CONFIG, TranslationDirection, TtsProvider } from '../config/constants';
import { AppleTtsClient, AppleTtsClientOptions } from './appleTtsClient';
import { LocalMatchaTtsClient, LocalMatchaTtsClientOptions } from './localTtsClient';
import { SonioxSttClient, WebSocketFactory } from './sttClient';
import {
  AppleVoiceInfo,
  ConnectionState,
  HandshakeTelemetry,
  PoolStatusEvent,
  SonioxEndpointConfig,
  SonioxLanguageCode,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslatedFinalChunkEvent,
} from './types';

export interface AppleTtsLike extends EventEmitter {
  isReady(): boolean;
  getVoiceInfo(): AppleVoiceInfo | null;
  connect(timeoutMs?: number): Promise<{ handshakeMs: number; voiceInfo: AppleVoiceInfo | null }>;
  sendTextChunk(text: string, language?: SonioxLanguageCode): boolean;
  stopSpeaking(): void;
  close(): void;
}

export type AppleTtsFactory = (options: AppleTtsClientOptions) => AppleTtsLike;

export interface LocalTtsLike extends EventEmitter {
  isReady(): boolean;
  connect(): Promise<{ handshakeMs: number }>;
  sendTextChunk(text: string, language?: SonioxLanguageCode): boolean;
  flushPendingBuffer(): void;
  stopSpeaking(): void;
  close(): void;
}

export type LocalTtsFactory = (options: LocalMatchaTtsClientOptions) => LocalTtsLike;

export interface SonioxPipelineOptions extends SonioxEndpointConfig {
  direction: TranslationDirection;
  ttsEnabled?: boolean;
  keepaliveIntervalMs?: number;
  wsFactory?: WebSocketFactory;
  appleTtsFactory?: AppleTtsFactory;
  localTtsFactory?: LocalTtsFactory;
}

/**
 * Orchestrates the Soniox Real-Time STT Translation (`stt-rt-v6`) WebSocket paired with
 * an on-device local TTS output provider (zero cloud TTS hop):
 * - `local` (default): Matcha ONNX via `sherpa-onnx-node` (EN + ZH, cross-platform, ~20–40ms)
 * - `apple`: Apple `AVSpeechSynthesizer` (macOS on-device)
 */
export class SonioxTranslationPipeline extends EventEmitter {
  private config: SonioxEndpointConfig;
  private mode: TranslationDirection;
  private ttsProvider: TtsProvider;
  private ttsEnabled: boolean;
  private readonly keepaliveIntervalMs?: number;
  private readonly wsFactory?: WebSocketFactory;
  private readonly appleTtsFactory: AppleTtsFactory;
  private readonly localTtsFactory: LocalTtsFactory;

  private sttClient: SonioxSttClient | null = null;
  private appleTtsClient: AppleTtsLike | null = null;
  private localTtsClient: LocalTtsLike | null = null;
  private started = false;
  private lastTelemetry: HandshakeTelemetry | null = null;
  private lastAppleVoiceInfo: AppleVoiceInfo | null = null;
  private pendingConnect: Promise<HandshakeTelemetry> | null = null;

  private sttReconnectTimer: NodeJS.Timeout | null = null;
  private ttsReconnectTimer: NodeJS.Timeout | null = null;
  private sttReconnectAttempts = 0;
  private ttsReconnectAttempts = 0;

  // Continuous real-time speech-onset -> first translated speech latency tracking
  private pendingSpeechOnsetMs: number | null = null;
  private awaitingNewUtterance = true;
  private lastAudioOutAtMs = 0;
  private sentAudioStreamMs = 0;
  private audioClockSamples: Array<{ streamMs: number; wallMs: number }> = [];

  constructor(options: SonioxPipelineOptions) {
    super();
    this.ttsProvider = options.ttsProvider === 'apple' ? 'apple' : 'local';
    this.ttsEnabled = options.ttsEnabled ?? true;
    this.config = {
      apiKey: options.apiKey,
      ttsProvider: this.ttsProvider,
      ttsSpeed: options.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
      sttModel: options.sttModel || SONIOX_CONFIG.STT_MODEL,
      sttWsUrl: options.sttWsUrl,
    };
    this.mode = options.direction;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs;
    this.wsFactory = options.wsFactory;
    this.appleTtsFactory = options.appleTtsFactory ?? ((opts) => new AppleTtsClient(opts));
    this.localTtsFactory = options.localTtsFactory ?? ((opts) => new LocalMatchaTtsClient(opts));
  }

  getMode(): TranslationDirection {
    return this.mode;
  }

  getTtsProvider(): TtsProvider {
    return this.ttsProvider;
  }

  getLastTelemetry(): HandshakeTelemetry | null {
    return this.lastTelemetry;
  }

  getAppleVoiceInfo(): AppleVoiceInfo | null {
    return this.appleTtsClient?.getVoiceInfo() ?? this.lastAppleVoiceInfo;
  }

  isWarmed(): boolean {
    return this.started && this.sttClient?.isReady() === true && this.isActiveTtsReady();
  }

  updateConfig(patch: Partial<SonioxEndpointConfig>): void {
    this.config = { ...this.config, ...patch };
    if (patch.ttsProvider) {
      this.ttsProvider = patch.ttsProvider;
    }
  }

  setTtsEnabled(enabled: boolean): void {
    this.ttsEnabled = enabled;
    if (!enabled) {
      this.appleTtsClient?.stopSpeaking();
      this.localTtsClient?.stopSpeaking();
    }
  }

  /**
   * Switch live between `local` (Matcha ONNX) and `apple` (AVSpeechSynthesizer),
   * cleanly tearing down the previous TTS output without dropping STT capture.
   */
  async setTtsProvider(nextProvider: TtsProvider): Promise<void> {
    const normalized: TtsProvider = nextProvider === 'apple' ? 'apple' : 'local';
    if (this.ttsProvider === normalized) return;
    this.ttsProvider = normalized;
    this.config.ttsProvider = normalized;

    this.teardownActiveTts();

    if (!this.started) {
      this.emitStatus('disconnected');
      return;
    }

    const label = normalized === 'apple' ? 'Apple On-Device' : 'Matcha Local ONNX';
    this.emitStatus('connecting', `Switching TTS to ${label}...`);
    await this.openActiveTts();
    this.emitStatus('connected');
  }

  async prewarm(): Promise<HandshakeTelemetry> {
    if (this.isWarmed() && this.lastTelemetry) {
      return this.lastTelemetry;
    }
    if (this.pendingConnect) {
      return this.pendingConnect;
    }

    this.started = true;
    this.emitStatus(
      'prewarming',
      this.ttsProvider === 'apple'
        ? 'Pre-warming Soniox STT + Apple TTS...'
        : 'Pre-warming Soniox STT + Matcha Local TTS...'
    );
    this.pendingConnect = this.connectBoth()
      .then((telemetry) => {
        this.emitStatus('connected');
        return telemetry;
      })
      .finally(() => {
        this.pendingConnect = null;
      });
    return this.pendingConnect;
  }

  async start(): Promise<HandshakeTelemetry> {
    if (this.isWarmed() && this.lastTelemetry) {
      this.emitStatus('connected');
      return this.lastTelemetry;
    }
    if (this.pendingConnect) {
      return this.pendingConnect;
    }

    this.started = true;
    this.emitStatus(
      'connecting',
      this.ttsProvider === 'apple'
        ? 'Connecting to Soniox STT + Apple TTS...'
        : 'Connecting to Soniox STT + Matcha Local TTS...'
    );
    this.pendingConnect = this.connectBoth()
      .then((telemetry) => {
        this.emitStatus('connected');
        return telemetry;
      })
      .finally(() => {
        this.pendingConnect = null;
      });
    return this.pendingConnect;
  }

  async setDirection(nextMode: TranslationDirection): Promise<void> {
    if (this.mode === nextMode) return;
    this.mode = nextMode;

    if (!this.started) {
      this.emitStatus('disconnected');
      return;
    }

    // Reconfigure STT socket with new one_way / two_way translation config
    this.clearSttReconnectTimer();
    if (this.sttClient) {
      this.sttClient.removeAllListeners();
      this.sttClient.close();
      this.sttClient = null;
    }

    this.emitStatus('connecting', 'Updating Soniox translation direction...');
    await this.openSttClient();
    if (!this.isActiveTtsReady()) {
      await this.openActiveTts();
    }
    this.emitStatus('connected');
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
      this.sttClient.sendAudioFrame(pcm16kFrame);
    }
  }

  stop(): void {
    this.started = false;
    this.pendingConnect = null;
    this.pendingSpeechOnsetMs = null;
    this.awaitingNewUtterance = true;
    this.sentAudioStreamMs = 0;
    this.audioClockSamples = [];
    this.clearSttReconnectTimer();
    this.sttReconnectAttempts = 0;

    if (this.sttClient) {
      this.sttClient.removeAllListeners();
      this.sttClient.close();
      this.sttClient = null;
    }
    this.teardownActiveTts();
    this.emitStatus('disconnected');
  }

  private initialTtsLanguage(): SonioxLanguageCode {
    return this.mode === 'en-to-zh' ? 'zh' : 'en';
  }

  private isActiveTtsReady(): boolean {
    if (this.ttsProvider === 'apple') return this.appleTtsClient?.isReady() === true;
    return this.localTtsClient?.isReady() === true;
  }

  private getRegionLabel(): string {
    if (this.ttsProvider === 'apple') return 'soniox:stt-v6+apple-tts';
    return 'soniox:stt-v6+matcha-local';
  }

  private teardownActiveTts(): void {
    this.clearTtsReconnectTimer();
    this.ttsReconnectAttempts = 0;
    if (this.appleTtsClient) {
      this.appleTtsClient.removeAllListeners();
      this.appleTtsClient.stopSpeaking();
      this.appleTtsClient.close();
      this.appleTtsClient = null;
    }
    if (this.localTtsClient) {
      this.localTtsClient.removeAllListeners();
      this.localTtsClient.stopSpeaking();
      this.localTtsClient.close();
      this.localTtsClient = null;
    }
  }

  private async connectBoth(): Promise<HandshakeTelemetry> {
    const startMs = performance.now();
    const [sttRes, ttsRes] = await Promise.all([this.openSttClient(), this.openActiveTts()]);
    const totalReadyMs = Math.round(performance.now() - startMs);

    const telemetry: HandshakeTelemetry = {
      provider: 'soniox',
      ttsProvider: this.ttsProvider,
      regionLabel: this.getRegionLabel(),
      sttHandshakeMs: sttRes.handshakeMs,
      ttsHandshakeMs: ttsRes.handshakeMs,
      handshakeMs: Math.max(sttRes.handshakeMs, ttsRes.handshakeMs),
      totalReadyMs,
      tcpNoDelayApplied: sttRes.tcpNoDelayApplied && ttsRes.tcpNoDelayApplied,
      perMessageDeflate: false,
    };
    this.lastTelemetry = telemetry;
    this.emit('telemetry', telemetry);
    return telemetry;
  }

  private async openSttClient(): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    this.clearSttReconnectTimer();
    if (this.sttClient) {
      this.sttClient.removeAllListeners();
      this.sttClient.close();
      this.sttClient = null;
    }

    const client = new SonioxSttClient({
      apiKey: this.config.apiKey,
      direction: this.mode,
      model: this.config.sttModel,
      wsUrl: this.config.sttWsUrl,
      keepaliveIntervalMs: this.keepaliveIntervalMs,
      wsFactory: this.wsFactory,
    });

    this.attachSttEvents(client);
    const res = await client.connect();

    if (!this.started) {
      client.removeAllListeners();
      client.close();
      return res;
    }

    this.sttClient = client;
    this.sttReconnectAttempts = 0;
    return res;
  }

  private async openActiveTts(): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    this.teardownActiveTts();

    if (this.ttsProvider === 'apple') {
      const client = this.appleTtsFactory({
        initialLanguage: this.initialTtsLanguage(),
        speed: this.config.ttsSpeed,
      });
      this.attachAppleTtsEvents(client);
      const res = await client.connect();
      if (!this.started || this.ttsProvider !== 'apple') {
        client.removeAllListeners();
        client.stopSpeaking();
        client.close();
        return { handshakeMs: res.handshakeMs, tcpNoDelayApplied: true };
      }
      this.appleTtsClient = client;
      this.ttsReconnectAttempts = 0;
      if (res.voiceInfo) {
        this.lastAppleVoiceInfo = res.voiceInfo;
        this.emit('appleVoiceInfo', res.voiceInfo);
      }
      return { handshakeMs: res.handshakeMs, tcpNoDelayApplied: true };
    }

    const client = this.localTtsFactory({
      initialLanguage: this.initialTtsLanguage(),
      speed: this.config.ttsSpeed,
    });
    this.attachLocalTtsEvents(client);
    const res = await client.connect();
    if (!this.started || this.ttsProvider !== 'local') {
      client.removeAllListeners();
      client.stopSpeaking();
      client.close();
      return { handshakeMs: res.handshakeMs, tcpNoDelayApplied: true };
    }
    this.localTtsClient = client;
    this.ttsReconnectAttempts = 0;
    return { handshakeMs: res.handshakeMs, tcpNoDelayApplied: true };
  }

  private consumeSpeechLatency(now = Date.now()): number | undefined {
    let latencyMs: number | undefined;
    if (this.pendingSpeechOnsetMs !== null) {
      const elapsed = Math.max(0, now - this.pendingSpeechOnsetMs);
      if (elapsed >= 350 && elapsed <= 15000) {
        latencyMs = elapsed;
      }
      this.pendingSpeechOnsetMs = null;
      this.awaitingNewUtterance = false;
    }
    this.lastAudioOutAtMs = now;
    return latencyMs;
  }

  private attachSttEvents(client: SonioxSttClient): void {
    client.on('inputAudio', (evt: { bytes: number }) => {
      const now = Date.now();
      const frameMs = evt.bytes / 32;
      const startStreamMs = this.sentAudioStreamMs;
      this.sentAudioStreamMs += frameMs;
      if (
        this.audioClockSamples.length === 0 ||
        startStreamMs - this.audioClockSamples[this.audioClockSamples.length - 1].streamMs >= 100
      ) {
        this.audioClockSamples.push({ streamMs: startStreamMs, wallMs: now - frameMs });
        if (this.audioClockSamples.length > 300) {
          this.audioClockSamples.shift();
        }
      }
      this.emit('inputAudio', evt);
    });

    client.on('inputTranscript', (evt: TranscriptEvent) => {
      const now = Date.now();
      const ttsQuiet = this.lastAudioOutAtMs === 0 || now - this.lastAudioOutAtMs >= 600;
      if (ttsQuiet && this.awaitingNewUtterance) {
        const exactWordWallMs =
          typeof evt.firstTokenStartMs === 'number'
            ? this.lookupWallMsForAudioStreamMs(evt.firstTokenStartMs)
            : null;
        if (exactWordWallMs !== null) {
          if (this.pendingSpeechOnsetMs === null || now - this.pendingSpeechOnsetMs > 2200) {
            this.pendingSpeechOnsetMs = exactWordWallMs;
          }
        } else if (this.pendingSpeechOnsetMs === null || now - this.pendingSpeechOnsetMs > 2200) {
          this.pendingSpeechOnsetMs = now - 250;
        }
      }
      this.emit('inputTranscript', evt);
    });

    client.on('outputTranscript', (evt: TranscriptEvent) => {
      this.emit('outputTranscript', evt);
    });

    // Route finalized translated tokens (is_final === true && translation_status === "translation")
    // directly into whichever on-device TTS provider is active (`local` Matcha or `apple`)!
    client.on('translatedFinalChunk', (evt: TranslatedFinalChunkEvent) => {
      if (!this.ttsEnabled) return;
      if (this.ttsProvider === 'apple') {
        if (this.appleTtsClient?.isReady()) {
          this.appleTtsClient.sendTextChunk(evt.text, evt.targetLanguage);
        }
      } else if (this.localTtsClient?.isReady()) {
        this.localTtsClient.sendTextChunk(evt.text, evt.targetLanguage);
      }
    });

    client.on('endpoint', () => {
      this.awaitingNewUtterance = true;
      this.pendingSpeechOnsetMs = null;
      if (this.ttsProvider === 'local') {
        this.localTtsClient?.flushPendingBuffer();
      }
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

  private attachLocalTtsEvents(client: LocalTtsLike): void {
    client.on('audio', (evt: TranslatedAudioEvent) => {
      const latencyMs = this.consumeSpeechLatency(Date.now());
      this.emit('audio', { ...evt, latencyMs });
    });

    client.on('error', (err: Error) => {
      if (this.localTtsClient === client) {
        this.emit('error', err);
      }
    });

    client.on('close', (info: { manual: boolean }) => {
      if (this.localTtsClient === client) {
        this.localTtsClient = null;
        if (this.started && !info.manual && this.ttsProvider === 'local') {
          this.scheduleTtsReconnect();
        }
      }
    });
  }

  private attachAppleTtsEvents(client: AppleTtsLike): void {
    client.on('voiceInfo', (info: AppleVoiceInfo) => {
      this.lastAppleVoiceInfo = info;
      this.emit('appleVoiceInfo', info);
    });

    client.on('speechStart', (evt: { ts: number; chars: number }) => {
      const latencyMs = this.consumeSpeechLatency(evt.ts || Date.now());
      if (typeof latencyMs === 'number') {
        this.emit('speechLatency', { latencyMs, provider: 'apple' });
      }
    });

    client.on('error', (err: Error) => {
      if (this.appleTtsClient === client) {
        this.emit('error', err);
      }
    });

    client.on('close', (info: { manual: boolean }) => {
      if (this.appleTtsClient !== client) return;
      this.appleTtsClient = null;
      if (this.started && !info.manual && this.ttsProvider === 'apple') {
        this.scheduleTtsReconnect();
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
    this.clearSttReconnectTimer();
    this.sttReconnectAttempts += 1;
    const delay = Math.min(
      SONIOX_CONFIG.RECONNECT_BASE_MS * Math.pow(2, this.sttReconnectAttempts - 1),
      SONIOX_CONFIG.RECONNECT_MAX_MS
    );
    this.emitStatus('reconnecting', `Reconnecting Soniox STT in ${Math.round(delay / 1000)}s...`);

    this.sttReconnectTimer = setTimeout(() => {
      if (!this.started) return;
      this.openSttClient()
        .then(() => {
          this.emitStatus(this.isActiveTtsReady() ? 'connected' : 'reconnecting');
        })
        .catch((err) => {
          this.emit('error', err instanceof Error ? err : new Error(String(err)));
          this.scheduleSttReconnect();
        });
    }, delay);
  }

  private scheduleTtsReconnect(): void {
    if (!this.started) return;
    this.clearTtsReconnectTimer();
    this.ttsReconnectAttempts += 1;
    const delay = Math.min(
      SONIOX_CONFIG.RECONNECT_BASE_MS * Math.pow(2, this.ttsReconnectAttempts - 1),
      SONIOX_CONFIG.RECONNECT_MAX_MS
    );
    this.emitStatus(
      'reconnecting',
      `Reconnecting ${this.ttsProvider === 'apple' ? 'Apple TTS' : 'Matcha Local TTS'} in ${Math.round(delay / 1000)}s...`
    );

    this.ttsReconnectTimer = setTimeout(() => {
      if (!this.started) return;
      this.openActiveTts()
        .then(() => {
          this.emitStatus(this.sttClient?.isReady() ? 'connected' : 'reconnecting');
        })
        .catch((err) => {
          this.emit('error', err instanceof Error ? err : new Error(String(err)));
          this.scheduleTtsReconnect();
        });
    }, delay);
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
      mode: this.mode,
      state,
      sttConnected: this.sttClient?.isReady() === true,
      ttsConnected: this.isActiveTtsReady(),
      regionLabel: this.lastTelemetry?.regionLabel ?? this.getRegionLabel(),
      handshakeMs: this.lastTelemetry?.handshakeMs,
      message,
    };
    this.emit('status', evt);
  }
}
