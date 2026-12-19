import { EventEmitter } from 'node:events';
import { SONIOX_CONFIG, TranslationDirection } from '../config/constants';
import { SonioxSttClient, WebSocketFactory } from './sttClient';
import { SonioxTtsClient, SonioxTtsClientOptions } from './ttsClient';
import {
  ConnectionState,
  HandshakeTelemetry,
  PoolStatusEvent,
  SonioxEndpointConfig,
  SonioxLanguageCode,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslatedFinalChunkEvent,
} from './types';

export interface TtsClientLike extends EventEmitter {
  isReady(): boolean;
  connect(): Promise<{ handshakeMs: number; tcpNoDelayApplied?: boolean }>;
  sendTextChunk(text: string, language?: SonioxLanguageCode, onsetWallMs?: number): boolean;
  flushPendingBuffer(): void;
  setSpeed?(speed: number): void;
  stopSpeaking(): void;
  close(): void;
}

export type TtsClientFactory = (options: SonioxTtsClientOptions) => TtsClientLike;

export interface SonioxPipelineOptions extends SonioxEndpointConfig {
  direction: TranslationDirection;
  ttsEnabled?: boolean;
  keepaliveIntervalMs?: number;
  wsFactory?: WebSocketFactory;
  ttsClientFactory?: TtsClientFactory;
}

/**
 * Orchestrates the all-in-one Soniox Real-Time STT Translation (`stt-rt-v6`) WebSocket
 * paired with the persistent pipelined Soniox Real-Time TTS (`tts-rt-v2`) WebSocket.
 */
export class SonioxTranslationPipeline extends EventEmitter {
  private config: SonioxEndpointConfig;
  private mode: TranslationDirection;
  private ttsEnabled: boolean;
  private readonly keepaliveIntervalMs?: number;
  private readonly wsFactory?: WebSocketFactory;
  private readonly ttsClientFactory: TtsClientFactory;

  private sttClient: SonioxSttClient | null = null;
  private ttsClient: TtsClientLike | null = null;
  private started = false;
  private lastTelemetry: HandshakeTelemetry | null = null;
  private pendingConnect: Promise<HandshakeTelemetry> | null = null;

  private sttReconnectTimer: NodeJS.Timeout | null = null;
  private ttsReconnectTimer: NodeJS.Timeout | null = null;
  private sttReconnectAttempts = 0;
  private ttsReconnectAttempts = 0;

  // Continuous real-time speech-onset -> first translated speech latency tracking
  private pendingSpeechOnsetMs: number | null = null;
  private latestFinalSourceWallMs: number | null = null;
  private fallbackOnsetWallMs: number | null = null;
  private awaitingNewUtterance = true;
  private lastAudioOutAtMs = 0;
  private sentAudioStreamMs = 0;
  private audioClockSamples: Array<{ streamMs: number; wallMs: number }> = [];

  constructor(options: SonioxPipelineOptions) {
    super();
    this.ttsEnabled = options.ttsEnabled ?? true;
    this.config = {
      apiKey: options.apiKey,
      ttsSpeed: options.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
      sttModel: options.sttModel || SONIOX_CONFIG.STT_MODEL,
      ttsModel: options.ttsModel || SONIOX_CONFIG.TTS_MODEL,
      sttWsUrl: options.sttWsUrl,
      ttsWsUrl: options.ttsWsUrl,
    };
    this.mode = options.direction;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs;
    this.wsFactory = options.wsFactory;
    this.ttsClientFactory = options.ttsClientFactory ?? ((opts) => new SonioxTtsClient(opts));
  }

  getMode(): TranslationDirection {
    return this.mode;
  }

  getLastTelemetry(): HandshakeTelemetry | null {
    return this.lastTelemetry;
  }

  isWarmed(): boolean {
    return this.started && this.sttClient?.isReady() === true && this.ttsClient?.isReady() === true;
  }

  updateConfig(patch: Partial<SonioxEndpointConfig>): void {
    this.config = { ...this.config, ...patch };
    if (patch.ttsSpeed !== undefined) {
      this.ttsClient?.setSpeed?.(patch.ttsSpeed);
    }
  }

  setTtsEnabled(enabled: boolean): void {
    this.ttsEnabled = enabled;
    if (!enabled) {
      this.ttsClient?.stopSpeaking();
    }
  }

