import fs from 'node:fs';
import path from 'node:path';

/**
 * Soniox Real-Time STT Translation + TTS pricing benchmark:
 * - STT Real-Time Translation (`stt-rt-v6`): ~$0.18 / audio hour ($0.003 / min)
 * - TTS Real-Time (`tts-rt-v2`): ~$0.70 / output audio hour (~$0.0117 / min)
 */
export const SONIOX_PRICING = {
  STT_TRANSLATION_USD_PER_HOUR: 0.18,
  TTS_USD_PER_HOUR: 0.7,
} as const;

export interface UsageBucket {
  inputAudioSec: number;
  outputAudioSec: number;
}

export interface UsageBucketView {
  inputAudioSec: number;
  outputAudioSec: number;
  estimatedCostUsd: number;
}

export interface UsageSnapshot {
  session: UsageBucketView;
  today: UsageBucketView;
  allTime: UsageBucketView;
  todayKey: string;
  rates: {
    sttPerHourUsd: number;
    ttsPerHourUsd: number;
    approxUsdPerMin: number;
  };
}

interface PersistedUsageFile {
  todayKey: string;
  today: UsageBucket;
  allTime: UsageBucket;
}

function createEmptyBucket(): UsageBucket {
  return {
    inputAudioSec: 0,
    outputAudioSec: 0,
  };
}

function sanitizeBucket(raw: Partial<UsageBucket> | undefined): UsageBucket {
  const safe = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
  return {
    inputAudioSec: safe(raw?.inputAudioSec),
    outputAudioSec: safe(raw?.outputAudioSec),
  };
}

export function getLocalDateKey(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function computeBucketView(bucket: UsageBucket): UsageBucketView {
  const sttUsd = (bucket.inputAudioSec / 3600) * SONIOX_PRICING.STT_TRANSLATION_USD_PER_HOUR;
  const ttsUsd = (bucket.outputAudioSec / 3600) * SONIOX_PRICING.TTS_USD_PER_HOUR;
  return {
    inputAudioSec: bucket.inputAudioSec,
    outputAudioSec: bucket.outputAudioSec,
    estimatedCostUsd: sttUsd + ttsUsd,
  };
}

/**
 * Tracks live & persisted Soniox STT input audio duration, Soniox TTS output duration,
 * and estimated USD cost across Session, Today, and All-Time buckets.
 */
export class UsageTracker {
  private readonly persistPath: string | null;
  private session: UsageBucket = createEmptyBucket();
  private today: UsageBucket = createEmptyBucket();
  private allTime: UsageBucket = createEmptyBucket();
  private todayKey: string;
  private dirty = false;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(persistPath: string | null = null, now = new Date()) {
    this.persistPath = persistPath;
    this.todayKey = getLocalDateKey(now);
    if (this.persistPath) {
      this.loadFromDisk(now);
    }
  }

  private ensureTodayCurrent(now = new Date()): void {
    const key = getLocalDateKey(now);
    if (key !== this.todayKey) {
      this.todayKey = key;
      this.today = createEmptyBucket();
      this.dirty = true;
    }
  }

  /** Record input 16kHz 16-bit mono PCM bytes streamed to Soniox STT. */
  recordInputAudioBytes(bytes: number, now = new Date()): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.ensureTodayCurrent(now);
    const sec = bytes / 32_000;
    this.session.inputAudioSec += sec;
    this.today.inputAudioSec += sec;
    this.allTime.inputAudioSec += sec;
    this.scheduleSave();
  }

  /** Record output 24kHz 16-bit mono PCM bytes streamed from Soniox TTS (`tts-rt-v2`). */
  recordOutputAudioBytes(bytes: number, now = new Date()): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.ensureTodayCurrent(now);
    const sec = bytes / 48_000;
    this.session.outputAudioSec += sec;
    this.today.outputAudioSec += sec;
    this.allTime.outputAudioSec += sec;
    this.scheduleSave();
  }

  resetSession(now = new Date()): void {
    this.ensureTodayCurrent(now);
    this.session = createEmptyBucket();
  }

  resetAll(now = new Date()): void {
    this.todayKey = getLocalDateKey(now);
    this.session = createEmptyBucket();
    this.today = createEmptyBucket();
    this.allTime = createEmptyBucket();
    this.dirty = true;
    this.flushToDisk();
  }

  getSnapshot(now = new Date()): UsageSnapshot {
    this.ensureTodayCurrent(now);
    return {
      session: computeBucketView(this.session),
      today: computeBucketView(this.today),
      allTime: computeBucketView(this.allTime),
      todayKey: this.todayKey,
      rates: {
        sttPerHourUsd: SONIOX_PRICING.STT_TRANSLATION_USD_PER_HOUR,
        ttsPerHourUsd: SONIOX_PRICING.TTS_USD_PER_HOUR,
        approxUsdPerMin:
          (SONIOX_PRICING.STT_TRANSLATION_USD_PER_HOUR + SONIOX_PRICING.TTS_USD_PER_HOUR) / 60,
      },
    };
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (!this.persistPath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushToDisk();
    }, 5000);
  }

  flushToDisk(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.persistPath || !this.dirty) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const payload: PersistedUsageFile = {
        todayKey: this.todayKey,
        today: this.today,
        allTime: this.allTime,
      };
      fs.writeFileSync(this.persistPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      this.dirty = false;
    } catch {
      // Non-fatal persistence error
    }
  }

  private loadFromDisk(now: Date): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8')) as Partial<PersistedUsageFile>;
      const currentKey = getLocalDateKey(now);
      this.allTime = sanitizeBucket(raw.allTime);
      if (raw.todayKey === currentKey) {
        this.todayKey = currentKey;
        this.today = sanitizeBucket(raw.today);
      } else {
        this.todayKey = currentKey;
        this.today = createEmptyBucket();
      }
    } catch {
      // Ignore corrupt file
    }
  }
}
