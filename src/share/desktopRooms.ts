import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { listAudioApps } from '../audio/appDiscovery';
import { ProcessTap, type ProcessAudioTap, type TapFormat } from '../audio/processTap';
import { AudioResampler } from '../audio/resampler';
import { SilenceGate } from '../audio/vad';
import { isSupportedLanguage, type SupportedLanguage } from '../config/constants';
import { HEARTBEAT_MS, LEASE_MS, type ChannelState } from './election';
import {
  parseMessage,
  parseServerBaseUrl,
  ROOM_ID_PATTERN,
  STREAM_PATH,
  TOKEN_PATTERN,
  type ProviderStatus,
  type RoomAccess,
  type RoomInvite,
  type ServerCredentials,
} from './protocol';
import { openStream, requestStream, sendStream } from './socket';

export interface RoomSnapshot {
  language: SupportedLanguage | null;
  ownedLanguage: SupportedLanguage | null;
  languages: SupportedLanguage[];
  hasOwnedRoom: boolean;
  hosting: boolean;
  state: 'disconnected' | 'connecting' | ChannelState;
  provider: ProviderStatus;
  source?: string;
  notice?: string;
}

export interface RoomAudio {
  pcm24k: Uint8Array;
  phraseStart: boolean;
  text?: string;
  latencyMs?: number;
}

export function readInvite(input: string): RoomInvite {
  if (input.length > 2048) throw new Error('Invalid room invitation.');
  const url = new URL(input.trim());
  if (url.username || url.password || url.search) {
    throw new Error('Invalid room invitation.');
  }
  const origin = parseServerBaseUrl(`${url.origin}${url.pathname}`);
  const parts = new URLSearchParams(url.hash.slice(1));
  const room = parts.get('room') ?? '';
  const language = parts.get('language');
  const token = parts.get('token') ?? '';
  const role = parts.get('role') ?? 'listen';
  if (
    !ROOM_ID_PATTERN.test(room) ||
    !TOKEN_PATTERN.test(token) ||
    !isSupportedLanguage(language) ||
    role !== 'listen'
  ) {
    throw new Error('Invalid room invitation.');
  }
  return { origin, room, language, token, role: 'listen' };
}

export class DesktopRooms {
  private owned?: RoomAccess;
  private invite?: RoomInvite;
  private languages: SupportedLanguage[] = [];
  private socket?: WebSocket;
  private tap?: ProcessAudioTap;
  private generation?: number;
  private state: RoomSnapshot['state'] = 'disconnected';
  private provider: ProviderStatus = 'connecting';
  private hosting = false;
  private source?: string;
  private sourcePid?: number;
  private notice?: string;
  private device = randomUUID();
  private retry?: NodeJS.Timeout;
  private phase = 0;
  private skipPhrase = true;

  constructor(
    private readonly emit: (snapshot: RoomSnapshot) => void,
    private readonly reset: () => void,
    private readonly audio: (event: RoomAudio) => void,
    private readonly listApps = listAudioApps,
    private readonly createTap: () => ProcessAudioTap = () => new ProcessTap(),
    private readonly onSameLangWindow?: (window: { startWallMs: number; endWallMs: number }) => void,
    private readonly shouldMutePublisherTap?: () => boolean,
    private readonly onPublisherPcm?: (chunk: Buffer, format: TapFormat) => void,
  ) {}

  isJoined() {
    return !!this.invite;
  }

  hasOwnedRoom() {
    return !!this.owned;
  }

  isHosting() {
    return this.hosting;
  }

  isSource(pid: number) {
    return pid === this.sourcePid;
  }

  getOwnedRoom(): RoomAccess | undefined {
    return this.owned;
  }

  getOwnedInvite(language?: SupportedLanguage): RoomInvite | undefined {
    const owned = this.owned;
    if (!owned) return undefined;
    const lang = language && owned.languages.includes(language) ? language : owned.languages[0];
    return {
      origin: owned.origin,
      room: owned.room,
      language: lang,
      token: owned.listenerToken,
      role: 'listen',
    };
  }

  setCaptureMuted(muted: boolean) {
    if (this.tap?.isCapturing()) {
      this.tap.setOriginalMuted(muted);
    }
  }

