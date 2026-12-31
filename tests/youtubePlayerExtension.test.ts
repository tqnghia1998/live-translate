import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const playerSource = fs.readFileSync(
  path.resolve(__dirname, '../extensions/youtube-player/player.js'),
  'utf8',
);
const bridgeSource = fs.readFileSync(
  path.resolve(__dirname, '../extensions/youtube-player/bridge.js'),
  'utf8',
);

interface FakeTrack {
  kind: 'video' | 'audio';
  readyState: 'live' | 'ended';
  muted: boolean;
  stopped: boolean;
  frameRate?: number;
  stop: () => void;
  getSettings: () => { frameRate?: number };
  clone: () => FakeTrack;
  pushFrame: (frame: FakeSourceFrame) => void;
  closeStream: () => void;
  _controller?: ReadableStreamDefaultController<FakeSourceFrame>;
  _cancelled: boolean;
  _clones: FakeTrack[];
}

interface FakeSourceFrame {
  displayWidth: number;
  displayHeight: number;
  codedWidth: number;
  codedHeight: number;
  closed: boolean;
  close: () => void;
}

function createFakeTrack(kind: 'video' | 'audio', frameRate = 60): FakeTrack {
  const track: FakeTrack = {
    kind,
    readyState: 'live',
    muted: false,
    stopped: false,
    frameRate,
    _cancelled: false,
    _clones: [],
    stop() {
      track.stopped = true;
      track.readyState = 'ended';
      try {
        track._controller?.close();
      } catch {
        // Already closed
      }
    },
    getSettings() {
      return { frameRate: track.frameRate };
    },
    clone() {
      const cloned = createFakeTrack(track.kind, track.frameRate);
      track._clones.push(cloned);
      return cloned;
    },
    pushFrame(frame) {
      track._controller?.enqueue(frame);
    },
    closeStream() {
      try {
        track._controller?.close();
      } catch {
        // Already closed
      }
    },
  };
  return track;
}

function createSourceFrame(width = 1280, height = 720): FakeSourceFrame {
  const frame: FakeSourceFrame = {
    displayWidth: width,
    displayHeight: height,
    codedWidth: width,
    codedHeight: height,
    closed: false,
    close() {
      frame.closed = true;
    },
  };
  return frame;
}

class FakeMediaStream {
  private readonly listeners = new Map<string, Set<(event: { track: FakeTrack }) => void>>();
  private readonly tracks: FakeTrack[];

  constructor(tracks: FakeTrack[]) {
    this.tracks = [...tracks];
  }

  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getTracks() {
    return [...this.tracks];
  }

  addEventListener(type: string, cb: (event: { track: FakeTrack }) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  removeEventListener(type: string, cb: (event: { track: FakeTrack }) => void) {
    this.listeners.get(type)?.delete(cb);
  }

  emitAddTrack(track: FakeTrack) {
    this.tracks.push(track);
    for (const cb of this.listeners.get('addtrack') ?? []) {
      cb({ track });
    }
  }
}

interface FakeVideo {
  id?: string;
  isConnected: boolean;
  paused: boolean;
  ended?: boolean;
  muted?: boolean;
  volume?: number;
  currentTime: number;
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  currentSrc?: string;
  src?: string;
  srcObject: FakeMediaStream | null;
  captureStream?: () => FakeMediaStream;
  getBoundingClientRect?: () => { width: number; height: number };
  requestVideoFrameCallback: (cb: (now: number) => void) => number;
  cancelVideoFrameCallback: () => void;
  addEventListener: (type: string, cb: () => void) => void;
  removeEventListener: (type: string, cb: () => void) => void;
  emit: (type: string) => void;
}

function createFakeVideo(overrides: Partial<FakeVideo> = {}): FakeVideo {
  const listeners = new Map<string, Set<() => void>>();
  const video: FakeVideo = {
    isConnected: true,
    paused: false,
    ended: false,
    muted: false,
    volume: 1,
    currentTime: 0,
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    currentSrc: 'https://example.com/video.mp4',
    srcObject: null,
    getBoundingClientRect: () => ({ width: video.videoWidth, height: video.videoHeight }),
    requestVideoFrameCallback: () => 1,
    cancelVideoFrameCallback: () => {},
    addEventListener(type: string, cb: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb);
    },
    emit(type: string) {
      for (const cb of listeners.get(type) ?? []) cb();
    },
    ...overrides,
  };
  return video;
}

