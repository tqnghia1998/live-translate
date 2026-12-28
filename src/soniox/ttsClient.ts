import { EventEmitter } from 'node:events';
import WebSocket, { ClientOptions } from 'ws';
import { AUDIO_CONFIG, LANGUAGE_VOICES, normalizeLanguageCode, SONIOX_CONFIG } from '../config/constants';
import { SmartPhraseBuffer } from './phraseBuffer';
import type { WebSocketFactory, WebSocketLike } from './sttClient';
import { SingleDirection, SonioxLanguageCode, TranslatedAudioEvent } from './types';

const WS_OPEN = 1;
const SILENCE_THRESHOLD_INT16 = 220; // ~ -43.5 dBFS (pure digital silence/breath floor)
const MIN_TRIM_SAMPLES = 480; // 20ms at 24kHz (leaves tiny synthetic test buffers untouched)
const LEAD_KEEP_SAMPLES = 240; // 10ms natural lead-in
const LEAD_FADE_SAMPLES = 96; // 4ms anti-click fade-in
const TRAIL_KEEP_SAMPLES = 480; // 20ms natural trailing breath
const TRAIL_FADE_SAMPLES = 144; // 6ms anti-click fade-out

export function trimLeadingSilencePcm16(pcm: Buffer): { out: Buffer | null; voiceStarted: boolean } {
  const n = Math.floor(pcm.length / 2);
  let firstSound = -1;
  for (let i = 0; i < n; i++) {
    if (Math.abs(pcm.readInt16LE(i * 2)) > SILENCE_THRESHOLD_INT16) {
      firstSound = i;
      break;
    }
  }
  if (firstSound < 0) return { out: null, voiceStarted: false };
  if (n < MIN_TRIM_SAMPLES) return { out: pcm, voiceStarted: true };
  const start = Math.max(0, firstSound - LEAD_KEEP_SAMPLES);
  if (start === 0) return { out: pcm, voiceStarted: true };
  const trimmed = Buffer.from(pcm.subarray(start * 2));
  const fadeLen = Math.min(LEAD_FADE_SAMPLES, Math.floor(trimmed.length / 2));
  for (let i = 0; i < fadeLen; i++) {
    const gain = i / fadeLen;
    trimmed.writeInt16LE(Math.round(trimmed.readInt16LE(i * 2) * gain), i * 2);
  }
  return { out: trimmed, voiceStarted: true };
}

export function trimTrailingSilencePcm16(pcm: Buffer): Buffer | null {
  const n = Math.floor(pcm.length / 2);
  if (n < MIN_TRIM_SAMPLES) return pcm;
  let lastSound = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (Math.abs(pcm.readInt16LE(i * 2)) > SILENCE_THRESHOLD_INT16) {
      lastSound = i;
      break;
    }
  }
  if (lastSound < 0) return null;
  const end = Math.min(n, lastSound + 1 + TRAIL_KEEP_SAMPLES);
  if (end >= n) return pcm;
  const trimmed = Buffer.from(pcm.subarray(0, end * 2));
  const outSamples = Math.floor(trimmed.length / 2);
  const fadeLen = Math.min(TRAIL_FADE_SAMPLES, outSamples);
  for (let i = 0; i < fadeLen; i++) {
    const idx = outSamples - fadeLen + i;
    const gain = (fadeLen - 1 - i) / fadeLen;
    trimmed.writeInt16LE(Math.round(trimmed.readInt16LE(idx * 2) * gain), idx * 2);
  }
  return trimmed;
}

export interface SonioxTtsClientOptions {
  apiKey: string;
  initialLanguage: SonioxLanguageCode;
  /** Speaking speed multiplier supported by Soniox tts-rt-v2 (0.7..1.3, default 1.0) */
  speed?: number;
  /** Override TTS model (default `tts-rt-v2`) */
  model?: string;
  /** Override WebSocket URL */
  wsUrl?: string;
  /** Override per-language voice names (defaults to LANGUAGE_VOICES) */
  voices?: Partial<Record<SonioxLanguageCode, string>>;
  /** Optional dynamic per-speaker voice name resolver (for multi-speaker dubbing) */
  voiceResolver?: (speakerId: string, language: SonioxLanguageCode) => string | undefined;
  /** Override phrase debounce ms (default 220ms) */
  debounceMs?: number;
  /** Override keepalive interval ms (default 10s) */
  keepaliveIntervalMs?: number;
  /** Optional WebSocket factory for unit testing */
  wsFactory?: WebSocketFactory;
}

