import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { listAudioApps } from '../audio/appDiscovery';
import { ProcessTap, type ProcessAudioTap, type TapFormat } from '../audio/processTap';
import { AudioResampler } from '../audio/resampler';
import { SilenceGate } from '../audio/vad';
import { isSupportedLanguage, type SupportedLanguage } from '../config/constants';
import { HEARTBEAT_MS, LEASE_MS, type ChannelState } from './election';
import {
  parseMessage, parseServerBaseUrl, ROOM_ID_PATTERN, STREAM_PATH, TOKEN_PATTERN,
  type ProviderStatus, type RoomAccess, type RoomInvite, type ServerCredentials, type Speaking,
} from './protocol';
import { openStream, requestStream, sendStream } from './socket';

export interface RoomSnapshot {
  language: SupportedLanguage | null;
  ownedLanguages: SupportedLanguage[];
  languages: SupportedLanguage[];
  canPublish: boolean;
  canCopy: boolean;
  ownsChannel: boolean;
  state: 'disconnected' | 'connecting' | ChannelState;
  provider: ProviderStatus;
  publisher: 'off' | 'checking' | 'backup' | 'active';
  source?: string;
  notice?: string;
}

export interface RoomAudio {
  pcm24k: Uint8Array;
  phraseStart: boolean;
  text?: string;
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
  if (!ROOM_ID_PATTERN.test(room) || !TOKEN_PATTERN.test(token) ||
      !isSupportedLanguage(language) || (role !== 'listen' && role !== 'publish')) {
    throw new Error('Invalid room invitation.');
  }
  return { origin, room, language, token, role };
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
  private publisher: RoomSnapshot['publisher'] = 'off';
  private source?: string;
  private sourcePid?: number;
  private checkingPid?: number;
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
  ) {}

  isJoined() { return !!this.invite; }
  isSource(pid: number) { return pid === this.sourcePid; }
  snapshot(): RoomSnapshot {
    const owner = this.owner();
    return {
      language: this.invite?.language ?? null,
      ownedLanguages: this.owned?.languages ?? [],
      languages: this.languages,
      ownsChannel: !!owner,
      canPublish: !!owner || this.invite?.role === 'publish',
      canCopy: !!owner || this.invite?.role === 'listen',
      state: this.state, provider: this.provider, publisher: this.publisher,
      source: this.source, notice: this.notice,
    };
  }

  async create(credentials: ServerCredentials, languages: SupportedLanguage[], stillAllowed: () => boolean) {
    const { origin, token } = credentials;
    const revision = this.phase;
    const data = await requestStream(origin, STREAM_PATH, { type: 'create', token, languages }, 'created');
    const { room, ownerToken, listenerToken, publisherToken } = data;
    const accepted = data.languages;
    if (typeof room !== 'string' || !ROOM_ID_PATTERN.test(room) ||
        typeof ownerToken !== 'string' || !TOKEN_PATTERN.test(ownerToken) ||
        typeof listenerToken !== 'string' || !TOKEN_PATTERN.test(listenerToken) ||
        typeof publisherToken !== 'string' || !TOKEN_PATTERN.test(publisherToken) ||
        !Array.isArray(accepted) || !accepted.length || !accepted.every(isSupportedLanguage)) {
      throw new Error('Invalid room response.');
    }
    if (revision !== this.phase || !stillAllowed()) throw new Error('Room creation was superseded.');
    this.owned = { origin, room, ownerToken, listenerToken, publisherToken, languages: accepted };
    this.select(accepted[0]);
  }

  select(language: SupportedLanguage) {
    if (this.invite && this.languages.includes(language)) {
      this.join({ ...this.invite, language });
      return;
    }
    const owned = !this.invite ? this.owned : undefined;
    if (!owned?.languages.includes(language)) throw new Error('Unknown room language.');
    this.join({ origin: owned.origin, room: owned.room, language, token: owned.listenerToken, role: 'listen' });
  }

  join(invite: RoomInvite) {
    this.leave();
    this.invite = invite;
    this.languages = this.owner()?.languages ?? [invite.language];
    this.connect();
  }

  leave() {
    this.phase++;
    this.invite = undefined;
    this.languages = [];
    this.releaseTap();
    this.disconnect();
    this.state = 'disconnected';
    this.provider = 'connecting';
    this.notice = undefined;
    this.changed();
  }

  link(role: RoomInvite['role']) {
    const invite = this.invite;
    const owner = this.owner();
    const token = role === 'publish' ? owner?.publisherToken
      : owner?.listenerToken ?? (invite?.role === 'listen' ? invite.token : undefined);
    if (!invite || !token) throw new Error('This invitation cannot be shared.');
    return `${invite.origin}/#${new URLSearchParams({ room: invite.room, language: invite.language, token, role })}`;
  }

  async optIn(pid: number, speaking: Speaking) {
    const invite = this.invite;
    const token = this.owner()?.ownerToken ?? (invite?.role === 'publish' ? invite.token : undefined);
    if (!invite || !token || this.publisher !== 'off' || this.state === 'ended') {
      throw new Error('An active channel and a publisher invitation are required.');
    }
    const revision = ++this.phase;
    this.checkingPid = pid;
    const source = await this.listApps({ includeIcons: false })
      .then((apps) => apps.find((candidate) => candidate.pid === pid))
      .finally(() => { if (revision === this.phase) this.checkingPid = undefined; });
    if (revision !== this.phase) return;
    if (!source || source.pid === process.pid || /\b(?:live translator|electron)\b/i.test(source.name)) {
      throw new Error('Select the call app, not Live Translator.');
    }
    this.source = source.name;
    this.sourcePid = pid;
    this.publisher = 'checking';
    this.notice = undefined;
    this.disconnect();
    this.connect({ pid, token, speaking });
  }

  withdraw() {
    this.phase++;
    this.checkingPid = undefined;
    if (this.publisher === 'off') return;
    if (this.socket) sendStream(this.socket, { type: 'withdraw' });
    this.releaseTap();
    this.disconnect();
    if (this.invite) this.connect();
    else this.changed();
  }

  sourceChanged(pid: number) {
    const current = this.sourcePid ?? this.checkingPid;
    if (current !== undefined && current !== pid) this.withdraw();
  }

  async command(action: 'end' | 'handoff') {
    const invite = this.invite;
    if (!invite) throw new Error('Join a channel first.');
    const owner = this.owner();
    if (action === 'handoff' && this.publisher === 'active' && this.socket) {
      sendStream(this.socket, { type: 'handoff' });
      this.notice = 'Looking for a backup...';
      this.changed();
      return;
    }
    if (!owner || action !== 'end') throw new Error('This action is not available.');
    await requestStream(invite.origin, STREAM_PATH, {
      type: 'join', role: 'owner', room: invite.room, language: invite.language, token: owner.ownerToken,
    }, 'ack', { type: action });
  }

  private owner() { return this.owned?.room === this.invite?.room && this.owned?.origin === this.invite?.origin ? this.owned : undefined; }
  private changed() { this.emit(this.snapshot()); }
  private resetPlayback() { this.skipPhrase = true; this.reset(); }
  private releaseTap() {
    const tap = this.tap;
    this.tap = undefined;
    tap?.emergencyRestoreSync();
    this.publisher = 'off';
    this.source = undefined;
    this.sourcePid = undefined;
    this.checkingPid = undefined;
  }
  private disconnect() {
    clearTimeout(this.retry);
    const ws = this.socket;
    this.socket = undefined;
    this.generation = undefined;
    ws?.terminate();
    this.resetPlayback();
  }

  private connect(publish?: { pid: number; token: string; speaking: Speaking }) {
    const invite = this.invite;
    if (!invite) return;
    const ws = openStream(invite.origin, STREAM_PATH, {
      type: 'join', room: invite.room, language: invite.language,
      role: publish ? 'publish' : 'listen', token: publish?.token ?? invite.token,
      ...(publish ? { device: this.device, speaking: publish.speaking, consent: true } : {}),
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
    let quietFrames = 0;
    let resampler: AudioResampler | undefined;
    const gate = new SilenceGate({ continuousMode: true, preRollFrames: 0 });
    const configure = (format: TapFormat) => {
      resampler = new AudioResampler({
        inputSampleRate: format.sampleRate, inputChannels: format.channels, inputFormat: format.format,
      });
      gate.reset();
    };
    const captureFailed = () => {
      if (this.socket !== ws || !tap || this.tap !== tap) return;
      this.notice = 'Capture stopped. Check the selected app and audio permissions.';
      this.withdraw();
    };
    const heartbeat = publish ? setInterval(() => {
      if (!tap || this.tap !== tap) return;
      try { process.kill(publish.pid, 0); } catch { captureFailed(); return; }
      sendStream(ws, { type: 'heartbeat', generation: lease });
      if (lease !== undefined && quietFrames >= 12) sendStream(ws, { type: 'pause', generation: lease });
    }, HEARTBEAT_MS) : undefined;
    ws.once('close', (code) => {
      clearTimeout(deadline);
      clearInterval(heartbeat);
      if (this.socket !== ws) return;
      this.socket = undefined;
      this.releaseTap();
      this.resetPlayback();
      if (code === 1008 || this.state === 'ended') {
        this.state = 'ended';
        if (code === 1008) this.notice = 'Invitation rejected or room ended.';
      } else {
        this.notice = publish ? 'Disconnected. Publishing is off; reconnecting as a listener.'
          : 'Disconnected. Reconnecting...';
        this.state = 'connecting';
        this.retry = setTimeout(() => this.connect(), 1200);
      }
      this.changed();
    });
    ws.on('message', (raw, binary) => {
      if (this.socket !== ws || binary || !Buffer.isBuffer(raw)) return;
      const msg = parseMessage(raw);
      if (!msg) return;
      if (msg.type === 'joined' && Array.isArray(msg.languages) && msg.languages.every(isSupportedLanguage) &&
          msg.languages.includes(invite.language)) {
        this.languages = msg.languages;
        this.changed();
      }
      if (msg.type === 'state' && (msg.state === 'waiting' || msg.state === 'live' || msg.state === 'ended')) {
        this.state = msg.state;
        this.generation = typeof msg.generation === 'number' ? msg.generation : undefined;
        this.provider = 'connecting';
        this.resetPlayback();
        if (msg.state === 'ended') { this.releaseTap(); this.disconnect(); }
        else if (!publish) this.notice = undefined;
        this.changed();
      } else if (msg.type === 'provider' && ['connecting', 'ready', 'unavailable'].includes(String(msg.status))) {
        this.provider = msg.status as ProviderStatus;
        if (this.provider !== 'ready') this.resetPlayback();
        this.changed();
      } else if (msg.type === 'audio' && this.state === 'live' && this.provider === 'ready' &&
          this.generation === msg.generation && typeof msg.pcm === 'string') {
        const pcm = Buffer.from(msg.pcm, 'base64');
        if (!pcm.length || pcm.length % 2) return;
        if (msg.phraseStart === true) this.skipPhrase = false;
        if (!this.skipPhrase) this.audio({
          pcm24k: new Uint8Array(pcm), phraseStart: msg.phraseStart === true,
          text: typeof msg.text === 'string' ? msg.text : undefined,
        });
      }
      if (!publish || this.socket !== ws) return;
      if (msg.type === 'joined' && !tap) {
        tap = this.tap = this.createTap();
        tap.on('error', captureFailed);
        tap.on('close', captureFailed);
        tap.on('formatChanged', configure);
        tap.on('pcm', (chunk: Buffer) => {
          if (this.tap !== tap || lease === undefined || !resampler) return;
          for (const pcm of resampler.process(chunk)) {
            const frame = gate.processFrame(pcm);
            quietFrames = frame.rms < 0.0035 ? quietFrames + 1 : 0;
            if (quietFrames === 12) sendStream(ws, { type: 'pause', generation: lease });
            for (const audio of frame.framesToSend) {
              const packet = Buffer.allocUnsafe(8 + audio.length);
              packet.writeUInt32LE(lease, 0);
              packet.writeUInt32LE(++sequence, 4);
              audio.copy(packet, 8);
              if (!sendStream(ws, packet)) return;
            }
          }
        });
        void tap.startCapture(publish.pid, { muted: false }).then((format) => {
          if (this.tap !== tap || this.socket !== ws) return;
          configure(format);
          this.publisher = 'backup';
          sendStream(ws, { type: 'available' });
          this.changed();
        }, captureFailed);
      } else if (msg.type === 'prepare') {
        sendStream(ws, { type: 'ready', offer: msg.offer, ready: !!tap?.isCapturing() && !!resampler });
      } else if (msg.type === 'grant' && this.tap && this.tap === tap && typeof msg.generation === 'number' &&
          Number.isInteger(msg.generation) && msg.generation > 0 && msg.generation <= 0xffffffff) {
        resampler?.reset();
        gate.reset();
        sequence = quietFrames = 0;
        lease = msg.generation;
        this.publisher = 'active';
        sendStream(ws, { type: 'heartbeat', generation: lease });
        this.changed();
      } else if (msg.type === 'revoke') {
        lease = undefined;
        this.releaseTap();
        this.notice = 'Publishing stopped.';
        this.disconnect();
        this.connect();
        this.changed();
      } else if (msg.type === 'no_backup') {
        this.notice = 'No backup is ready. You are still publishing.';
        this.changed();
      }
    });
  }
}