function createHarness(options: {
  captureStream?: () => FakeMediaStream;
  srcObject?: FakeMediaStream | null;
  enableMstp?: boolean;
  url?: string;
  videos?: FakeVideo[];
  shadowHosts?: Array<{ shadowRoot: { querySelectorAll: (selector: string) => unknown[] } }>;
} = {}) {
  let nowMs = 1000;
  const sentMessages: Array<Record<string, unknown>> = [];
  const encodedFrames: Array<{ timestamp: number; keyFrame: boolean }> = [];
  const wrappedFrames: Array<{ timestamp: number; closed: boolean }> = [];
  const rvfcCallbacks: Array<(now: number) => void> = [];
  let portDisconnected = false;
  let portOnMessage: ((msg: Record<string, unknown>) => void) | undefined;
  let portOnDisconnect: (() => void) | undefined;
  let runtimeOnMessage: ((msg: unknown, sender: { id: string }, reply: (res: unknown) => void) => unknown) | undefined;

  const video = createFakeVideo({
    srcObject: options.srcObject ?? null,
    captureStream: options.captureStream,
    requestVideoFrameCallback(cb: (now: number) => void) {
      rvfcCallbacks.push(cb);
      return rvfcCallbacks.length;
    },
  });

  let activeVideo: FakeVideo | null = video;
  const pageVideos = options.videos ?? [video];
  const parsedUrl = new URL(options.url ?? 'https://www.youtube.com/watch?v=test');

  class FakeVideoFrame {
    timestamp: number;
    closed = false;
    constructor(_source: unknown, init: { timestamp: number }) {
      this.timestamp = init.timestamp;
      wrappedFrames.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  class FakeVideoEncoder {
    state = 'unconfigured';
    encodeQueueSize = 0;
    private readonly output: (chunk: {
      type: 'key' | 'delta';
      timestamp: number;
      byteLength: number;
      copyTo: (dest: Uint8Array) => void;
    }) => void;

    constructor(init: { output: FakeVideoEncoder['output'] }) {
      this.output = init.output;
    }

    configure() {
      this.state = 'configured';
    }

    encode(frame: FakeVideoFrame, opts: { keyFrame?: boolean } = {}) {
      const keyFrame = Boolean(opts.keyFrame);
      encodedFrames.push({ timestamp: frame.timestamp, keyFrame });
      const payload = new Uint8Array([0, 0, 0, 1, keyFrame ? 0x65 : 0x41]);
      this.output({
        type: keyFrame ? 'key' : 'delta',
        timestamp: frame.timestamp,
        byteLength: payload.length,
        copyTo(dest) {
          dest.set(payload);
        },
      });
    }

    close() {
      this.state = 'closed';
    }
  }

  class FakeMediaStreamTrackProcessor {
    readable: ReadableStream<FakeSourceFrame>;
    constructor({ track }: { track: FakeTrack }) {
      this.readable = new ReadableStream<FakeSourceFrame>({
        start(controller) {
          track._controller = controller;
        },
        cancel() {
          track._cancelled = true;
        },
      });
    }
  }

  const HTMLVideoElement = {
    prototype: {
      ...(options.captureStream ? { captureStream: options.captureStream } : {}),
      requestVideoFrameCallback: video.requestVideoFrameCallback,
    },
  };

  const sandbox: Record<string, unknown> = {
    location: {
      protocol: parsedUrl.protocol,
      origin: parsedUrl.origin,
      hostname: parsedUrl.hostname,
      pathname: parsedUrl.pathname,
    },
    document: {
      querySelector(selector: string) {
        return selector === '#movie_player video.html5-main-video' ? activeVideo : null;
      },
      querySelectorAll(selector: string) {
        if (selector === 'video') return pageVideos;
        if (selector === '*') return options.shadowHosts ?? [];
        return [];
      },
    },
    performance: {
      timeOrigin: 1_700_000_000_000,
      now: () => nowMs,
    },
    chrome: {
      runtime: {
        id: 'ext-test',
        onMessage: {
          addListener(cb: typeof runtimeOnMessage) {
            runtimeOnMessage = cb;
          },
        },
        connect() {
          return {
            postMessage(msg: Record<string, unknown>) {
              sentMessages.push(msg);
              if (msg.type === 'frame') {
                portOnMessage?.({ type: 'ack', dropped: false });
              }
            },
            disconnect() {
              portDisconnected = true;
            },
            onMessage: {
              addListener(cb: typeof portOnMessage) {
                portOnMessage = cb;
              },
            },
            onDisconnect: {
              addListener(cb: typeof portOnDisconnect) {
                portOnDisconnect = cb;
              },
            },
          };
        },
      },
    },
    HTMLVideoElement,
    VideoEncoder: FakeVideoEncoder,
    VideoFrame: FakeVideoFrame,
    Uint8Array,
    DataView,
    BigInt,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  if (options.enableMstp !== false) {
    sandbox.MediaStreamTrackProcessor = FakeMediaStreamTrackProcessor;
  }
  sandbox.globalThis = sandbox;

  vm.runInNewContext(playerSource, sandbox);

  async function startSession(limits = { maxWidth: 3840, maxHeight: 2160, fps: 60 }) {
    const reply = vi.fn();
    runtimeOnMessage?.({ type: 'connect-youtube-player' }, { id: 'ext-test' }, reply);
    expect(sentMessages[0]).toEqual({ type: 'connect' });
    portOnMessage?.({ type: 'limits', limits, binaryProbe: new Uint8Array(1) });
    expect(reply).toHaveBeenCalledWith({ ok: true });
    return reply;
  }

  return {
    video,
    setActiveVideo(next: typeof video | null) {
      activeVideo = next;
    },
    advance(ms: number) {
      nowMs += ms;
    },
    startSession,
    sendPortMessage(msg: unknown) {
      portOnMessage?.(msg);
    },
    triggerDisconnect() {
      portOnDisconnect?.();
    },
    rvfcCallbacks,
    sentMessages,
    encodedFrames,
    wrappedFrames,
    probe: () => (sandbox.liveTranslatorProbeVideo as (() => number) | undefined)?.() ?? -1,
    isDisconnected: () => portDisconnected,
  };
}

describe('YouTube Player extension background-tab track capture', () => {
  it('captures frames from captureStream + MediaStreamTrackProcessor without rVFC and stops unused audio tracks', async () => {
    const audioTrack = createFakeTrack('audio');
    const videoTrack = createFakeTrack('video');
    const stream = new FakeMediaStream([audioTrack, videoTrack]);
    const harness = createHarness({ captureStream: () => stream });

    await harness.startSession();
    expect(audioTrack.stopped).toBe(true);
    expect(videoTrack.stopped).toBe(false);
    expect(harness.rvfcCallbacks).toHaveLength(0);

    const f1 = createSourceFrame(1920, 1080);
    const f2 = createSourceFrame(1920, 1080);
    videoTrack.pushFrame(f1);
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));
    harness.advance(16);
    videoTrack.pushFrame(f2);
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(2));

    expect(f1.closed).toBe(true);
    expect(f2.closed).toBe(true);
    expect(harness.wrappedFrames.every((f) => f.closed)).toBe(true);
    expect(harness.encodedFrames[0].keyFrame).toBe(true);
    expect(harness.encodedFrames[1].keyFrame).toBe(false);
    expect(harness.encodedFrames[1].timestamp).toBeGreaterThan(harness.encodedFrames[0].timestamp);

    // Pause -> Resume sends request-keyframe without tearing down background captureStream
    harness.sendPortMessage({ type: 'request-keyframe' });
    harness.advance(16);
    const f3 = createSourceFrame(1920, 1080);
    videoTrack.pushFrame(f3);
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(3));
    expect(harness.encodedFrames[2].keyFrame).toBe(true);
    expect(videoTrack.stopped).toBe(false);

    harness.triggerDisconnect();
    expect(harness.isDisconnected()).toBe(true);
    expect(videoTrack.stopped).toBe(true);
    expect(videoTrack._cancelled).toBe(true);
  });

  it('switches cleanly to a new video track on addtrack (SPA video/ad transition) and stops new audio tracks', async () => {
    const videoTrack1 = createFakeTrack('video');
    const stream = new FakeMediaStream([videoTrack1]);
    const harness = createHarness({ captureStream: () => stream });

    await harness.startSession();
    videoTrack1.pushFrame(createSourceFrame(1280, 720));
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));

    // Simulate YouTube loading a new MediaSource on the same <video> element in a hidden tab
    const videoTrack2 = createFakeTrack('video');
    const audioTrack2 = createFakeTrack('audio');
    videoTrack1.muted = true;
    stream.emitAddTrack(videoTrack2);
    stream.emitAddTrack(audioTrack2);

    expect(audioTrack2.stopped).toBe(true);
    expect(videoTrack1.stopped).toBe(true);

    harness.advance(20);
    const f2 = createSourceFrame(1280, 720);
    videoTrack2.pushFrame(f2);
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(2));
    expect(f2.closed).toBe(true);

    harness.triggerDisconnect();
    expect(videoTrack2.stopped).toBe(true);
  });

  it('deduplicates frozen frames while paused and resumes immediately on scrub or play', async () => {
    const videoTrack = createFakeTrack('video');
    const stream = new FakeMediaStream([videoTrack]);
    const harness = createHarness({ captureStream: () => stream });

    await harness.startSession();
    harness.video.paused = true;
    harness.video.currentTime = 12.5;

    // First paused frame encodes (to show paused preview)
    const f1 = createSourceFrame();
    videoTrack.pushFrame(f1);
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));

    // Repeated frozen frames at the same currentTime are closed without re-encoding
    harness.advance(20);
    const f2 = createSourceFrame();
    videoTrack.pushFrame(f2);
    await vi.waitFor(() => expect(f2.closed).toBe(true));
    expect(harness.encodedFrames).toHaveLength(1);

    // Scrubbing while paused encodes the new frame immediately
    harness.advance(20);
    harness.video.currentTime = 45.0;
    const f3 = createSourceFrame();
    videoTrack.pushFrame(f3);
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(2));

    // Resuming playback encodes every frame normally again
    harness.video.paused = false;
    harness.advance(20);
    videoTrack.pushFrame(createSourceFrame());
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(3));

    harness.triggerDisconnect();
  });

  it('falls back to requestVideoFrameCallback if captureStream throws', async () => {
    const harness = createHarness({
      captureStream: () => {
        throw new Error('NotSupportedError');
      },
    });

    await harness.startSession();
    expect(harness.rvfcCallbacks.length).toBeGreaterThan(0);
    expect(harness.encodedFrames).toHaveLength(1);

    harness.triggerDisconnect();
  });

  it('refreshes captureStream once after emptied when Chromium falls back to a 30fps addtrack', async () => {
    const firstTrack = createFakeTrack('video', 60);
    const firstStream = new FakeMediaStream([firstTrack]);
    const refreshedTrack = createFakeTrack('video', 60);
    const refreshedStream = new FakeMediaStream([refreshedTrack]);
    let calls = 0;
    const harness = createHarness({
      captureStream: () => (++calls === 1 ? firstStream : refreshedStream),
    });

    await harness.startSession();
    firstTrack.pushFrame(createSourceFrame());
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));

    // Simulate SPA reload: emptied + Chromium auto-added 30fps track
    harness.video.emit('emptied');
    const fallback30Track = createFakeTrack('video', 30);
    firstStream.emitAddTrack(fallback30Track);

    for (let i = 0; i < 8; i++) {
      harness.advance(34);
      const frame = createSourceFrame();
      fallback30Track.pushFrame(frame);
      await vi.waitFor(() => expect(frame.closed).toBe(true));
    }
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(fallback30Track.stopped).toBe(true);

    harness.advance(20);
    const refreshedFrame = createSourceFrame();
    refreshedTrack.pushFrame(refreshedFrame);
    await vi.waitFor(() => expect(refreshedFrame.closed).toBe(true));
    expect(harness.encodedFrames).toHaveLength(10);

    harness.triggerDisconnect();
    expect(refreshedTrack.stopped).toBe(true);
  });

  it('clones srcObject video tracks without calling captureStream or stopping the source track', async () => {
    const sourceTrack = createFakeTrack('video', 60);
    const srcObject = new FakeMediaStream([sourceTrack]);
    const captureStream = vi.fn(() => new FakeMediaStream([]));
    const harness = createHarness({ srcObject, captureStream });

    await harness.startSession();
    expect(captureStream).not.toHaveBeenCalled();
    expect(sourceTrack._clones).toHaveLength(1);

    sourceTrack._clones[0].pushFrame(createSourceFrame());
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));

    harness.triggerDisconnect();
    expect(sourceTrack._clones[0].stopped).toBe(true);
    expect(sourceTrack.stopped).toBe(false);
  });

  it('selects the main playing audible video on any non-YouTube website and ignores muted preview videos', async () => {
    const adTrack = createFakeTrack('video');
    const mainTrack = createFakeTrack('video');
    const mutedPreview = createFakeVideo({
      id: 'preview',
      paused: false,
      muted: true,
      videoWidth: 640,
      videoHeight: 360,
      captureStream: vi.fn(() => new FakeMediaStream([adTrack])),
    });
    const pausedClip = createFakeVideo({
      id: 'paused',
      paused: true,
      muted: false,
      videoWidth: 1920,
      videoHeight: 1080,
      captureStream: vi.fn(() => new FakeMediaStream([adTrack])),
    });
    const mainPlayer = createFakeVideo({
      id: 'main',
      paused: false,
      muted: false,
      videoWidth: 1920,
      videoHeight: 1080,
      captureStream: vi.fn(() => new FakeMediaStream([mainTrack])),
    });
    const harness = createHarness({
      url: 'https://vimeo.com/123456789',
      videos: [mutedPreview, pausedClip, mainPlayer],
    });

    expect(harness.probe()).toBeGreaterThan(1_500_000);
    await harness.startSession();
    expect(mainPlayer.captureStream).toHaveBeenCalledTimes(1);
    expect(mutedPreview.captureStream).not.toHaveBeenCalled();
    expect(pausedClip.captureStream).not.toHaveBeenCalled();

    mainTrack.pushFrame(createSourceFrame(1920, 1080));
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));

    harness.triggerDisconnect();
    expect(mainTrack.stopped).toBe(true);
  });

  it('discovers and captures a main video hosted inside an open Shadow DOM root', async () => {
    const shadowTrack = createFakeTrack('video');
    const shadowVideo = createFakeVideo({
      paused: false,
      muted: false,
      videoWidth: 1280,
      videoHeight: 720,
      captureStream: vi.fn(() => new FakeMediaStream([shadowTrack])),
    });
    const harness = createHarness({
      url: 'https://www.reddit.com/r/videos/comments/abc',
      videos: [],
      shadowHosts: [{
        shadowRoot: {
          querySelectorAll(selector: string) {
            return selector === 'video' ? [shadowVideo] : [];
          },
        },
      }],
    });

    expect(harness.probe()).toBeGreaterThan(1_500_000);
    await harness.startSession();
    expect(shadowVideo.captureStream).toHaveBeenCalledTimes(1);

    shadowTrack.pushFrame(createSourceFrame(1280, 720));
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));

    harness.triggerDisconnect();
    expect(shadowTrack.stopped).toBe(true);
  });

  it('stamps capturedAtMs from Date.now() instead of drifted performance.timeOrigin after sleep/wake', async () => {
    const videoTrack = createFakeTrack('video');
    const stream = new FakeMediaStream([videoTrack]);
    // createHarness sets performance.timeOrigin = 1_700_000_000_000 (drifted far behind Date.now())
    const harness = createHarness({ captureStream: () => stream });

    await harness.startSession();
    const beforeMs = Date.now();
    videoTrack.pushFrame(createSourceFrame(1280, 720));
    await vi.waitFor(() => expect(harness.encodedFrames).toHaveLength(1));
    const afterMs = Date.now();

    const frameMsg = harness.sentMessages.find((m) => m.type === 'frame');
    expect(frameMsg).toBeDefined();
    const packet = frameMsg!.packet as Uint8Array;
    const header = new DataView(packet.buffer, packet.byteOffset, 21);
    const capturedAtMs = Number(header.getBigUint64(12, true));
    expect(capturedAtMs).toBeGreaterThanOrEqual(beforeMs - 50);
    expect(capturedAtMs).toBeLessThanOrEqual(afterMs + 50);

    harness.triggerDisconnect();
  });

  it('bridge.js lists sorted http(s) tabs, handles select-tab across all frames, and rejects non-http tabs', async () => {
    let onClicked: ((tab: { id?: number; url?: string }) => Promise<void>) | undefined;
    let onConnect: ((port: Record<string, unknown>) => void) | undefined;
    const badges: Array<{ tabId: number; text: string }> = [];
    const sentToFrames: Array<{ tabId: number; frameId: number }> = [];
    const executeCalls: Array<Record<string, unknown>> = [];
    const socketSent: Array<string> = [];
    let wsInstance: {
      readyState: number;
      onmessage?: (ev: { data: string }) => void;
      onclose?: () => void;
      onerror?: () => void;
      send: (d: string) => void;
      close: () => void;
    } | null = null;

    const hexKey = '07'.repeat(32);
    const { createHmac } = await import('node:crypto');
    const { webcrypto } = await import('node:crypto');

    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onmessage?: (ev: { data: string }) => void;
      onclose?: () => void;
      onerror?: () => void;
      private readonly clientNonce: string;
      private readonly serverNonce = '11'.repeat(16);
      private authed = false;

      constructor(urlStr: string) {
        const match = /\/youtube\/([0-9a-f]{32})\/(chrome|edge)$/.exec(urlStr);
        expect(match).not.toBeNull();
        expect(match?.[2]).toBe('edge');
        this.clientNonce = match?.[1] ?? '';
        wsInstance = this;
        queueMicrotask(() => {
          const proof = createHmac('sha256', Buffer.from(hexKey, 'hex'))
            .update(`live-translator/youtube/v1/desktop/${this.clientNonce}/${this.serverNonce}`)
            .digest('hex');
          this.onmessage?.({ data: JSON.stringify({ nonce: this.serverNonce, proof }) });
        });
      }

      send(data: string) {
        socketSent.push(data);
        if (!this.authed && /^[0-9a-f]{64}$/.test(data)) {
          this.authed = true;
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ maxWidth: 3840, maxHeight: 2160, fps: 60 }) });
          });
        }
      }

      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }

    const tabsList = [
      { id: 1, title: 'Settings', url: 'chrome://settings', audible: false, active: false, windowId: 1, index: 0 },
      { id: 2, title: 'Coursera', url: 'https://coursera.org/learn/example', audible: false, active: true, windowId: 1, index: 1 },
      { id: 3, title: 'Music Video', url: 'https://www.youtube.com/watch?v=abc', audible: true, active: false, windowId: 1, index: 2 },
    ];

    const Uint8WithHex = Object.assign(Uint8Array, {
      fromHex: (hex: string) => new Uint8Array(Buffer.from(hex, 'hex')),
    });
    const origToHex = (Uint8Array.prototype as unknown as { toHex?: () => string }).toHex;
    (Uint8Array.prototype as unknown as { toHex: () => string }).toHex = function () {
      return Buffer.from(this).toString('hex');
    };

    try {
      vm.runInNewContext(bridgeSource, {
        chrome: {
          runtime: {
            id: 'ext-test',
            getURL: () => 'local.json',
            onConnect: { addListener: (cb: typeof onConnect) => { onConnect = cb; } },
            onInstalled: { addListener: () => {} },
            onStartup: { addListener: () => {} },
          },
          alarms: {
            create: () => {},
            onAlarm: { addListener: () => {} },
          },
          action: {
            onClicked: { addListener: (cb: typeof onClicked) => { onClicked = cb; } },
            setBadgeText: async (entry: { tabId: number; text: string }) => { badges.push(entry); },
            setTitle: async () => {},
          },
          scripting: {
            executeScript: async (opts: { files?: string[]; func?: () => number }) => {
              executeCalls.push(opts);
              if (opts.files) return [{ frameId: 0 }, { frameId: 42 }];
              return [{ frameId: 0, result: -1 }, { frameId: 42, result: 1_900_000 }];
            },
          },
          tabs: {
            query: async () => tabsList,
            get: async (id: number) => tabsList.find((t) => t.id === id),
            sendMessage: async (tabId: number, _msg: unknown, opts: { frameId: number }) => {
              sentToFrames.push({ tabId, frameId: opts.frameId });
              return { ok: true };
            },
            onCreated: { addListener: () => {} },
            onRemoved: { addListener: () => {} },
            onActivated: { addListener: () => {} },
            onUpdated: { addListener: () => {} },
          },
        },
        fetch: async (url: string) => {
          if (String(url).endsWith('/youtube/ping')) return { status: 204 };
          return { status: 200, json: async () => ({ key: hexKey }) };
        },
        navigator: { userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36 Edg/159.0.4402.72' },
        crypto: webcrypto,
        WebSocket: FakeWebSocket,
        Date,
        Number,
        String,
        Boolean,
        Uint8Array: Uint8WithHex,
        TextEncoder,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      });

      // Wait for initial handshake & tabs push (audible tab #3 sorted before active tab #2; chrome:// excluded)
      await vi.waitFor(() => {
        const tabsMsg = socketSent.map((s) => {
          try { return JSON.parse(s); } catch { return null; }
        }).find((m) => m?.type === 'tabs');
        expect(tabsMsg).toEqual({
          type: 'tabs',
          tabs: [
            { id: 3, title: 'Music Video', url: 'https://www.youtube.com/watch?v=abc', audible: true, active: false },
            { id: 2, title: 'Coursera', url: 'https://coursera.org/learn/example', audible: false, active: true },
          ],
          selectedTabId: null,
        });
      });

      // Desktop commands select-tab for tab #2 -> injects allFrames and targets winning iframe #42!
      wsInstance?.onmessage?.({ data: JSON.stringify({ type: 'select-tab', tabId: 2 }) });
      await vi.waitFor(() => expect(sentToFrames).toEqual([{ tabId: 2, frameId: 42 }]));
      expect(executeCalls[0]).toMatchObject({ target: { tabId: 2, allFrames: true }, files: ['player.js'] });
      expect(badges.at(-1)).toEqual({ tabId: 2, text: 'ON' });

      // Rejects chrome:// internal pages on toolbar click
      await onClicked?.({ id: 1, url: 'chrome://extensions' });
      expect(badges.at(-1)).toEqual({ tabId: 1, text: '!' });

      // Accepts iframe port connections (frameId > 0) on https:// origins and rejects file://
      const validPort = {
        name: 'youtube-player',
        sender: { id: 'ext-test', tab: { id: 2 }, frameId: 42, url: 'https://player.vimeo.com/video/123' },
        disconnect: vi.fn(),
        onDisconnect: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      };
      onConnect?.(validPort);
      expect(validPort.disconnect).not.toHaveBeenCalled();

      const badPort = {
        name: 'youtube-player',
        sender: { id: 'ext-test', tab: { id: 2 }, frameId: 0, url: 'file:///tmp/test.html' },
        disconnect: vi.fn(),
        onDisconnect: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      };
      onConnect?.(badPort);
      expect(badPort.disconnect).toHaveBeenCalledTimes(1);

      wsInstance?.close();
    } finally {
      if (origToHex) {
        (Uint8Array.prototype as unknown as { toHex: () => string }).toHex = origToHex;
      } else {
        delete (Uint8Array.prototype as unknown as { toHex?: () => string }).toHex;
      }
    }
  });

  it.each([204, 426])('bridge.js avoids tab-event reconnect spam, pauses after backoff, and reconnects on click with probe status %i', async (probeStatus) => {
    let onClicked: ((tab: { id?: number; url?: string }) => Promise<void>) | undefined;
    let onAlarm: ((alarm: { name: string }) => void) | undefined;
    let onTabCreated: (() => void) | undefined;
    let onTabActivated: (() => void) | undefined;
    let onTabUpdated: ((tabId: number, info: { status?: string }) => void) | undefined;
    let alarmCleared = 0;
    let alarmCreated = 0;
    let pingAttempts = 0;
    let wsAttempts = 0;
    let shouldRefuse = true;
    let fakeNow = 1_000_000;
    const sessionStore: Record<string, unknown> = {};

    const hexKey = '09'.repeat(32);
    const { createHmac, webcrypto } = await import('node:crypto');

    class FlakyWebSocket {
      static OPEN = 1;
      readyState = 0;
      onmessage?: (ev: { data: string }) => void;
      onclose?: () => void;
      onerror?: () => void;
      private readonly clientNonce: string;
      private readonly serverNonce = '22'.repeat(16);
      private authed = false;

      constructor(urlStr: string) {
        wsAttempts++;
        const match = /\/youtube\/([0-9a-f]{32})\/(chrome|edge)$/.exec(urlStr);
        this.clientNonce = match?.[1] ?? '';
        queueMicrotask(() => {
          if (shouldRefuse) {
            this.readyState = 3;
            this.onerror?.();
            this.onclose?.();
            return;
          }
          this.readyState = 1;
          const proof = createHmac('sha256', Buffer.from(hexKey, 'hex'))
            .update(`live-translator/youtube/v1/desktop/${this.clientNonce}/${this.serverNonce}`)
            .digest('hex');
          this.onmessage?.({ data: JSON.stringify({ nonce: this.serverNonce, proof }) });
        });
      }

      send(data: string) {
        if (!this.authed && /^[0-9a-f]{64}$/.test(data)) {
          this.authed = true;
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ maxWidth: 1920, maxHeight: 1080, fps: 30 }) });
          });
        }
      }

      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }

    const Uint8WithHex = Object.assign(Uint8Array, {
      fromHex: (hex: string) => new Uint8Array(Buffer.from(hex, 'hex')),
    });
    const origToHex = (Uint8Array.prototype as unknown as { toHex?: () => string }).toHex;
    (Uint8Array.prototype as unknown as { toHex: () => string }).toHex = function () {
      return Buffer.from(this).toString('hex');
    };

    try {
      vm.runInNewContext(bridgeSource, {
        chrome: {
          runtime: {
            id: 'ext-backoff-test',
            getURL: () => 'local.json',
            onConnect: { addListener: () => {} },
            onInstalled: { addListener: () => {} },
            onStartup: { addListener: () => {} },
          },
          alarms: {
            create: () => { alarmCreated++; },
            clear: async () => { alarmCleared++; return true; },
            onAlarm: { addListener: (cb: typeof onAlarm) => { onAlarm = cb; } },
          },
          storage: {
            session: {
              get: async (k: string) => ({ [k]: sessionStore[k] }),
              set: async (obj: Record<string, unknown>) => { Object.assign(sessionStore, obj); },
            },
          },
          action: {
            onClicked: { addListener: (cb: typeof onClicked) => { onClicked = cb; } },
            setBadgeText: async () => {},
            setTitle: async () => {},
          },
          scripting: {
            executeScript: async () => [{ frameId: 0, result: 1 }],
          },
          tabs: {
            query: async () => [],
            get: async (id: number) => ({ id, url: 'https://www.youtube.com/watch?v=1' }),
            sendMessage: async () => ({ ok: true }),
            onCreated: { addListener: (cb: typeof onTabCreated) => { onTabCreated = cb; } },
            onRemoved: { addListener: () => {} },
            onActivated: { addListener: (cb: typeof onTabActivated) => { onTabActivated = cb; } },
            onUpdated: { addListener: (cb: typeof onTabUpdated) => { onTabUpdated = cb; } },
          },
        },
        fetch: async (url: string) => {
          if (String(url).endsWith('/youtube/ping')) {
            pingAttempts++;
            if (shouldRefuse) throw new TypeError('Failed to fetch');
            return { status: probeStatus };
          }
          return { status: 200, json: async () => ({ key: hexKey }) };
        },
        navigator: { userAgent: 'Chrome/159.0.0.0' },
        crypto: webcrypto,
        WebSocket: FlakyWebSocket,
        Date: { now: () => fakeNow },
        Number,
        String,
        Boolean,
        Uint8Array: Uint8WithHex,
        TextEncoder,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      });

      // Attempt #1 probes /youtube/ping and fails WITHOUT constructing a noisy WebSocket
      await vi.waitFor(() => expect(pingAttempts).toBe(1));
      await new Promise((r) => setTimeout(r, 10));
      expect(wsAttempts).toBe(0);

      // Tab creation/update while disconnected must NOT trigger noisy probes or WebSocket attempts
      fakeNow += 3_000;
      onTabCreated?.();
      onTabUpdated?.(1, { status: 'complete' });
      await new Promise((r) => setTimeout(r, 10));
      expect(pingAttempts).toBe(1);
      expect(wsAttempts).toBe(0);

      // Alarm before 5s backoff window does nothing; after 5s -> probe #2
      fakeNow = 1_006_000;
      onAlarm?.({ name: 'live-translator-sync' });
      await vi.waitFor(() => expect(pingAttempts).toBe(2));
      await new Promise((r) => setTimeout(r, 10));
      expect(wsAttempts).toBe(0);

      // Backoff ramps to 15s -> probe #3 fails, alarm stays active (never permanently pauses!)
      fakeNow += 16_000;
      onAlarm?.({ name: 'live-translator-sync' });
      await vi.waitFor(() => expect(pingAttempts).toBe(3));
      expect(alarmCleared).toBe(0);
      expect(wsAttempts).toBe(0);
      expect(sessionStore.liveTranslatorBridgeState).toMatchObject({ consecutiveFailures: 3 });

      // Backoff caps at 30s; once desktop starts later, alarm auto-reconnects without user click!
      fakeNow += 31_000;
      shouldRefuse = false;
      onAlarm?.({ name: 'live-translator-sync' });
      await vi.waitFor(() => expect(pingAttempts).toBe(4));
      await vi.waitFor(() => expect(wsAttempts).toBe(1));
      await vi.waitFor(() =>
        expect(sessionStore.liveTranslatorBridgeState).toMatchObject({ consecutiveFailures: 0 })
      );

      // Clicking the toolbar icon also connects/captures immediately
      await onClicked?.({ id: 1, url: 'https://www.youtube.com/watch?v=1' });
      expect(alarmCreated).toBeGreaterThan(0);
    } finally {
      if (origToHex) {
        (Uint8Array.prototype as unknown as { toHex: () => string }).toHex = origToHex;
      } else {
        delete (Uint8Array.prototype as unknown as { toHex?: () => string }).toHex;
      }
    }
  });

  it('recovers visible Sticky geometry when switching away from a YouTube tab (with PiP) and switching back', async () => {
    const { webcrypto, createHmac } = await import('node:crypto');
    const hexKey = '11'.repeat(32);

    let onConnect: ((port: unknown) => void) | undefined;
    let onTabActivated: ((info: { tabId: number; windowId: number }) => void) | undefined;
    let tabIsActive = true;
    const wsSentJson: Array<Record<string, unknown>> = [];
    const portSentMessages: Array<Record<string, unknown>> = [];

    class MockBridgeWebSocket {
      static OPEN = 1;
      readyState = 0;
      bufferedAmount = 0;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      private authed = false;
      private clientNonce = '';
      private serverNonce = 'aa'.repeat(16);

      constructor(url: string) {
        this.clientNonce = url.split('/')[4] ?? '';
        queueMicrotask(() => {
          this.readyState = 1;
          const proof = createHmac('sha256', Buffer.from(hexKey, 'hex'))
            .update(`live-translator/youtube/v1/desktop/${this.clientNonce}/${this.serverNonce}`)
            .digest('hex');
          this.onmessage?.({ data: JSON.stringify({ nonce: this.serverNonce, proof }) });
        });
      }

      send(data: string) {
        if (!this.authed && /^[0-9a-f]{64}$/.test(data)) {
          this.authed = true;
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ maxWidth: 1920, maxHeight: 1080, fps: 30 }) });
          });
          return;
        }
        try {
          wsSentJson.push(JSON.parse(data));
        } catch {
          // heartbeat string
        }
      }

      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }

    const Uint8WithHex = Object.assign(Uint8Array, {
      fromHex: (hex: string) => new Uint8Array(Buffer.from(hex, 'hex')),
    });
    const origToHex = (Uint8Array.prototype as unknown as { toHex?: () => string }).toHex;
    (Uint8Array.prototype as unknown as { toHex: () => string }).toHex = function () {
      return Buffer.from(this).toString('hex');
    };

    try {
      vm.runInNewContext(bridgeSource, {
        chrome: {
          runtime: {
            id: 'ext-tab-switch-test',
            getURL: () => 'local.json',
            onConnect: { addListener: (cb: typeof onConnect) => { onConnect = cb; } },
            onInstalled: { addListener: () => {} },
            onStartup: { addListener: () => {} },
          },
          alarms: {
            create: () => {},
            onAlarm: { addListener: () => {} },
          },
          storage: {
            session: {
              get: async () => ({}),
              set: async () => {},
            },
          },
          action: {
            onClicked: { addListener: () => {} },
            setBadgeText: async () => {},
            setTitle: async () => {},
          },
          tabs: {
            query: async () => [],
            get: async (id: number) => ({ id, windowId: 10, active: tabIsActive, url: 'https://www.youtube.com/watch?v=1' }),
            getZoom: async () => 1,
            onCreated: { addListener: () => {} },
            onRemoved: { addListener: () => {} },
            onActivated: { addListener: (cb: typeof onTabActivated) => { onTabActivated = cb; } },
            onUpdated: { addListener: () => {} },
            onZoomChange: { addListener: () => {} },
          },
          windows: {
            get: async () => ({ id: 10, state: 'normal', left: 0, top: 39, width: 2056, height: 1204 }),
            onBoundsChanged: { addListener: () => {} },
            onFocusChanged: { addListener: () => {} },
          },
        },
        fetch: async (url: string) => {
          if (String(url).endsWith('/youtube/ping')) return { status: 204 };
          return { status: 200, json: async () => ({ key: hexKey }) };
        },
        navigator: { userAgent: 'Chrome/159.0.0.0' },
        crypto: webcrypto,
        WebSocket: MockBridgeWebSocket,
        Date,
        Number,
        String,
        Boolean,
        Uint8Array: Uint8WithHex,
        TextEncoder,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      });

      // Wait for WS handshake to finish
      await vi.waitFor(() => expect(wsSentJson.some((m) => m.type === 'tabs')).toBe(true));

      // Attach content script port for YouTube tab #5
      let portOnMessage: ((msg: Record<string, unknown>) => void) | undefined;
      onConnect?.({
        name: 'youtube-player',
        sender: { id: 'ext-tab-switch-test', tab: { id: 5 }, frameId: 0, url: 'https://www.youtube.com/watch?v=1' },
        postMessage(msg: Record<string, unknown>) {
          portSentMessages.push(msg);
        },
        disconnect() {},
        onMessage: { addListener: (cb: typeof portOnMessage) => { portOnMessage = cb; } },
        onDisconnect: { addListener: () => {} },
      });
      portOnMessage?.({ type: 'connect' });
      await vi.waitFor(() => expect(portSentMessages.some((m) => m.type === 'limits')).toBe(true));

      const visibleRawGeom = {
        type: 'geometry',
        visible: true,
        videoRect: { left: 100, top: 80, width: 1280, height: 720 },
        clipRect: { left: 100, top: 80, width: 1280, height: 720 },
        viewport: { width: 2056, height: 1116 },
        isFullscreen: false,
      };

      // 1. Initial visible geometry on YouTube tab -> populates cachedTabMeta with tabActive=true
      portOnMessage?.(visibleRawGeom);
      await vi.waitFor(() => {
        const last = [...wsSentJson].reverse().find((m) => m.type === 'geometry');
        expect(last?.visible).toBe(true);
        expect(last?.tabActive).toBe(true);
      });

      // 2. Switch to another tab (#9): onActivated fires BEFORE player.js reports hidden/PiP,
      // then player.js reports { visible: false }
      tabIsActive = false;
      onTabActivated?.({ tabId: 9, windowId: 10 });
      await vi.waitFor(() => {
        const last = [...wsSentJson].reverse().find((m) => m.type === 'geometry');
        expect(last?.visible).toBe(false);
      });
      portOnMessage?.({ type: 'geometry', visible: false });

      // 3. Switch BACK to YouTube tab (#5): onActivated fires while lastRawGeometry.visible is still false,
      // MUST invalidate cachedTabMeta and request fresh geometry; then player.js reports visible: true
      wsSentJson.length = 0;
      portSentMessages.length = 0;
      tabIsActive = true;
      onTabActivated?.({ tabId: 5, windowId: 10 });
      expect(portSentMessages.some((m) => m.type === 'request-geometry')).toBe(true);

      // Player exits PiP / becomes visible again and sends geometry
      portOnMessage?.(visibleRawGeom);
      await vi.waitFor(() => {
        const last = [...wsSentJson].reverse().find((m) => m.type === 'geometry');
        expect(last?.visible).toBe(true);
        expect(last?.tabActive).toBe(true);
      });
    } finally {
      if (origToHex) {
        (Uint8Array.prototype as unknown as { toHex: () => string }).toHex = origToHex;
      } else {
        delete (Uint8Array.prototype as unknown as { toHex?: () => string }).toHex;
      }
    }
  });
});
