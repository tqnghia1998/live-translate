import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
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

it('keeps rooms isolated, uploads only after election, and promotes an opted-in desktop', async () => {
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
    const backup = makeDesktop();
    const listener = makeDesktop();
    const other = makeDesktop();
    const rejected = makeDesktop();
    await expect(other.desktop.create({ origin: server.origin, token: 'invalid' }, ['vi'], () => true))
      .rejects.toThrow('Access denied');
    await owner.desktop.create({ origin: server.origin, token }, ['vi', 'zh'], () => true);
    const invite = readInvite(owner.desktop.link('listen'));
    listener.desktop.join(invite);
    await vi.waitFor(() => expect(listener.desktop.snapshot()).toMatchObject({ state: 'waiting', languages: ['vi', 'zh'] }));
    expect(listener.desktop.snapshot().canPublish).toBe(false);
    await expect(listener.desktop.optIn(listener.pid, 'listen-only')).rejects.toThrow('publisher invitation');
    expect(listener.tap.startCapture).not.toHaveBeenCalled();
    listener.desktop.select('zh');
    await vi.waitFor(() => expect(listener.desktop.snapshot()).toMatchObject({ state: 'waiting', language: 'zh' }));
    listener.desktop.select('vi');
    await other.desktop.create({ origin: server.origin, token }, ['vi'], () => true);
    rejected.desktop.join({ ...readInvite(other.desktop.link('listen')), token: invite.token });
    await vi.waitFor(() => expect(rejected.desktop.snapshot().state).toBe('ended'));
    backup.desktop.join(readInvite(owner.desktop.link('publish')));
    await vi.waitFor(() => expect(backup.desktop.snapshot().state).toBe('waiting'));
    await owner.desktop.optIn(owner.pid, 'target-language');
    await vi.waitFor(() => expect(owner.desktop.snapshot().publisher).toBe('active'));
    await backup.desktop.optIn(backup.pid, 'listen-only');
    await vi.waitFor(() => expect(backup.desktop.snapshot().publisher).toBe('backup'));
    expect(backup.tap.startCapture).toHaveBeenCalledWith(backup.pid, { muted: false });
    backup.tap.frame();
    owner.tap.frame();
    await vi.waitFor(() => expect(listener.audio).toHaveBeenCalledWith(expect.objectContaining({ text: 'live' })));
    expect(providers).toHaveLength(1);
    expect(providers[0].send).toHaveBeenCalledTimes(1);
    expect(other.audio).not.toHaveBeenCalled();
    owner.desktop.sourceChanged(owner.pid + 1);
    expect(owner.tap.emergencyRestoreSync).toHaveBeenCalled();
    await vi.waitFor(() => expect(backup.desktop.snapshot().publisher).toBe('active'));
    expect(providers[0].stop).toHaveBeenCalledTimes(1);
    backup.tap.frame();
    await vi.waitFor(() => expect(listener.audio).toHaveBeenCalledTimes(2));
    expect(listener.reset).toHaveBeenCalled();
    await owner.desktop.command('end');
    await vi.waitFor(() => expect(listener.desktop.snapshot().state).toBe('ended'));
    expect(backup.tap.emergencyRestoreSync).toHaveBeenCalled();
    expect(providers[1].stop).toHaveBeenCalledTimes(1);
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
    status('ready', { ttsProvider: 'cartesia' });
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
    expect(client.getActiveTtsProvider()).toBe('cartesia');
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
    CARTESIA_API_KEY: 'your_cartesia_api_key_here',
    SONIOX_TTS_SPEED: '1.25',
  });
  expect(placeholderEnv.apiKey).toBe('');
  expect(placeholderEnv.cartesiaApiKey).toBe('');
  expect(placeholderEnv.ttsProvider).toBe('soniox');
  expect(placeholderEnv.ttsSpeed).toBe(1.25);

  const realEnv = resolveSonioxEndpointEnv({
    SONIOX_API_KEY: 'snx-real-key',
    CARTESIA_API_KEY: 'cartesia-real-key',
  });
  expect(realEnv.apiKey).toBe('snx-real-key');
  expect(realEnv.cartesiaApiKey).toBe('cartesia-real-key');
  expect(realEnv.ttsProvider).toBe('cartesia');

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
    getActiveTtsProvider: () => 'soniox' as const,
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

it('applies speedOverride synchronously before start and does not emit ready early on Cartesia 402 fallback', async () => {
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
  let connectAttempt = 0;
  let resolveFallbackConnect!: () => void;
  const fallbackConnectStarted = new Promise<void>((r) => { resolveFallbackConnect = r; });
  let releaseFallbackConnect!: () => void;
  const fallbackConnectGate = new Promise<void>((r) => { releaseFallbackConnect = r; });

  const statuses: Array<{ state: string; provider?: string }> = [];
  const fallbacks: string[] = [];

  const factory = sonioxTranslation(
    {
      apiKey: 'snx-real-key',
      ttsProvider: 'cartesia',
      cartesiaApiKey: 'cartesia-real-key',
      ttsSpeed: 1.0,
    },
    {
      wsFactory: () => new FakeSttSocket() as any,
      ttsClientFactory: (opts) => {
        seenSpeeds.push(opts.speed ?? 0);
        const attempt = ++connectAttempt;
        let ready = false;
        const tts = Object.assign(new EventEmitter(), {
          isReady: () => ready,
          connect: async () => {
            if (attempt === 1) throw new Error('Unexpected server response: 402');
            resolveFallbackConnect();
            await fallbackConnectGate;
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
    (state, meta) => { statuses.push({ state, provider: meta?.ttsProvider }); },
    {
      speedOverride: 1.28,
      transcript: () => {},
      sameLangWindow: () => {},
      fallback: (msg) => { fallbacks.push(msg); },
    }
  );

  try {
    await fallbackConnectStarted;
    // Fallback event fired while fallback Soniox TTS is still connecting — must NOT be 'ready' yet!
    expect(fallbacks).toHaveLength(1);
    expect(statuses.some((s) => s.state === 'ready')).toBe(false);
    // Synchronous speedOverride was visible to TTS construction before start() resolved
    expect(seenSpeeds[0]).toBe(1.28);

    releaseFallbackConnect();
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready' && s.provider === 'soniox')).toBe(true);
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
