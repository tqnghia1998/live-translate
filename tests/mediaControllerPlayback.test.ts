import { afterEach, expect, it, vi } from 'vitest';
import type { TranslatorStateSnapshot } from '../src/preload';
import type { RoomSnapshot } from '../src/share/desktopRooms';
import {
  DEFAULT_TRANSLATED_VOLUME_PCT,
  MediaController,
  translatedVolumePctToGain,
} from '../src/ui/mediaController';
import { LiveLipSyncMath } from '../src/ui/lipSyncMath';

afterEach(() => vi.unstubAllGlobals());

function applySnapshot(
  snapshot: Partial<TranslatorStateSnapshot>,
  { cinemaOpen = false, wasRunning = false, wasPaused = false, lipSyncMath, roomState }: {
    cinemaOpen?: boolean;
    wasRunning?: boolean;
    wasPaused?: boolean;
    lipSyncMath?: LiveLipSyncMath;
    roomState?: Pick<RoomSnapshot, 'hasOwnedRoom' | 'hosting'>;
  } = {},
) {
  const calls: string[] = [];
  vi.stubGlobal('document', { body: { classList: { toggle: vi.fn() } } });
  const controller = Object.assign(Object.create(MediaController.prototype), {
    lastRunningState: wasRunning,
    lastPausedState: wasPaused,
    cinemaOpen,
    roomState,
    selectedApp: cinemaOpen ? { pid: 1 } : null,
    lipSyncMath: lipSyncMath ?? {
      resetForNewRun: () => calls.push('reset'),
    },
    audioEngine: {
      setBackgroundGain: vi.fn(),
      setRawMixGain: vi.fn(),
      setBackgroundDelayMs: () => calls.push('background'),
      warmUp: () => calls.push('warm'),
    },
    primeCinemaAudioDelay: () => calls.push('prime'),
    syncVideoToApp: () => calls.push('video'),
    updateSyncStatusTooltip: () => calls.push('tooltip'),
    emitChange: vi.fn(),
  });

  controller.applyStateSnapshot({ running: true, playback: {}, ...snapshot });
  return calls;
}

it.each([
  ['Cinema startup', { cinemaOpen: true }, ['reset', 'prime', 'warm', 'video']],
  ['Cinema resume', { cinemaOpen: true, wasRunning: true, wasPaused: true }, ['reset', 'prime', 'warm', 'video']],
  ['audio-only startup', {}, ['background', 'warm', 'tooltip']],
  ['live update', { wasRunning: true }, []],
] as const)('orders playback setup cleanly during %s', (_name, state, expected) => {
  expect(applySnapshot({}, state)).toEqual(expected);
});

it.each([
  ['server', 'soniox', 'soniox:stt-v6+inworld-tts-2-flash', 2050],
  ['server', 'inworld', 'soniox:stt-v6+tts-v2', 2450],
  ['server', 'inworld', undefined, 2450],
  ['room', 'inworld', 'soniox:stt-v6+inworld-tts-2-flash', 2450],
  ['local', 'inworld', 'soniox:stt-v6+tts-v2', 2050],
] as const)('uses the %s TTS prior with local preference %s and telemetry %s', (engineMode, ttsProvider, regionLabel, expected) => {
  const math = new LiveLipSyncMath();
  applySnapshot({
    engineMode, ttsProvider,
    telemetry: regionLabel ? {
      provider: 'soniox', regionLabel, sttHandshakeMs: 0, ttsHandshakeMs: 0, handshakeMs: 0,
      totalReadyMs: 0, tcpNoDelayApplied: true, perMessageDeflate: false,
    } : null,
  }, { lipSyncMath: math });
  expect(math.getBreakdown().translationMs).toBe(expected);
});

