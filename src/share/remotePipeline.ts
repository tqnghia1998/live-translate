import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { AUDIO_CONFIG, isSupportedLanguage, type ActiveVoiceProvider, type SupportedLanguage } from '../config/constants';
import type {
  PoolStatusEvent,
  SonioxEndpointConfig,
  TranslationPipelineLike,
  TranslationRuntimeControls,
} from '../soniox/types';
import { parseMessage, PERSONAL_PATH, type ServerCredentials } from './protocol';
import { openStream, sendStream } from './socket';

const SETUP_DEADLINE_MS = 15_000;
const HEARTBEAT_DEADLINE_MS = 4_500;
// Allow two 15 s provider handshakes plus reconnect backoff.
const PROVIDER_RECOVERY_DEADLINE_MS = 45_000;

export class RemoteTranslationPipeline extends EventEmitter implements TranslationPipelineLike {
  private ws?: WebSocket;
  private pending?: Promise<void>;
  private ready = false;
  private activeTtsProvider: ActiveVoiceProvider = 'soniox';
  private resetEpoch = 0;
  private langReqSeq = 0;
  private pendingLangSwitch?: {
    id: number;
    target: SupportedLanguage;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  };
  private controls: TranslationRuntimeControls;

  constructor(
    private readonly credentials: ServerCredentials,
    private language: SupportedLanguage,
    controls: TranslationRuntimeControls,
  ) {
    super();
    this.controls = { ...controls };
  }

  getTargetLanguage() { return this.language; }
  getActiveTtsProvider(): ActiveVoiceProvider { return this.activeTtsProvider; }
  isWarmed() { return this.ready; }
  resetSpeakerVoices() {
    this.resetEpoch++;
    if (!this.ws) return;
    sendStream(this.ws, { type: 'resetSpeakers', epoch: this.resetEpoch });
  }

