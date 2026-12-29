import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SONIOX_PRICING, UsageTracker } from '../src/soniox/usageTracker';

describe('Soniox UsageTracker (STT + TTS combined billing)', () => {
  it('estimates cost accurately from 16kHz STT input audio and 24kHz TTS output audio', () => {
    const tracker = new UsageTracker(null, new Date('2026-12-18T12:00:00Z'));

    // 1 hour of 16kHz 16-bit mono PCM = 3600 * 32,000 bytes -> $0.18
    tracker.recordInputAudioBytes(3600 * 32_000, new Date('2026-12-18T12:00:00Z'));
    // 1 hour of 24kHz 16-bit mono TTS PCM = 3600 * 48,000 bytes -> $0.70
    tracker.recordOutputAudioBytes(3600 * 48_000, new Date('2026-12-18T12:00:00Z'));

    const snap = tracker.getSnapshot(new Date('2026-12-18T12:00:00Z'));
    expect(snap.session.inputAudioSec).toBeCloseTo(3600, 4);
    expect(snap.session.outputAudioSec).toBeCloseTo(3600, 4);
    expect(snap.session.estimatedCostUsd).toBeCloseTo(
      SONIOX_PRICING.STT_TRANSLATION_USD_PER_HOUR + SONIOX_PRICING.TTS_USD_PER_HOUR,
      5
    );
  });

  it('persists Today and All-Time totals across restarts and rolls over Today at midnight', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soniox-usage-test-'));
    const persistFile = path.join(tmpDir, 'usage.json');
    const day1 = new Date('2026-12-18T12:00:00');

    const tracker1 = new UsageTracker(persistFile, day1);
    tracker1.recordInputAudioBytes(600 * 32_000, day1); // 10 min STT ($0.03)
    tracker1.recordOutputAudioBytes(600 * 48_000, day1); // 10 min TTS ($0.1167)
    tracker1.flushToDisk();
    const expectedTenMinCost =
      (SONIOX_PRICING.STT_TRANSLATION_USD_PER_HOUR + SONIOX_PRICING.TTS_USD_PER_HOUR) / 6;

    const snap1 = tracker1.getSnapshot(day1);
    expect(snap1.session.estimatedCostUsd).toBeCloseTo(expectedTenMinCost, 5);

    // Reload same day: session resets, today & allTime preserved
    const tracker2 = new UsageTracker(persistFile, day1);
    const snap2 = tracker2.getSnapshot(day1);
    expect(snap2.session.estimatedCostUsd).toBe(0);
    expect(snap2.today.estimatedCostUsd).toBeCloseTo(expectedTenMinCost, 5);
    expect(snap2.allTime.estimatedCostUsd).toBeCloseTo(expectedTenMinCost, 5);

    // Next day: today rolls over to 0, allTime stays preserved
    const day2 = new Date('2026-12-19T08:00:00');
    const snap3 = tracker2.getSnapshot(day2);
    expect(snap3.today.estimatedCostUsd).toBe(0);
    expect(snap3.allTime.estimatedCostUsd).toBeCloseTo(expectedTenMinCost, 5);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