const staleInworldServerState = {
  engineMode: 'server',
  telemetry: {
    provider: 'soniox', regionLabel: 'soniox:stt-v6+inworld-tts-2-flash',
    sttHandshakeMs: 0, ttsHandshakeMs: 0, handshakeMs: 0,
    totalReadyMs: 0, tcpNoDelayApplied: true, perMessageDeflate: false,
  },
} satisfies Partial<TranslatorStateSnapshot>;

it.each([
  { hasOwnedRoom: true, hosting: false },
  { hasOwnedRoom: false, hosting: true },
])('uses the neutral room TTS prior despite stale Inworld telemetry (%o)', (roomState) => {
  const lipSyncMath = new LiveLipSyncMath();
  applySnapshot(staleInworldServerState, { cinemaOpen: true, lipSyncMath, roomState });
  expect(lipSyncMath.getBreakdown().translationMs).toBe(2450);
});

it('updates the Cinema TTS prior and warns when room creation omits the glossary', async () => {
  const notice = 'This server does not support translation glossaries.';
  const lipSyncMath = new LiveLipSyncMath();
  lipSyncMath.setExpectedTtsProvider('inworld');
  const showToast = vi.fn();
  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: staleInworldServerState,
    lipSyncMath,
    api: { rooms: { create: vi.fn().mockResolvedValue({ hasOwnedRoom: true, notice }) } },
    showToast,
    emitChange: vi.fn(),
  });

  await controller.createRoom('en');

  expect(showToast).toHaveBeenCalledExactlyOnceWith('warn', notice);
  expect(lipSyncMath.getBreakdown().translationMs).toBe(2450);
});

it('pads a 500ms Cinema phrase and its spoken subtitle to match video', () => {
  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: { running: true },
    cinemaOpen: true,
    delayQueue: { getDelayMs: () => 800 },
    lipSyncMath: new LiveLipSyncMath(),
    scheduleSpokenSubtitleForAudio: vi.fn(),
    updateSyncStatusTooltip: vi.fn(),
    audioEngine: { playTranslatedPcm24k: vi.fn() },
  });
  const payload = { pcm24k: new Uint8Array(4), latencyMs: 500 };
  controller.handleTranslatedAudio(payload);
  expect(controller.audioEngine.playTranslatedPcm24k).toHaveBeenCalledWith(payload.pcm24k, 500, 205);
  expect(controller.scheduleSpokenSubtitleForAudio).toHaveBeenCalledWith(payload, 205);
});

it('saves glossary terms without clearing the active backlog boost', async () => {
  const setCredentials = vi.fn().mockResolvedValue({ providerLabel: 'Server' });
  const controller = Object.assign(Object.create(MediaController.prototype), {
    backlogBoostActive: true,
    backlogHighSincePerf: 123,
    api: { setCredentials },
    showToast: vi.fn(),
  });
  const translationTerms = [{ source: 'term', target: 'translation' }];
  expect(await controller.saveCredentials({ translationTerms, forServer: true })).toBe(true);
  expect(setCredentials.mock.calls[0][0]).toMatchObject({ translationTerms });
  expect(setCredentials.mock.calls[0][0]).not.toHaveProperty('ttsSpeed');
  expect(controller.backlogBoostActive).toBe(true);
  expect(controller.backlogHighSincePerf).toBe(123);

  expect(await controller.saveCredentials({ ttsSpeed: NaN, forServer: true })).toBe(true);
  expect(setCredentials.mock.calls[1][0]).not.toHaveProperty('ttsSpeed');
  expect(controller.backlogBoostActive).toBe(true);

  expect(await controller.saveCredentials({ ttsSpeed: 1.1, forServer: true })).toBe(true);
  expect(setCredentials.mock.calls[2][0]).toHaveProperty('ttsSpeed', 1.1);
  expect(controller.backlogBoostActive).toBe(false);
  expect(controller.backlogHighSincePerf).toBe(0);
});