  start(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.pending) return this.pending;
    if (this.ws) return Promise.reject(new Error('Translation server is reconnecting.'));
    const ws = openStream(this.credentials.origin, PERSONAL_PATH, () => ({
      type: 'start',
      token: this.credentials.token,
      language: this.language,
      epoch: this.resetEpoch,
      ...this.controls,
    }));
    this.ws = ws;
    this.status('connecting');
    let authenticated = false;
    let settle: (err?: Error) => void;
    let watchdog: NodeJS.Timeout;
    const pending = new Promise<void>((resolve, reject) => {
      settle = (err) => err ? reject(err) : resolve();
    });
    this.pending = pending;
    const renew = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => ws.terminate(), authenticated ? HEARTBEAT_DEADLINE_MS : SETUP_DEADLINE_MS);
    };
    const armReadinessDeadline = (delay: number) => setTimeout(() => {
      if (this.ws === ws && !this.ready) ws.terminate();
    }, delay);
    let readiness = armReadinessDeadline(SETUP_DEADLINE_MS);
    renew();
    ws.on('ping', renew);
    ws.on('message', (raw, binary) => {
      if (this.ws !== ws || binary || !Buffer.isBuffer(raw)) return;
      const msg = parseMessage(raw);
      if (msg?.type === 'provider') {
        if (
          msg.ttsProvider === 'soniox' ||
          msg.ttsProvider === 'cartesia' ||
          msg.ttsProvider === 'elevenlabs' ||
          msg.ttsProvider === 'gemini-sts'
        ) {
          this.activeTtsProvider = msg.ttsProvider;
        }
        if (msg.status === 'ready') {
          clearTimeout(readiness);
          authenticated = this.ready = true;
          this.pending = undefined;
          renew();
          this.status('connected');
          settle();
          return;
        }
        if (msg.status === 'unavailable') {
          settle(new Error('Server translation is unavailable.'));
          const wasReady = authenticated;
          this.stop();
          if (wasReady) this.emit('error', new Error('Server translation is unavailable.'));
          return;
        }
        const wasReady = this.ready;
        this.ready = false;
        if (wasReady) {
          readiness = armReadinessDeadline(PROVIDER_RECOVERY_DEADLINE_MS);
          this.emit('interrupted');
        }
        this.status(authenticated ? 'reconnecting' : 'connecting');
      } else if (msg?.type === 'language') {
        if (isSupportedLanguage(msg.language)) {
          this.language = msg.language;
        }
        const pendingLang = this.pendingLangSwitch;
        if (pendingLang && (msg.id === undefined || msg.id === pendingLang.id)) {
          clearTimeout(pendingLang.timer);
          this.pendingLangSwitch = undefined;
          if (typeof msg.error === 'string' && msg.error) {
            pendingLang.reject(new Error(msg.error));
          } else {
            pendingLang.resolve();
          }
        }
      } else if (msg?.type === 'telemetry' && msg.telemetry) {
        this.emit('telemetry', msg.telemetry);
      } else if (msg?.type === 'fallback' && typeof msg.message === 'string') {
        this.emit('fallback', msg.message);
      } else if (this.ready && msg?.type === 'audio' && typeof msg.pcm === 'string') {
        if (typeof msg.epoch === 'number' && msg.epoch !== this.resetEpoch) return;
        const pcm24k = Buffer.from(msg.pcm, 'base64');
        if (!pcm24k.length || pcm24k.length % 2) return;
        const latencyMs = typeof msg.sourceAt === 'number' ? Date.now() - msg.sourceAt : undefined;
        this.emit('audio', {
          pcm24k,
          direction: typeof msg.direction === 'string' ? msg.direction : `auto→${this.language}`,
          streamId: msg.streamId,
          isFirstChunk: msg.phraseStart === true,
          text: msg.text,
          latencyMs: latencyMs !== undefined && latencyMs >= 0 && latencyMs < 30000 ? latencyMs : undefined,
        });
      } else if (this.ready && msg?.type === 'subtitle') {
        if (typeof msg.epoch === 'number' && msg.epoch !== this.resetEpoch) return;
        this.emit(msg.kind === 'source' ? 'inputTranscript' : 'outputTranscript', msg);
      } else if (this.ready && msg?.type === 'same-language') {
        if (typeof msg.epoch === 'number' && msg.epoch !== this.resetEpoch) return;
        this.emit('sameLangWindow', { startWallMs: msg.startWallMs, endWallMs: msg.endWallMs });
      }
    });
    ws.once('close', (code, reason) => {
      clearTimeout(watchdog);
      clearTimeout(readiness);
      const err = new Error(code === 1008 ? 'Server access token was rejected.' :
        code === 1013 ? 'Translation server is at capacity.' :
        code === 1000 && reason.length ? reason.toString() : 'Translation server disconnected.');
      settle(err);
      this.rejectPendingLanguage(err);
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.ready = false;
      this.pending = undefined;
      this.status('disconnected');
      if (authenticated) this.emit('error', err);
    });
    return pending;
  }

  stop() {
    const ws = this.ws;
    this.ws = undefined;
    this.ready = false;
    this.pending = undefined;
    this.rejectPendingLanguage(new Error('Translation stopped.'));
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.terminate();
    this.status('disconnected');
  }

  async setTargetLanguage(language: SupportedLanguage) {
    if (this.language === language && !this.pendingLangSwitch) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.language = language;
      return;
    }
    this.rejectPendingLanguage(new Error('Superseded by a newer language switch.'));
    const id = ++this.langReqSeq;
    const ws = this.ws;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingLangSwitch?.id === id) {
          this.pendingLangSwitch = undefined;
          reject(new Error('Timed out switching language on server.'));
        }
      }, 10_000);
      this.pendingLangSwitch = { id, target: language, resolve, reject, timer };
      if (!sendStream(ws, { type: 'setLanguage', language, id })) {
        clearTimeout(timer);
        this.pendingLangSwitch = undefined;
        reject(new Error('Translation server is not connected.'));
      }
    });
  }

  sendAudioFrame(frame: Buffer) {
    if (!this.ready || !this.ws || frame.length !== AUDIO_CONFIG.FRAME_BYTES) return;
    const packet = Buffer.allocUnsafe(8 + frame.length);
    packet.writeDoubleLE(Date.now());
    frame.copy(packet, 8);
    sendStream(this.ws, packet);
  }

  markSpeechOnset() { if (this.ws && this.ready) sendStream(this.ws, { type: 'onset' }); }
  setCinemaRawPassthrough(rawPassthrough: boolean) { this.configure({ rawPassthrough }); }
  setTtsEnabled(ttsEnabled: boolean) { this.configure({ ttsEnabled }); }
  setRuntimeSpeedOverride(speedOverride: number | null) { this.configure({ speedOverride }); }
  async updateConfig({ ttsSpeed, multiSpeakerVoices }: Partial<SonioxEndpointConfig>) {
    const patch: TranslationRuntimeControls = {};
    if (ttsSpeed !== undefined && (ttsSpeed !== this.controls.ttsSpeed || this.controls.speedOverride != null)) {
      patch.ttsSpeed = ttsSpeed;
    }
    if (ttsSpeed !== undefined) {
      this.controls.speedOverride = null;
    }
    if (multiSpeakerVoices !== undefined && multiSpeakerVoices !== this.controls.multiSpeakerVoices) {
      patch.multiSpeakerVoices = multiSpeakerVoices;
    }
    if (Object.keys(patch).length) this.configure(patch);
  }

  private configure(patch: TranslationRuntimeControls) {
    Object.assign(this.controls, patch);
    if (patch.ttsSpeed !== undefined && patch.speedOverride === undefined) {
      this.controls.speedOverride = null;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      sendStream(this.ws, { type: 'configure', ...patch });
    }
  }

  private rejectPendingLanguage(err: Error) {
    const pendingLang = this.pendingLangSwitch;
    if (!pendingLang) return;
    clearTimeout(pendingLang.timer);
    this.pendingLangSwitch = undefined;
    pendingLang.reject(err);
  }

  private status(state: PoolStatusEvent['state']) {
    this.emit('status', { state, targetLanguage: this.language, sttConnected: this.ready, ttsConnected: this.ready });
  }
}
