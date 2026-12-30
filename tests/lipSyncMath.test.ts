import { describe, expect, it } from 'vitest';
import {
  AUDIO_SYNC_OFFSET_MAX_MS,
  AUDIO_SYNC_OFFSET_MIN_MS,
  formatAudioSyncOffset,
  LiveLipSyncMath,
  SyncSeverityDwellTracker,
} from '../src/ui/lipSyncMath';

describe('LiveLipSyncMath (Shared Production & E2E Lip-Sync Controller)', () => {
  it('preserves learned Soniox prior across resetForNewRun', () => {
    const math = new LiveLipSyncMath();
    // Default Soniox prior = 2450ms
    expect(math.getBreakdown().translationMs).toBe(2450);

    // Feed 5 Soniox samples around 2200ms
    for (let i = 0; i < 5; i++) {
      math.recordTranslationLatency(2200);
      math.recordAudioPlayoutQueue(100, 15, 80, 2200);
    }
    expect(math.getBreakdown().translationMs).toBe(2200);

    // Same-provider resetForNewRun preserves learned ~2200ms prior
    math.resetForNewRun(true);
    expect(math.getBreakdown().translationMs).toBe(2200);
    expect(math.getBreakdown().samples).toBe(0);
  });

  it('rejects single noisy startup outliers via prior-anchored warmup median and converges cleanly in 2-3 phrases', () => {
    const math = new LiveLipSyncMath();
    const initialTarget = math.getBreakdown().targetQueueDelayMs;

    // Single noisy first phrase (3900ms outlier vs 2650ms prior) must NOT jump Aud by +1250ms
    math.recordTranslationLatency(3900);
    math.recordAudioPlayoutQueue(120, 15, 80, 3900);
    const afterOutlier = math.getBreakdown().totalAudioMs;
    expect(afterOutlier - (initialTarget + 30)).toBeLessThan(350);

    // Real steady phrases around 2550ms converge quickly
    for (let i = 0; i < 4; i++) {
      math.recordTranslationLatency(2550);
      math.recordAudioPlayoutQueue(90, 15, 80, 2550);
    }
    const steady = math.getBreakdown();
    expect(steady.translationMs).toBe(2550);
    expect(steady.totalAudioMs).toBeGreaterThanOrEqual(2620);
    expect(steady.totalAudioMs).toBeLessThanOrEqual(2760);
  });

  it('does not double-count decodeMs when decodeLeadAbsorbed=true and reconciles output hardware latency cleanly', () => {
    const math = new LiveLipSyncMath();
    math.recordDecodeMs(30);
    math.recordDecodeMs(30);
    math.recordDecodeMs(30);

    const absorbed = math.getBreakdown(undefined, true);
    const notAbsorbed = math.getBreakdown(undefined, false);
    // With DECODE_LEAD_MS pre-decode, totalVideoOverheadMs omits decodeMs!
    expect(notAbsorbed.totalVideoOverheadMs).toBeGreaterThan(absorbed.totalVideoOverheadMs);
    expect(absorbed.totalVideoOverheadMs).toBe(30); // display overhead only (bias=0)

    // Output route updates native floor without erasing higher WebAudio measured latency
    math.recordAudioPlayoutQueue(80, 45, 80, 2500);
    math.recordOutputRoute({
      outputHwLatencyMs: 12,
      outputTransport: 'builtin',
      outputDeviceName: 'MacBook Pro Speakers',
    });
    expect(math.getBreakdown().hwOutMs).toBeGreaterThanOrEqual(40);
    expect(math.getBreakdown().outputDeviceLabel).toBe('MacBook Pro Speakers');
  });

  it('surfaces severe worklet backlog (>700ms) in liveAudioDelayMs without corrupting targetQueueDelayMs', () => {
    const math = new LiveLipSyncMath();
    for (let i = 0; i < 4; i++) {
      math.recordTranslationLatency(2400);
      math.recordAudioPlayoutQueue(100, 15, 80, 2400);
    }
    const normal = math.getBreakdown();
    // Simulate severe 1500ms backlog piling up in worklet
    math.recordAudioPlayoutQueue(1500, 15);
    const backedUp = math.getBreakdown();
    expect(backedUp.liveAudioDelayMs).toBeGreaterThan(normal.liveAudioDelayMs + 300);
    expect(backedUp.targetQueueDelayMs).toBe(normal.targetQueueDelayMs);
  });

  it('waits for paired worklet sample before initial lock when AudioWorklet is active', () => {
    const math = new LiveLipSyncMath();
    // Activate worklet mode with an empty queue telemetry tick
    math.recordAudioPlayoutQueue(0, 15);
    // Unpaired latency telemetry arrives before worklet enqueue
    math.recordTranslationLatency(1800);
    const beforePaired = math.stepAutoDelay(2600, 16, true, true);
    // Should slew smoothly rather than hard-snapping prematurely on unpaired latency
    expect(Math.abs(beforePaired - 2600)).toBeLessThan(50);

    // Now paired worklet enqueue arrives -> initial lock snaps cleanly while buffering
    math.recordAudioPlayoutQueue(120, 15, 80, 1800);
    const afterPaired = math.stepAutoDelay(2600, 16, true, true);
    expect(afterPaired).toBe(math.getBreakdown(2600, true).targetQueueDelayMs);
  });

  it('supports headless E2E mode (snapping on unpaired latency) and compensates measured visualBiasMsEma', () => {
    const math = new LiveLipSyncMath({ headless: true });
    math.recordTranslationLatency(2100);
    const snapped = math.stepAutoDelay(2600, 16, true, true);
    expect(snapped).toBe(math.getBreakdown(2600, true).targetQueueDelayMs);

    // Sustained +50ms visual display bias lowers targetQueueDelayMs to keep total visual delay locked
    const beforeBias = math.getBreakdown(2000, true).targetQueueDelayMs;
    for (let i = 0; i < 15; i++) {
      math.recordVisualDelayMs(2000 + 30 + 50, 2000, true);
    }
    const afterBias = math.getBreakdown(2000, true);
    expect(afterBias.visualBiasMs).toBeGreaterThan(30);
    expect(afterBias.targetQueueDelayMs).toBeLessThan(beforeBias - 25);
  });

  it('compensates built-in source A/V skew via audioSyncOffsetMs and slews quickly on manual adjustment', () => {
    const math = new LiveLipSyncMath();
    for (let i = 0; i < 4; i++) {
      math.recordTranslationLatency(2400);
      math.recordAudioPlayoutQueue(90, 15, 80, 2400);
    }
    const base = math.getBreakdown();
    expect(base.audioSyncOffsetMs).toBe(0);
    expect(formatAudioSyncOffset(0)).toBe('0.0s');

    // Source audio is 1.0s late (e.g. Zoom screen share) -> user shifts audio earlier (-1000ms)
    // which adds +1000ms to video delay and zeroes avDeltaMs once video catches up.
    expect(math.setAudioSyncOffsetMs(-1000)).toBe(-1000);
    expect(formatAudioSyncOffset(-1000)).toBe('-1.0s');
    const shiftedEarly = math.getBreakdown(base.targetQueueDelayMs + 1000);
    expect(shiftedEarly.targetQueueDelayMs).toBe(base.targetQueueDelayMs + 1000);
    expect(Math.abs(shiftedEarly.avDeltaMs)).toBeLessThanOrEqual(5);

    // Manual adjustment triggers fast slew (>500ms/s) so user feels sync changes immediately
    const stepped = math.stepAutoDelay(base.targetQueueDelayMs, 500, false, true);
    expect(stepped - base.targetQueueDelayMs).toBeGreaterThanOrEqual(400);

    // Source audio is 0.5s early -> user shifts audio later (+500ms), reducing video delay by 500ms
    expect(math.setAudioSyncOffsetMs(500)).toBe(500);
    expect(formatAudioSyncOffset(500)).toBe('+0.5s');
    const shiftedLate = math.getBreakdown(base.targetQueueDelayMs - 500);
    expect(shiftedLate.targetQueueDelayMs).toBe(base.targetQueueDelayMs - 500);

    // Clamps to [-2000, +2000]ms and preserves across resetForNewRun (same-app pause/resume)
    expect(math.setAudioSyncOffsetMs(-9999)).toBe(AUDIO_SYNC_OFFSET_MIN_MS);
    expect(math.setAudioSyncOffsetMs(9999)).toBe(AUDIO_SYNC_OFFSET_MAX_MS);
    math.setAudioSyncOffsetMs(-800);
    math.resetForNewRun(true);
    expect(math.getAudioSyncOffsetMs()).toBe(-800);
  });

  it('carries 500ms samples into the next run', () => {
    const math = new LiveLipSyncMath();
    for (let i = 0; i < 4; i++) math.recordTranslationLatency(500);
    math.resetForNewRun();
    expect(math.getBreakdown()).toMatchObject({ translationMs: 500, samples: 0 });
  });

  it('discards old TTS samples only when the provider changes', () => {
    const math = new LiveLipSyncMath();
    for (let i = 0; i < 4; i++) {
      math.recordTranslationLatency(3100);
      math.recordAudioPlayoutQueue(90, 20, 80, 3100);
    }
    math.setExpectedTtsProvider('soniox');
    expect(math.getBreakdown()).toMatchObject({ translationMs: 3100, samples: 4 });

    math.setExpectedTtsProvider('inworld');
    expect(math.getBreakdown()).toMatchObject({
      translationMs: 2050, totalAudioMs: 2175, liveQueueMs: 90, samples: 0,
    });
    math.resetForNewRun();
    expect(math.getBreakdown().translationMs).toBe(2050);
  });

  it('accepts fast Inworld TTS latency samples (>=400ms) and adapts startup prior when provider changes', () => {
    const math = new LiveLipSyncMath();
    expect(math.getBreakdown().translationMs).toBe(2450);

    math.setExpectedTtsProvider('inworld');
    expect(math.getBreakdown().translationMs).toBe(2050);

    // Feed fast Inworld Flash samples (~480ms); previously dropped by >=600ms floor
    for (let i = 0; i < 6; i++) {
      math.recordTranslationLatency(480);
      math.recordAudioPlayoutQueue(60, 15, 60, 480);
    }
    expect(math.getBreakdown().translationMs).toBe(480);
    expect(math.getBreakdown().samples).toBe(6);

    // Switching back to Soniox resets the prior to 2450ms when no samples are active
    math.resetForNewRun(false);
    math.setExpectedTtsProvider('soniox');
    expect(math.getBreakdown().translationMs).toBe(2450);
  });

  it('preserves fractional slew steps on 120Hz ProMotion displays instead of clamping to 1ms/tick', () => {
    const math = new LiveLipSyncMath({ headless: true });
    for (let i = 0; i < 6; i++) {
      math.recordTranslationLatency(2400);
    }
    const target = math.getBreakdown().targetQueueDelayMs;
    // Lock initial delay
    expect(math.stepAutoDelay(target, 16, true, true)).toBe(target);

    // 50ms drift (> 35ms deadband) stepped at 120Hz (dt=8.33ms):
    // slew = max(45, 50*0.65) = 45 ms/s -> step should be ~0.375ms, NOT 1.0ms (which would be 120ms/s!)
    const start = target - 50;
    const next = math.stepAutoDelay(start, 8.333, false, true);
    expect(next - start).toBeGreaterThan(0.3);
    expect(next - start).toBeLessThan(0.5);
  });
});