it.each([
  ['This server does not support translation glossaries.', 'warn', 'This server does not support translation glossaries.'],
  [undefined, 'info', 'Saved (Server)'],
  ['', 'info', 'Saved (Server)'],
])('shows the appropriate glossary save toast for warning %j', async (warning, level, text) => {
  const showToast = vi.fn();
  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: { running: true, useServer: true },
    api: { setCredentials: vi.fn().mockResolvedValue({ hasCredentials: true, providerLabel: 'Server', warning }) },
    showToast,
  });

  expect(await controller.saveCredentials({
    translationTerms: [{ source: 'term', target: 'translation' }],
  })).toBe(true);
  expect(showToast).toHaveBeenCalledExactlyOnceWith(level, text);
});

it('enables Stick to Video on macOS for Chrome, Edge, and Zoom, and rejects other apps', async () => {
  vi.stubGlobal('document', { body: { classList: { toggle: vi.fn() } } });
  const setViewModeApi = vi.fn().mockResolvedValue('sticky');
  const showToast = vi.fn();
  const makeApp = (bundleId: string, name: string) => ({
    pid: 10,
    name,
    bundleId,
    audioChildPids: [],
    windowIds: [401],
    isProducingAudio: true,
  });

  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: { platform: 'darwin', running: false, paused: false, playback: {} },
    viewMode: 'cinema',
    cinemaOpen: true,
    lastRunningState: false,
    lastPausedState: false,
    selectedApp: makeApp('us.zoom.xos', 'zoom.us'),
    api: { setViewMode: setViewModeApi, rememberCapture: vi.fn().mockResolvedValue(undefined) },
    audioEngine: {
      setBackgroundGain: vi.fn(),
      setBackgroundDelayMs: vi.fn(),
      warmUp: vi.fn(),
      flushAll: vi.fn(),
    },
    resetActivePlaybackState: vi.fn(),
    isVideoRelayActive: () => false,
    rememberAudioSource: vi.fn(),
    primeCinemaAudioDelay: vi.fn(),
    syncVideoToApp: vi.fn(),
    stopVideoCapture: vi.fn(),
    syncBrowserBridgeAvailability: vi.fn(),
    showToast,
    emitChange: vi.fn(),
  });

  expect(controller.appSupportsSticky(makeApp('com.google.Chrome', 'Google Chrome'))).toBe(true);
  expect(controller.appSupportsSticky(makeApp('com.microsoft.edgemac', 'Microsoft Edge'))).toBe(true);
  expect(controller.appSupportsSticky(makeApp('us.zoom.xos', 'zoom.us'))).toBe(true);
  expect(controller.appSupportsSticky(makeApp('com.spotify.client', 'Spotify'))).toBe(false);

  // Hotkey switching to sticky with Zoom selected must NOT revert to cinema
  controller.applyStateSnapshot({
    platform: 'darwin',
    running: false,
    paused: false,
    viewMode: 'sticky',
    playback: {},
  });
  expect(controller.viewMode).toBe('sticky');
  expect(setViewModeApi).not.toHaveBeenCalled();

  // Choosing Zoom Shared Screen while in sticky mode keeps sticky active
  await controller.chooseZoomSource(controller.selectedApp, 'shared-screen', null);
  expect(controller.viewMode).toBe('sticky');
  expect(controller.zoomPreset).toBe('shared-screen');

  // Hotkey switching to sticky with Spotify selected reverts cleanly to cinema
  controller.viewMode = 'cinema';
  controller.selectedApp = makeApp('com.spotify.client', 'Spotify');
  controller.applyStateSnapshot({
    platform: 'darwin',
    running: false,
    paused: false,
    viewMode: 'sticky',
    playback: {},
  });
  expect(setViewModeApi).toHaveBeenCalledWith('cinema');
  expect(showToast).toHaveBeenCalledWith(
    'info',
    'Select a Chrome, Edge, or Zoom source first to use Stick to Video.',
  );
});

