import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { AUDIO_CONFIG, type SupportedLanguage } from '../config/constants';
import type { PoolStatusEvent, SonioxEndpointConfig } from '../soniox/types';
import { parseMessage, PERSONAL_PATH, type ServerCredentials } from './protocol';
import { openStream, sendStream } from './socket';
import type { TranslationControls } from './translation';

export class RemoteTranslationPipeline extends EventEmitter {
  private ws?: WebSocket;
  private pending?: Promise<void>;
  private ready = false;
  private controls: TranslationControls;

  constructor(
    private readonly credentials: ServerCredentials,
    private language: SupportedLanguage,
    controls: TranslationControls,
  ) {
    super();
    this.controls = controls;
  }

  getTargetLanguage() { return this.language; }
  getActiveTtsProvider() { return 'soniox' as const; }
  isWarmed() { return this.ready; }
  resetSpeakerVoices() {
    // Reset the provider's timing and speaker state when the capture source changes.
    if (!this.ws) return;
    this.stop();
    this.emit('interrupted');
    void this.start().catch((err) => { if (this.ws === undefined) this.emit('error', err); });
  }

  start(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.pending) return this.pending;
    if (this.ws) return Promise.reject(new Error('Translation server is reconnecting.'));
    const ws = openStream(this.credentials.origin, PERSONAL_PATH, {
      type: 'start', token: this.credentials.token, language: this.language, ...this.controls,
    });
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
      watchdog = setTimeout(() => ws.terminate(), authenticated ? 4500 : 15000);
    };
    renew();
    ws.on('ping', renew);
    ws.on('message', (raw, binary) => {
      if (this.ws !== ws || binary || !Buffer.isBuffer(raw)) return;
      const msg = parseMessage(raw);
      if (msg?.type === 'provider') {
        if (msg.status === 'ready') {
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
        if (this.ready) this.emit('interrupted');
        this.ready = false;
        this.status(authenticated ? 'reconnecting' : 'connecting');
      } else if (this.ready && msg?.type === 'audio' && typeof msg.pcm === 'string') {
        const pcm24k = Buffer.from(msg.pcm, 'base64');
        if (!pcm24k.length || pcm24k.length % 2) return;
        const latencyMs = typeof msg.sourceAt === 'number' ? Date.now() - msg.sourceAt : undefined;
        this.emit('audio', { pcm24k, direction: `auto→${this.language}`, streamId: msg.streamId,
          isFirstChunk: msg.phraseStart === true, text: msg.text,
          latencyMs: latencyMs !== undefined && latencyMs >= 0 && latencyMs < 30000 ? latencyMs : undefined });
      } else if (this.ready && msg?.type === 'subtitle') {
        this.emit(msg.kind === 'source' ? 'inputTranscript' : 'outputTranscript', msg);
      } else if (this.ready && msg?.type === 'same-language') {
        this.emit('sameLangWindow', { startWallMs: msg.startWallMs, endWallMs: msg.endWallMs });
      }
    });
    // Ping health alone is not sufficient during a provider outage.
    const readiness = setInterval(() => {
      if (this.ws === ws && !this.ready && Date.now() - lastReady > 15000) ws.terminate();
      if (this.ready) lastReady = Date.now();
    }, 1000);
    let lastReady = Date.now();
    ws.once('close', (code, reason) => {
      clearTimeout(watchdog);
      clearInterval(readiness);
      const err = new Error(code === 1008 ? 'Server access token was rejected.' :
        code === 1013 ? 'Translation server is at capacity.' :
        code === 1000 && reason.length ? reason.toString() : 'Translation server disconnected.');
      settle(err);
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
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.terminate();
    this.status('disconnected');
  }

  async setTargetLanguage(language: SupportedLanguage) {
    if (this.language === language) return;
    const restart = !!this.ws;
    this.language = language;
    if (!restart) return;
    this.stop();
    this.emit('interrupted');
    await this.start();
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
    const patch: TranslationControls = {};
    if (ttsSpeed !== undefined && ttsSpeed !== this.controls.ttsSpeed) patch.ttsSpeed = ttsSpeed;
    if (multiSpeakerVoices !== undefined && multiSpeakerVoices !== this.controls.multiSpeakerVoices) {
      patch.multiSpeakerVoices = multiSpeakerVoices;
    }
    if (Object.keys(patch).length) this.configure(patch);
  }

  private configure(patch: TranslationControls) {
    Object.assign(this.controls, patch);
    if (this.ws) sendStream(this.ws, { type: 'configure', ...patch });
  }

  private status(state: PoolStatusEvent['state']) {
    this.emit('status', { state, targetLanguage: this.language, sttConnected: this.ready, ttsConnected: this.ready });
  }
}
