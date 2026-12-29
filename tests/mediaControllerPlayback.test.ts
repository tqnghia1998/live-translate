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
