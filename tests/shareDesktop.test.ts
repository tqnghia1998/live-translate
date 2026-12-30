import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { AppInfo } from '../src/audio/appDiscovery';
import type { ProcessAudioTap } from '../src/audio/processTap';
import { resolveSonioxEndpointEnv } from '../src/config/constants';
import { applyTranslationControls, parseTranslationControls } from '../src/soniox/controls';
import type { TranslationPipelineLike } from '../src/soniox/types';
import { DesktopRooms, readInvite } from '../src/share/desktopRooms';
import { parseServerBaseUrl, PERSONAL_PATH, socketUrl, STREAM_PATH } from '../src/share/protocol';
import { RemoteTranslationPipeline } from '../src/share/remotePipeline';
import { createShareServer } from '../src/share/server';
import { sonioxTranslation, type StartTranslation } from '../src/share/translation';

const token = 'test_access_token_local_only';
async function host(translation: StartTranslation) {
  const server = createShareServer({
    languages: [], ownerToken: 'owner', publisherToken: 'publish', listenerToken: 'listen',
    accessToken: token, publicOrigin: 'https://translator.example', startTranslation: translation,
  });
  server.server.listen(0, '127.0.0.1');
  await once(server.server, 'listening');
  return { origin: `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`, close: server.close };
}

const largeGlossary = Array.from({ length: 60 }, (_, i) => ({
  source: `glossary source term ${i}`,
  target: `glossary translated term ${i}`,
}));