interface ActiveTtsStream {
  streamId: string;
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

interface SonioxTtsResponseMessage {
  stream_id?: string;
  audio?: string;
  audio_end?: boolean;
  terminated?: boolean;
  error_code?: number;
  error_message?: string;
  error_type?: string;
}

/**
 * Persistent pipelined WebSocket client for Soniox Real-Time TTS (`tts-rt-v2`).
 *
 * Streams natural clauses via `SmartPhraseBuffer` with a fresh `stream_id` + `text_end: true`
 * per clause over a single warm `TCP_NODELAY` WebSocket (`~420ms` warm TTFA, 0% local CPU).
 * Multiple clauses synthesize concurrently on Soniox GPUs and emit strictly in order so
 * back-to-back clauses have zero inter-clause gap.
 */
export class SonioxTtsClient extends EventEmitter {
  private readonly apiKey: string;
  private readonly initialLanguage: SonioxLanguageCode;
  private readonly model: string;
  private readonly wsUrl: string;
  private readonly voices: Record<SonioxLanguageCode, string>;
  private readonly voiceResolver?: (
    speakerId: string,
    language: SonioxLanguageCode
  ) => string | undefined;
  private readonly keepaliveIntervalMs: number;
  private readonly wsFactory: WebSocketFactory;
  private readonly phraseBuffer: SmartPhraseBuffer;

  private speed: number;
  private ws: WebSocketLike | null = null;
  private ready = false;
  private closedManually = false;
  private cancelPendingConnect: (() => void) | null = null;
  private lastActivityAt = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private streamSeq = 0;
  private streamOrder: string[] = [];
  private activeStreams = new Map<string, ActiveTtsStream>();

  constructor(options: SonioxTtsClientOptions) {
    super();
    this.apiKey = options.apiKey;
    this.initialLanguage = options.initialLanguage;
    this.speed = this.clampSpeed(options.speed);
    this.model = options.model || SONIOX_CONFIG.TTS_MODEL;
    this.wsUrl = options.wsUrl || SONIOX_CONFIG.TTS_WS_URL;
    this.voices = { ...LANGUAGE_VOICES, ...options.voices };
    this.voiceResolver = options.voiceResolver;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? SONIOX_CONFIG.KEEPALIVE_INTERVAL_MS;
    this.wsFactory = options.wsFactory ?? ((url, opts) => new WebSocket(url, opts));

    // Quality-first full-sentence / grammatical-clause buffering:
    // keeps short phrases ("Oh,", "In my opinion,") intact while splitting long run-on sentences
    // cleanly at full clauses (>= 4 words) so prosody is natural and lip-sync stays tight.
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
    this.closedManually = false;
    this.cleanupSocket(true);

    const startMs = performance.now();
    const wsOptions: ClientOptions = {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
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
          reject(new Error(`Timed out connecting to Soniox TTS WebSocket (${this.wsUrl})`));
        }
      }, timeoutMs);