  snapshot(): RoomSnapshot {
    return {
      language: this.invite?.language ?? this.owned?.languages[0] ?? null,
      ownedLanguage: this.owned?.languages[0] ?? null,
      languages: this.languages.length > 0 ? this.languages : this.owned?.languages ?? [],
      hasOwnedRoom: !!this.owned,
      hosting: this.hosting,
      state: this.state,
      provider: this.provider,
      source: this.source,
      notice: this.notice,
    };
  }

  /**
   * Create a room on the server without starting audio capture or playback yet.
   * The host begins sharing when they explicitly press Start.
   */
  async create(
    credentials: ServerCredentials,
    languages: SupportedLanguage[],
    stillAllowed: () => boolean,
  ): Promise<RoomAccess> {
    const { origin, token } = credentials;
    const revision = this.phase;
    const data = await requestStream(origin, STREAM_PATH, { type: 'create', token, languages }, 'created');
    const { room, ownerToken, listenerToken, publisherToken } = data;
    const accepted = data.languages;
    if (
      typeof room !== 'string' ||
      !ROOM_ID_PATTERN.test(room) ||
      typeof ownerToken !== 'string' ||
      !TOKEN_PATTERN.test(ownerToken) ||
      typeof listenerToken !== 'string' ||
      !TOKEN_PATTERN.test(listenerToken) ||
      !Array.isArray(accepted) ||
      !accepted.length ||
      !accepted.every(isSupportedLanguage)
    ) {
      throw new Error('Invalid room response.');
    }
    if (revision !== this.phase || !stillAllowed()) throw new Error('Room creation was superseded.');
    this.owned = {
      origin,
      room,
      ownerToken,
      listenerToken,
      publisherToken: typeof publisherToken === 'string' ? publisherToken : ownerToken,
      languages: accepted,
    };
    this.languages = accepted;
    this.notice = undefined;
    this.changed();
    return this.owned;
  }

  /** Start hosting (capturing local app audio & publishing as the sole owner) when Start is clicked. */
  async startHosting(pid: number, language?: SupportedLanguage): Promise<void> {
    const owned = this.owned;
    if (!owned) throw new Error('Create a room first.');
    const targetLang = language && owned.languages.includes(language) ? language : owned.languages[0];
    const revision = ++this.phase;
    const source = await this.listApps({ includeIcons: false }).then((apps) =>
      apps.find((candidate) => candidate.pid === pid)
    );
    if (revision !== this.phase) return;
    if (!source || source.pid === process.pid || /\b(?:live translator|electron)\b/i.test(source.name)) {
      throw new Error('Select the call app, not Live Translator.');
    }
    this.stopSession();
    this.invite = {
      origin: owned.origin,
      room: owned.room,
      language: targetLang,
      token: owned.listenerToken,
      role: 'listen',
    };
    this.languages = owned.languages;
    this.source = source.name;
    this.sourcePid = pid;
    this.hosting = true;
    this.notice = undefined;
    this.connect({ pid, token: owned.ownerToken });
  }

  /** Connect to an existing room as a listener. */
  join(invite: RoomInvite) {
    this.stopSession();
    this.invite = invite;
    this.languages = [invite.language];
    this.connect();
  }

  select(language: SupportedLanguage) {
    if (this.invite && this.languages.includes(language)) {
      const next = { ...this.invite, language };
      if (this.hosting && this.sourcePid && this.owned) {
        this.invite = next;
        this.disconnect();
        this.connect({ pid: this.sourcePid, token: this.owned.ownerToken });
      } else {
        this.join(next);
      }
      return;
    }
    throw new Error('Unknown room language.');
  }

  /** Stop active listening/publishing without ending the owned room on the server. */
  stopSession() {
    this.phase++;
    this.invite = undefined;
    this.releaseTap();
    this.disconnect();
    this.state = 'disconnected';
    this.provider = 'connecting';
    this.notice = undefined;
    this.changed();
  }

  /** Alias for stopSession (cleanup on stop/exit). */
  leave() {
    this.stopSession();
  }

  /** Return the single shareable listener invite link for the owned or joined room. */
  link(): string {
    const owned = this.owned;
    if (owned) {
      const language = this.invite?.language ?? owned.languages[0];
      return `${owned.origin}/#${new URLSearchParams({
        room: owned.room,
        language,
        token: owned.listenerToken,
        role: 'listen',
      })}`;
    }
    if (this.invite) {
      return `${this.invite.origin}/#${new URLSearchParams({
        room: this.invite.room,
        language: this.invite.language,
        token: this.invite.token,
        role: 'listen',
      })}`;
    }
    throw new Error('No active room link to copy.');
  }

