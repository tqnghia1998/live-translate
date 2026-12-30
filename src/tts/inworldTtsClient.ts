import { EventEmitter } from 'node:events';
import WebSocket, { ClientOptions } from 'ws';
import {
  AUDIO_CONFIG,
  clampInworldTtsSpeed,
  INWORLD_CONFIG,
  InworldTtsModel,
  LANGUAGE_BCP47,
  normalizeInworldAuthHeader,
  normalizeInworldModel,
  normalizeLanguageCode,
  SONIOX_CONFIG,
  SupportedLanguage,
} from '../config/constants';
import { SmartPhraseBuffer } from '../soniox/phraseBuffer';
import type { WebSocketFactory, WebSocketLike } from '../soniox/sttClient';
import type { SingleDirection } from '../soniox/types';
import { OrderedStreamQueue } from './orderedStreamQueue';
import { INWORLD_TTS_CAPABILITIES, TtsClientLike, TtsUsageEvent, VoiceResolver } from './types';

const WS_OPEN = 1;

export interface InworldTtsClientOptions {
  apiKey: string;
  initialLanguage: SupportedLanguage;
  /** Speaking rate multiplier supported by Inworld TTS-2 (0.5..1.5, default 1.15) */
  speed?: number;
  /** Inworld TTS model (`inworld-tts-2-flash` default or `inworld-tts-2`) */
  model?: InworldTtsModel | string;
  /** Override WebSocket URL */
  wsUrl?: string;
  /** Optional default voice ID override (built-in voice name or custom cloned voice ID) */
  voiceId?: string;
  /** Optional dynamic per-speaker voice ID resolver (for multi-speaker dubbing) */
  voiceResolver?: VoiceResolver;
  /** Override phrase debounce ms (default 220ms) */
  debounceMs?: number;
  /** Override WebSocket ping keepalive interval ms (default 30s) */
  keepaliveIntervalMs?: number;
  /** Optional WebSocket factory for unit testing */
  wsFactory?: WebSocketFactory;
}

interface InworldStatusPayload {
  code?: number;
  message?: string;
}

interface InworldAudioChunkPayload {
  audioContent?: string;
  audio_content?: string;
  usage?: {
    processedCharactersCount?: number;
    processed_characters_count?: number;
    modelId?: string;
    model_id?: string;
  };
}

interface InworldWsResponseMessage {
  result?: {
    contextId?: string;
    context_id?: string;
    audioChunk?: InworldAudioChunkPayload;
    audio_chunk?: InworldAudioChunkPayload;
    contextClosed?: Record<string, unknown>;
    context_closed?: Record<string, unknown>;
    flushCompleted?: Record<string, unknown>;
    flush_completed?: Record<string, unknown>;
    status?: InworldStatusPayload;
  };
  error?: InworldStatusPayload;
}

/**
 * Persistent bidirectional WebSocket client for Inworld Realtime TTS-2
 * (`inworld-tts-2-flash` / `inworld-tts-2`).
 *
 * Uses full message pipelining (`create` + `send_text` + `close_context`) per clause
 * over a single `TCP_NODELAY` WebSocket (`wss://api.inworld.ai/tts/v1/voice:streamBidirectional`)
 * returning raw 24 kHz Int16LE mono PCM with strict FIFO `OrderedStreamQueue` emission.
 */
export class InworldTtsClient extends EventEmitter implements TtsClientLike {
  readonly provider = 'inworld' as const;
  readonly model: InworldTtsModel;
  readonly capabilities = INWORLD_TTS_CAPABILITIES;

  private readonly apiKey: string;
  private readonly initialLanguage: SupportedLanguage;
  private readonly wsUrl: string;
  private readonly voiceOverride?: string;
  private readonly voiceResolver?: VoiceResolver;
  private readonly keepaliveIntervalMs: number;
  private readonly wsFactory: WebSocketFactory;
  private readonly phraseBuffer: SmartPhraseBuffer;
  private readonly queue: OrderedStreamQueue;

