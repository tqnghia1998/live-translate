import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import WebSocket, { ClientOptions } from 'ws';
import {
  AUDIO_CONFIG,
  normalizeLanguageCode,
  normalizeTranslationTerms,
  SONIOX_CONFIG,
  SupportedLanguage,
} from '../config/constants';
export { normalizeTranslationTerms };
import {
  SameLangWindowEvent,
  SingleDirection,
  SonioxLanguageCode,
  SonioxSttConfigMessage,
  SonioxSttContext,
  SonioxSttResponseMessage,
  SonioxTranslationConfig,
  SonioxTranslationTerm,
  SpeakerSegmentEvent,
  TranslatedFinalChunkEvent,
  TranscriptEvent,
} from './types';

export interface WebSocketLike extends EventEmitter {
  readonly readyState: number;
  readonly _socket?: Pick<Socket, 'setNoDelay' | 'setKeepAlive'>;
  send(data: string | Buffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export type WebSocketFactory = (url: string, options: ClientOptions) => WebSocketLike;

export interface SonioxSttClientOptions {
  apiKey: string;
  targetLanguage: SupportedLanguage;
  enableSpeakerDiarization?: boolean;
  contextText?: string;
  translationTerms?: readonly SonioxTranslationTerm[];
  model?: string;
  wsUrl?: string;
  keepaliveIntervalMs?: number;
  wsFactory?: WebSocketFactory;
}

const WS_OPEN = 1;

/** Control markers Soniox may emit as tokens when endpoints/finalization occur. */
function isControlToken(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '<end>' || trimmed === '<fin>' || trimmed === '<eos>';
}

export function buildSonioxTranslationConfig(
  targetLanguage: SupportedLanguage
): SonioxTranslationConfig {
  return { type: 'one_way', target_language: targetLanguage };
}

function sliceContextTail(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  // Avoid splitting a UTF-16 surrogate pair
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) {
    start += 1;
    if (start >= text.length) return '';
  }
  // If we cut mid-word in space-delimited text, advance to the next word boundary
  if (start > 0 && !/\s/.test(text[start - 1]) && !/\s/.test(text[start])) {
    const windowEnd = Math.min(text.length, start + 40);
    const wsMatch = /\s+/.exec(text.slice(start, windowEnd));
    if (wsMatch && start + wsMatch.index + wsMatch[0].length < text.length) {
      start += wsMatch.index + wsMatch[0].length;
    }
  }
  return text.slice(start).replace(/^\s+/, '');
}

/**
 * Append a finalized original transcript chunk while keeping the buffer bounded to `maxChars`
 * and preserving trailing whitespace for natural token concatenation across events.
 */
export function appendRollingContext(
  current: string,
  chunk: string,
  maxChars = SONIOX_CONFIG.CONTEXT_MAX_CHARS
): string {
  if (!chunk || maxChars <= 0) return current;
  const combined = `${current}${chunk.replace(/\r\n/g, '\n')}`;
  if (!combined.trim()) return '';
  return sliceContextTail(combined, maxChars);
}

/** Normalize and cap text before sending it in Soniox's initial `context.text` field. */
export function normalizeContextText(
  raw: string | undefined,
  maxChars = SONIOX_CONFIG.CONTEXT_MAX_CHARS
): string | undefined {
  if (!raw || maxChars <= 0) return undefined;
  const bounded = sliceContextTail(raw.replace(/\r\n/g, '\n'), maxChars).trim();
  return bounded.length > 0 ? bounded : undefined;
}

/**
 * Persistent Real-Time Speech-to-Text Translation client for Soniox (`stt-rt-v6`).
 *
 * - Connects to `wss://stt-rt.soniox.com/transcribe-websocket` with `Authorization: Bearer <SONIOX_API_KEY>`.
 * - Sends the initial `stt-rt-v6` JSON configuration on open (16kHz mono `pcm_s16le`).
 * - Streams raw binary PCM frames immediately without extra buffering (`TCP_NODELAY`, no deflate).
 * - Sends `{"type": "ping"}` every 25s if audio pauses.
 * - Filters strictly for `is_final === true && translation_status === "translation"` tokens and emits
 *   them immediately mid-sentence for TTS synthesis, while also emitting source/translated UI captions.
 */
export class SonioxSttClient extends EventEmitter {
  private readonly apiKey: string;
  private readonly targetLanguage: SupportedLanguage;
  private readonly enableSpeakerDiarization: boolean;
  private readonly contextText?: string;
  private readonly translationTerms: SonioxTranslationTerm[];
  private readonly model: string;
  private readonly wsUrl: string;
  private readonly keepaliveIntervalMs: number;
  private readonly wsFactory: WebSocketFactory;