it.each([false, true])('starts and configures a legacy 2048-byte server (oversized start: %s)', async (large) => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: 2048 });
  await once(server, 'listening');
  const received = vi.fn();
  let serverTerms: ReturnType<typeof parseTranslationControls>['translationTerms'];
  server.on('connection', (ws) => {
    ws.on('error', () => {}); // The old oversize request would close with 1009.
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      received(msg);
      serverTerms = parseTranslationControls(msg).translationTerms ?? serverTerms;
      if (msg.type === 'start') ws.send(JSON.stringify({ type: 'provider', status: 'ready' }));
    });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const small = [{ source: '熔断', target: 'circuit breaking' }];
  const client = new RemoteTranslationPipeline({ origin, token }, 'vi', {
    translationTerms: large ? largeGlossary : small,
  });
  const status = vi.fn();
  const failure = vi.fn();
  client.on('status', status);
  client.on('error', failure);
  try {
    expect(Buffer.byteLength(JSON.stringify({ translationTerms: largeGlossary }))).toBeGreaterThan(2048);
    await client.start();
    const warning = expect.stringContaining('did not advertise extended glossary support');
    const unverified = expect.stringContaining('did not confirm glossary support');
    expect(status.mock.lastCall?.[0]).toMatchObject({ state: 'connected' });
    expect(status.mock.lastCall?.[0].message).toEqual(large ? warning : unverified);
    expect(serverTerms).toEqual(large ? undefined : small);
    const updated = largeGlossary.map((term) => ({ ...term, target: `${term.target} updated` }));
    await client.updateConfig({ translationTerms: updated });
    expect(status.mock.lastCall?.[0].message).toEqual(warning);
    await client.updateConfig({ translationTerms: largeGlossary, ttsSpeed: 1.2 });
    await vi.waitFor(() => expect(received).toHaveBeenLastCalledWith({ type: 'configure', ttsSpeed: 1.2 }));
    expect(serverTerms).toEqual(large ? undefined : []);
    const corrected = [{ source: '限流', target: 'rate limiting' }];
    await client.updateConfig({ translationTerms: corrected });
    expect(status.mock.lastCall?.[0].message).toEqual(unverified);
    await vi.waitFor(() => expect(received.mock.calls).toEqual([
      [{ type: 'start', token, language: 'vi', epoch: 0, ...(large ? {} : { translationTerms: small }) }],
      ...(large ? [] : [[{ type: 'configure', translationTerms: [] }]]),
      [{ type: 'configure', ttsSpeed: 1.2 }],
      [{ type: 'configure', translationTerms: corrected }],
    ]));
    expect(client.isWarmed()).toBe(true);
    expect(failure).not.toHaveBeenCalled();
  } finally {
    client.stop();
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('applies a glossary larger than 2048 bytes on an updated server', async () => {
  const configure = vi.fn();
  const start = vi.fn<StartTranslation>((_language, _audio, status) => {
    status('ready');
    return { send: vi.fn(), stop: vi.fn(), configure };
  });
  const server = await host(start);
  const client = new RemoteTranslationPipeline({ origin: server.origin, token }, 'vi', { translationTerms: largeGlossary });
  try {
    await client.start();
    expect(start.mock.calls[0][3]?.translationTerms).toEqual(largeGlossary);
    const updated = largeGlossary.slice(1);
    await client.updateConfig({ translationTerms: updated });
    await vi.waitFor(() => expect(configure).toHaveBeenCalledExactlyOnceWith({ translationTerms: updated }));
  } finally {
    client.stop();
    await server.close();
  }
});

class TestTap extends EventEmitter implements ProcessAudioTap {
  running = false;
  format = {
    sampleRate: 16000, channels: 1, format: 's16le' as const,
    muted: false, targetPid: process.pid, tappedPids: [process.pid],
  };
  startCapture = vi.fn(async () => { this.running = true; return this.format; });
  stopCapture = async () => this.emergencyRestoreSync();
  emergencyRestoreSync = vi.fn(() => { this.running = false; });
  isCapturing = () => this.running;
  getTargetPid = () => this.format.targetPid;
  getOriginalVolume = () => 1;
  isOriginalMuted = () => false;
  getFormat = () => this.format;
  listAudioApps = async () => [];
  setOriginalVolume = vi.fn();
  setOriginalMuted = vi.fn();
  frame() { this.emit('pcm', Buffer.alloc(642, 16)); }
}

it('creates a single-host room silently, streams audio on Start, isolates rooms, and rejects publisher invites', async () => {
  const providers: Array<{ send: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
  const server = await host((_language, audio, status) => {
    const send = vi.fn(() => audio({ pcm24k: Buffer.alloc(4), phraseStart: true, text: 'live' }));
    const stop = vi.fn();
    providers.push({ send, stop });
    status('ready');
    return { send, stop };
  });
  const desktops: DesktopRooms[] = [];
  const makeDesktop = () => {
    const pid = process.ppid;
    const tap = new TestTap();
    const audio = vi.fn();
    const reset = vi.fn();
    const desktop = new DesktopRooms(vi.fn(), reset, audio, async (): Promise<AppInfo[]> => [
      { pid, name: 'Test Call', isProducingAudio: true, bundleId: 'test', windowIds: [], audioChildPids: [] },
    ], () => tap);
    desktops.push(desktop);
    return { desktop, tap, audio, reset, pid };
  };
  try {
    const owner = makeDesktop();
    const listener = makeDesktop();
    const other = makeDesktop();
    const rejected = makeDesktop();
    await expect(other.desktop.create({ origin: server.origin, token: 'invalid' }, ['vi'], () => true))
      .rejects.toThrow('Access denied');

    // Creating a room does NOT start audio capture or provider sessions yet
    await owner.desktop.create({ origin: server.origin, token }, ['vi'], () => true);
    expect(owner.desktop.snapshot()).toMatchObject({ hasOwnedRoom: true, hosting: false, ownedLanguage: 'vi', state: 'disconnected' });
    expect(owner.tap.startCapture).not.toHaveBeenCalled();
    expect(providers).toHaveLength(0);

    const inviteUrl = owner.desktop.link();
    expect(inviteUrl).toContain('role=listen');
    expect(() => readInvite(inviteUrl.replace('role=listen', 'role=publish'))).toThrow('Invalid room invitation');

    const invite = readInvite(inviteUrl);
    listener.desktop.join(invite);
    await vi.waitFor(() => expect(listener.desktop.snapshot()).toMatchObject({ state: 'waiting', languages: ['vi'] }));

    await other.desktop.create({ origin: server.origin, token }, ['vi'], () => true);
    rejected.desktop.join({ ...readInvite(other.desktop.link()), token: invite.token });
    await vi.waitFor(() => expect(rejected.desktop.snapshot().state).toBe('ended'));

    // Host begins sharing only when pressing Start (startHosting)
    await owner.desktop.startHosting(owner.pid, 'vi');
    await vi.waitFor(() => expect(owner.desktop.snapshot()).toMatchObject({ hosting: true, state: 'live' }));
    expect(owner.tap.startCapture).toHaveBeenCalledWith(owner.pid, { muted: false });

    owner.tap.frame();
    await vi.waitFor(() => expect(listener.audio).toHaveBeenCalledWith(expect.objectContaining({ text: 'live' })));
    await vi.waitFor(() => expect(owner.audio).toHaveBeenCalledWith(expect.objectContaining({ text: 'live' })));
    expect(providers).toHaveLength(1);
    expect(providers[0].send).toHaveBeenCalledTimes(1);
    expect(other.audio).not.toHaveBeenCalled();

    // Ending the room stops capture and notifies listeners
    await owner.desktop.endOwnedRoom();
    await vi.waitFor(() => expect(listener.desktop.snapshot().state).toBe('ended'));
    expect(owner.tap.emergencyRestoreSync).toHaveBeenCalled();
    expect(providers[0].stop).toHaveBeenCalledTimes(1);
  } finally {
    for (const desktop of desktops) desktop.leave();
    await server.close();
  }
});

it('streams authenticated personal PCM with local timing, captions and same-language windows', async () => {
  const stop = vi.fn();
  const configure = vi.fn();
  const setTargetLanguage = vi.fn(async (next: string) => {
    if (next === 'id') throw new Error('Simulated swap failure');
  });
  const resetSpeakerVoices = vi.fn();
  const send = vi.fn();
  const start: StartTranslation = (language, audio, status, personal) => {
    expect(language).toBe('vi');
    status('ready');
    return {
      send(pcm) {
        send(pcm);
        const now = Date.now();
        personal?.transcript('source', {
          finalText: 'Hello', interimText: '', text: 'Hello', direction: 'auto→vi', isFinal: true, sourceCapturedAtMs: now - 500,
        });
        personal?.sameLangWindow({ startWallMs: now - 500, endWallMs: now });
        audio({ pcm24k: Buffer.alloc(4, 1), phraseStart: true, direction: 'auto→vi', text: 'Xin chao', streamId: 'p1', latencyMs: 500 });
      },
      configure, setTargetLanguage, resetSpeakerVoices, stop,
    };
  };
  const server = await host(start);
  const rejected = new RemoteTranslationPipeline({ origin: server.origin, token: 'invalid' }, 'vi', {});
  const client = new RemoteTranslationPipeline({ origin: server.origin, token }, 'vi', { rawPassthrough: true });
  try {
    await expect(rejected.start()).rejects.toThrow('token was rejected');
    await client.start();
    expect(client.isWarmed()).toBe(true);
    client.setTtsEnabled(false);
    await client.setTargetLanguage('zh');
    expect(client.getTargetLanguage()).toBe('zh');
    await new Promise((r) => setTimeout(r, 220));
    await expect(client.setTargetLanguage('id')).rejects.toThrow('Simulated swap failure');
    expect(client.getTargetLanguage()).toBe('zh');
    expect(client.isWarmed()).toBe(true);
    client.resetSpeakerVoices();
    await vi.waitFor(() => expect(resetSpeakerVoices).toHaveBeenCalledTimes(1));
    const windowEvent = once(client, 'sameLangWindow');
    const subtitleEvent = once(client, 'inputTranscript');
    const audioEvent = once(client, 'audio');
    client.sendAudioFrame(Buffer.alloc(639));
    const frame = Buffer.alloc(640, 3);
    client.sendAudioFrame(frame);
    expect((await audioEvent)[0]).toMatchObject({ streamId: 'p1', direction: 'auto→vi', text: 'Xin chao', pcm24k: Buffer.alloc(4, 1) });
    expect((await audioEvent)[0].latencyMs).toBeGreaterThanOrEqual(490);
    expect((await subtitleEvent)[0]).toMatchObject({ finalText: 'Hello' });
    expect((await windowEvent)[0].startWallMs).toBeLessThan(Date.now() - 450);
    expect(send).toHaveBeenCalledExactlyOnceWith(frame);
    expect(configure).toHaveBeenCalledExactlyOnceWith({ ttsEnabled: false });
    await vi.waitFor(() => expect(setTargetLanguage).toHaveBeenCalledWith('zh'));
    client.stop();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  } finally {
    rejected.stop();
    client.stop();
    await server.close();
  }
});

it('sanitizes placeholder env keys and validates/applies shared runtime controls', async () => {
  const placeholderEnv = resolveSonioxEndpointEnv({
    SONIOX_API_KEY: 'your_soniox_api_key_here',
    SONIOX_TTS_SPEED: '1.25',
  });
  expect(placeholderEnv.apiKey).toBe('');
  expect(placeholderEnv.ttsSpeed).toBe(1.25);

  const realEnv = resolveSonioxEndpointEnv({
    SONIOX_API_KEY: 'snx-real-key',
  });
  expect(realEnv.apiKey).toBe('snx-real-key');

  expect(parseTranslationControls({
    rawPassthrough: true,
    ttsEnabled: false,
    multiSpeakerVoices: true,
    ttsSpeed: 1.2,
    speedOverride: 99,
  })).toEqual({
    rawPassthrough: true,
    ttsEnabled: false,
    multiSpeakerVoices: true,
    ttsSpeed: 1.2,
  });
  expect(parseTranslationControls({ speedOverride: null })).toEqual({ speedOverride: null });

  const calls: string[] = [];
  const fakePipeline: TranslationPipelineLike = Object.assign(new EventEmitter(), {
    getTargetLanguage: () => 'en' as const,
    isWarmed: () => true,
    start: async () => {},
    stop: () => {},
    sendAudioFrame: () => {},
    markSpeechOnset: () => {},
    setTargetLanguage: async () => {},
    setCinemaRawPassthrough: (v: boolean) => { calls.push(`raw:${v}`); },
    setTtsEnabled: (v: boolean) => { calls.push(`tts:${v}`); },
    setRuntimeSpeedOverride: (v: number | null) => { calls.push(`override:${v}`); },
    updateConfig: async (p: { ttsSpeed?: number; multiSpeakerVoices?: boolean }) => {
      calls.push(`cfg:${JSON.stringify(p)}`);
    },
    resetSpeakerVoices: () => {},
  });
  await applyTranslationControls(fakePipeline, {
    rawPassthrough: true,
    ttsEnabled: false,
    ttsSpeed: 1.15,
    speedOverride: 1.28,
  });
  expect(calls).toEqual(['raw:true', 'tts:false', 'cfg:{"ttsSpeed":1.15}', 'override:1.28']);
});

it('applies speedOverride synchronously before start and waits for TTS readiness', async () => {
  class FakeSttSocket extends EventEmitter {
    readyState = 0;
    send = vi.fn();
    close = vi.fn(() => { this.readyState = 3; this.emit('close', 1000, Buffer.alloc(0)); });
    terminate = vi.fn(() => { this.readyState = 3; this.emit('close', 1006, Buffer.alloc(0)); });
    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit('open');
      });
    }
  }

  const seenSpeeds: number[] = [];
  let resolveTtsConnect!: () => void;
  const ttsConnectStarted = new Promise<void>((r) => { resolveTtsConnect = r; });
  let releaseTtsConnect!: () => void;
  const ttsConnectGate = new Promise<void>((r) => { releaseTtsConnect = r; });

  const statuses: string[] = [];

  const factory = sonioxTranslation(
    {
      apiKey: 'snx-real-key',
      ttsSpeed: 1.0,
    },
    {
      wsFactory: () => new FakeSttSocket() as any,
      ttsClientFactory: (opts) => {
        seenSpeeds.push(opts.speed ?? 0);
        let ready = false;
        const tts = Object.assign(new EventEmitter(), {
          isReady: () => ready,
          connect: async () => {
            resolveTtsConnect();
            await ttsConnectGate;
            ready = true;
            return { handshakeMs: 5 };
          },
          sendTextChunk: () => true,
          flushPendingBuffer: () => {},
          setSpeed: (s: number) => { seenSpeeds.push(s); },
          stopSpeaking: () => {},
          close: () => { ready = false; },
        });
        return tts;
      },
    }
  );

  const session = factory(
    'vi',
    () => {},
    (state) => { statuses.push(state); },
    {
      speedOverride: 1.28,
      transcript: () => {},
      sameLangWindow: () => {},
    }
  );

  try {
    await ttsConnectStarted;
    expect(statuses.includes('ready')).toBe(false);
    // Synchronous speedOverride was visible to TTS construction before start() resolved
    expect(seenSpeeds[0]).toBe(1.28);

    releaseTtsConnect();
    await vi.waitFor(() => {
      expect(statuses.includes('ready')).toBe(true);
    });
  } finally {
    session.stop();
  }
});