  private speed: number;
  private ws: WebSocketLike | null = null;
  private ready = false;
  private closedManually = false;
  private cancelPendingConnect: (() => void) | null = null;
  private lastActivityAt = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private contextSeq = 0;

  constructor(options: InworldTtsClientOptions) {
    super();
    this.apiKey = options.apiKey;
    this.initialLanguage = options.initialLanguage;
    this.speed = this.clampSpeed(options.speed);
    this.model = normalizeInworldModel(options.model);
    this.wsUrl = options.wsUrl || INWORLD_CONFIG.TTS_WS_URL;
    const trimmedVoice = options.voiceId?.trim();
    this.voiceOverride = trimmedVoice || undefined;
    this.voiceResolver = options.voiceResolver;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? INWORLD_CONFIG.KEEPALIVE_INTERVAL_MS;
    this.wsFactory = options.wsFactory ?? ((url, opts) => new WebSocket(url, opts));
    this.queue = new OrderedStreamQueue((evt) => this.emit('audio', evt));

    this.phraseBuffer = new SmartPhraseBuffer({
      maxWords: 8,
      maxCjkChars: 24,
      minClauseWords: 4,
      minClauseCjkChars: 10,
      debounceMs: options.debounceMs ?? 220,
      onFlush: (phrase, lang, onsetWallMs, speaker) => {
        const targetLang = normalizeLanguageCode(lang, this.initialLanguage);
        this.dispatchPhrase(phrase, targetLang, onsetWallMs, speaker);
      },
    });
  }

  isReady(): boolean {
    return this.ready && !this.closedManually && this.ws?.readyState === WS_OPEN;
  }

  async connect(timeoutMs = 12_000): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    if (!this.apiKey.trim()) {
      throw new Error('Missing INWORLD_API_KEY.');
    }

    this.closedManually = false;
    this.cleanupSocket(true);