it('crops Zoom Cinema canvas to detected nativeContentRect using WebKit-safe offset drawImage and falls back to full frame when cleared', () => {
  const drawImage = vi.fn();
  const canvas = { width: 0, height: 0 };
  const controller = Object.assign(Object.create(MediaController.prototype), {
    viewMode: 'cinema',
    nativeVideoActive: true,
    nativeContentRect: { left: 0, top: 0.25, right: 0.8, bottom: 0.85 },
    overlayLayout: { crop: { left: 0, top: 0, right: 0, bottom: 0 } },
    videoCanvas: canvas,
    videoCtx: { drawImage },
  });

  const frame = { displayWidth: 2000, displayHeight: 1000 } as unknown as VideoFrame;
  controller.drawFrameToCanvas(frame);
  expect(canvas).toEqual({ width: 1600, height: 600 });
  expect(drawImage).toHaveBeenLastCalledWith(frame, 0, -250, 2000, 1000);

  // Non-zero left and top crop offsets translate negatively while preserving native source size
  controller.nativeContentRect = { left: 0.1, top: 0.2, right: 0.9, bottom: 0.8 };
  controller.drawFrameToCanvas(frame);
  expect(canvas).toEqual({ width: 1600, height: 600 });
  expect(drawImage).toHaveBeenLastCalledWith(frame, -200, -200, 2000, 1000);

  // Without contentRect (e.g. non-Zoom app or cleared), draws full uncropped frame
  controller.nativeContentRect = null;
  controller.drawFrameToCanvas(frame);
  expect(canvas).toEqual({ width: 2000, height: 1000 });
  expect(drawImage).toHaveBeenLastCalledWith(frame, 0, 0, 2000, 1000);
});

it('rolls back viewMode and surfaces clean error toast when setViewMode IPC fails', async () => {
  const showToast = vi.fn();
  const emitChange = vi.fn();
  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: { platform: 'darwin', running: false, paused: false, playback: {} },
    viewMode: 'cinema',
    cinemaOpen: true,
    videoPreset: 'window',
    chromePreset: 'window',
    viewModeSwitchSeq: 0,
    selectedApp: {
      pid: 10,
      name: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      audioChildPids: [],
      windowIds: [1],
      isProducingAudio: true,
    },
    api: {
      setViewMode: vi.fn().mockRejectedValue(
        new Error("Error invoking remote method 'translator:setViewMode': Error: Overlay denied")
      ),
    },
    showToast,
    emitChange,
  });

  await controller.setViewMode('sticky');
  expect(controller.viewMode).toBe('cinema');
  expect(controller.cinemaOpen).toBe(true);
  expect(controller.videoPreset).toBe('window');
  expect(showToast).toHaveBeenCalledWith('error', 'Overlay denied');
});

it('catches IPC failures in settings actions and cleans Electron IPC error prefixes in toasts', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  try {
    const controller = Object.assign(Object.create(MediaController.prototype), {
      state: { running: false, paused: false, playback: {} },
      preferredBgmVolumePct: 80,
      toast: null,
      toastSeq: 0,
      toastTimer: null,
      toastPaused: false,
      api: {
        setSoundMode: vi.fn().mockRejectedValue(
          new Error("Error invoking remote method 'translator:setSoundMode': Error: Audio tap busy")
        ),
        togglePin: vi.fn().mockRejectedValue(new Error('Pin failed')),
        resetUsage: vi.fn().mockRejectedValue(new Error('Disk read-only')),
      },
      emitChange: vi.fn(),
    });

    await controller.setSoundMode('bgm');
    expect(controller.toast?.level).toBe('error');
    expect(controller.toast?.text).toBe('Audio tap busy');

    // Hover pauses dismissal, leave resumes with grace period
    controller.pauseToastAutoDismiss();
    vi.advanceTimersByTime(10000);
    expect(controller.toast?.text).toBe('Audio tap busy');

    controller.resumeToastAutoDismiss();
    vi.advanceTimersByTime(2000);
    expect(controller.toast).toBeNull();

    await controller.togglePin();
    expect(controller.toast?.text).toBe('Pin failed');

    await controller.resetUsage();
    expect(controller.toast?.text).toBe('Disk read-only');
  } finally {
    vi.useRealTimers();
  }
});

