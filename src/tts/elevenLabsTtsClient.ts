import { EventEmitter } from 'node:events';
import {
  AUDIO_CONFIG,
  ELEVENLABS_CONFIG,
  isValidElevenLabsVoiceId,
  normalizeApiBaseUrl,
  normalizeLanguageCode,
  SONIOX_CONFIG,
} from '../config/constants';
import { SmartPhraseBuffer } from '../soniox/phraseBuffer';
import { trimLeadingSilencePcm16, trimTrailingSilencePcm16 } from '../soniox/ttsClient';
import {
  SingleDirection,
  SonioxLanguageCode,
  TranslatedAudioEvent,
} from '../soniox/types';

export type FetchLike = typeof fetch;

export interface ElevenLabsTtsClientOptions {
  apiKey: string;
  initialLanguage: SonioxLanguageCode;
  /** Custom ElevenLabs-compatible base URL (defaults to https://api.elevenlabs.io) */
  baseUrl?: string;
  /** Model ID (defaults to eleven_flash_v2_5) */
  model?: string;
  /** Default voice ID (defaults to Sarah) */
  voiceId?: string;
  /** Speaking speed multiplier (ElevenLabs supports 0.7..1.2, default 1.15) */
  speed?: number;
  /** Optional dynamic per-speaker voice ID resolver for multi-speaker dubbing */
  voiceResolver?: (speakerId: string, language: SonioxLanguageCode) => string | undefined;
  /** Phrase debounce ms (default 260ms) */
  debounceMs?: number;
  /** Request timeout ms (default 20s) */
  requestTimeoutMs?: number;
  /** Optional fetch implementation for testing */
  fetchFn?: FetchLike;
}

interface ActiveElevenLabsStream {
  streamId: string;
  direction: SingleDirection;
  text: string;
  onsetWallMs?: number;
  firstAudioReceivedWallMs?: number;
  bufferedChunks: Buffer[];
  ended: boolean;
  voiceStarted: boolean;
  firstEmitted: boolean;
  controller: AbortController;
  timeoutHandle: NodeJS.Timeout;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
}

interface PendingElevenLabsPhrase {
  text: string;
  language: SonioxLanguageCode;
  onsetWallMs?: number;
  resolvedVoiceId: string;
}

const MAX_IN_FLIGHT = 2;
const MAX_PENDING_QUEUE = 6;
const MAX_ERROR_BODY_BYTES = 4096;

function clampElevenLabsSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1.15;
  return Math.max(0.7, Math.min(1.2, speed));
}

async function readCappedErrorText(res: Response, maxBytes = MAX_ERROR_BODY_BYTES): Promise<string> {
  const reader = res.body?.getReader?.();
  if (!reader) {
    try {
      return (await res.text()).slice(0, 240);
    } catch {
      return '';
    }
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } catch {
  } finally {
    void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, total).toString('utf8').slice(0, 240);
}

/**
 * Pipelined streaming HTTP TTS client for ElevenLabs (`POST /v1/text-to-speech/:voiceId/stream?output_format=pcm_24000`).
 *
 * - Supports custom API base URLs (e.g. corporate gateways or reverse proxies) without requiring WebSocket passthrough.
 * - Supports per-speaker voice selection via `voiceResolver` on every clause.
 * - Streams raw 24 kHz Int16LE mono PCM chunks with strict FIFO `streamOrder` emission and `isFirstChunk` tagging.
 */
export class ElevenLabsTtsClient extends EventEmitter {
  private readonly apiKey: string;
  private readonly initialLanguage: SonioxLanguageCode;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly voiceId: string;
  private readonly voiceResolver?: (
    speakerId: string,
    language: SonioxLanguageCode
  ) => string | undefined;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly phraseBuffer: SmartPhraseBuffer;

  private speed: number;
  private ready = false;
  private closedManually = false;
  private streamSeq = 0;
  private streamOrder: string[] = [];
  private activeStreams = new Map<string, ActiveElevenLabsStream>();
  private pendingQueue: PendingElevenLabsPhrase[] = [];
  private lastSpokenTextByVoice = new Map<string, string>();

