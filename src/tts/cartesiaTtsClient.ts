import { EventEmitter } from 'node:events';
import WebSocket, { ClientOptions } from 'ws';
import {
  AUDIO_CONFIG,
  CARTESIA_CONFIG,
  normalizeLanguageCode,
  SONIOX_CONFIG,
} from '../config/constants';
import { SmartPhraseBuffer } from '../soniox/phraseBuffer';
import { trimLeadingSilencePcm16, trimTrailingSilencePcm16 } from '../soniox/ttsClient';
import type { WebSocketFactory, WebSocketLike } from '../soniox/sttClient';
import {
  SingleDirection,
  SonioxLanguageCode,
  TranslatedAudioEvent,
} from '../soniox/types';

export interface CartesiaTtsClientOptions {
  apiKey: string;
  initialLanguage: SonioxLanguageCode;
  /** Speaking speed multiplier (Cartesia Sonic-3.6 supports 0.6..1.5; UI clamps 0.7..1.3, default 1.15) */
  speed?: number;
  /** Override Cartesia model ID (default `sonic-3.6`) */
  model?: string;
  /** Override multilingual Cartesia voice UUID (default Paige) */
  voiceId?: string;
  /** Optional dynamic per-speaker voice UUID resolver (for multi-speaker dubbing) */
  voiceResolver?: (speakerId: string, language: SonioxLanguageCode) => string | undefined;
  /** Override WebSocket URL */
  wsUrl?: string;
  /** Override Cartesia-Version header / query value */
  apiVersion?: string;
  /** Override phrase debounce ms (default 260ms for full-sentence quality) */
  debounceMs?: number;
  /** Override keepalive ping interval ms (default 15s) */
  keepaliveIntervalMs?: number;
  /** Optional WebSocket factory for unit testing */
  wsFactory?: WebSocketFactory;
}

interface ActiveCartesiaContext {
  contextId: string;
  direction: SingleDirection;
  text: string;
  onsetWallMs?: number;
  firstAudioReceivedWallMs?: number;
  bufferedChunks: Buffer[];
  ended: boolean;
  voiceStarted: boolean;
  firstEmitted: boolean;
  timeoutHandle: NodeJS.Timeout;
}

interface PendingCartesiaPhrase {
  text: string;
  language: SonioxLanguageCode;
  onsetWallMs?: number;
  resolvedVoiceId: string;
}

interface CartesiaServerMessage {
  type?: 'chunk' | 'done' | 'error' | 'timestamps' | string;
  context_id?: string;
  data?: string;
  done?: boolean;
  status_code?: number;
  error?: string;
  message?: string;
}

const WS_OPEN = 1;
const CONTEXT_TIMEOUT_MS = 20_000;
/** Standard Cartesia subscription allows 2 concurrent WebSocket contexts; queue overflow locally to avoid 429 drops. */
const MAX_IN_FLIGHT_CONTEXTS = 2;
const MAX_PENDING_QUEUE = 6;