      this.cancelPendingConnect = () => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          this.cancelPendingConnect = null;
          reject(new Error('Soniox TTS WebSocket closed during setup.'));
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
            reject(new Error('Soniox TTS WebSocket closed during setup.'));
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
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (buf.length > 0 && this.streamOrder.length > 0) {
            this.handleStreamChunk(this.streamOrder[0], buf, false);
          }
          return;
        }
        const text =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Buffer.from(data as ArrayBuffer).toString('utf8');
        try {
          const msg = JSON.parse(text) as SonioxTtsResponseMessage;
          this.handleServerMessage(msg);
        } catch {
          // Ignore malformed JSON frame
        }
      });

      ws.on('error', (err: Error) => {
        if (this.ws !== ws) return;
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          this.cancelPendingConnect = null;
          this.cleanupSocket(true);
          reject(err);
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
        this.clearActiveStreams();
        this.ws = null;
        if (!settled) {
          settled = true;
          reject(
            new Error(
              `Soniox TTS WebSocket closed during setup (code=${code}${reason ? `, reason=${reason}` : ''})`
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
    language: SonioxLanguageCode = this.initialLanguage,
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

  /** Discard only un-dispatched pending phrase fragments (keeps active audio streams finishing smoothly) */
  clearPendingBuffer(): void {
    this.phraseBuffer.clear();
  }

  setSpeed(speed: number): void {
    this.speed = this.clampSpeed(speed);
  }

  stopSpeaking(): void {
    this.phraseBuffer.clear();
    this.clearActiveStreams();
  }

  close(): void {
    this.closedManually = true;
    this.phraseBuffer.destroy();
    this.clearActiveStreams();
    const cancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (cancel) cancel();
    this.cleanupSocket(true);
  }

  private clampSpeed(speed: number | undefined): number {
    if (typeof speed === 'number' && Number.isFinite(speed)) {
      return Number(Math.max(0.7, Math.min(1.3, speed)).toFixed(2));
    }
    return SONIOX_CONFIG.DEFAULT_TTS_SPEED;
  }

  private dispatchPhrase(
    phrase: string,
    language: SonioxLanguageCode,
    onsetWallMs?: number,
    speaker?: string
  ): void {
    if (!this.isReady() || !this.ws || !phrase.trim()) return;

    const streamId = `tts-${++this.streamSeq}`;
    const direction: SingleDirection = `to-${language}`;
    const voice =
      (speaker && this.voiceResolver?.(speaker, language)) ||
      this.voices[language] ||
      LANGUAGE_VOICES.en;

    // Guard against a wedged stream stalling later pipelined clauses
    const timeoutHandle = setTimeout(() => {
      const stale = this.activeStreams.get(streamId);
      if (stale) {
        stale.ended = true;
        this.flushOrderedStreams();
      }
    }, 12_000);

    const stream: ActiveTtsStream = {
      streamId,
      direction,
      text: phrase.trim(),
      onsetWallMs,
      bufferedChunks: [],
      ended: false,
      voiceStarted: false,
      firstEmitted: false,
      timeoutHandle,
    };

    this.activeStreams.set(streamId, stream);
    this.streamOrder.push(streamId);

    try {
      this.ws.send(
        JSON.stringify({
          model: this.model,
          stream_id: streamId,
          language,
          voice,
          audio_format: 'pcm_s16le',
          sample_rate: AUDIO_CONFIG.OUTPUT_SAMPLE_RATE,
          speed: this.speed,
          reduce_silence: true,
        })
      );
      this.ws.send(
        JSON.stringify({
          stream_id: streamId,
          text: phrase,
          text_end: true,
        })
      );
      this.lastActivityAt = Date.now();
    } catch (err) {
      clearTimeout(timeoutHandle);
      this.activeStreams.delete(streamId);
      this.streamOrder = this.streamOrder.filter((id) => id !== streamId);
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  private resetStreamTimeout(stream: ActiveTtsStream): void {
    clearTimeout(stream.timeoutHandle);
    stream.timeoutHandle = setTimeout(() => {
      const stale = this.activeStreams.get(stream.streamId);
      if (stale) {
        stale.ended = true;
        this.flushOrderedStreams();
      }
    }, 15_000);
  }

  private handleServerMessage(msg: SonioxTtsResponseMessage): void {
    if (msg.error_message || msg.error_code || msg.error_type) {
      const ws = this.ws;
      const timedOut = msg.error_code === 408 || msg.error_type === 'request_timeout';
      // A stream ID scopes the failure to that clause, even if it already expired locally.
      const stream = msg.stream_id ? this.activeStreams.get(msg.stream_id) : undefined;
      if (stream) {
        stream.ended = true;
        this.flushOrderedStreams();
      }
      if (timedOut) {
        if (!msg.stream_id) {
          this.emit('idleTimeout', msg.error_message || 'TTS request timeout.');
          if (this.ws === ws) this.closeForReconnect('Idle timeout reconnect');
        }
        return;
      }
      const errText = msg.error_message || msg.error_type || `TTS error ${msg.error_code ?? ''}`;
      const terminalCode = msg.error_code === 401 || msg.error_code === 402 || msg.error_code === 403;
      const terminal = terminalCode || /\b(?:401|402|403)\b|unauthori[sz]ed|invalid api key|credits exhausted/i.test(errText);
      this.emit('error', new Error(`Soniox TTS error${terminalCode ? ` (${msg.error_code})` : ''}: ${errText}`));
      if (!msg.stream_id && !terminal && this.ws === ws) {
        this.closeForReconnect('Protocol error reconnect');
      }
      return;
    }

    const streamId = msg.stream_id;
    if (!streamId) return;

    const pcm =
      typeof msg.audio === 'string' && msg.audio.length > 0
        ? Buffer.from(msg.audio, 'base64')
        : null;
    const ended = msg.audio_end === true || msg.terminated === true;

    this.handleStreamChunk(streamId, pcm, ended);
  }

  private handleStreamChunk(streamId: string, pcm: Buffer | null, ended: boolean): void {
    const stream = this.activeStreams.get(streamId);
    if (!stream) return;

    this.resetStreamTimeout(stream);

    if (pcm && pcm.length > 0) {
      let processed: Buffer | null = pcm;
      if (!stream.voiceStarted) {
        const lead = trimLeadingSilencePcm16(processed);
        stream.voiceStarted = lead.voiceStarted;
        processed = lead.out;
      }
      if (processed && processed.length > 0 && ended) {
        processed = trimTrailingSilencePcm16(processed);
      }
      if (processed && processed.length > 0) {
        if (stream.firstAudioReceivedWallMs === undefined) {
          stream.firstAudioReceivedWallMs = Date.now();
        }
        stream.bufferedChunks.push(processed);
      }
    }
    if (ended) {
      stream.ended = true;
    }

    this.flushOrderedStreams();
  }

  private flushOrderedStreams(): void {
    while (this.streamOrder.length > 0) {
      const headId = this.streamOrder[0];
      const head = this.activeStreams.get(headId);
      if (!head) {
        this.streamOrder.shift();
        continue;
      }

      while (head.bufferedChunks.length > 0) {
        const chunk = head.bufferedChunks.shift()!;
        const isFirstChunk = !head.firstEmitted;
        let latencyMs: number | undefined;
        if (isFirstChunk) {
          head.firstEmitted = true;
          if (typeof head.onsetWallMs === 'number') {
            // Measure true STT+TTS latency at chunk arrival (never double-count FIFO head-of-line wait!)
            const recvWallMs = head.firstAudioReceivedWallMs ?? Date.now();
            const elapsed = Math.max(0, recvWallMs - head.onsetWallMs);
            if (elapsed >= 350 && elapsed <= 8000) {
              latencyMs = elapsed;
            }
          }
        }
        const evt: TranslatedAudioEvent = {
          pcm24k: chunk,
          direction: head.direction,
          streamId: head.streamId,
          isFirstChunk,
          text: isFirstChunk ? head.text : undefined,
          latencyMs,
        };
        this.emit('audio', evt);
      }

      if (head.ended) {
        clearTimeout(head.timeoutHandle);
        this.activeStreams.delete(headId);
        this.streamOrder.shift();
        continue;
      }

      // Head stream is still receiving chunks; keep subsequent pipelined streams buffered in order
      break;
    }
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    if (this.keepaliveIntervalMs <= 0) return;

    const pollMs = Math.min(2000, Math.max(250, Math.floor(this.keepaliveIntervalMs / 4)));
    this.keepaliveTimer = setInterval(() => {
      if (!this.isReady() || !this.ws) return;
      if (Date.now() - this.lastActivityAt >= this.keepaliveIntervalMs) {
        try {
          this.ws.send(JSON.stringify({ keep_alive: true }));
          this.lastActivityAt = Date.now();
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

  private clearActiveStreams(): void {
    for (const s of this.activeStreams.values()) {
      clearTimeout(s.timeoutHandle);
    }
    this.activeStreams.clear();
    this.streamOrder = [];
  }

  private closeForReconnect(reason: string): void {
    this.stopKeepalive();
    this.ready = false;
    this.clearActiveStreams();
    const ws = this.ws as (WebSocketLike & { terminate?: () => void }) | null;
    if (!ws) return;
    try {
      // Keep the close listener attached, but don't wait for the peer's close frame.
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
    this.clearActiveStreams();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        if (detachListeners) {
          ws.removeAllListeners();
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