  constructor(options: ElevenLabsTtsClientOptions) {
    super();
    this.apiKey = options.apiKey.trim();
    this.initialLanguage = options.initialLanguage;
    this.baseUrl = normalizeApiBaseUrl(options.baseUrl, ELEVENLABS_CONFIG.DEFAULT_BASE_URL);
    this.model = (options.model || '').trim() || ELEVENLABS_CONFIG.DEFAULT_MODEL;
    const rawVoice = (options.voiceId || '').trim();
    if (rawVoice && !isValidElevenLabsVoiceId(rawVoice)) {
      throw new Error('Invalid ElevenLabs Voice ID.');
    }
    this.voiceId = rawVoice || ELEVENLABS_CONFIG.DEFAULT_VOICE_ID;
    this.voiceResolver = options.voiceResolver;
    this.speed = clampElevenLabsSpeed(options.speed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED);
    this.requestTimeoutMs = options.requestTimeoutMs ?? ELEVENLABS_CONFIG.REQUEST_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;

    this.phraseBuffer = new SmartPhraseBuffer({
      maxWords: 12,
      maxCjkChars: 32,
      minClauseWords: 5,
      minClauseCjkChars: 12,
      debounceMs: options.debounceMs ?? 260,
      onFlush: (phrase, language, onsetWallMs, speaker) => {
        const targetLang = normalizeLanguageCode(language, this.initialLanguage);
        this.enqueuePhrase(phrase, targetLang, onsetWallMs, speaker);
      },
    });
  }

  isReady(): boolean {
    return this.ready && !this.closedManually;
  }

  setSpeed(speed: number): void {
    this.speed = clampElevenLabsSpeed(speed);
  }

