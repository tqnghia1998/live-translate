import { afterEach, expect, it, vi } from 'vitest';
import type { TranslatorStateSnapshot } from '../src/preload';
import { MediaController } from '../src/ui/mediaController';

afterEach(() => vi.unstubAllGlobals());

function applySnapshot(
  snapshot: Partial<TranslatorStateSnapshot>,
  { cinemaOpen = false, wasRunning = false, wasPaused = false } = {},
) {
  const calls: string[] = [];
  vi.stubGlobal('document', { body: { classList: { toggle: vi.fn() } } });
  const controller = Object.assign(Object.create(MediaController.prototype), {
    lastRunningState: wasRunning,
    lastPausedState: wasPaused,
    cinemaOpen,
    selectedApp: cinemaOpen ? { pid: 1 } : null,
    lipSyncMath: {
      resetForNewRun: () => calls.push('reset'),
    },
    audioEngine: {
      setBackgroundGain: vi.fn(),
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

it('crops Zoom Cinema canvas to detected nativeContentRect and falls back to full frame when cleared', () => {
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
  expect(drawImage).toHaveBeenLastCalledWith(frame, 0, 250, 1600, 600, 0, 0, 1600, 600);

  // Without contentRect (e.g. non-Zoom app or cleared), draws full uncropped frame
  controller.nativeContentRect = null;
  controller.drawFrameToCanvas(frame);
  expect(canvas).toEqual({ width: 2000, height: 1000 });
  expect(drawImage).toHaveBeenLastCalledWith(frame, 0, 0, 2000, 1000, 0, 0, 2000, 1000);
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
