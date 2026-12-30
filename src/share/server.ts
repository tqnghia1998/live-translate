import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import {
  AUDIO_CONFIG,
  isSupportedLanguage,
  MAX_TRANSLATION_TERMS_BYTES,
  type SupportedLanguage,
  type TranslationTerm,
} from '../config/constants';
import { parseTranslationControls } from '../soniox/controls';
import { HEARTBEAT_MS, LEASE_MS, PublisherElection } from './election';
import { parseMessage, PERSONAL_PATH, STREAM_PATH } from './protocol';
import type { StartTranslation, TranslationSession } from './translation';

export interface ShareOptions {
  languages: readonly SupportedLanguage[];
  ownerToken: string;
  publisherToken: string;
  listenerToken: string;
  publicOrigin: string;
  accessToken?: string;
  publicDir?: string;
  startTranslation: StartTranslation;
}

const MAX_BUFFERED = 64 * 1024;
const MAX_ROOMS = 32;
const MAX_PERSONAL = 16;
const ROOM_LIFETIME_MS = 8 * 60 * 60 * 1000;
function resolvePublicDir(explicit?: string): string {
  if (explicit) return explicit;
  const besideBundle = path.resolve(__dirname, 'public');
  if (existsSync(path.join(besideBundle, 'index.html'))) return besideBundle;
  return path.resolve(__dirname, '../../src/share/public');
}
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/player.js', ['player.js', 'text/javascript']],
  ['/player.css', ['player.css', 'text/css']],
]);