    const startMs = performance.now();
    const wsOptions: ClientOptions = {
      headers: {
        Authorization: normalizeInworldAuthHeader(this.apiKey),
      },
      perMessageDeflate: false,
      handshakeTimeout: timeoutMs,
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = this.wsFactory(this.wsUrl, wsOptions);
      this.ws = ws;

      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.cancelPendingConnect = null;
          this.cleanupSocket(true);
          reject(new Error(`Timed out connecting to Inworld TTS WebSocket (${this.wsUrl})`));
        }
      }, timeoutMs);

      this.cancelPendingConnect = () => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          this.cancelPendingConnect = null;
          reject(new Error('Inworld TTS WebSocket closed during setup.'));
        }
      };

      ws.on('open', () => {
        if (this.ws !== ws || this.closedManually) {
          try {
            ws.close();
          } catch {
            // Ignore
          }
          if (!settled) {
            settled = true;
            clearTimeout(connectTimer);
            this.cancelPendingConnect = null;
            reject(new Error('Inworld TTS WebSocket closed during setup.'));
          }
          return;
        }
        clearTimeout(connectTimer);
        this.cancelPendingConnect = null;
        const handshakeMs = Math.max(1, Math.round(performance.now() - startMs));
        let tcpNoDelayApplied = false;
        try {
          if (ws._socket?.setNoDelay) {
            ws._socket.setNoDelay(true);
            tcpNoDelayApplied = true;
          }
          if (ws._socket?.setKeepAlive) {
            ws._socket.setKeepAlive(true, 10000);
          }
        } catch {
          // Ignore socket tuning error on mock/non-TCP transports
        }

        this.ready = true;
        this.lastActivityAt = Date.now();
        this.startKeepalive();

        if (!settled) {
          settled = true;
          resolve({ handshakeMs, tcpNoDelayApplied });
        }
        this.emit('ready', { handshakeMs, tcpNoDelayApplied });
      });

      ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
        if (this.ws !== ws) return;
        this.lastActivityAt = Date.now();
        if (isBinary) return;
        const text =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Buffer.from(data as ArrayBuffer).toString('utf8');
        try {
          const msg = JSON.parse(text) as InworldWsResponseMessage;
          this.handleServerMessage(msg);
        } catch {
          // Ignore malformed JSON frame
        }
      });

      ws.on('pong', () => {
        if (this.ws === ws) {
          this.lastActivityAt = Date.now();
        }
      });

      ws.on('error', (err: Error) => {
        if (this.ws !== ws) return;
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          this.cancelPendingConnect = null;
          this.cleanupSocket(true);
          const timedOut = /handshake has timed out/i.test(err.message);
          reject(
            timedOut
              ? new Error(`Timed out connecting to Inworld TTS WebSocket (${this.wsUrl})`)
              : err
          );
          return;
        }
        if (!this.closedManually) {
          this.emit('error', err);
        }
      });

      ws.on('close', (code: number, reasonBuf: Buffer) => {
        if (this.ws !== ws) return;
        clearTimeout(connectTimer);
        this.cancelPendingConnect = null;
        const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
        this.ready = false;
        this.stopKeepalive();
        this.queue.clear();
        this.ws = null;
        if (!settled) {
          settled = true;
          reject(
            new Error(
              `Inworld TTS WebSocket closed during setup (code=${code}${reason ? `, reason=${reason}` : ''})`
            )
          );
          return;
        }
        this.emit('close', { code, reason, manual: this.closedManually });
      });
    });
  }

  sendTextChunk(
    text: string,
    language: SupportedLanguage = this.initialLanguage,
    onsetWallMs?: number,
    speaker?: string
  ): boolean {
    if (!this.isReady() || !text) return false;
    this.phraseBuffer.push(text, language, onsetWallMs, speaker);
    return true;
  }

  flushPendingBuffer(): void {
    if (!this.isReady()) return;
    this.phraseBuffer.flushNow();
  }

  clearPendingBuffer(): void {
    this.phraseBuffer.clear();
  }

  setSpeed(speed: number): void {
    this.speed = this.clampSpeed(speed);
  }

  stopSpeaking(): void {
    this.phraseBuffer.clear();
    if (this.isReady() && this.ws) {
      for (const contextId of this.queue.activeIds()) {
        try {
          this.ws.send(JSON.stringify({ contextId, cancel_context: {} }));
        } catch {
          // Best-effort cancellation
        }
      }
    }
    this.queue.clear();
  }

  close(): void {
    this.closedManually = true;
    this.phraseBuffer.destroy();
    this.queue.clear();
    const cancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (cancel) cancel();
    this.cleanupSocket(true);
  }

  private clampSpeed(speed: number | undefined): number {
    if (typeof speed === 'number' && Number.isFinite(speed)) {
      return clampInworldTtsSpeed(speed);
    }
    return clampInworldTtsSpeed(SONIOX_CONFIG.DEFAULT_TTS_SPEED);
  }

  private dispatchPhrase(
    phrase: string,
    language: SupportedLanguage,
    onsetWallMs?: number,
    speaker?: string
  ): void {
    const trimmed = phrase.trim();
    if (!this.isReady() || !this.ws || !trimmed) return;

    const contextId = `inworld-${++this.contextSeq}`;
    const direction: SingleDirection = `to-${language}`;
    const voiceId =
      (speaker && this.voiceResolver?.(speaker, language)) ||
      this.voiceOverride ||
      INWORLD_CONFIG.DEFAULT_VOICE;

    this.queue.register(contextId, direction, trimmed, onsetWallMs);

    try {
      this.ws.send(
        JSON.stringify({
          contextId,
          create: {
            voiceId,
            modelId: this.model,
            language: LANGUAGE_BCP47[language] || 'en-US',
            autoMode: false,
            audioConfig: {
              audioEncoding: 'PCM',
              sampleRateHertz: AUDIO_CONFIG.OUTPUT_SAMPLE_RATE,
              speakingRate: this.speed,
            },
          },
        })
      );
      this.ws.send(
        JSON.stringify({
          contextId,
          send_text: { text: trimmed },
        })
      );
      this.ws.send(
        JSON.stringify({
          contextId,
          close_context: {},
        })
      );
      this.lastActivityAt = Date.now();
    } catch (err) {
      this.queue.remove(contextId);
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  private handleServerMessage(msg: InworldWsResponseMessage): void {
    if (msg.error) {
      const ws = this.ws;
      const code = msg.error.code ?? 0;
      const errText = msg.error.message || `gRPC status ${code}`;
      if (code === 4) {
        this.emit('idleTimeout', errText);
        if (this.ws === ws) this.closeForReconnect('Idle timeout reconnect');
        return;
      }
      const terminal = code === 16 || code === 7;
      this.emit('error', new Error(`Inworld TTS error${code ? ` (${code})` : ''}: ${errText}`));
      if (!terminal && this.ws === ws) {
        this.closeForReconnect('Protocol error reconnect');
      }
      return;
    }

    const res = msg.result;
    if (!res) return;

    const contextId = res.contextId ?? res.context_id;
    const status = res.status;
    if (status && typeof status.code === 'number' && status.code !== 0) {
      const ws = this.ws;
      const code = status.code;
      const errText = status.message || `gRPC status ${code}`;
      if (contextId) {
        this.queue.markEnded(contextId);
      }
      if (code === 4) {
        if (!contextId) {
          this.emit('idleTimeout', errText);
          if (this.ws === ws) this.closeForReconnect('Idle timeout reconnect');
        }
        return;
      }
      const terminal = code === 16 || code === 7;
      this.emit('error', new Error(`Inworld TTS error (${code}): ${errText}`));
      if (!contextId && !terminal && this.ws === ws) {
        this.closeForReconnect('Protocol error reconnect');
      }
      return;
    }

    if (!contextId) return;

    const chunk = res.audioChunk ?? res.audio_chunk;
    let pcm: Buffer | null = null;
    if (chunk) {
      const processedChars =
        chunk.usage?.processedCharactersCount ?? chunk.usage?.processed_characters_count;
      if (typeof processedChars === 'number' && processedChars > 0) {
        const usageEvt: TtsUsageEvent = {
          provider: 'inworld',
          model: chunk.usage?.modelId ?? chunk.usage?.model_id ?? this.model,
          chars: processedChars,
        };
        this.emit('usage', usageEvt);
      }
      const b64 = chunk.audioContent ?? chunk.audio_content;
      if (typeof b64 === 'string' && b64.length > 0) {
        pcm = Buffer.from(b64, 'base64');
      }
    }

    const ended = Boolean(
      res.contextClosed ?? res.context_closed ?? res.flushCompleted ?? res.flush_completed
    );

    if (pcm || ended) {
      this.queue.pushChunk(contextId, pcm, ended);
    }
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    if (this.keepaliveIntervalMs <= 0) return;

    const pollMs = Math.min(5000, Math.max(250, Math.floor(this.keepaliveIntervalMs / 4)));
    this.keepaliveTimer = setInterval(() => {
      if (!this.isReady() || !this.ws) return;
      if (Date.now() - this.lastActivityAt >= this.keepaliveIntervalMs) {
        try {
          const pingable = this.ws as WebSocketLike & { ping?: () => void };
          if (typeof pingable.ping === 'function') {
            pingable.ping();
            this.lastActivityAt = Date.now();
          }
        } catch {
          // Close handler will trigger reconnect
        }
      }
    }, pollMs);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private closeForReconnect(reason: string): void {
    this.stopKeepalive();
    this.ready = false;
    this.queue.clear();
    const ws = this.ws as (WebSocketLike & { terminate?: () => void }) | null;
    if (!ws) return;
    try {
      if (ws.terminate) ws.terminate();
      else ws.close(1000, reason);
    } catch {
      this.ws = null;
      this.emit('close', { code: 1006, reason, manual: false });
    }
  }

  private cleanupSocket(detachListeners = false): void {
    this.stopKeepalive();
    this.ready = false;
    this.queue.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        if (detachListeners) {
          ws.removeAllListeners();
          // ws emits an async error when close() aborts a pending handshake.
          if (ws.readyState === 0) ws.on('error', () => {});
        }
        if (ws.readyState === 0 || ws.readyState === WS_OPEN) {
          ws.close();
        }
      } catch {
        // Ignore
      }
    }
  }
}