it('supports reverse-proxy sub-path server URLs and room invitations', () => {
  expect(parseServerBaseUrl('https://tools.example.com/devtools/live-translate/')).toBe(
    'https://tools.example.com/devtools/live-translate'
  );
  expect(parseServerBaseUrl('http://127.0.0.1:3000/devtools/live-translate')).toBe(
    'http://127.0.0.1:3000/devtools/live-translate'
  );
  expect(parseServerBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
  expect(socketUrl('https://tools.example.com/devtools/live-translate', PERSONAL_PATH).href).toBe(
    'wss://tools.example.com/devtools/live-translate/v1/translate'
  );
  expect(socketUrl('http://127.0.0.1:3000/devtools/live-translate/', STREAM_PATH).href).toBe(
    'ws://127.0.0.1:3000/devtools/live-translate/stream'
  );
  expect(() => parseServerBaseUrl('http://tools.example.com/devtools/live-translate')).toThrow();
  expect(() => parseServerBaseUrl('https://tools.example.com/devtools/../escape')).toThrow();
  expect(() => parseServerBaseUrl('https://tools.example.com/devtools/live-translate?x=1')).toThrow();

  const invite = readInvite(
    'https://tools.example.com/devtools/live-translate/#room=room_1234567890abcdef&language=vi&token=tok_1234567890abcdefghij&role=listen'
  );
  expect(invite).toEqual({
    origin: 'https://tools.example.com/devtools/live-translate',
    room: 'room_1234567890abcdef',
    language: 'vi',
    token: 'tok_1234567890abcdefghij',
    role: 'listen',
  });
});

it('forwards latencyMs and relative same-language windows from rooms to desktop listeners for lip-sync', async () => {
  const server = await host((_language, audio, status, _personal, roomHooks) => {
    const send = vi.fn(() => {
      const now = Date.now();
      roomHooks?.sameLangWindow?.({ startWallMs: now - 900, endWallMs: now - 200 });
      audio({ pcm24k: Buffer.alloc(4, 2), phraseStart: true, text: 'Xin chao', latencyMs: 1420 });
    });
    status('ready');
    return { send, stop: vi.fn() };
  });
  const pid = process.ppid;
  const tap = new TestTap();
  const ownerAudio = vi.fn();
  const listenerAudio = vi.fn();
  const listenerSameLang = vi.fn();
  const owner = new DesktopRooms(
    vi.fn(),
    vi.fn(),
    ownerAudio,
    async (): Promise<AppInfo[]> => [
      { pid, name: 'Zoom', isProducingAudio: true, bundleId: 'us.zoom.xos', windowIds: [], audioChildPids: [] },
    ],
    () => tap,
  );
  const listener = new DesktopRooms(
    vi.fn(),
    vi.fn(),
    listenerAudio,
    async () => [],
    () => new TestTap(),
    listenerSameLang,
  );
  try {
    await owner.create({ origin: server.origin, token }, ['vi'], () => true);
    listener.join(readInvite(owner.link()));
    await vi.waitFor(() => expect(listener.snapshot().state).toBe('waiting'));
    await owner.startHosting(pid, 'vi');
    await vi.waitFor(() => expect(owner.snapshot()).toMatchObject({ hosting: true, state: 'live' }));
    tap.frame();
    await vi.waitFor(() =>
      expect(listenerAudio).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Xin chao', latencyMs: 1420 })
      )
    );
    await vi.waitFor(() => expect(listenerSameLang).toHaveBeenCalledTimes(1));
    const win = listenerSameLang.mock.calls[0][0] as { startWallMs: number; endWallMs: number };
    expect(win.endWallMs).toBeGreaterThan(win.startWallMs);
    expect(Date.now() - win.startWallMs).toBeGreaterThanOrEqual(800);
  } finally {
    listener.leave();
    owner.leave();
    await server.close();
  }
});