  private ws: WebSocketLike | null = null;
  private ready = false;
  private closedManually = false;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private lastAudioSentAt = 0;
  private lastKnownSpeaker: string | undefined;
  private cancelPendingConnect: (() => void) | null = null;

  constructor(options: SonioxSttClientOptions) {
    super();
    this.apiKey = options.apiKey.trim();
    this.targetLanguage = options.targetLanguage;
    this.enableSpeakerDiarization = options.enableSpeakerDiarization ?? true;
    this.contextText = normalizeContextText(options.contextText);
    this.translationTerms = normalizeTranslationTerms(options.translationTerms);
    this.model = options.model || SONIOX_CONFIG.STT_MODEL;
    this.wsUrl = options.wsUrl || SONIOX_CONFIG.STT_WS_URL;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? SONIOX_CONFIG.KEEPALIVE_INTERVAL_MS;
    this.wsFactory =
      options.wsFactory ??
      ((url: string, wsOptions: ClientOptions) =>
        new WebSocket(url, wsOptions) as unknown as WebSocketLike);
  }

  resetSpeakerState(): void {
    this.lastKnownSpeaker = undefined;
  }

  isReady(): boolean {
    return this.ready && this.ws !== null && this.ws.readyState === WS_OPEN;
  }

  buildConfigMessage(): SonioxSttConfigMessage {
    const cfg: SonioxSttConfigMessage = {
      model: this.model,
      audio_format: 'pcm_s16le',
      sample_rate: AUDIO_CONFIG.INPUT_SAMPLE_RATE,
      num_channels: AUDIO_CONFIG.INPUT_CHANNELS,
      enable_endpoint_detection: true,
      max_endpoint_delay_ms: SONIOX_CONFIG.MAX_ENDPOINT_DELAY_MS,
      endpoint_latency_adjustment_level: SONIOX_CONFIG.ENDPOINT_LATENCY_ADJUSTMENT_LEVEL,
      translation: buildSonioxTranslationConfig(this.targetLanguage),
    };
    if (this.enableSpeakerDiarization) {
      cfg.enable_speaker_diarization = true;
    }
    if (this.contextText || this.translationTerms.length > 0) {
      const context: SonioxSttContext = {};
      if (this.contextText) {
        context.text = this.contextText;
      }
      if (this.translationTerms.length > 0) {
        context.translation_terms = this.translationTerms;
      }
      cfg.context = context;
    }
    return cfg;
  }

  async connect(timeoutMs = 12000): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    if (!this.apiKey) {
      throw new Error('Missing SONIOX_API_KEY. Set it in .env or Settings.');
    }

    this.closedManually = false;
    this.ready = false;
    this.lastKnownSpeaker = undefined;
    this.cleanupSocket(true);

    const connectStartMs = performance.now();
    let tcpNoDelayApplied = false;