export function createShareServer(options: ShareOptions) {
  const tokens = [options.ownerToken, options.publisherToken, options.listenerToken,
    ...(options.accessToken === undefined ? [] : [options.accessToken])];
  if (tokens.some((token) => !token) || new Set(tokens).size !== tokens.length) {
    throw new Error('Server tokens must be distinct and non-empty.');
  }
  const resolvedPublicDir = resolvePublicDir(options.publicDir);
  const publicAssets = new Map([...assets].map(([url, [file, mime]]) =>
    [url, { body: readFileSync(path.join(resolvedPublicDir, file)), mime }]
  ));
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0];
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/health') {
      const body = JSON.stringify({ status: 'ok' });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': Buffer.byteLength(body),
      }).end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    const asset = req.method === 'GET' && publicAssets.get(pathname);
    if (!asset) { res.writeHead(404).end(); return; }
    res.writeHead(200, {
      'Content-Type': `${asset.mime}; charset=utf-8`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    }).end(asset.body);
  });
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    // The glossary budget includes JSON escaping; leave room for the wire envelope.
    maxPayload: MAX_TRANSLATION_TERMS_BYTES + 32 * 1024,
  });
  // Negotiate on the same connection that will receive the glossary.
  wss.on('headers', (headers) => headers.push('X-Translation-Glossary: 1'));
  function createRoom(
    ownerToken: string,
    publisherToken: string,
    listenerToken: string,
    languages: readonly SupportedLanguage[],
    translationTerms?: TranslationTerm[],
  ) {
    return {
      ownerToken, publisherToken, listenerToken, expires: performance.now() + ROOM_LIFETIME_MS,
      channels: new Map(languages.map((language) => [language, createChannel(language, translationTerms)])),
    };
  }
  const legacy = createRoom(options.ownerToken, options.publisherToken, options.listenerToken, options.languages);
  const rooms = new Map<string, ReturnType<typeof createRoom>>();
  let nextId = 0;
  let personalCount = 0;

  function send(ws: WebSocket, message: object | string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return; }
    ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  function createChannel(language: SupportedLanguage, translationTerms?: TranslationTerm[]) {
    const listeners = new Set<WebSocket>();
    let session: TranslationSession | undefined;
    let provider = 'connecting';
    const frames = frameBudget();
    const broadcast = (message: object) => {
      const payload = JSON.stringify(message);
      for (const ws of listeners) send(ws, payload);
    };
    const election = new PublisherElection((state, generation) => {
      const previous = session;
      session = undefined;
      previous?.stop();
      frames.reset();
      provider = 'connecting';
      broadcast({ type: 'state', state, generation });
      if (state !== 'live') return;
      const isCurrent = () => election.snapshot().generation === generation;
      try {
        session = options.startTranslation(language, ({ pcm24k, phraseStart, text, latencyMs }) => {
          if (isCurrent() && provider === 'ready') {
            broadcast({
              type: 'audio',
              generation,
              pcm: pcm24k.toString('base64'),
              phraseStart,
              text,
              ...(typeof latencyMs === 'number' && Number.isFinite(latencyMs)
                ? { latencyMs: Math.round(latencyMs) }
                : {}),
            });
          }
        }, (status) => {
          if (!isCurrent()) return;
          provider = status;
          broadcast({ type: 'provider', status });
        }, undefined, {
          translationTerms,
          sameLangWindow: ({ startWallMs, endWallMs }) => {
            if (!isCurrent() || provider !== 'ready') return;
            const now = Date.now();
            const ageStartMs = Math.max(0, Math.round(now - startWallMs));
            const ageEndMs = Math.max(0, Math.round(now - endWallMs));
            if (ageStartMs >= ageEndMs) {
              broadcast({ type: 'same-language', generation, ageStartMs, ageEndMs });
            }
          },
        });
      } catch {
        provider = 'unavailable';
        broadcast({ type: 'provider', status: provider });
      }
    });
    return {
      election,
      listen(ws: WebSocket) {
        listeners.add(ws);
        send(ws, { type: 'state', ...election.snapshot() });
        send(ws, { type: 'provider', status: provider });
        ws.once('close', () => listeners.delete(ws));
      },
      frame(id: number, frame: Buffer) {
        const pcm = frame.subarray(8);
        if (election.acceptFrame(id, frame.readUInt32LE(0), frame.readUInt32LE(4), pcm) && frames.take()) session?.send(pcm);
      },
    };
  }

  server.on('upgrade', (req, socket, head) => {
    if ((req.url !== STREAM_PATH && req.url !== PERSONAL_PATH) || wss.clients.size >= 128 ||
        (req.headers.origin !== undefined && (req.url !== STREAM_PATH || req.headers.origin !== options.publicOrigin))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      req.socket.setNoDelay(true);
      wss.emit('connection', ws, req);
    });
  });

  const recentDrops = new Map<string, number>();
  wss.on('connection', (ws, req) => {
    const fromBrowser = req.headers.origin !== undefined;
    const personal = req.url === PERSONAL_PATH;
    const id = ++nextId;
    let channel: ReturnType<typeof createChannel> | undefined;
    let role: 'listen' | 'publish' | 'owner' | 'personal' | undefined;
    let personalSession: TranslationSession | undefined;
    let personalProvider: string;
    let personalLanguage: SupportedLanguage | undefined;
    let personalEpoch = 0;
    let speakerConfiguredAt = -Infinity;
    let pendingSpeakerValue: boolean | undefined;
    let pendingSpeakerTimer: NodeJS.Timeout | undefined;
    let lastLanguageAt = -Infinity;
    let langSeq = 0;
    let lastFrameAt = 0;
    let clockOffset: number | undefined;
    const frames = frameBudget();
    const sessionExpiry = personal ? setTimeout(() => ws.close(1000, 'Session expired'), ROOM_LIFETIME_MS) : undefined;
    let lastPong = performance.now();
    let rtt: number | undefined;
    let device: string | undefined;
    let withdrew = false;
    let available = false;
    let listenOnly = false;
    let preferred = false;
    let ping: { value: Buffer; at: number } | undefined;
    const authTimeout = setTimeout(() => ws.terminate(), LEASE_MS);
    const heartbeat = setInterval(() => {
      const now = performance.now();
      if (now - lastPong >= LEASE_MS) { ws.terminate(); return; }
      if (ws.readyState === WebSocket.OPEN) {
        ping = { value: Buffer.from(randomUUID()), at: now };
        ws.ping(ping.value);
      }
    }, HEARTBEAT_MS);
    ws.on('pong', (buffer) => {
      if (!ping || !buffer.equals(ping.value)) return;
      lastPong = performance.now();
      rtt = lastPong - ping.at;
      ping = undefined;
    });
    ws.on('error', () => ws.terminate());
    ws.once('close', () => {
      clearTimeout(authTimeout);
      clearTimeout(sessionExpiry);
      clearTimeout(pendingSpeakerTimer);
      clearInterval(heartbeat);
      if (role === 'personal') {
        personalCount--;
        personalSession?.stop();
        personalSession = undefined;
      }
      if (role === 'publish') {
        if (device && available && !withdrew) {
          recentDrops.delete(device);
          recentDrops.set(device, performance.now());
          if (recentDrops.size > 128) recentDrops.delete(recentDrops.keys().next().value!);
        }
        channel?.election.withdraw(id);
      }
    });
    ws.on('message', (raw, binary) => {
      if (!Buffer.isBuffer(raw)) return;
      if (binary) {
        if (role === 'publish' && raw.length === 8 + AUDIO_CONFIG.FRAME_BYTES) channel?.frame(id, raw);
        if (role === 'personal' && personalProvider === 'ready' &&
            raw.length === 8 + AUDIO_CONFIG.FRAME_BYTES && frames.take()) {
          const sentAt = raw.readDoubleLE(0);
          if (!Number.isFinite(sentAt) || sentAt <= 0) return;
          lastFrameAt = Date.now();
          const offset = lastFrameAt - sentAt;
          clockOffset = clockOffset === undefined || Math.abs(clockOffset - offset) > 2000
            ? offset : clockOffset * 0.97 + offset * 0.03;
          personalSession?.send(raw.subarray(8));
        }
        return;
      }
      const msg = parseMessage(raw);
      if (!msg) return;
      if (personal) {
        if (role === 'personal') {
          if (msg.type === 'configure') {
            const patch = parseTranslationControls(msg);
            if (patch.multiSpeakerVoices !== undefined) {
              const elapsed = performance.now() - speakerConfiguredAt;
              if (elapsed < 200) {
                pendingSpeakerValue = patch.multiSpeakerVoices;
                delete patch.multiSpeakerVoices;
                if (!pendingSpeakerTimer) {
                  pendingSpeakerTimer = setTimeout(() => {
                    pendingSpeakerTimer = undefined;
                    const nextVal = pendingSpeakerValue;
                    pendingSpeakerValue = undefined;
                    if (nextVal !== undefined && personalSession) {
                      speakerConfiguredAt = performance.now();
                      void Promise.resolve(
                        personalSession.configure?.({ multiSpeakerVoices: nextVal })
                      ).catch(() => {});
                    }
                  }, Math.ceil(200 - elapsed));
                }
              } else {
                clearTimeout(pendingSpeakerTimer);
                pendingSpeakerTimer = undefined;
                pendingSpeakerValue = undefined;
                speakerConfiguredAt = performance.now();
              }
            }
            if (Object.keys(patch).length > 0) {
              void Promise.resolve(personalSession?.configure?.(patch)).catch(() => {});
            }
          } else if (msg.type === 'onset') {
            personalSession?.markSpeechOnset?.();
          } else if (msg.type === 'setLanguage' && isSupportedLanguage(msg.language)) {
            const reqId = typeof msg.id === 'number' ? msg.id : undefined;
            if (performance.now() - lastLanguageAt < 200) {
              send(ws, {
                type: 'language',
                id: reqId,
                language: personalLanguage,
                error: 'Too many language switches; wait a moment.',
              });
              return;
            }
            lastLanguageAt = performance.now();
            const seq = ++langSeq;
            const nextLang = msg.language;
            void Promise.resolve(personalSession?.setTargetLanguage?.(nextLang)).then(
              () => {
                if (seq === langSeq) personalLanguage = nextLang;
                send(ws, { type: 'language', id: reqId, language: nextLang });
              },
              (err) => {
                send(ws, {
                  type: 'language',
                  id: reqId,
                  language: personalLanguage,
                  error: err instanceof Error ? err.message : 'Language switch failed.',
                });
              }
            );
          } else if (msg.type === 'resetSpeakers') {
            if (typeof msg.epoch === 'number' && Number.isSafeInteger(msg.epoch) && msg.epoch >= personalEpoch) {
              personalEpoch = msg.epoch;
            }
            personalSession?.resetSpeakerVoices?.();
          }
          return;
        }
        if (msg.type !== 'start' || !options.accessToken || msg.token !== options.accessToken ||
            !isSupportedLanguage(msg.language)) { ws.close(1008, 'Access denied'); return; }
        if (personalCount >= MAX_PERSONAL) { ws.close(1013, 'Server at capacity'); return; }
        clearTimeout(authTimeout);
        role = 'personal';
        personalCount++;
        personalLanguage = msg.language;
        personalEpoch = typeof msg.epoch === 'number' && Number.isSafeInteger(msg.epoch) && msg.epoch >= 0 ? msg.epoch : 0;
        const localTime = (time: number | undefined) =>
          time === undefined || clockOffset === undefined ? undefined : Math.round(time - clockOffset);
        try {
          personalSession = options.startTranslation(msg.language, (event) => {
            if (personalProvider !== 'ready' || !lastFrameAt) return;
            send(ws, { type: 'audio', pcm: event.pcm24k.toString('base64'), phraseStart: event.phraseStart,
              streamId: event.streamId, direction: event.direction, text: event.text, epoch: personalEpoch,
              sourceAt: typeof event.latencyMs === 'number' ? localTime(Date.now() - event.latencyMs) : undefined });
          }, (status) => {
            personalProvider = status;
            send(ws, { type: 'provider', status });
          }, {
            ...parseTranslationControls(msg),
            transcript: (kind, evt) => send(ws, { type: 'subtitle', kind, epoch: personalEpoch,
              ...evt, sourceCapturedAtMs: localTime(evt.sourceCapturedAtMs) }),
            sameLangWindow: ({ startWallMs, endWallMs }) => {
              if (clockOffset !== undefined) send(ws, { type: 'same-language', epoch: personalEpoch,
                startWallMs: localTime(startWallMs), endWallMs: localTime(endWallMs) });
            },
            telemetry: (telemetry) => send(ws, { type: 'telemetry', telemetry }),
          });
        } catch {
          ws.close(1011, 'Unable to start translation');
        }
        return;
      }
      if (!role) {
        if (msg.type === 'create') {
          if (fromBrowser || !options.accessToken || msg.token !== options.accessToken) {
            ws.close(1008, 'Access denied'); return;
          }
          const languages = Array.isArray(msg.languages) ? [...new Set(msg.languages)] : [];
          if (!languages.length || !languages.every(isSupportedLanguage)) {
            ws.close(1008, 'Choose supported languages'); return;
          }
          if (rooms.size >= MAX_ROOMS) { ws.close(1013, 'Room limit reached'); return; }
          const secret = () => randomBytes(24).toString('base64url');
          const roomId = secret();
          const roomTerms = parseTranslationControls(msg).translationTerms;
          const room = createRoom(secret(), secret(), secret(), languages, roomTerms);
          rooms.set(roomId, room);
          send(ws, { type: 'created', room: roomId, languages,
            ownerToken: room.ownerToken, publisherToken: room.publisherToken, listenerToken: room.listenerToken });
          ws.close();
          return;
        }
        const room = msg.room === undefined ? legacy
          : typeof msg.room === 'string' ? rooms.get(msg.room) : undefined;
        channel = room && isSupportedLanguage(msg.language) ? room.channels.get(msg.language) : undefined;
        if (msg.type !== 'join' || !channel) { ws.close(1008, 'Unknown channel'); return; }
        if (msg.role === 'listen' && (msg.token === room!.listenerToken ||
            (!fromBrowser && msg.token === room!.publisherToken))) role = 'listen';
        if (msg.role === 'owner' && msg.token === room!.ownerToken && !fromBrowser) role = 'owner';
        if (msg.role === 'publish' && !fromBrowser &&
            (msg.token === room!.publisherToken || msg.token === room!.ownerToken) &&
            msg.consent === true && (msg.speaking === 'listen-only' || msg.speaking === 'target-language')) {
          role = 'publish';
        }
        if (!role) { ws.close(1008, 'Access denied'); return; }
        clearTimeout(authTimeout);
        send(ws, { type: 'joined', languages: [...room!.channels.keys()] });
        if (role === 'listen') channel.listen(ws);
        if (role === 'publish') {
          if (channel.election.snapshot().state === 'ended') { channel.listen(ws); send(ws, { type: 'revoke' }); return; }
          device = typeof msg.device === 'string' && /^[\w-]{1,80}$/.test(msg.device)
            ? `${msg.room ?? ''}/${msg.language}/${msg.device}` : undefined;
          listenOnly = msg.speaking === 'listen-only';
          preferred = msg.token === room!.ownerToken;
          // A publisher invitation also grants playback, but never owner powers.
          channel.listen(ws);
        }
        return;
      }
      if (!channel) return;
      if (role === 'owner') {
        if (msg.type === 'end') channel.election.end();
        else if (msg.type === 'handoff') channel.election.requestHandoff();
        else return;
        send(ws, { type: 'ack' });
      }
      if (role !== 'publish') return;
      const election = channel.election;
      if (msg.type === 'available' && !available && !withdrew) {
        if (election.snapshot().state === 'ended') { send(ws, { type: 'revoke' }); return; }
        available = true;
        const lastDrop = device ? recentDrops.get(device) : undefined;
        election.volunteer(id, listenOnly, (event) => {
          if (event.type === 'revoke') withdrew = true;
          send(ws, event);
        }, lastDrop !== undefined && performance.now() - lastDrop < 60_000, preferred);
      }
      if (msg.type === 'heartbeat') election.heartbeat(id, msg.generation, rtt);
      if (msg.type === 'ready') election.ready(id, msg.offer, msg.ready === true);
      if (msg.type === 'pause') election.pause(id, msg.generation);
      if (msg.type === 'handoff') election.requestHandoff(id);
      if (msg.type === 'withdraw') {
        withdrew = true;
        election.withdraw(id);
      }
    });
  });

  const ticker = setInterval(() => {
    for (const channel of legacy.channels.values()) channel.election.tick();
    for (const [id, room] of rooms) {
      for (const channel of room.channels.values()) {
        if (room.expires <= performance.now()) channel.election.end();
        else channel.election.tick();
      }
      if (room.expires <= performance.now() ||
          [...room.channels.values()].every((channel) => channel.election.snapshot().state === 'ended')) rooms.delete(id);
    }
  }, 100);
  ticker.unref();
  server.once('close', () => {
    clearInterval(ticker);
    endAll();
  });

  function endAll() {
    for (const room of [legacy, ...rooms.values()]) for (const channel of room.channels.values()) channel.election.end();
  }
  return {
    server,
    async close() {
      endAll();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function frameBudget() {
  let credit = 100;
  let last = performance.now();
  return {
    reset() { credit = 100; last = performance.now(); },
    take() {
      const now = performance.now();
      credit = Math.min(100, credit + (now - last) * 0.055);
      last = now;
      if (credit < 1) return false;
      credit--;
      return true;
    },
  };
}