  /** Owner action: terminate every channel in the owned room on the server and clear it locally. */
  async endOwnedRoom(): Promise<void> {
    const owned = this.owned;
    this.owned = undefined;
    this.languages = [];
    this.stopSession();
    if (!owned) return;
    await Promise.allSettled(
      owned.languages.map((language) =>
        requestStream(
          owned.origin,
          STREAM_PATH,
          { type: 'join', role: 'owner', room: owned.room, language, token: owned.ownerToken },
          'ack',
          { type: 'end' },
        )
      )
    );
  }

  private changed() {
    this.emit(this.snapshot());
  }

  private resetPlayback() {
    this.skipPhrase = true;
    this.reset();
  }

  private releaseTap() {
    const tap = this.tap;
    this.tap = undefined;
    tap?.emergencyRestoreSync();
    this.hosting = false;
    this.source = undefined;
    this.sourcePid = undefined;
  }

  private disconnect() {
    clearTimeout(this.retry);
    const ws = this.socket;
    this.socket = undefined;
    this.generation = undefined;
    ws?.terminate();
    this.resetPlayback();
  }

  private connect(publish?: { pid: number; token: string }) {
    const invite = this.invite;
    if (!invite) return;
    const ws = openStream(invite.origin, STREAM_PATH, {
      type: 'join',
      room: invite.room,
      language: invite.language,
      role: publish ? 'publish' : 'listen',
      token: publish?.token ?? invite.token,
      ...(publish ? { device: this.device, speaking: 'target-language', consent: true } : {}),
    });
    this.socket = ws;
    this.state = 'connecting';
    this.provider = 'connecting';
    this.changed();

    let deadline: NodeJS.Timeout;
    const renew = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => ws.terminate(), LEASE_MS + 1000);
    };
    ws.on('open', renew);
    ws.on('ping', renew);

    let tap: ProcessAudioTap | undefined;
    let lease: number | undefined;
    let sequence = 0;
    let resampler: AudioResampler | undefined;
    const gate = new SilenceGate({ continuousMode: true, preRollFrames: 0 });
    let tapFormat: TapFormat | undefined;
    const configure = (format: TapFormat) => {
      tapFormat = format;
      resampler = new AudioResampler({
        inputSampleRate: format.sampleRate,
        inputChannels: format.channels,
        inputFormat: format.format,
      });
      gate.reset();
    };
    const captureFailed = () => {
      if (this.socket !== ws || !tap || this.tap !== tap) return;
      this.notice = 'Capture stopped. Check the selected app and audio permissions.';
      this.stopSession();
    };
    const heartbeat = publish
      ? setInterval(() => {
          if (!tap || this.tap !== tap) return;
          try {
            process.kill(publish.pid, 0);
          } catch {
            captureFailed();
            return;
          }
          sendStream(ws, { type: 'heartbeat', generation: lease });
        }, HEARTBEAT_MS)
      : undefined;

    ws.once('close', (code) => {
      clearTimeout(deadline);
      clearInterval(heartbeat);
      if (this.socket !== ws) return;
      this.socket = undefined;
      const wasPublishing = publish;
      this.releaseTap();
      this.resetPlayback();
      if (code === 1008 || this.state === 'ended') {
        this.state = 'ended';
        if (code === 1008) this.notice = 'Invitation rejected or room ended.';
      } else {
        this.notice = 'Disconnected. Reconnecting...';
        this.state = 'connecting';
        this.retry = setTimeout(() => {
          if (!this.invite) return;
          if (wasPublishing && this.owned) {
            void this.startHosting(wasPublishing.pid, this.invite.language).catch(() => {
              this.state = 'ended';
              this.notice = 'Could not resume audio capture.';
              this.changed();
            });
          } else {
            this.connect();
          }
        }, 1200);
      }
      this.changed();
    });

    ws.on('message', (raw, binary) => {
      if (this.socket !== ws || binary || !Buffer.isBuffer(raw)) return;
      const msg = parseMessage(raw);
      if (!msg) return;
      if (
        msg.type === 'joined' &&
        Array.isArray(msg.languages) &&
        msg.languages.every(isSupportedLanguage) &&
        msg.languages.includes(invite.language)
      ) {
        this.languages = msg.languages;
        this.changed();
      }
      if (msg.type === 'state' && (msg.state === 'waiting' || msg.state === 'live' || msg.state === 'ended')) {
        this.state = msg.state;
        this.generation = typeof msg.generation === 'number' ? msg.generation : undefined;
        this.provider = 'connecting';
        this.resetPlayback();
        if (msg.state === 'ended') {
          this.releaseTap();
          this.disconnect();
        } else {
          this.notice = undefined;
        }
        this.changed();
      } else if (msg.type === 'provider' && ['connecting', 'ready', 'unavailable'].includes(String(msg.status))) {
        this.provider = msg.status as ProviderStatus;
        if (this.provider !== 'ready') this.resetPlayback();
        this.changed();
      } else if (
        msg.type === 'audio' &&
        this.state === 'live' &&
        this.provider === 'ready' &&
        this.generation === msg.generation &&
        typeof msg.pcm === 'string'
      ) {
        const pcm = Buffer.from(msg.pcm, 'base64');
        if (!pcm.length || pcm.length % 2) return;
        if (msg.phraseStart === true) this.skipPhrase = false;
        const latencyMs =
          typeof msg.latencyMs === 'number' && Number.isFinite(msg.latencyMs) && msg.latencyMs >= 0
            ? msg.latencyMs
            : undefined;
        if (!this.skipPhrase) {
          this.audio({
            pcm24k: new Uint8Array(pcm),
            phraseStart: msg.phraseStart === true,
            text: typeof msg.text === 'string' ? msg.text : undefined,
            ...(latencyMs !== undefined ? { latencyMs } : {}),
          });
        }
      } else if (
        msg.type === 'same-language' &&
        this.state === 'live' &&
        this.provider === 'ready' &&
        this.generation === msg.generation &&
        typeof msg.ageStartMs === 'number' &&
        Number.isFinite(msg.ageStartMs) &&
        msg.ageStartMs >= 0 &&
        typeof msg.ageEndMs === 'number' &&
        Number.isFinite(msg.ageEndMs) &&
        msg.ageEndMs >= 0 &&
        msg.ageStartMs >= msg.ageEndMs
      ) {
        const now = Date.now();
        this.onSameLangWindow?.({
          startWallMs: now - msg.ageStartMs,
          endWallMs: now - msg.ageEndMs,
        });
      }

      if (!publish || this.socket !== ws) return;
      if (msg.type === 'joined' && !tap) {
        tap = this.tap = this.createTap();
        tap.on('error', captureFailed);
        tap.on('close', captureFailed);
        tap.on('formatChanged', configure);
        tap.on('pcm', (chunk: Buffer) => {
          if (this.tap !== tap) return;
          if (tapFormat && this.onPublisherPcm) {
            this.onPublisherPcm(chunk, tapFormat);
          }
          if (lease === undefined || !resampler) return;
          for (const pcm of resampler.process(chunk)) {
            const frame = gate.processFrame(pcm);
            for (const audio of frame.framesToSend) {
              const packet = Buffer.allocUnsafe(8 + audio.length);
              packet.writeUInt32LE(lease, 0);
              packet.writeUInt32LE(++sequence, 4);
              audio.copy(packet, 8);
              if (!sendStream(ws, packet)) return;
            }
          }
        });
        void tap.startCapture(publish.pid, { muted: this.shouldMutePublisherTap?.() === true }).then((format) => {
          if (this.tap !== tap || this.socket !== ws) return;
          configure(format);
          sendStream(ws, { type: 'available' });
          this.changed();
        }, captureFailed);
      } else if (msg.type === 'prepare') {
        sendStream(ws, { type: 'ready', offer: msg.offer, ready: !!tap?.isCapturing() && !!resampler });
      } else if (
        msg.type === 'grant' &&
        this.tap &&
        this.tap === tap &&
        typeof msg.generation === 'number' &&
        Number.isInteger(msg.generation) &&
        msg.generation > 0 &&
        msg.generation <= 0xffffffff
      ) {
        resampler?.reset();
        gate.reset();
        sequence = 0;
        lease = msg.generation;
        sendStream(ws, { type: 'heartbeat', generation: lease });
        this.changed();
      } else if (msg.type === 'revoke') {
        lease = undefined;
        this.releaseTap();
        this.notice = 'Sharing stopped.';
        this.changed();
      }
    });
  }
}
