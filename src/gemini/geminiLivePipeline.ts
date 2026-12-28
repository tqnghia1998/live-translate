import { EventEmitter } from 'node:events';
import WebSocket, { type ClientOptions } from 'ws';
import {
  ActiveVoiceProvider,
  AUDIO_CONFIG,
  DEFAULT_TARGET_LANGUAGE,
  GEMINI_CONFIG,
  isSupportedLanguage,
  resolveGeminiWsUrl,
  SUPPORTED_LANGUAGES,
  SupportedLanguage,
} from '../config/constants';
import { trimLeadingSilencePcm16 } from '../soniox/ttsClient';
import type { WebSocketFactory, WebSocketLike } from '../soniox/sttClient';
import type {
  ConnectionState,
  HandshakeTelemetry,
  PoolStatusEvent,
  SonioxEndpointConfig,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslationPipelineLike,
} from '../soniox/types';

export interface GeminiLivePipelineOptions extends SonioxEndpointConfig {
  targetLanguage: SupportedLanguage;
  ttsEnabled?: boolean;
  keepaliveIntervalMs?: number;
  wsFactory?: WebSocketFactory;
}

interface GeminiServerMessage {
  setupComplete?: Record<string, unknown>;
  serverContent?: {
    modelTurn?: {
      parts?: Array<{
        text?: string;
        inlineData?: {
          mimeType?: string;
          data?: string;
        };
      }>;
    };
    inputTranscription?: { text?: string; finished?: boolean };
    outputTranscription?: { text?: string; finished?: boolean };
    turnComplete?: boolean;
    generationComplete?: boolean;
    interrupted?: boolean;
  };
  error?: { code?: number; message?: string; status?: string };
  sessionResumptionUpdate?: {
    newHandle?: string;
    resumable?: boolean;
  };
  goAway?: {
    timeLeft?: string;
  };
}

const WS_OPEN = 1;
const SETUP_TIMEOUT_MS = 15_000;
/** Batch 5 × 20ms (100ms = 3200 bytes) of 16kHz PCM per JSON/base64 WebSocket frame. */
const AUDIO_BATCH_BYTES = AUDIO_CONFIG.FRAME_BYTES * 5;
const SILENT_KEEPALIVE_FRAME = Buffer.alloc(AUDIO_CONFIG.FRAME_BYTES);

function languageLabel(code: SupportedLanguage): string {
  return SUPPORTED_LANGUAGES.find((l) => l.code === code)?.label ?? 'English';
}

function buildInterpreterInstruction(targetLanguage: SupportedLanguage): string {
  const lang = languageLabel(targetLanguage);
  return (
    `You are a real-time simultaneous voice interpreter translating live audio into ${lang}. ` +
    `Immediately speak ONLY the natural, concise ${lang} translation of what the speaker says. ` +
    `Never answer questions, never converse, never add greetings, commentary, or explanations. ` +
    `Preserve the speaker's meaning and tone concisely at a natural pace.`
  );
}