  async connect(): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    const startMs = performance.now();
    if (!this.apiKey) {
      throw new Error('ElevenLabs API key is required.');
    }
    this.closedManually = false;
    this.ready = true;
    const handshakeMs = Math.max(1, Math.round(performance.now() - startMs));
    this.emit('open', { handshakeMs, tcpNoDelayApplied: true });
    return { handshakeMs, tcpNoDelayApplied: true };
  }

  sendTextChunk(
    text: string,
    language?: SonioxLanguageCode,
    onsetWallMs?: number,
    speaker?: string
  ): boolean {
    if (!this.isReady()) return false;
    const lang = normalizeLanguageCode(language, this.initialLanguage);
    this.phraseBuffer.push(text, lang, onsetWallMs, speaker);
    return true;
  }

  flushPendingBuffer(): void {
    if (!this.isReady()) return;
    this.phraseBuffer.flushNow();
  }

  clearPendingBuffer(): void {
    this.phraseBuffer.clear();
    this.lastSpokenTextByVoice.clear();
  }

  stopSpeaking(): void {
    this.phraseBuffer.clear();
    this.pendingQueue = [];
    this.lastSpokenTextByVoice.clear();
    for (const st of this.activeStreams.values()) {
      clearTimeout(st.timeoutHandle);
      try {
        st.controller.abort();
      } catch {}
      if (st.reader) {
        void st.reader.cancel().catch(() => {});
        st.reader = undefined;
      }
    }
    this.activeStreams.clear();
    this.streamOrder = [];
  }

  close(): void {
    this.closedManually = true;
    this.ready = false;
    this.phraseBuffer.destroy();
    this.stopSpeaking();
    this.emit('close', { manual: true });
  }

  private enqueuePhrase(
    rawText: string,
    language: SonioxLanguageCode,
    onsetWallMs?: number,
    speaker?: string
  ): void {
    const text = rawText.trim();
    if (!text || !this.isReady()) return;
    const candidate = (speaker ? this.voiceResolver?.(speaker, language) : undefined) || this.voiceId;
    const resolvedVoiceId = isValidElevenLabsVoiceId(candidate)
      ? candidate
      : ELEVENLABS_CONFIG.DEFAULT_VOICE_ID;
    if (this.activeStreams.size >= MAX_IN_FLIGHT) {
      if (this.pendingQueue.length >= MAX_PENDING_QUEUE) {
        this.pendingQueue.shift();
      }
      this.pendingQueue.push({ text, language, onsetWallMs, resolvedVoiceId });
      return;
    }
    this.startStream({ text, language, onsetWallMs, resolvedVoiceId });
  }

  private pumpPendingQueue(): void {
    while (this.isReady() && this.activeStreams.size < MAX_IN_FLIGHT && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift()!;
      this.startStream(next);
    }
  }

  private startStream(item: PendingElevenLabsPhrase): void {
    const streamId = `el-${++this.streamSeq}`;
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => {
      try {
        controller.abort();
      } catch {}
      this.finishStream(streamId);
    }, this.requestTimeoutMs);
    timeoutHandle.unref?.();

    const stream: ActiveElevenLabsStream = {
      streamId,
      direction: `auto->${item.language}`,
      text: item.text,
      onsetWallMs: item.onsetWallMs,
      bufferedChunks: [],
      ended: false,
      voiceStarted: false,
      firstEmitted: false,
      controller,
      timeoutHandle,
    };

    this.activeStreams.set(streamId, stream);
    this.streamOrder.push(streamId);

    const prevForVoice = this.lastSpokenTextByVoice.get(item.resolvedVoiceId);
    const previousText = prevForVoice ? prevForVoice.slice(-120) : undefined;
    this.lastSpokenTextByVoice.set(item.resolvedVoiceId, item.text);

    void this.runStreamRequest(stream, item, previousText);
  }

  private async runStreamRequest(
    stream: ActiveElevenLabsStream,
    item: PendingElevenLabsPhrase,
    previousText?: string
  ): Promise<void> {
    const apiBase = this.baseUrl.replace(/\/v1$/i, '');
    const url = `${apiBase}/v1/text-to-speech/${encodeURIComponent(item.resolvedVoiceId)}/stream?output_format=${ELEVENLABS_CONFIG.OUTPUT_FORMAT}`;
    const body = {
      text: item.text,
      model_id: this.model,
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75,
        speed: this.speed,
      },
      ...(previousText ? { previous_text: previousText } : {}),
    };

    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/pcm',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: stream.controller.signal,
      });

      if (!res.ok) {
        const detail = await readCappedErrorText(res);
        if (!this.closedManually && this.activeStreams.has(stream.streamId)) {
          if (res.status === 402 || /quota_exceeded|credits/i.test(detail)) {
            this.emit('creditsExhausted', new Error(`ElevenLabs quota exhausted (HTTP ${res.status}): ${detail}`));
          } else {
            this.emit('error', new Error(`ElevenLabs TTS failed (HTTP ${res.status}): ${detail || res.statusText}`));
          }
        }
        this.finishStream(stream.streamId);
        return;
      }

      const reader = res.body?.getReader?.();
      stream.reader = reader;
      let oddCarry: Buffer | null = null;

      const pushPcmBytes = (raw: Uint8Array) => {
        if (!this.activeStreams.has(stream.streamId) || raw.byteLength === 0) return;
        let buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        if (oddCarry) {
          buf = Buffer.concat([oddCarry, buf]);
          oddCarry = null;
        }
        if (buf.length % 2 !== 0) {
          oddCarry = buf.subarray(buf.length - 1);
          buf = buf.subarray(0, buf.length - 1);
        }
        if (buf.length === 0) return;

        let trimmed: Buffer | null = buf;
        if (!stream.voiceStarted) {
          const afterLeading = trimLeadingSilencePcm16(buf);
          stream.voiceStarted = afterLeading.voiceStarted;
          trimmed = afterLeading.out;
          if (!trimmed || trimmed.length < 2) return;
          stream.firstAudioReceivedWallMs = Date.now();
        }
        stream.bufferedChunks.push(trimmed);
        this.drainFifo();
      };

      if (reader) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) pushPcmBytes(value);
          }
        } finally {
          stream.reader = undefined;
          if (!this.activeStreams.has(stream.streamId) || this.closedManually) {
            void reader.cancel().catch(() => {});
          }
        }
      } else {
        const arr = new Uint8Array(await res.arrayBuffer());
        pushPcmBytes(arr);
      }

      this.finishStream(stream.streamId);
    } catch (err) {
      if (
        !this.closedManually &&
        this.activeStreams.has(stream.streamId) &&
        !(err instanceof Error && err.name === 'AbortError')
      ) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
      this.finishStream(stream.streamId);
    }
  }

  private finishStream(streamId: string): void {
    const stream = this.activeStreams.get(streamId);
    if (!stream) return;
    clearTimeout(stream.timeoutHandle);
    stream.ended = true;
    this.drainFifo();
    this.pumpPendingQueue();
  }

  private drainFifo(): void {
    while (this.streamOrder.length > 0) {
      const headId = this.streamOrder[0];
      const head = this.activeStreams.get(headId);
      if (!head) {
        this.streamOrder.shift();
        continue;
      }

      while (head.bufferedChunks.length > 0) {
        const isLastBuffered = head.ended && head.bufferedChunks.length === 1;
        let chunk: Buffer | null = head.bufferedChunks.shift()!;
        if (isLastBuffered) {
          chunk = trimTrailingSilencePcm16(chunk);
        }
        if (!chunk || chunk.length < 2) continue;

        const isFirstChunk = !head.firstEmitted;
        head.firstEmitted = true;
        const refWallMs = head.firstAudioReceivedWallMs ?? Date.now();
        const latencyMs =
          isFirstChunk && typeof head.onsetWallMs === 'number'
            ? Math.max(0, refWallMs - head.onsetWallMs)
            : undefined;

        const evt: TranslatedAudioEvent = {
          pcm24k: chunk,
          direction: head.direction,
          streamId: head.streamId,
          isFirstChunk,
          ...(isFirstChunk ? { text: head.text, latencyMs } : {}),
        };
        this.emit('audio', evt);
      }

      if (head.ended) {
        this.activeStreams.delete(headId);
        this.streamOrder.shift();
      } else {
        break;
      }
    }
  }
}

export { AUDIO_CONFIG };