const TERMINAL_PUNCT_RE = /[.!?。！？]["'”’»）)]*$/;
const DANGLING_CLAUSE_PUNCT_RE = /[,，、;；:：]+$/;

/**
 * Cartesia Sonic 3.6 relies on clear terminal punctuation on self-contained `continue: false` chunks;
 * dangling commas or unpunctuated clauses can cause end-of-phrase stretching or repetition loops.
 */
function normalizeCartesiaTranscript(text: string, language: SonioxLanguageCode): string {
  const cleaned = text.trim();
  if (!cleaned) return '';
  if (TERMINAL_PUNCT_RE.test(cleaned)) return cleaned;
  const period = language === 'zh' || language === 'ja' ? '。' : '.';
  if (DANGLING_CLAUSE_PUNCT_RE.test(cleaned)) {
    return cleaned.replace(DANGLING_CLAUSE_PUNCT_RE, period);
  }
  return cleaned + period;
}

/**
 * Persistent pipelined WebSocket client for Cartesia Sonic 3.6 (`wss://api.cartesia.ai/tts/websocket`).
 *
 * - Streams 24 kHz `pcm_s16le` raw mono audio directly into the renderer AudioWorklet.
 * - Buffers complete sentences or substantial clauses via `SmartPhraseBuffer` and sends each on its own
 *   self-contained `context_id` (`continue: false`) over one warm WebSocket — avoiding continuation
 *   boundary word repetitions while pipelining back-to-back sentences concurrently.
 * - Preserves strict FIFO `contextOrder` emission across concurrent contexts and sends `cancel: true`
 *   when interrupted or stopped.
 */
export class CartesiaTtsClient extends EventEmitter {
  private readonly apiKey: string;
  private readonly initialLanguage: SonioxLanguageCode;
  private readonly model: string;
  private readonly voiceId: string;
  private readonly voiceResolver?: (
    speakerId: string,
    language: SonioxLanguageCode
  ) => string | undefined;
  private readonly wsUrl: string;
  private readonly apiVersion: string;
  private readonly keepaliveIntervalMs: number;
  private readonly wsFactory: WebSocketFactory;
  private readonly phraseBuffer: SmartPhraseBuffer;

  private speed: number;
  private ws: WebSocketLike | null = null;
  private ready = false;
  private closedManually = false;
  private lastActivityAt = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;

  private contextSeq = 0;
  private contextOrder: string[] = [];
  private activeContexts = new Map<string, ActiveCartesiaContext>();
  private pendingQueue: PendingCartesiaPhrase[] = [];
  private cancelPendingConnect: (() => void) | null = null;

  constructor(options: CartesiaTtsClientOptions) {
    super();
    this.apiKey = options.apiKey.trim();
    this.initialLanguage = options.initialLanguage;
    this.speed = this.clampSpeed(options.speed);
    this.model = options.model || CARTESIA_CONFIG.TTS_MODEL;
    this.voiceId = (options.voiceId || CARTESIA_CONFIG.DEFAULT_VOICE_ID).trim();
    this.voiceResolver = options.voiceResolver;
    this.apiVersion = options.apiVersion || CARTESIA_CONFIG.API_VERSION;
    this.wsUrl = options.wsUrl || CARTESIA_CONFIG.TTS_WS_URL;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? CARTESIA_CONFIG.KEEPALIVE_INTERVAL_MS;
    this.wsFactory =
      options.wsFactory ??
      ((url: string, wsOptions: ClientOptions) =>
        new WebSocket(url, wsOptions) as unknown as WebSocketLike);

    // Quality-first full-sentence / substantial-clause buffering:
    // feeds complete sentences (or substantial >=5-word clauses) to Cartesia Sonic 3.6 with clean
    // terminal punctuation so intonation is natural with zero mid-word chops, zero loops, and zero 429 drops.
    this.phraseBuffer = new SmartPhraseBuffer({
      maxWords: 12,
      maxCjkChars: 32,
      minClauseWords: 5,
      minClauseCjkChars: 12,
      debounceMs: options.debounceMs ?? 260,
      onFlush: (phrase, lang, onsetWallMs, speaker) => {
        const targetLang = normalizeLanguageCode(lang, this.initialLanguage);
        this.enqueueOrDispatch(phrase, targetLang, onsetWallMs, speaker);
      },
    });
  }

  isReady(): boolean {
    return this.ready && !this.closedManually && this.ws?.readyState === WS_OPEN;
  }

  setSpeed(speed: number): void {
    this.speed = this.clampSpeed(speed);
  }

  async connect(timeoutMs = 12_000): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    if (!this.apiKey) {
      throw new Error('Missing CARTESIA_API_KEY. Set it in .env or Settings.');
    }

    this.closedManually = false;
    this.cleanupSocket(true);

    const connectStartMs = performance.now();
    let tcpNoDelayApplied = false;

    const separator = this.wsUrl.includes('?') ? '&' : '?';
    const fullUrl = `${this.wsUrl}${separator}cartesia_version=${encodeURIComponent(this.apiVersion)}`;

    const wsOptions: ClientOptions = {
      perMessageDeflate: false,
      handshakeTimeout: timeoutMs,
      headers: {
        'X-API-Key': this.apiKey,
        'Cartesia-Version': this.apiVersion,
      },
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = this.wsFactory(fullUrl, wsOptions);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.cancelPendingConnect = null;
          this.cleanupSocket(true);
          reject(new Error(`Timed out connecting to Cartesia TTS WebSocket (${this.wsUrl})`));
        }
      }, timeoutMs);

      this.cancelPendingConnect = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.cancelPendingConnect = null;
          reject(new Error('Cartesia TTS WebSocket closed during setup.'));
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
            clearTimeout(timer);
            this.cancelPendingConnect = null;
            reject(new Error('Cartesia TTS WebSocket closed during setup.'));
          }
          return;
        }
        const handshakeMs = Math.round(performance.now() - connectStartMs);
        const rawSocket = ws._socket;
        if (rawSocket && typeof rawSocket.setNoDelay === 'function') {
          rawSocket.setNoDelay(true);
          tcpNoDelayApplied = true;
        }
        if (rawSocket && typeof rawSocket.setKeepAlive === 'function') {
          rawSocket.setKeepAlive(true, 15_000);
        }

        this.ready = true;
        this.lastActivityAt = Date.now();
        this.startKeepalive();

        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.cancelPendingConnect = null;
          resolve({ handshakeMs, tcpNoDelayApplied });
        }
      });

      ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
        if (this.ws !== ws || isBinary) return;
        const text = typeof data === 'string' ? data : data.toString('utf8');
        try {
          const msg = JSON.parse(text) as CartesiaServerMessage;
          this.handleServerMessage(msg);
        } catch {
          // Ignore malformed JSON frame
        }
      });

      ws.on('error', (err: Error) => {
        if (this.ws !== ws) return;
        const msg = err?.message || String(err);
        const normalizedErr = /\b402\b/.test(msg)
          ? new Error('Cartesia credits exhausted (HTTP 402). Top up at play.cartesia.ai or switch Voice Engine to Soniox.')
          : err;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.cancelPendingConnect = null;
          this.cleanupSocket(true);
          reject(normalizedErr);
        } else if (!this.closedManually) {
          this.emit('error', normalizedErr);
        }
      });

      ws.on('close', (code: number, reasonBuf: Buffer) => {
        if (this.ws !== ws) return;
        const reason = reasonBuf?.toString('utf8') || '';
        this.ready = false;
        this.stopKeepalive();
        this.clearActiveContexts(false);
        this.ws = null;

        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.cancelPendingConnect = null;
          reject(new Error(`Cartesia TTS WebSocket closed before open (${code}): ${reason}`));
          return;
        }

        this.emit('close', { code, reason, manual: this.closedManually });
      });
    });
  }

  sendTextChunk(
    text: string,
    language?: SonioxLanguageCode,
    onsetWallMs?: number,
    speaker?: string
  ): boolean {
    if (!this.isReady() || !text) return false;
    const lang = language ?? this.initialLanguage;
    this.phraseBuffer.push(text, lang, onsetWallMs, speaker);
    return true;
  }

  flushPendingBuffer(): void {
    if (!this.isReady()) return;
    this.phraseBuffer.flushNow();
  }

  clearPendingBuffer(): void {
    this.phraseBuffer.clear();
    this.pendingQueue = [];
  }

  stopSpeaking(): void {
    this.phraseBuffer.clear();
    this.clearActiveContexts(true);
  }

  close(): void {
    this.closedManually = true;
    this.stopKeepalive();
    this.phraseBuffer.destroy();
    this.clearActiveContexts(true);
    const cancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (cancel) cancel();
    this.cleanupSocket(true);
  }

  private clampSpeed(speed?: number): number {
    if (typeof speed === 'number' && Number.isFinite(speed)) {
      return Math.max(0.7, Math.min(1.3, Math.round(speed * 100) / 100));
    }
    return SONIOX_CONFIG.DEFAULT_TTS_SPEED;
  }

  private createContext(
    language: SonioxLanguageCode,
    text: string,
    onsetWallMs?: number
  ): ActiveCartesiaContext {
    const contextId = `ctx-${++this.contextSeq}`;
    const timeoutHandle = setTimeout(() => {
      const ctx = this.activeContexts.get(contextId);
      if (ctx) {
        ctx.ended = true;
        this.drainOrderedContexts();
      }
    }, CONTEXT_TIMEOUT_MS);

    const ctx: ActiveCartesiaContext = {
      contextId,
      direction: `to-${language}`,
      text,
      onsetWallMs,
      bufferedChunks: [],
      ended: false,
      voiceStarted: false,
      firstEmitted: false,
      timeoutHandle,
    };
    this.activeContexts.set(contextId, ctx);
    this.contextOrder.push(contextId);
    return ctx;
  }

  private enqueueOrDispatch(
    text: string,
    language: SonioxLanguageCode,
    onsetWallMs?: number,
    speaker?: string
  ): void {
    const cleaned = text.trim();
    if (!cleaned || !this.isReady() || !this.ws) return;
    const resolvedVoiceId =
      (speaker && this.voiceResolver?.(speaker, language)) || this.voiceId;
    if (this.activeContexts.size >= MAX_IN_FLIGHT_CONTEXTS) {
      this.pendingQueue.push({ text: cleaned, language, onsetWallMs, resolvedVoiceId });
      if (this.pendingQueue.length > MAX_PENDING_QUEUE) {
        this.pendingQueue.splice(0, this.pendingQueue.length - MAX_PENDING_QUEUE);
      }
      return;
    }
    this.dispatchChunk(cleaned, language, onsetWallMs, resolvedVoiceId);
  }

  private drainPendingQueue(): void {
    while (
      this.pendingQueue.length > 0 &&
      this.activeContexts.size < MAX_IN_FLIGHT_CONTEXTS &&
      this.isReady() &&
      this.ws
    ) {
      const next = this.pendingQueue.shift()!;
      this.dispatchChunk(next.text, next.language, next.onsetWallMs, next.resolvedVoiceId);
    }
  }

  private dispatchChunk(
    text: string,
    language: SonioxLanguageCode,
    onsetWallMs?: number,
    resolvedVoiceId?: string
  ): void {
    if (!this.isReady() || !this.ws) return;
    const cleaned = text.trim();
    if (!cleaned) return;

    // Send each full sentence / substantial clause on its own self-contained context_id (`continue: false`).
    // Pipelined (up to MAX_IN_FLIGHT_CONTEXTS=2 concurrently) across one persistent WebSocket with strict
    // FIFO `contextOrder` emission and clean terminal punctuation so Sonic 3.6 never loops or hits 429 limits.
    const ctx = this.createContext(language, cleaned, onsetWallMs);
    const transcript = normalizeCartesiaTranscript(cleaned, language);
    const voiceId = resolvedVoiceId || this.voiceId;

    const payload = {
      model_id: this.model,
      transcript,
      voice: {
        mode: 'id',
        id: voiceId,
      },
      language,
      output_format: {
        container: 'raw',
        encoding: 'pcm_s16le',
        sample_rate: AUDIO_CONFIG.OUTPUT_SAMPLE_RATE,
      },
      context_id: ctx.contextId,
      continue: false,
      generation_config: {
        speed: this.speed,
        volume: 1.0,
      },
    };

    try {
      this.ws.send(JSON.stringify(payload));
      this.lastActivityAt = Date.now();
    } catch (err) {
      clearTimeout(ctx.timeoutHandle);
      this.activeContexts.delete(ctx.contextId);
      this.contextOrder = this.contextOrder.filter((id) => id !== ctx.contextId);
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  private resetContextTimeout(ctx: ActiveCartesiaContext): void {
    clearTimeout(ctx.timeoutHandle);
    ctx.timeoutHandle = setTimeout(() => {
      const active = this.activeContexts.get(ctx.contextId);
      if (active) {
        active.ended = true;
        this.drainOrderedContexts();
      }
    }, CONTEXT_TIMEOUT_MS);
  }

  private handleServerMessage(msg: CartesiaServerMessage): void {
    this.lastActivityAt = Date.now();

    if (msg.type === 'error' || msg.error || (typeof msg.status_code === 'number' && msg.status_code >= 400)) {
      const errText = msg.error || msg.message || `Cartesia TTS error ${msg.status_code ?? ''}`;
      if (msg.status_code === 408) {
        this.emit('idleTimeout', errText);
        this.closeForReconnect();
        return;
      }
      if (msg.status_code === 402 || /\b402\b/.test(errText)) {
        this.emit('creditsExhausted', errText);
        return;
      }
      this.emit('error', new Error(`Cartesia TTS error: ${errText}`));
      if (msg.context_id) {
        const ctx = this.activeContexts.get(msg.context_id);
        if (ctx) {
          ctx.ended = true;
          this.drainOrderedContexts();
        }
      }
      return;
    }

    const contextId = msg.context_id;
    if (!contextId) return;
    const ctx = this.activeContexts.get(contextId);
    if (!ctx) return;

    this.resetContextTimeout(ctx);

    if (msg.type === 'chunk' && typeof msg.data === 'string' && msg.data.length > 0) {
      let pcm: Buffer | null = Buffer.from(msg.data, 'base64');
      if (pcm.length >= 2) {
        if (!ctx.voiceStarted) {
          const trimmed = trimLeadingSilencePcm16(pcm);
          pcm = trimmed.out;
          ctx.voiceStarted = trimmed.voiceStarted;
        }
        if (pcm && pcm.length >= 2) {
          if (ctx.firstAudioReceivedWallMs === undefined) {
            ctx.firstAudioReceivedWallMs = Date.now();
          }
          ctx.bufferedChunks.push(pcm);
        }
      }
    }

    if (msg.type === 'done' || msg.done === true) {
      ctx.ended = true;
    }

    this.drainOrderedContexts();
  }

  private drainOrderedContexts(): void {
    while (this.contextOrder.length > 0) {
      const headId = this.contextOrder[0];
      const ctx = this.activeContexts.get(headId);
      if (!ctx) {
        this.contextOrder.shift();
        continue;
      }

      if (ctx.bufferedChunks.length > 0) {
        const lastIdx = ctx.bufferedChunks.length - 1;
        for (let i = 0; i < ctx.bufferedChunks.length; i++) {
          let chunk: Buffer | null = ctx.bufferedChunks[i];
          if (ctx.ended && i === lastIdx) {
            chunk = trimTrailingSilencePcm16(chunk);
          }
          if (!chunk || chunk.length < 2) continue;

          const isFirstChunk = !ctx.firstEmitted;
          ctx.firstEmitted = true;
          let latencyMs: number | undefined;
          if (isFirstChunk && typeof ctx.onsetWallMs === 'number') {
            // Measure true STT+TTS latency at chunk arrival (never double-count FIFO head-of-line wait!)
            const recvWallMs = ctx.firstAudioReceivedWallMs ?? Date.now();
            const elapsed = Math.max(0, recvWallMs - ctx.onsetWallMs);
            if (elapsed >= 250 && elapsed <= 8000) {
              latencyMs = elapsed;
            }
          }

          const evt: TranslatedAudioEvent = {
            pcm24k: chunk,
            direction: ctx.direction,
            streamId: ctx.contextId,
            isFirstChunk,
            text: isFirstChunk ? ctx.text : undefined,
            latencyMs,
          };
          this.emit('audio', evt);
        }
        ctx.bufferedChunks = [];
      }

      if (ctx.ended) {
        clearTimeout(ctx.timeoutHandle);
        this.activeContexts.delete(headId);
        this.contextOrder.shift();
      } else {
        break;
      }
    }
    this.drainPendingQueue();
  }

  private clearActiveContexts(sendCancel: boolean): void {
    if (sendCancel && this.isReady() && this.ws) {
      for (const id of this.contextOrder) {
        try {
          this.ws.send(JSON.stringify({ context_id: id, cancel: true }));
        } catch {
          // Ignore
        }
      }
    }
    for (const ctx of this.activeContexts.values()) {
      clearTimeout(ctx.timeoutHandle);
    }
    this.activeContexts.clear();
    this.contextOrder = [];
    this.pendingQueue = [];
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    if (this.keepaliveIntervalMs <= 0) return;

    const pollMs = Math.max(1000, Math.min(Math.floor(this.keepaliveIntervalMs / 2), 5000));
    this.keepaliveTimer = setInterval(() => {
      if (!this.isReady() || !this.ws) return;
      if (this.activeContexts.size > 0) return;
      const idleMs = Date.now() - this.lastActivityAt;
      if (idleMs >= this.keepaliveIntervalMs) {
        try {
          const rawWs = this.ws as unknown as { ping?: () => void };
          if (typeof rawWs.ping === 'function') {
            rawWs.ping();
            this.lastActivityAt = Date.now();
          }
        } catch {
          // Close/error handler will trigger reconnect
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

  /**
   * Close a timed-out/idle socket while preserving the `close` event so the pipeline's
   * automatic reconnect handler fires cleanly without leaking context timers.
   */
  private closeForReconnect(): void {
    this.ready = false;
    this.stopKeepalive();
    this.clearActiveContexts(false);
    const ws = this.ws;
    if (!ws) return;
    try {
      if (ws.readyState === 0 || ws.readyState === WS_OPEN) {
        ws.close(1000, 'Idle timeout reconnect');
        return;
      }
    } catch {
      // Fall through to manual close emit
    }
    this.ws = null;
    this.emit('close', { code: 1000, reason: 'Idle timeout reconnect', manual: this.closedManually });
  }

  private cleanupSocket(detachListeners = false): void {
    this.ready = false;
    this.stopKeepalive();
    this.clearActiveContexts(false);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        if (detachListeners) {
          ws.removeAllListeners();
        }
        if (ws.readyState === 0 || ws.readyState === WS_OPEN) {
          ws.close(1000, 'Client closing');
        }
      } catch {
        // Ignore
      }
    }
  }
}