function redactSecret(text: string, secret: string): string {
  let out = text.replace(/([?&]key=)[^&\s'"`]+/gi, '$1[REDACTED]');
  const trimmed = secret.trim();
  if (trimmed) {
    out = out.split(trimmed).join('[REDACTED]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out;
}

function sanitizeError(err: unknown, secret: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const clean = new Error(redactSecret(raw, secret));
  if (err instanceof Error && err.name) clean.name = err.name;
  return clean;
}

function isRetryableSessionError({ code, status }: NonNullable<GeminiServerMessage['error']>): boolean {
  if (code !== undefined) return code === 408 || code === 429 || (code >= 500 && code < 600);
  return /^(?:DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|INTERNAL|UNAVAILABLE)$/.test(status ?? '');
}

function rawDataToUtf8(raw: WebSocket.RawData): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return Buffer.from(raw).toString('utf8');
}

function safeCloseSocket(ws: WebSocketLike | null): void {
  if (!ws) return;
  ws.removeAllListeners();
  // Closing a CONNECTING ws emits 'error'; attach a no-op handler so it never throws uncaught.
  ws.on('error', () => {});
  try {
    ws.close();
  } catch {}
}

/**
 * Direct end-to-end Speech-to-Speech translation pipeline powered by the
 * Google Gemini Live WebSocket API (`BidiGenerateContent`).
 *
 * Streams 16 kHz Int16LE mono PCM in (`realtimeInput.mediaChunks`) and emits
 * 24 kHz Int16LE mono PCM (`audio`) + live source/translated captions (`inputTranscript` / `outputTranscript`).
 */
export class GeminiLivePipeline extends EventEmitter implements TranslationPipelineLike {
  private config: SonioxEndpointConfig;
  private targetLanguage: SupportedLanguage;
  private ttsEnabled: boolean;
  private readonly keepaliveIntervalMs: number;
  private readonly wsFactory: WebSocketFactory;

  private ws: WebSocketLike | null = null;
  private ready = false;
  private started = false;
  private lifecycleEpoch = 0;
  private pendingConnect: Promise<HandshakeTelemetry> | null = null;
  private cancelPendingConnect: ((reason?: string) => void) | null = null;
  private lastTelemetry: HandshakeTelemetry | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;

  private pendingPcmChunks: Buffer[] = [];
  private pendingPcmBytes = 0;
  private lastActivityAt = 0;
  private pendingSpeechOnsetMs: number | null = null;

  private turnSeq = 0;
  private activeTurnStreamId: string | null = null;
  private activeTurnFirstEmitted = false;
  private activeTurnVoiceStarted = false;
  private activeTurnOddCarry: Buffer | null = null;
  private activeInputText = '';
  private activeInputFinalized = false;
  private activeTurnText = '';
  private activeTurnOutputFinalized = false;
  /** In-memory Gemini Live resumption handle for seamless reconnects / GoAway rotation. */
  private resumptionHandle: string | null = null;
  private goAwayPending = false;

  constructor(options: GeminiLivePipelineOptions) {
    super();
    this.ttsEnabled = options.ttsEnabled ?? true;
    this.config = {
      ...options,
      translationMode: 'gemini-sts',
      geminiApiKey: (options.geminiApiKey || '').trim(),
      geminiBaseUrl: (options.geminiBaseUrl || '').trim() || GEMINI_CONFIG.DEFAULT_BASE_URL,
      geminiModel: (options.geminiModel || '').trim() || GEMINI_CONFIG.DEFAULT_MODEL,
      geminiVoice: (options.geminiVoice || '').trim() || GEMINI_CONFIG.DEFAULT_VOICE,
    };
    this.targetLanguage = isSupportedLanguage(options.targetLanguage)
      ? options.targetLanguage
      : DEFAULT_TARGET_LANGUAGE;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? GEMINI_CONFIG.KEEPALIVE_INTERVAL_MS;
    this.wsFactory =
      options.wsFactory ??
      ((url: string, opts?: ClientOptions) => new WebSocket(url, opts) as unknown as WebSocketLike);
  }

  getTargetLanguage(): SupportedLanguage {
    return this.targetLanguage;
  }

  getActiveTtsProvider(): ActiveVoiceProvider {
    return 'gemini-sts';
  }

  isWarmed(): boolean {
    return this.started && this.ready && this.ws?.readyState === WS_OPEN;
  }

  getLastTelemetry(): HandshakeTelemetry | null {
    return this.lastTelemetry;
  }

  private getRegionLabel(): string {
    return `gemini-sts:${this.config.geminiModel || GEMINI_CONFIG.DEFAULT_MODEL}`;
  }

  async start(): Promise<HandshakeTelemetry> {
    if (this.isWarmed() && this.lastTelemetry) {
      this.emitStatus('connected');
      return this.lastTelemetry;
    }
    if (this.pendingConnect) return this.pendingConnect;

    const epoch = ++this.lifecycleEpoch;
    this.started = true;
    this.emitStatus('connecting', 'Connecting to Gemini Live STS...');
    const p = this.openSocket(epoch)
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
        if (this.pendingConnect === p) this.pendingConnect = null;
      });
    this.pendingConnect = p;
    return p;
  }

  stop(): void {
    this.lifecycleEpoch++;
    this.started = false;
    this.ready = false;
    this.pendingConnect = null;
    this.cancelPendingConnect?.('Gemini Live session stopped.');
    this.cancelPendingConnect = null;
    this.clearReconnectTimer();
    this.stopKeepalive();
    this.pendingPcmChunks = [];
    this.pendingPcmBytes = 0;
    this.resumptionHandle = null;
    this.goAwayPending = false;
    this.resetTurnState();
    const prev = this.ws;
    this.ws = null;
    safeCloseSocket(prev);
    this.emitStatus('disconnected');
  }

  sendAudioFrame(frame: Buffer): void {
    if (!this.isWarmed() || frame.length === 0) return;
    this.pendingPcmChunks.push(frame);
    this.pendingPcmBytes += frame.length;
    if (this.pendingPcmBytes >= AUDIO_BATCH_BYTES) {
      this.flushAudioBatch();
    }
  }

  markSpeechOnset(): void {
    if (this.pendingSpeechOnsetMs === null) {
      this.pendingSpeechOnsetMs = Date.now();
    }
  }

  async setTargetLanguage(language: SupportedLanguage): Promise<void> {
    if (!isSupportedLanguage(language) || language === this.targetLanguage) return;
    const prevLanguage = this.targetLanguage;
    this.targetLanguage = language;
    if (this.started) {
      this.resumptionHandle = null;
      try {
        await this.reconnectNow();
      } catch (err) {
        this.targetLanguage = prevLanguage;
        if (this.started) {
          this.scheduleReconnect();
        }
        throw err;
      }
    }
  }

  setCinemaRawPassthrough(_enabled: boolean): void {
    // Gemini Live is end-to-end STS; raw same-language passthrough is handled by Soniox diarization.
  }

  setTtsEnabled(enabled: boolean): void {
    this.ttsEnabled = enabled;
  }

  setRuntimeSpeedOverride(_speed: number | null): void {
    // Gemini Live native audio pacing is controlled by the model.
  }

  resetSpeakerVoices(): void {
    this.pendingPcmChunks = [];
    this.pendingPcmBytes = 0;
    this.resumptionHandle = null;
    this.goAwayPending = false;
    this.resetTurnState();
  }

  async updateConfig(patch: Partial<SonioxEndpointConfig>): Promise<void> {
    const prevKey = (this.config.geminiApiKey || '').trim();
    const prevBase = (this.config.geminiBaseUrl || '').trim();
    const prevModel = (this.config.geminiModel || '').trim();
    const prevVoice = (this.config.geminiVoice || '').trim();

    const nextConfig: SonioxEndpointConfig = { ...this.config, ...patch, translationMode: 'gemini-sts' };
    const nextKey = (nextConfig.geminiApiKey || '').trim();
    const nextBase = (nextConfig.geminiBaseUrl || '').trim();
    if (nextKey) {
      resolveGeminiWsUrl(nextBase, nextKey);
    }

    this.config = nextConfig;

    const changed =
      nextKey !== prevKey ||
      nextBase !== prevBase ||
      (this.config.geminiModel || '').trim() !== prevModel ||
      (this.config.geminiVoice || '').trim() !== prevVoice;

    if (this.started && changed) {
      this.resumptionHandle = null;
      try {
        await this.reconnectNow();
      } catch (err) {
        if (this.started) {
          this.scheduleReconnect();
        }
        throw err;
      }
    }
  }

  private async reconnectNow(retryOnFailure = false): Promise<void> {
    const epoch = ++this.lifecycleEpoch;
    this.cancelPendingConnect?.('Gemini Live reconnecting.');
    this.cancelPendingConnect = null;
    this.clearReconnectTimer();
    this.stopKeepalive();
    this.ready = false;
    this.goAwayPending = false;
    this.pendingPcmChunks = [];
    this.pendingPcmBytes = 0;
    this.resetTurnState();
    const prev = this.ws;
    this.ws = null;
    safeCloseSocket(prev);
    let telemetry: HandshakeTelemetry;
    try {
      telemetry = await this.openSocket(epoch);
    } catch (err) {
      if (!retryOnFailure) throw err;
      if (this.started && epoch === this.lifecycleEpoch) {
        this.emit('error', sanitizeError(err, this.config.geminiApiKey || ''));
        if (epoch === this.lifecycleEpoch) this.scheduleReconnect();
      }
      return;
    }
    if (this.started && epoch === this.lifecycleEpoch) {
      this.lastTelemetry = telemetry;
      this.emitStatus('connected');
    }
  }

  private flushAudioBatch(): void {
    if (!this.isWarmed() || this.pendingPcmBytes === 0 || !this.ws) return;
    const pcm =
      this.pendingPcmChunks.length === 1
        ? this.pendingPcmChunks[0]
        : Buffer.concat(this.pendingPcmChunks, this.pendingPcmBytes);
    this.pendingPcmChunks = [];
    this.pendingPcmBytes = 0;
    this.lastActivityAt = Date.now();
    this.emit('inputAudio', { bytes: pcm.length });
    try {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            mediaChunks: [
              {
                mimeType: `audio/pcm;rate=${AUDIO_CONFIG.INPUT_SAMPLE_RATE}`,
                data: pcm.toString('base64'),
              },
            ],
          },
        })
      );
    } catch (err) {
      this.emit('error', sanitizeError(err, this.config.geminiApiKey || ''));
    }
  }

  private openSocket(epoch: number): Promise<HandshakeTelemetry> {
    const apiKey = (this.config.geminiApiKey || '').trim();
    if (!apiKey) {
      return Promise.reject(new Error('Gemini API key is required for Gemini Live STS.'));
    }

    let wsUrl: string;
    try {
      wsUrl = resolveGeminiWsUrl(this.config.geminiBaseUrl, apiKey);
    } catch (err) {
      return Promise.reject(sanitizeError(err, apiKey));
    }
    const startMs = performance.now();
    const attemptedHandle = this.resumptionHandle;

    return new Promise<HandshakeTelemetry>((resolve, reject) => {
      let settled = false;
      let tcpNoDelayApplied = false;
      let ws: WebSocketLike;
      try {
        ws = this.wsFactory(wsUrl, {
          perMessageDeflate: false,
          headers: { 'x-goog-api-key': apiKey },
        });
      } catch (err) {
        reject(sanitizeError(err, apiKey));
        return;
      }
      this.ws = ws;

      const setupTimeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.cancelPendingConnect === cancel) this.cancelPendingConnect = null;
        if (this.ws === ws) this.ws = null;
        safeCloseSocket(ws);
        reject(new Error('Timed out waiting for Gemini Live setup handshake.'));
      }, SETUP_TIMEOUT_MS);
      setupTimeout.unref?.();

      const fail = (err: unknown) => {
        clearTimeout(setupTimeout);
        if (this.cancelPendingConnect === cancel) this.cancelPendingConnect = null;
        if (this.ws === ws) this.ws = null;
        safeCloseSocket(ws);
        if (!settled) {
          settled = true;
          // Drop a rejected/expired resumption handle so the next retry opens a fresh session.
          if (attemptedHandle && this.resumptionHandle === attemptedHandle) {
            this.resumptionHandle = null;
          }
          reject(sanitizeError(err, apiKey));
        }
      };

      const cancel = (reason = 'Gemini Live session cancelled.') => {
        clearTimeout(setupTimeout);
        if (this.cancelPendingConnect === cancel) this.cancelPendingConnect = null;
        if (this.ws === ws) this.ws = null;
        safeCloseSocket(ws);
        if (!settled) {
          settled = true;
          reject(new Error(reason));
        }
      };
      this.cancelPendingConnect = cancel;

      ws.on('open', () => {
        if (!this.started || epoch !== this.lifecycleEpoch || this.ws !== ws) {
          cancel('Gemini Live session cancelled.');
          return;
        }
        try {
          ws._socket?.setNoDelay?.(true);
          tcpNoDelayApplied = true;
        } catch {}

        const rawModel = (this.config.geminiModel || GEMINI_CONFIG.DEFAULT_MODEL).trim();
        const model = rawModel.startsWith('models/') ? rawModel : `models/${rawModel}`;
        const voiceName = (this.config.geminiVoice || GEMINI_CONFIG.DEFAULT_VOICE).trim();

        try {
          ws.send(
            JSON.stringify({
              setup: {
                model,
                generationConfig: {
                  responseModalities: ['AUDIO'],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: { voiceName },
                    },
                  },
                },
                realtimeInputConfig: {
                  activityHandling: 'NO_INTERRUPTION',
                },
                systemInstruction: {
                  parts: [{ text: buildInterpreterInstruction(this.targetLanguage) }],
                },
                sessionResumption: attemptedHandle ? { handle: attemptedHandle } : {},
                contextWindowCompression: {
                  slidingWindow: {},
                },
                inputAudioTranscription: {},
                outputAudioTranscription: {},
              },
            })
          );
        } catch (err) {
          if (this.ws === ws) this.ws = null;
          safeCloseSocket(ws);
          fail(err);
        }
      });

      ws.on('message', (raw: WebSocket.RawData) => {
        if (this.ws !== ws) return;
        let msg: GeminiServerMessage;
        try {
          msg = JSON.parse(rawDataToUtf8(raw)) as GeminiServerMessage;
        } catch {
          return;
        }

        if (msg.error) {
          const err = sanitizeError(
            `Gemini Live error (${msg.error.code ?? msg.error.status ?? 'unknown'}): ${msg.error.message ?? 'Unknown error'}`,
            apiKey
          );
          if (!settled) {
            fail(err);
          return;
        }
        this.emit('error', err);
        if (this.ws === ws && this.started && epoch === this.lifecycleEpoch && isRetryableSessionError(msg.error)) {
          this.ws = null;
          this.ready = false;
          this.stopKeepalive();
          this.resetTurnState();
          safeCloseSocket(ws);
          this.scheduleReconnect();
          }
          return;
        }

        if (msg.setupComplete && !settled) {
          clearTimeout(setupTimeout);
          if (this.cancelPendingConnect === cancel) this.cancelPendingConnect = null;
          settled = true;
          this.ready = true;
          this.reconnectAttempts = 0;
          this.lastActivityAt = Date.now();
          this.startKeepalive();
          const handshakeMs = Math.max(1, Math.round(performance.now() - startMs));
          const telemetry: HandshakeTelemetry = {
            provider: 'gemini-sts',
            regionLabel: this.getRegionLabel(),
            sttHandshakeMs: handshakeMs,
            ttsHandshakeMs: 0,
            handshakeMs,
            totalReadyMs: handshakeMs,
            tcpNoDelayApplied,
            perMessageDeflate: false,
          };
          this.lastTelemetry = telemetry;
          this.emit('telemetry', telemetry);
          resolve(telemetry);
          return;
        }

        if (msg.sessionResumptionUpdate) {
          const update = msg.sessionResumptionUpdate;
          if (
            update.resumable !== false &&
            typeof update.newHandle === 'string' &&
            update.newHandle.trim().length > 0
          ) {
            this.resumptionHandle = update.newHandle.trim();
          }
        }

        if (msg.serverContent) {
          this.handleServerContent(msg.serverContent);
        }

        if (msg.goAway) {
          if (this.started && epoch === this.lifecycleEpoch && !this.goAwayPending) {
            this.goAwayPending = true;
            void this.reconnectNow(true);
          }
          return;
        }
      });

      ws.on('error', (err: Error) => {
        if (this.ws !== ws) return;
        const cleanErr = sanitizeError(err, apiKey);
        if (!settled) {
          fail(cleanErr);
        } else {
          this.emit('error', cleanErr);
        }
      });

      ws.on('close', (code: number, reason: Buffer) => {
        clearTimeout(setupTimeout);
        if (this.cancelPendingConnect === cancel) this.cancelPendingConnect = null;
        if (this.ws !== ws) return;
        this.ws = null;
        this.ready = false;
        this.stopKeepalive();
        this.resetTurnState();
        const reasonStr = redactSecret(reason ? reason.toString('utf8') : '', apiKey);
        if (!settled) {
          fail(new Error(`Gemini Live closed during setup (code ${code}${reasonStr ? `: ${reasonStr}` : ''})`));
          return;
        }
        if (this.started && epoch === this.lifecycleEpoch) {
          if (code === 1008 && /api key|permission|unauthori/i.test(reasonStr)) {
            this.started = false;
            this.emitStatus('error', `Gemini Live authentication failed (${reasonStr || code}).`);
            this.emit('error', new Error(`Gemini Live authentication failed (${reasonStr || code}).`));
            return;
          }
          this.scheduleReconnect();
        }
      });
    });
  }

  private handleServerContent(content: NonNullable<GeminiServerMessage['serverContent']>): void {
    const direction = `auto->${this.targetLanguage}`;

    if (content.inputTranscription?.text) {
      const chunk = content.inputTranscription.text;
      if (this.activeInputFinalized) {
        this.activeInputText = '';
        this.activeInputFinalized = false;
      }
      this.activeInputText += chunk;
      const accumulated = this.activeInputText.trim();
      if (content.inputTranscription.finished) {
        this.activeInputFinalized = true;
        this.emit('inputTranscript', {
          finalText: accumulated,
          interimText: '',
          text: accumulated,
          direction,
          isFinal: true,
        } satisfies TranscriptEvent);
      } else {
        this.emit('inputTranscript', {
          finalText: '',
          interimText: accumulated,
          text: accumulated,
          direction,
          isFinal: false,
        } satisfies TranscriptEvent);
      }
    }

    if (content.outputTranscription?.text) {
      const chunk = content.outputTranscription.text;
      if (this.activeTurnOutputFinalized) {
        this.activeTurnText = '';
        this.activeTurnOutputFinalized = false;
      }
      this.activeTurnText += chunk;
      const accumulated = this.activeTurnText.trim();
      if (content.outputTranscription.finished) {
        this.activeTurnOutputFinalized = true;
        this.emit('outputTranscript', {
          finalText: accumulated,
          interimText: '',
          text: accumulated,
          direction,
          isFinal: true,
        } satisfies TranscriptEvent);
      } else {
        this.emit('outputTranscript', {
          finalText: '',
          interimText: accumulated,
          text: accumulated,
          direction,
          isFinal: false,
        } satisfies TranscriptEvent);
      }
    }

    const parts = content.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const inline = part.inlineData;
        if (!inline?.data) continue;
        if (inline.mimeType && !inline.mimeType.toLowerCase().startsWith('audio/pcm')) continue;
        if (!this.ttsEnabled) continue;

        let pcm: Buffer = Buffer.from(inline.data, 'base64');
        if (this.activeTurnOddCarry) {
          pcm = Buffer.concat([this.activeTurnOddCarry, pcm]);
          this.activeTurnOddCarry = null;
        }
        if (pcm.length % 2 !== 0) {
          this.activeTurnOddCarry = pcm.subarray(pcm.length - 1);
          pcm = pcm.subarray(0, pcm.length - 1);
        }
        if (pcm.length === 0) continue;

        if (!this.activeTurnVoiceStarted) {
          const trimmed = trimLeadingSilencePcm16(pcm);
          this.activeTurnVoiceStarted = trimmed.voiceStarted;
          if (!trimmed.out || trimmed.out.length < 2) continue;
          pcm = trimmed.out;
        }

        if (!this.activeTurnStreamId) {
          this.activeTurnStreamId = `gem-${++this.turnSeq}`;
        }

        const isFirstChunk = !this.activeTurnFirstEmitted;
        this.activeTurnFirstEmitted = true;
        let latencyMs: number | undefined;
        if (isFirstChunk && this.pendingSpeechOnsetMs !== null) {
          const age = Date.now() - this.pendingSpeechOnsetMs;
          if (age >= 50 && age <= 8000) {
            latencyMs = age;
          }
          this.pendingSpeechOnsetMs = null;
        }

        const audioEvt: TranslatedAudioEvent = {
          pcm24k: pcm,
          direction,
          streamId: this.activeTurnStreamId,
          isFirstChunk,
          ...(isFirstChunk
            ? {
                text: this.activeTurnText.trim() || undefined,
                latencyMs,
              }
            : {}),
        };
        this.emit('audio', audioEvt);
      }
    }

    if (content.interrupted) {
      this.emit('interrupted');
    }

    if (content.turnComplete || content.interrupted) {
      if (this.activeInputText.trim() && !this.activeInputFinalized) {
        const inputFinal = this.activeInputText.trim();
        this.emit('inputTranscript', {
          finalText: inputFinal,
          interimText: '',
          text: inputFinal,
          direction,
          isFinal: true,
        } satisfies TranscriptEvent);
      }
      if (this.activeTurnText.trim() && !this.activeTurnOutputFinalized) {
        const outputFinal = this.activeTurnText.trim();
        this.emit('outputTranscript', {
          finalText: outputFinal,
          interimText: '',
          text: outputFinal,
          direction,
          isFinal: true,
        } satisfies TranscriptEvent);
      }
      this.resetTurnState();
    }
  }

  private resetTurnState(): void {
    this.activeTurnStreamId = null;
    this.activeTurnFirstEmitted = false;
    this.activeTurnVoiceStarted = false;
    this.activeTurnOddCarry = null;
    this.activeInputText = '';
    this.activeInputFinalized = false;
    this.activeTurnText = '';
    this.activeTurnOutputFinalized = false;
    this.pendingSpeechOnsetMs = null;
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      if (!this.isWarmed() || !this.ws) return;
      if (Date.now() - this.lastActivityAt < this.keepaliveIntervalMs - 500) return;
      this.lastActivityAt = Date.now();
      try {
        this.ws.send(
          JSON.stringify({
            realtimeInput: {
              mediaChunks: [
                {
                  mimeType: `audio/pcm;rate=${AUDIO_CONFIG.INPUT_SAMPLE_RATE}`,
                  data: SILENT_KEEPALIVE_FRAME.toString('base64'),
                },
              ],
            },
          })
        );
      } catch {}
    }, this.keepaliveIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.started) return;
    const epoch = this.lifecycleEpoch;
    this.clearReconnectTimer();
    this.reconnectAttempts += 1;
    const delay = Math.min(
      GEMINI_CONFIG.RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1),
      GEMINI_CONFIG.RECONNECT_MAX_MS
    );
    this.emitStatus('reconnecting', `Reconnecting Gemini Live in ${Math.round(delay / 1000)}s...`);
    this.reconnectTimer = setTimeout(() => {
      if (!this.started || epoch !== this.lifecycleEpoch) return;
      this.openSocket(epoch)
        .then(() => {
          if (this.started && epoch === this.lifecycleEpoch) {
            this.emitStatus('connected');
          }
        })
        .catch((err) => {
          if (!this.started || epoch !== this.lifecycleEpoch) return;
          this.emit('error', sanitizeError(err, this.config.geminiApiKey || ''));
          this.scheduleReconnect();
        });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private emitStatus(state: ConnectionState, message?: string): void {
    const evt: PoolStatusEvent = {
      targetLanguage: this.targetLanguage,
      state,
      sttConnected: this.ready,
      ttsConnected: this.ready,
      regionLabel: this.lastTelemetry?.regionLabel ?? this.getRegionLabel(),
      handshakeMs: this.lastTelemetry?.handshakeMs,
      message,
    };
    this.emit('status', evt);
  }
}