it('attenuates default translated voice gain (~-5 dB) and clamps Voice Volume updates', () => {
  expect(DEFAULT_TRANSLATED_VOLUME_PCT).toBe(65);
  const defaultGain = translatedVolumePctToGain(DEFAULT_TRANSLATED_VOLUME_PCT);
  expect(defaultGain).toBeGreaterThan(0.5);
  expect(defaultGain).toBeLessThan(0.62);
  expect(translatedVolumePctToGain(100)).toBeCloseTo(1.0, 5);
  expect(translatedVolumePctToGain(5)).toBeCloseTo(translatedVolumePctToGain(10), 5);
  expect(translatedVolumePctToGain(150)).toBeCloseTo(1.0, 5);
});

it('flushes VideoDecoder when WKWebView holds <6 frames before frame #1 and never drops bufferPct back to 0%', async () => {
  let fakeNow = 1000;
  const origPerfNow = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

  const rafQueue: Array<() => void> = [];
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});

  const closeFrame = vi.fn();
  const drawImage = vi.fn();
  const setVideoBufferingGate = vi.fn();
  const emittedBufferPcts: number[] = [];

  // Mock WKWebView-like VideoDecoder: buffers <6 frames silently on decode(), emits only on flush()
  let pendingChunks: Array<{ timestamp: number }> = [];
  let decoderOutputCb: ((f: VideoFrame) => void) | null = null;
  const flushMock = vi.fn(async () => {
    for (const ch of pendingChunks) {
      decoderOutputCb?.({
        timestamp: ch.timestamp,
        displayWidth: 1280,
        displayHeight: 720,
        close: closeFrame,
      } as unknown as VideoFrame);
    }
    pendingChunks = [];
  });
  const decodeMock = vi.fn((chunk: { timestamp: number }) => {
    pendingChunks.push(chunk);
  });

  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: { platform: 'darwin', running: true, paused: false, playback: {} },
    viewMode: 'cinema',
    cinemaOpen: true,
    nativeVideoActive: true,
    captureRunId: 7,
    renderRafId: null,
    hasRenderedFirstFrame: false,
    decoderNeedsKeyFrame: true,
    fedFramesSinceDecoderReset: 0,
    firstFedAtPerf: 0,
    decodedFramesSinceDecoderReset: 0,
    flushingForFirstFrame: false,
    stageMode: 'buffering',
    stageMessage: 'Syncing 2.69s lip-sync delay…',
    bufferPct: 0,
    lastEmittedBufferPct: 0,
    decodedFrameQueue: [],
    decodeStartTimes: new Map<number, number>(),
    frameCapturePerfTimes: new Map<number, { capPerf: number; poppedDelayMs: number }>(),
    videoCanvas: { width: 0, height: 0 },
    videoCtx: { drawImage, clearRect: vi.fn() },
    overlayLayout: { crop: { left: 0, top: 0, right: 0, bottom: 0 } },
    nativeContentRect: null,
    lastRenderedFrame: null,
    delayQueue: {
      queue: [{ chunk: { timestamp: 42000 }, capturedAtMs: 1000, isKeyFrame: true }],
      get length() {
        return this.queue.length;
      },
      getDelayMs: () => 2690,
      bufferedSpanMs(nowMs: number) {
        return this.queue.length === 0 ? 0 : Math.max(0, Math.round(nowMs - this.queue[0].capturedAtMs));
      },
      popDue(nowMs: number) {
        if (this.queue.length === 0 || nowMs - this.queue[0].capturedAtMs < 2690) return [];
        return [this.queue.shift()!];
      },
    },
    videoDecoder: {
      state: 'configured',
      decodeQueueSize: 0,
      decode: decodeMock,
      flush: flushMock,
      close: vi.fn(),
    },
    lipSyncMath: {
      stepAutoDelay: () => 2690,
      recordDecodeMs: vi.fn(),
      recordVisualDelayMs: vi.fn(),
    },
    audioEngine: { setVideoBufferingGate },
    isTauriStickyActive: () => false,
    updateDelayTarget: vi.fn(),
    updateSyncStatusTooltip: vi.fn(),
    emitChange() {
      if (this.stageMode === 'buffering') emittedBufferPcts.push(this.bufferPct);
    },
  });

  // Wire decoder output callback using the real MediaController output semantics
  decoderOutputCb = (decodedFrame: VideoFrame) => {
    controller.decodedFramesSinceDecoderReset++;
    const capInfo = controller.frameCapturePerfTimes.get(decodedFrame.timestamp);
    controller.decodedFrameQueue.push({
      frame: decodedFrame,
      capPerf: capInfo?.capPerf ?? fakeNow,
      poppedDelayMs: capInfo?.poppedDelayMs ?? 2690,
      presentAtPerf: (capInfo?.capPerf ?? fakeNow) + (capInfo?.poppedDelayMs ?? 2690),
    });
  };

  try {
    controller.startRenderLoop(7);

    // Mid-buffer (50%)
    fakeNow = 2345;
    rafQueue.shift()!();
    expect(controller.bufferPct).toBe(50);

    // Reach 99% -> popDue pops the single keyframe into VideoDecoder, emptying delayQueue!
    fakeNow = 3660;
    rafQueue.shift()!();
    expect(decodeMock).toHaveBeenCalledTimes(1);
    expect(controller.delayQueue.length).toBe(0);
    expect(controller.bufferPct).toBeGreaterThanOrEqual(98);

    // Next rAF 20ms later (before 120ms empty-queue flush threshold): delayQueue is empty, bufferPct MUST NOT drop to 0%
    fakeNow = 3680;
    rafQueue.shift()!();
    expect(controller.bufferPct).toBeGreaterThanOrEqual(98);
    expect(emittedBufferPcts.every((p) => p > 0)).toBe(true);
    expect(flushMock).not.toHaveBeenCalled();

    // 130ms after first decode with empty delayQueue and 0 decoded frames -> triggers flush()!
    fakeNow = 3790;
    rafQueue.shift()!();
    expect(flushMock).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();

    // Next rAF renders the flushed frame, switches to 'live', ungates audio, and marks decoderNeedsKeyFrame=true
    fakeNow = 3810;
    rafQueue.shift()!();
    expect(controller.hasRenderedFirstFrame).toBe(true);
    expect(controller.stageMode).toBe('live');
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(setVideoBufferingGate).toHaveBeenCalledWith(false);
    expect(controller.decoderNeedsKeyFrame).toBe(true);
  } finally {
    vi.spyOn(performance, 'now').mockImplementation(origPerfNow);
    vi.restoreAllMocks();
  }
});