  async prewarm(): Promise<HandshakeTelemetry> {
    if (this.isWarmed() && this.lastTelemetry) {
      return this.lastTelemetry;
    }
    if (this.pendingConnect) {
      return this.pendingConnect;
    }

    this.started = true;
    this.emitStatus('prewarming', 'Pre-warming Soniox STT + TTS WebSockets...');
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
    this.emitStatus('connecting', 'Connecting to Soniox STT + Local TTS...');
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

    this.clearSttReconnectTimer();
    if (this.sttClient) {
      this.sttClient.removeAllListeners();
      this.sttClient.close();
      this.sttClient = null;
    }

    this.emitStatus('connecting', 'Updating Soniox translation direction...');
    await this.openSttClient();
    if (!this.ttsClient?.isReady()) {
      await this.openTtsClient();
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
    this.latestFinalSourceWallMs = null;
    this.fallbackOnsetWallMs = null;
    this.awaitingNewUtterance = true;
    this.lastAudioOutAtMs = 0;
    this.sentAudioStreamMs = 0;
    this.audioClockSamples = [];
    this.clearSttReconnectTimer();
    this.sttReconnectAttempts = 0;

    if (this.sttClient) {
      this.sttClient.removeAllListeners();
      this.sttClient.close();
      this.sttClient = null;
    }
    this.teardownTtsClient();
    this.emitStatus('disconnected');
  }

  private initialTtsLanguage(): SonioxLanguageCode {
    return this.mode === 'en-to-zh' ? 'zh' : 'en';
  }

  private getRegionLabel(): string {
    return 'soniox:stt-v6+tts-v2';
  }

  private teardownTtsClient(): void {
    this.clearTtsReconnectTimer();
    this.ttsReconnectAttempts = 0;
    if (this.ttsClient) {
      this.ttsClient.removeAllListeners();
      this.ttsClient.stopSpeaking();
      this.ttsClient.close();
      this.ttsClient = null;
    }
  }

  private async connectBoth(): Promise<HandshakeTelemetry> {
    const startMs = performance.now();
    const [sttRes, ttsRes] = await Promise.all([this.openSttClient(), this.openTtsClient()]);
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

  private async openTtsClient(): Promise<{ handshakeMs: number }> {
    this.teardownTtsClient();
    const client = this.ttsClientFactory({
      apiKey: this.config.apiKey,
      initialLanguage: this.initialTtsLanguage(),
      speed: this.config.ttsSpeed,
      model: this.config.ttsModel,
      wsUrl: this.config.ttsWsUrl,
      keepaliveIntervalMs: this.keepaliveIntervalMs,
      wsFactory: this.wsFactory,
    });
    this.attachTtsEvents(client);
    const res = await client.connect();
    if (!this.started) {
      client.removeAllListeners();
      client.stopSpeaking();
      client.close();
      return { handshakeMs: res.handshakeMs };
    }
    this.ttsClient = client;
    this.ttsReconnectAttempts = 0;
    return { handshakeMs: res.handshakeMs };
  }

  private consumeSpeechLatency(now = Date.now()): number | undefined {
    let latencyMs: number | undefined;
    const onset = this.pendingSpeechOnsetMs ?? this.fallbackOnsetWallMs;
    if (onset !== null) {
      const elapsed = Math.max(0, now - onset);
      if (elapsed >= 350 && elapsed <= 15000) {
        latencyMs = elapsed;
      }
      this.pendingSpeechOnsetMs = null;
      this.fallbackOnsetWallMs = null;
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
      const exactWordWallMs =
        typeof evt.firstTokenStartMs === 'number'
          ? this.lookupWallMsForAudioStreamMs(evt.firstTokenStartMs)
          : null;

      if (evt.finalText.length > 0 && exactWordWallMs !== null) {
        this.latestFinalSourceWallMs = exactWordWallMs;
      }

      if (this.awaitingNewUtterance) {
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

    // Forward finalized translated tokens immediately to Soniox TTS with exact spoken-onset wall time
    client.on('translatedFinalChunk', (evt: TranslatedFinalChunkEvent) => {
      if (!this.ttsEnabled) return;
      const now = Date.now();
      let chunkOnsetWallMs: number | undefined;
      if (typeof evt.sourceStartMs === 'number') {
        const mapped = this.lookupWallMsForAudioStreamMs(evt.sourceStartMs);
        if (mapped !== null && now - mapped >= 80 && now - mapped <= 4500) {
          chunkOnsetWallMs = mapped;
        }
      }
      if (chunkOnsetWallMs === undefined && this.pendingSpeechOnsetMs !== null) {
        if (now - this.pendingSpeechOnsetMs <= 4500) {
          chunkOnsetWallMs = this.pendingSpeechOnsetMs;
        }
      }
      if (chunkOnsetWallMs === undefined && this.latestFinalSourceWallMs !== null) {
        if (now - this.latestFinalSourceWallMs >= 80 && now - this.latestFinalSourceWallMs <= 3500) {
          chunkOnsetWallMs = this.latestFinalSourceWallMs;
        }
      }
      if (chunkOnsetWallMs !== undefined) {
        this.fallbackOnsetWallMs = chunkOnsetWallMs;
        this.pendingSpeechOnsetMs = null;
        this.latestFinalSourceWallMs = null;
        this.awaitingNewUtterance = false;
      }
      if (this.ttsClient?.isReady()) {
        this.ttsClient.sendTextChunk(evt.text, evt.targetLanguage, chunkOnsetWallMs);
      }
    });

    client.on('endpoint', () => {
      this.awaitingNewUtterance = true;
      this.pendingSpeechOnsetMs = null;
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
        // Continuation chunk of an already-started TTS stream: never stamp a second latency sample
        latencyMs = undefined;
      } else if (typeof evt.latencyMs === 'number') {
        latencyMs = evt.latencyMs;
        this.fallbackOnsetWallMs = null;
        this.lastAudioOutAtMs = now;
      } else {
        latencyMs = this.consumeSpeechLatency(now);
      }
      this.emit('audio', { ...evt, latencyMs });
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
          this.emitStatus(this.ttsClient?.isReady() ? 'connected' : 'reconnecting');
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
    this.emitStatus('reconnecting', `Reconnecting Soniox TTS in ${Math.round(delay / 1000)}s...`);

    this.ttsReconnectTimer = setTimeout(() => {
      if (!this.started) return;
      this.openTtsClient()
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
      ttsConnected: this.ttsClient?.isReady() === true,
      regionLabel: this.lastTelemetry?.regionLabel ?? this.getRegionLabel(),
      handshakeMs: this.lastTelemetry?.handshakeMs,
      message,
    };
    this.emit('status', evt);
  }
}