    const wsOptions: ClientOptions = {
      perMessageDeflate: false,
      handshakeTimeout: timeoutMs,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = this.wsFactory(this.wsUrl, wsOptions);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.cancelPendingConnect = null;
          this.cleanupSocket(true);
          reject(new Error(`Timed out connecting to Soniox STT WebSocket (${this.wsUrl})`));
        }
      }, timeoutMs);

      this.cancelPendingConnect = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.cancelPendingConnect = null;
          reject(new Error('Soniox STT WebSocket closed during setup.'));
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
            reject(new Error('Soniox STT WebSocket closed during setup.'));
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
          rawSocket.setKeepAlive(true, 15000);
        }

        try {
          ws.send(JSON.stringify(this.buildConfigMessage()));
          this.ready = true;
          this.lastAudioSentAt = Date.now();
          this.startKeepalive();

          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.cancelPendingConnect = null;
            resolve({ handshakeMs, tcpNoDelayApplied });
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.cancelPendingConnect = null;
            this.cleanupSocket(true);
            reject(err);
          }
        }
      });

      ws.on('message', (raw: WebSocket.RawData | string | Buffer) => {
        if (this.ws !== ws) return;
        const text = typeof raw === 'string' ? raw : Buffer.from(raw as Buffer).toString('utf8');
        let msg: SonioxSttResponseMessage;
        try {
          msg = JSON.parse(text) as SonioxSttResponseMessage;
        } catch {
          return;
        }
        this.handleServerMessage(msg);
      });

      ws.on('error', (err: Error) => {
        if (this.ws !== ws) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.cancelPendingConnect = null;
          this.cleanupSocket(true);
          reject(err);
        } else if (!this.closedManually) {
          this.emit('error', err);
        }
      });

      ws.on('close', (code: number, reasonBuf?: Buffer | string) => {
        if (this.ws !== ws) return;
        clearTimeout(timer);
        this.cancelPendingConnect = null;
        this.stopKeepalive();
        const reason =
          typeof reasonBuf === 'string'
            ? reasonBuf
            : reasonBuf
              ? reasonBuf.toString('utf8')
              : '';
        this.ready = false;
        this.ws = null;

        if (!settled) {
          settled = true;
          reject(
            new Error(
              `Soniox STT WebSocket closed during setup (code=${code}${reason ? `, reason=${reason}` : ''})`
            )
          );
        }

        this.emit('close', { code, reason, manual: this.closedManually });
      });
    });
  }

  /**
   * Forward raw 16kHz 16-bit mono PCM bytes directly as a binary WebSocket frame.
   */
  sendAudioFrame(pcm16kFrame: Buffer): boolean {
    if (!this.isReady() || !this.ws || pcm16kFrame.length === 0) return false;
    try {
      this.ws.send(pcm16kFrame);
      this.lastAudioSentAt = Date.now();
      this.emit('inputAudio', { bytes: pcm16kFrame.length });
      return true;
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
      return false;
    }
  }

  close(): void {
    this.closedManually = true;
    this.stopKeepalive();
    const cancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (cancel) cancel();
    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        // Send empty buffer per Soniox protocol to flush gracefully before closing
        this.ws.send(Buffer.alloc(0));
      } catch {
        // Ignore
      }
    }
    this.cleanupSocket(true);
  }

  private handleServerMessage(msg: SonioxSttResponseMessage): void {
    if (msg.error_message || msg.error_code || msg.error_type) {
      // Recoverable 408 request_timeout (e.g. after laptop sleep or network stall):
      // reconnect silently instead of flashing a scary error toast.
      if (msg.error_code === 408 || msg.error_type === 'request_timeout') {
        this.emit('idleTimeout', msg.error_message || 'Request timeout.');
        this.closeForReconnect('Idle timeout reconnect');
        return;
      }
      const errText = msg.error_message || msg.error_type || `STT error ${msg.error_code ?? ''}`;
      const terminalCode = msg.error_code === 401 || msg.error_code === 402 || msg.error_code === 403;
      const terminal = terminalCode || /\b(?:401|402|403)\b|unauthori[sz]ed|invalid api key|credits exhausted/i.test(errText);
      const ws = this.ws;
      this.emit('error', new Error(`Soniox STT error${terminalCode ? ` (${msg.error_code})` : ''}: ${errText}`));
      if (!terminal && this.ws === ws) {
        this.closeForReconnect('Protocol error reconnect');
      }
      return;
    }

    const tokens = msg.tokens;
    if (!Array.isArray(tokens) || tokens.length === 0) {
      if (msg.finished) {
        this.emit('finished');
      }
      return;
    }

    let origFinal = '';
    let origInterim = '';
    let firstOrigStartMs: number | undefined;
    let firstFinalOrigStartMs: number | undefined;
    let transFinal = '';
    let transInterim = '';
    let endpointReached = false;
    let lastFinalOrigSpeaker: string | undefined;
    let lastOrigSpeaker: string | undefined;
    let lastTransSpeaker: string | undefined;

    // Group finalized translated tokens by speaker (and split same-target-language passthrough on
    // terminal sentence punctuation) so each clause keeps its own exact `sourceStartMs`.
    const transFinalSegments: Array<{
      text: string;
      speaker?: string;
      startMs?: number;
      isSameTargetLang?: boolean;
    }> = [];
    const speakerSpans: Array<{ speaker: string; startMs: number; endMs: number }> = [];
    const firstFinalOrigStartBySpeaker = new Map<string, number>();

    const appendTransFinal = (
      text: string,
      speaker?: string,
      tokenStartMs?: number,
      forceNewSegment = false,
      isSameTargetLang = false
    ) => {
      const effectiveSpeaker =
        speaker ?? lastTransSpeaker ?? lastFinalOrigSpeaker ?? this.lastKnownSpeaker;
      if (effectiveSpeaker) {
        lastTransSpeaker = effectiveSpeaker;
        this.lastKnownSpeaker = effectiveSpeaker;
      }
      transFinal += text;
      const tail = transFinalSegments[transFinalSegments.length - 1];
      if (
        !forceNewSegment &&
        tail &&
        tail.speaker === effectiveSpeaker &&
        Boolean(tail.isSameTargetLang) === isSameTargetLang
      ) {
        tail.text += text;
        if (tail.startMs === undefined && typeof tokenStartMs === 'number') {
          tail.startMs = tokenStartMs;
        }
      } else {
        transFinalSegments.push({
          text,
          speaker: effectiveSpeaker,
          startMs: tokenStartMs,
          isSameTargetLang,
        });
      }
    };

    const nonMatchingFallback: SonioxLanguageCode = this.targetLanguage === 'en' ? 'zh' : 'en';
    let nextPassthroughStartsNewSentence = false;
    let sameLangSawToken = false;
    let sameLangSawFinal = false;
    let sameLangStartMs: number | undefined;
    let sameLangEndMs: number | undefined;

    for (const tok of tokens) {
      if (!tok || typeof tok.text !== 'string') continue;

      if (isControlToken(tok.text)) {
        endpointReached = true;
        continue;
      }

      const status = tok.translation_status || 'original';
      const isFinal = tok.is_final === true;
      const tokSpeaker =
        this.enableSpeakerDiarization && typeof tok.speaker === 'string' && tok.speaker.trim()
          ? tok.speaker.trim()
          : undefined;

      if (status === 'translation') {
        if (isFinal) {
          appendTransFinal(tok.text, tokSpeaker);
        } else {
          transInterim += tok.text;
        }
      } else {
        // Only update persistent/fallback speaker state on FINAL tokens so speculative interims
        // from Speaker B never overwrite Speaker A's finalized translation voice!
        if (tokSpeaker) {
          lastOrigSpeaker = tokSpeaker;
          if (isFinal) {
            lastFinalOrigSpeaker = tokSpeaker;
            this.lastKnownSpeaker = tokSpeaker;
          }
        }
        // Record source speech timing (used for lip-sync latency telemetry & per-speaker pitch estimation)
        if (typeof tok.start_ms === 'number' && Number.isFinite(tok.start_ms)) {
          if (firstOrigStartMs === undefined || tok.start_ms < firstOrigStartMs) {
            firstOrigStartMs = tok.start_ms;
          }
          if (
            isFinal &&
            (firstFinalOrigStartMs === undefined || tok.start_ms < firstFinalOrigStartMs)
          ) {
            firstFinalOrigStartMs = tok.start_ms;
          }
          if (isFinal && tokSpeaker) {
            const existingStart = firstFinalOrigStartBySpeaker.get(tokSpeaker);
            if (existingStart === undefined || tok.start_ms < existingStart) {
              firstFinalOrigStartBySpeaker.set(tokSpeaker, tok.start_ms);
            }
            const endMs =
              typeof tok.end_ms === 'number' && Number.isFinite(tok.end_ms) && tok.end_ms > tok.start_ms
                ? tok.end_ms
                : tok.start_ms + 120;
            const prev = speakerSpans[speakerSpans.length - 1];
            if (prev && prev.speaker === tokSpeaker && tok.start_ms - prev.endMs <= 450) {
              prev.startMs = Math.min(prev.startMs, tok.start_ms);
              prev.endMs = Math.max(prev.endMs, endMs);
            } else {
              speakerSpans.push({ speaker: tokSpeaker, startMs: tok.start_ms, endMs });
            }
          }
        }
        if (isFinal) {
          origFinal += tok.text;
        } else {
          origInterim += tok.text;
        }

        const hasLangMatch =
          typeof tok.language === 'string' &&
          tok.language.trim().length > 0 &&
          normalizeLanguageCode(tok.language, nonMatchingFallback) === this.targetLanguage;
        const isTrailingPunctOnActivePassthrough =
          (!tok.language || !tok.language.trim()) &&
          transFinalSegments.length > 0 &&
          transFinalSegments[transFinalSegments.length - 1]?.isSameTargetLang === true &&
          /^[\s.,!?;:，。！？；：、'"”’»）)]+$/.test(tok.text);
        const isSameTargetLangPassthrough =
          status === 'none' && (hasLangMatch || isTrailingPunctOnActivePassthrough);

        if (isSameTargetLangPassthrough) {
          sameLangSawToken = true;
          if (isFinal) sameLangSawFinal = true;
          if (typeof tok.start_ms === 'number' && Number.isFinite(tok.start_ms)) {
            if (sameLangStartMs === undefined || tok.start_ms < sameLangStartMs) {
              sameLangStartMs = tok.start_ms;
            }
            const tEnd =
              typeof tok.end_ms === 'number' && Number.isFinite(tok.end_ms) && tok.end_ms > tok.start_ms
                ? tok.end_ms
                : tok.start_ms + 160;
            if (sameLangEndMs === undefined || tEnd > sameLangEndMs) {
              sameLangEndMs = tEnd;
            }
          }
          if (isFinal) {
            const tokStart =
              typeof tok.start_ms === 'number' && Number.isFinite(tok.start_ms)
                ? tok.start_ms
                : undefined;
            const startsNew =
              nextPassthroughStartsNewSentence && /[\p{L}\p{N}]/u.test(tok.text);
            if (startsNew) {
              nextPassthroughStartsNewSentence = false;
            }
            appendTransFinal(tok.text, tokSpeaker, tokStart, startsNew, true);
            if (/[.!?。！？]["'”’»）)]*\s*$/.test(tok.text)) {
              nextPassthroughStartsNewSentence = true;
            }
          } else {
            transInterim += tok.text;
          }
        }
      }
    }

    const activeDir: SingleDirection = `to-${this.targetLanguage}`;

    // 0. Emit contiguous per-speaker finalized audio timing spans BEFORE translatedFinalChunk so
    //    pitch/formant gender detection updates before TTS sentences for that speaker are dispatched!
    for (const span of speakerSpans) {
      const segEvt: SpeakerSegmentEvent = {
        speaker: span.speaker,
        startMs: span.startMs,
        endMs: span.endMs,
      };
      this.emit('speakerSegment', segEvt);
    }

    // 0b. Emit real-time same-target-language speech window (interim + final) so Cinema Mode
    //     can crossfade cleanly to the speaker's real delayed voice at 0ms lip-sync!
    if (sameLangSawToken) {
      const winEvt: SameLangWindowEvent = {
        startMs: sameLangStartMs,
        endMs: sameLangEndMs,
        isFinal: sameLangSawFinal,
      };
      this.emit('sameLangWindow', winEvt);
    }

    // 1. Emit live source captions (original tokens)
    if (origFinal.length > 0 || origInterim.length > 0) {
      const evt: TranscriptEvent = {
        finalText: origFinal,
        interimText: origInterim,
        text: origFinal || origInterim,
        direction: activeDir,
        isFinal: origFinal.length > 0 && origInterim.length === 0,
        speaker: lastFinalOrigSpeaker ?? lastOrigSpeaker,
        firstTokenStartMs: firstFinalOrigStartMs ?? firstOrigStartMs,
      };
      this.emit('inputTranscript', evt);
    }

    // 2. CRITICAL LOW-LATENCY RULE: Immediately forward finalized translated tokens to TTS
    //    grouped cleanly by speaker/sentence with each segment's own sourceStartMs!
    for (const seg of transFinalSegments) {
      if (seg.text.length === 0) continue;
      const speakerStartMs =
        seg.startMs ??
        (seg.speaker ? firstFinalOrigStartBySpeaker.get(seg.speaker) : undefined) ??
        firstFinalOrigStartMs;
      const ttsEvt: TranslatedFinalChunkEvent = {
        text: seg.text,
        targetLanguage: this.targetLanguage,
        direction: activeDir,
        speaker: seg.speaker,
        sourceStartMs: speakerStartMs,
        isSameTargetLang: seg.isSameTargetLang === true ? true : undefined,
      };
      this.emit('translatedFinalChunk', ttsEvt);
    }

    // 3. Emit live translated captions (final + interim)
    if (transFinal.length > 0 || transInterim.length > 0) {
      const onlySameLang =
        sameLangSawToken &&
        transFinalSegments.every((seg) => seg.isSameTargetLang === true);
      const evt: TranscriptEvent = {
        finalText: transFinal,
        interimText: transInterim,
        text: transFinal || transInterim,
        direction: activeDir,
        isFinal: transFinal.length > 0 && transInterim.length === 0,
        speaker: lastTransSpeaker,
        firstTokenStartMs: onlySameLang ? sameLangStartMs : undefined,
        isSameTargetLang: onlySameLang ? true : undefined,
      };
      this.emit('outputTranscript', evt);
    }

    if (endpointReached) {
      this.emit('endpoint');
    }
    if (msg.finished) {
      this.emit('finished');
    }
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    if (this.keepaliveIntervalMs <= 0) return;

    const pollMs = Math.max(500, Math.min(Math.floor(this.keepaliveIntervalMs / 2), 2000));
    this.keepaliveTimer = setInterval(() => {
      if (!this.isReady() || !this.ws) return;
      const idleMs = Date.now() - this.lastAudioSentAt;
      if (idleMs >= this.keepaliveIntervalMs) {
        try {
          this.ws.send(JSON.stringify({ type: 'ping' }));
          this.lastAudioSentAt = Date.now();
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
   * Close the socket for a recoverable server error while keeping `this.ws`
   * intact until the 'close' listener fires so pipeline reconnect logic runs reliably.
   */
  private closeForReconnect(reason: string): void {
    this.stopKeepalive();
    this.ready = false;
    this.lastKnownSpeaker = undefined;
    const ws = this.ws;
    if (!ws) return;
    try {
      // Keep the close listener attached, but don't wait for the peer's close frame.
      if (ws.terminate) ws.terminate();
      else if (ws.readyState === 0 || ws.readyState === WS_OPEN) ws.close(1000, reason);
    } catch {
      this.ws = null;
      this.emit('close', { code: 1006, reason, manual: false });
    }
  }

  private cleanupSocket(detachListeners = false): void {
    this.ready = false;
    this.lastKnownSpeaker = undefined;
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