it('exits buffering cleanly when an unlocked native window capture closes unexpectedly (windowId=0)', () => {
  const clearVideoFrames = vi.fn();
  const showVideoStatus = vi.fn();
  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: { running: true, paused: false },
    nativeVideoActive: true,
    youtubeRun: null,
    lockedNativeWindowId: null,
    clearVideoFrames,
    showVideoStatus,
  });

  controller.handleLockedWindowClosed(0);
  expect(controller.nativeVideoActive).toBe(false);
  expect(clearVideoFrames).toHaveBeenCalledTimes(1);
  expect(showVideoStatus).toHaveBeenCalledWith(
    'Captured window closed or became unavailable. Translation is still running.'
  );
});

it('does not flash Connecting over Waiting or active video on Pause -> Resume in Chrome Tab mode', async () => {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  try {
  const statusHistory: string[] = [];
  const chromeApp = {
    pid: 42,
    name: 'Google Chrome',
    bundleId: 'com.google.Chrome',
    audioChildPids: [],
    windowIds: [1],
    isProducingAudio: true,
  };
  const makeTabState = (selectedTabId: number | null) => ({
    activeBrowser: 'com.google.Chrome' as const,
    extensionConnected: true,
    tabs: [{ id: 99, title: 'YouTube', url: 'https://www.youtube.com/watch?v=abc', audible: true, active: true }],
    selectedTabId,
    browsers: {
      'com.google.Chrome': {
        browser: 'com.google.Chrome' as const,
        extensionConnected: true,
        tabs: [{ id: 99, title: 'YouTube', url: 'https://www.youtube.com/watch?v=abc', audible: true, active: true }],
        selectedTabId,
        rememberedTabId: 99,
      },
      'com.microsoft.edgemac': {
        browser: 'com.microsoft.edgemac' as const,
        extensionConnected: false,
        tabs: [],
        selectedTabId: null,
        rememberedTabId: null,
      },
    },
  });

  // Case 1: Fresh start when tab 99 is preferred but not yet selected
  const initialUnselected = makeTabState(null);
  const selectedState = makeTabState(99);
  let resolveStartYoutube!: (s: typeof selectedState) => void;
  const controller = Object.assign(Object.create(MediaController.prototype), {
    state: { platform: 'darwin', running: true, paused: false, playback: {} },
    selectedApp: chromeApp,
    cinemaOpen: true,
    viewMode: 'cinema',
    videoPreset: 'player',
    captureRunId: 0,
    youtubeRun: null,
    youtubeGateAudio: false,
    youtubeStatusReceivedForRun: null,
    youtubeRetry: false,
    nativeVideoActive: false,
    hasRenderedFirstFrame: false,
    pendingBrowserTarget: null,
    lastAutoSelectTabAttempt: null,
    browserTabsState: initialUnselected,
    preferredBrowserTabByBundle: new Map([['com.google.Chrome', 99]]),
    rememberedTabUrlByBundle: new Map(),
    stageMode: 'status',
    stageMessage: 'Translation paused.',
    bufferPct: 0,
    lastEmittedBufferPct: -1,
    audioEngine: { setVideoBufferingGate: vi.fn() },
    api: {
      startYoutubeVideo: vi.fn(
        () =>
          new Promise<typeof selectedState>((resolve) => {
            resolveStartYoutube = resolve;
          })
      ),
      stopYoutubeVideo: vi.fn().mockResolvedValue(undefined),
      stopNativeVideo: vi.fn().mockResolvedValue(undefined),
      rememberCapture: vi.fn().mockResolvedValue(undefined),
    },
    clearVideoFrames: vi.fn(),
    emitChange: vi.fn(),
  });

  const origShow = MediaController.prototype['showVideoStatus'];
  controller.showVideoStatus = function (msg: string) {
    statusHistory.push(msg);
    origShow.call(this, msg);
  };

  const startPromise = controller.startYoutubeCapture(chromeApp, true);
  await vi.waitFor(() => expect(controller.api.startYoutubeVideo).toHaveBeenCalledTimes(1));

  expect(statusHistory).toEqual(['Connecting to selected Chrome tab…']);

  // Extension replies `connected` BEFORE startYoutubeVideo promise resolves
  controller.handleYoutubeStatus({ runId: controller.captureRunId, status: 'connected' });
  expect(statusHistory).toEqual([
    'Connecting to selected Chrome tab…',
    'Waiting for video frames from Chrome…',
  ]);

  // Now startYoutubeVideo resolves — must NOT overwrite back to "Connecting to selected Chrome tab…"
  resolveStartYoutube(selectedState);
  await startPromise;
  expect(statusHistory).toEqual([
    'Connecting to selected Chrome tab…',
    'Waiting for video frames from Chrome…',
  ]);

  // Once frames are actively flowing for the current tab, a duplicate `connected` ack must not wipe frames
  controller.nativeVideoActive = true;
  controller.pendingBrowserTarget = null;
  controller.clearVideoFrames.mockClear();
  controller.handleYoutubeStatus({ runId: controller.captureRunId, status: 'connected' });
  expect(controller.clearVideoFrames).not.toHaveBeenCalled();

  // Case 2: Pause -> Resume while tab 99 is ALREADY selected (keepBrowserTab=true) goes straight to Waiting without flashing Connecting
  statusHistory.length = 0;
  controller.nativeVideoActive = false;
  controller.browserTabsState = selectedState;
  const resumePromise = controller.startYoutubeCapture(chromeApp, true);
  await vi.waitFor(() => expect(controller.api.startYoutubeVideo).toHaveBeenCalledTimes(2));
  resolveStartYoutube(selectedState);
  await resumePromise;
  expect(statusHistory).toEqual(['Waiting for video frames from Chrome…']);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps Mix audio uninterrupted when Voice Output toggles off, resets Audio-Only delay on resume, and separates live slider drag from commit', () => {
  vi.stubGlobal('document', { body: { classList: { toggle: vi.fn() } } });
  try {
    const clearCinemaOriginalVoice = vi.fn();
    const setBackgroundDelayMs = vi.fn();
    const setRawMixGain = vi.fn();
    const setOriginalVolume = vi.fn().mockResolvedValue({});

    const controller = Object.assign(Object.create(MediaController.prototype), {
      state: {
        running: true,
        paused: true,
        viewMode: 'audio',
        platform: 'darwin',
        playback: {
          playTranslatedVoice: true,
          originalMuted: false,
          removeVoiceOnly: false,
          mixOriginal: true,
          originalVolume: 0.8,
          continuousStream: true,
        },
      },
      viewMode: 'audio',
      cinemaOpen: false,
      lastRunningState: true,
      lastPausedState: true,
      preferredBgmVolumePct: 100,
      preferredMixVolumePct: 80,
      apps: [],
      selectedApp: { pid: 1, name: 'Zoom' },
      translatedCue: { pendingTimers: new Set() },
      lipSyncMath: { resetForNewRun: vi.fn() },
      syncSeverityTracker: { reset: vi.fn() },
      audioEngine: {
        setBackgroundGain: vi.fn(),
        setRawMixGain,
        setBackgroundDelayMs,
        clearCinemaOriginalVoice,
        flushBgmOnly: vi.fn(),
        warmUp: vi.fn(),
      },
      api: { setOriginalVolume },
      updateSyncStatusTooltip: vi.fn(),
      emitChange: vi.fn(),
    });

    // Resume from pause in Audio-Only + Mix with Voice Output toggled OFF:
    // 1) Must NOT flush Ring B via clearCinemaOriginalVoice()
    // 2) Must reset background delay to 25ms
    controller.applyStateSnapshot({
      ...controller.state,
      paused: false,
      playback: {
        ...controller.state.playback,
        playTranslatedVoice: false,
      },
    });
    expect(clearCinemaOriginalVoice).not.toHaveBeenCalled();
    expect(setBackgroundDelayMs).toHaveBeenCalledWith(25);
    expect(setRawMixGain).toHaveBeenCalledWith(0.8);

    // Live slider drag (commit=false) updates local WebAudio gain immediately without IPC spam;
    // release (commit=true) persists once via setOriginalVolume.
    controller.setMixVolumePct(45, false);
    expect(setRawMixGain).toHaveBeenLastCalledWith(0.45);
    expect(setOriginalVolume).not.toHaveBeenCalled();

    controller.setMixVolumePct(45, true);
    expect(setOriginalVolume).toHaveBeenCalledTimes(1);
    expect(setOriginalVolume).toHaveBeenCalledWith(0.45);
  } finally {
    vi.unstubAllGlobals();
  }
});
