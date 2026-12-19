import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import WebSocket, { ClientOptions } from 'ws';
import { AUDIO_CONFIG, SONIOX_CONFIG, TranslationDirection } from '../config/constants';
import {
  SingleDirection,
  SonioxLanguageCode,
  SonioxSttConfigMessage,
  SonioxSttResponseMessage,
  SonioxTranslationConfig,
  TranslatedFinalChunkEvent,
  TranscriptEvent,
} from './types';

export interface WebSocketLike extends EventEmitter {
  readonly readyState: number;
  readonly _socket?: Pick<Socket, 'setNoDelay' | 'setKeepAlive'>;
  send(data: string | Buffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string, options: ClientOptions) => WebSocketLike;

export interface SonioxSttClientOptions {
  apiKey: string;
  direction: TranslationDirection;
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
  direction: TranslationDirection
): SonioxTranslationConfig {
  if (direction === 'zh-to-en') {
    return { type: 'one_way', target_language: SONIOX_CONFIG.LANG_EN };
  }
  if (direction === 'en-to-zh') {
    return { type: 'one_way', target_language: SONIOX_CONFIG.LANG_ZH };
  }
  return {
    type: 'two_way',
    language_a: SONIOX_CONFIG.LANG_ZH,
    language_b: SONIOX_CONFIG.LANG_EN,
  };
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
  private readonly direction: TranslationDirection;
  private readonly model: string;
  private readonly wsUrl: string;
  private readonly keepaliveIntervalMs: number;
  private readonly wsFactory: WebSocketFactory;

  private ws: WebSocketLike | null = null;
  private ready = false;
  private closedManually = false;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private lastAudioSentAt = 0;

  constructor(options: SonioxSttClientOptions) {
    super();
    this.apiKey = options.apiKey.trim();
    this.direction = options.direction;
    this.model = options.model || SONIOX_CONFIG.STT_MODEL;
    this.wsUrl = options.wsUrl || SONIOX_CONFIG.STT_WS_URL;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? SONIOX_CONFIG.KEEPALIVE_INTERVAL_MS;
    this.wsFactory =
      options.wsFactory ??
      ((url: string, wsOptions: ClientOptions) =>
        new WebSocket(url, wsOptions) as unknown as WebSocketLike);
  }

  isReady(): boolean {
    return this.ready && this.ws !== null && this.ws.readyState === WS_OPEN;
  }

  buildConfigMessage(): SonioxSttConfigMessage {
    return {
      model: this.model,
      audio_format: 'pcm_s16le',
      sample_rate: AUDIO_CONFIG.INPUT_SAMPLE_RATE,
      num_channels: AUDIO_CONFIG.INPUT_CHANNELS,
      enable_endpoint_detection: true,
      max_endpoint_delay_ms: SONIOX_CONFIG.MAX_ENDPOINT_DELAY_MS,
      endpoint_latency_adjustment_level: SONIOX_CONFIG.ENDPOINT_LATENCY_ADJUSTMENT_LEVEL,
      translation: buildSonioxTranslationConfig(this.direction),
    };
  }

  async connect(timeoutMs = 12000): Promise<{ handshakeMs: number; tcpNoDelayApplied: boolean }> {
    if (!this.apiKey) {
      throw new Error('Missing SONIOX_API_KEY. Set it in .env or Settings.');
    }

    this.closedManually = false;
    this.ready = false;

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
          this.cleanupSocket();
          reject(new Error(`Timed out connecting to Soniox STT WebSocket (${this.wsUrl})`));
        }
      }, timeoutMs);

      ws.on('open', () => {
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
            resolve({ handshakeMs, tcpNoDelayApplied });
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.cleanupSocket();
            reject(err);
          }
        }
      });

      ws.on('message', (raw: WebSocket.RawData | string | Buffer) => {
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
        this.emit('error', err);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      ws.on('close', (code: number, reasonBuf?: Buffer | string) => {
        clearTimeout(timer);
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
    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        // Send empty buffer per Soniox protocol to flush gracefully before closing
        this.ws.send(Buffer.alloc(0));
      } catch {
        // Ignore
      }
    }
    this.cleanupSocket();
  }

  private handleServerMessage(msg: SonioxSttResponseMessage): void {
    if (msg.error_message || msg.error_code) {
      // Recoverable 408 request_timeout (e.g. after laptop sleep or network stall):
      // reconnect silently instead of flashing a scary error toast.
      if (msg.error_code === 408 || msg.error_type === 'request_timeout') {
        this.emit('idleTimeout', msg.error_message || 'Request timeout.');
        this.cleanupSocket();
        return;
      }
      const errText = msg.error_message || msg.error_type || `STT error ${msg.error_code ?? ''}`;
      this.emit('error', new Error(`Soniox STT error: ${errText}`));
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
    let transFinalByLang: Record<SonioxLanguageCode, string> = { en: '', zh: '' };
    let transInterim = '';
    let detectedTargetLang: SonioxLanguageCode = this.defaultTargetLanguage();
    let endpointReached = false;

    for (const tok of tokens) {
      if (!tok || typeof tok.text !== 'string') continue;

      if (isControlToken(tok.text)) {
        endpointReached = true;
        continue;
      }

      const status = tok.translation_status || 'original';
      const isFinal = tok.is_final === true;

      if (status === 'translation') {
        const lang = this.resolveTargetLanguage(tok.language);
        detectedTargetLang = lang;
        if (isFinal) {
          transFinalByLang[lang] += tok.text;
        } else {
          transInterim += tok.text;
        }
      } else {
        // Original source speech token (for live source captions only — NEVER sent to TTS)
        if (
          typeof tok.start_ms === 'number' &&
          Number.isFinite(tok.start_ms)
        ) {
          if (firstOrigStartMs === undefined || tok.start_ms < firstOrigStartMs) {
            firstOrigStartMs = tok.start_ms;
          }
          if (
            isFinal &&
            (firstFinalOrigStartMs === undefined || tok.start_ms < firstFinalOrigStartMs)
          ) {
            firstFinalOrigStartMs = tok.start_ms;
          }
        }
        if (isFinal) {
          origFinal += tok.text;
        } else {
          origInterim += tok.text;
        }
      }
    }

    const activeDir: SingleDirection = detectedTargetLang === 'zh' ? 'en-to-zh' : 'zh-to-en';

    // 1. Emit live source captions (original tokens)
    if (origFinal.length > 0 || origInterim.length > 0) {
      const evt: TranscriptEvent = {
        finalText: origFinal,
        interimText: origInterim,
        text: origFinal || origInterim,
        direction: activeDir,
        isFinal: origFinal.length > 0 && origInterim.length === 0,
        firstTokenStartMs: firstFinalOrigStartMs ?? firstOrigStartMs,
      };
      this.emit('inputTranscript', evt);
    }

    // 2. CRITICAL LOW-LATENCY RULE: Immediately forward finalized translated tokens to TTS
    //    without waiting for full sentence pauses or endpoint events!
    for (const lang of ['en', 'zh'] as SonioxLanguageCode[]) {
      const chunk = transFinalByLang[lang];
      if (chunk.length > 0) {
        const dir: SingleDirection = lang === 'zh' ? 'en-to-zh' : 'zh-to-en';
        const ttsEvt: TranslatedFinalChunkEvent = {
          text: chunk,
          targetLanguage: lang,
          direction: dir,
          sourceStartMs: firstFinalOrigStartMs,
        };
        this.emit('translatedFinalChunk', ttsEvt);
      }
    }

    // 3. Emit live translated captions (final + interim)
    const combinedFinalTrans = transFinalByLang.en + transFinalByLang.zh;
    if (combinedFinalTrans.length > 0 || transInterim.length > 0) {
      const evt: TranscriptEvent = {
        finalText: combinedFinalTrans,
        interimText: transInterim,
        text: combinedFinalTrans || transInterim,
        direction: activeDir,
        isFinal: combinedFinalTrans.length > 0 && transInterim.length === 0,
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

  private defaultTargetLanguage(): SonioxLanguageCode {
    return this.direction === 'en-to-zh' ? 'zh' : 'en';
  }

  private resolveTargetLanguage(rawLang?: string): SonioxLanguageCode {
    if (this.direction === 'zh-to-en') return 'en';
    if (this.direction === 'en-to-zh') return 'zh';
    if (typeof rawLang === 'string') {
      const lower = rawLang.toLowerCase();
      if (lower.startsWith('zh') || lower.startsWith('cmn')) return 'zh';
      if (lower.startsWith('en')) return 'en';
    }
    return 'en';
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

  private cleanupSocket(): void {
    this.ready = false;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, 'Client closing');
      } catch {
        // Ignore
      }
    }
  }
}