describe('SyncSeverityDwellTracker', () => {
  it('stays synced for moderate drift (<450ms) and brief spikes shorter than 6s', () => {
    const tracker = new SyncSeverityDwellTracker();
    expect(tracker.update(40, 0)).toBe('synced');
    // Moderate drift below 450ms never triggers Off sync even when sustained
    expect(tracker.update(320, 1000)).toBe('synced');
    expect(tracker.update(420, 20000)).toBe('synced');
    // Brief >=450ms spike shorter than 6s stays synced and resets dwell when it dips below 450ms
    expect(tracker.update(550, 21000)).toBe('synced');
    expect(tracker.update(550, 26999)).toBe('synced');
    expect(tracker.update(380, 27000)).toBe('synced');
    expect(tracker.update(550, 28000)).toBe('synced');
    expect(tracker.update(550, 33999)).toBe('synced');
    // Full 6s continuous >=450ms escalates to lag ("Off sync")
    expect(tracker.update(550, 34000)).toBe('lag');
  });

  it('uses hysteresis to clear Off sync once drift recovers to <=320ms and resets cleanly', () => {
    const tracker = new SyncSeverityDwellTracker();
    expect(tracker.update(500, 1000)).toBe('synced');
    expect(tracker.update(500, 7000)).toBe('lag');
    // Still between 320ms and 450ms -> stays lag to avoid flicker
    expect(tracker.update(400, 7500)).toBe('lag');
    // Drops to <=320ms -> clears immediately back to synced
    expect(tracker.update(320, 7600)).toBe('synced');
    // Reset also clears lag immediately
    expect(tracker.update(600, 8000)).toBe('synced');
    expect(tracker.update(600, 14000)).toBe('lag');
    tracker.reset();
    expect(tracker.update(400, 14100)).toBe('synced');
  });
});
