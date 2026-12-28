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
      setProviderPrior: (provider: string) => calls.push(`prior:${provider}`),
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
  ['Cinema startup', { cinemaOpen: true }, ['prior:soniox', 'reset', 'prime', 'warm', 'video']],
  ['Cinema resume', { cinemaOpen: true, wasRunning: true, wasPaused: true }, ['reset', 'prior:soniox', 'prime', 'warm', 'video']],
  ['audio-only startup', {}, ['background', 'warm', 'prior:soniox', 'tooltip']],
  ['live update', { wasRunning: true }, ['prior:soniox']],
] as const)('prefers the active server provider during %s without reordering playback setup', (_name, state, expected) => {
  expect(applySnapshot({
    translationMode: 'gemini-sts',
    ttsProvider: 'cartesia',
    activeTtsProvider: 'soniox',
  }, state)).toEqual(expected);
});

it.each([
  [{ translationMode: 'gemini-sts', ttsProvider: 'cartesia' }, 'gemini-sts'],
  [{ translationMode: 'modular', ttsProvider: 'cartesia' }, 'cartesia'],
  [{}, 'soniox'],
] as const)('uses local fallback %j when no provider is active', (snapshot, provider) => {
  expect(applySnapshot(snapshot, { wasRunning: true })).toEqual([`prior:${provider}`]);
});
