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

export const INWORLD_PRICING = {
  FLASH_USD_PER_MILLION_CHARS: 15.0,
  STANDARD_USD_PER_MILLION_CHARS: 25.0,
  FLASH_APPROX_USD_PER_HOUR: 0.81,
  STANDARD_APPROX_USD_PER_HOUR: 1.35,
} as const;

export interface UsageBucket {
  inputAudioSec: number;
  outputAudioSec: number;
  inworldOutputAudioSec?: number;
  inworldFlashChars?: number;
  inworldStandardChars?: number;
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
    inworldOutputAudioSec: 0,
    inworldFlashChars: 0,
    inworldStandardChars: 0,
  };
}

function sanitizeBucket(raw: Partial<UsageBucket> | undefined): UsageBucket {
  const safe = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
  return {
    inputAudioSec: safe(raw?.inputAudioSec),
    outputAudioSec: safe(raw?.outputAudioSec),
    inworldOutputAudioSec: safe(raw?.inworldOutputAudioSec),
    inworldFlashChars: safe(raw?.inworldFlashChars),
    inworldStandardChars: safe(raw?.inworldStandardChars),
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
  const sonioxOutputSec = Math.max(0, bucket.outputAudioSec - (bucket.inworldOutputAudioSec ?? 0));
  const sonioxTtsUsd = (sonioxOutputSec / 3600) * SONIOX_PRICING.TTS_USD_PER_HOUR;
  const inworldTtsUsd =
    ((bucket.inworldFlashChars ?? 0) / 1_000_000) * INWORLD_PRICING.FLASH_USD_PER_MILLION_CHARS +
    ((bucket.inworldStandardChars ?? 0) / 1_000_000) * INWORLD_PRICING.STANDARD_USD_PER_MILLION_CHARS;
  return {
    inputAudioSec: bucket.inputAudioSec,
    outputAudioSec: bucket.outputAudioSec,
    estimatedCostUsd: sttUsd + sonioxTtsUsd + inworldTtsUsd,
  };
}

/**
 * Tracks live & persisted Soniox STT input audio duration, Soniox TTS output duration,
 * and estimated USD cost across Session, Today, and All-Time buckets.
 */
export class UsageTracker {
  private readonly persistPath: string | null;
  private activeTtsProvider: 'soniox' | 'inworld' = 'soniox';
  private activeInworldModel: 'inworld-tts-2-flash' | 'inworld-tts-2' = 'inworld-tts-2-flash';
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

  setTtsEngine(provider: 'soniox' | 'inworld', inworldModel?: string): void {
    this.activeTtsProvider = provider;
    this.activeInworldModel =
      inworldModel === 'inworld-tts-2' ? 'inworld-tts-2' : 'inworld-tts-2-flash';
  }

  /** Record output 24kHz 16-bit mono PCM bytes streamed from active TTS. */
  recordOutputAudioBytes(bytes: number, now = new Date()): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.ensureTodayCurrent(now);
    const sec = bytes / 48_000;
    this.session.outputAudioSec += sec;
    this.today.outputAudioSec += sec;
    this.allTime.outputAudioSec += sec;
    if (this.activeTtsProvider === 'inworld') {
      this.session.inworldOutputAudioSec = (this.session.inworldOutputAudioSec ?? 0) + sec;
      this.today.inworldOutputAudioSec = (this.today.inworldOutputAudioSec ?? 0) + sec;
      this.allTime.inworldOutputAudioSec = (this.allTime.inworldOutputAudioSec ?? 0) + sec;
    }
    this.scheduleSave();
  }

  /** Record synthesized characters reported by Inworld Realtime TTS-2. */
  recordInworldChars(chars: number, model?: string, now = new Date()): void {
    if (!Number.isFinite(chars) || chars <= 0) return;
    this.ensureTodayCurrent(now);
    if (model === 'inworld-tts-2') {
      this.session.inworldStandardChars = (this.session.inworldStandardChars ?? 0) + chars;
      this.today.inworldStandardChars = (this.today.inworldStandardChars ?? 0) + chars;
      this.allTime.inworldStandardChars = (this.allTime.inworldStandardChars ?? 0) + chars;
    } else {
      this.session.inworldFlashChars = (this.session.inworldFlashChars ?? 0) + chars;
      this.today.inworldFlashChars = (this.today.inworldFlashChars ?? 0) + chars;
      this.allTime.inworldFlashChars = (this.allTime.inworldFlashChars ?? 0) + chars;
    }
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
    const ttsPerHourUsd =
      this.activeTtsProvider === 'inworld'
        ? this.activeInworldModel === 'inworld-tts-2'
          ? INWORLD_PRICING.STANDARD_APPROX_USD_PER_HOUR
          : INWORLD_PRICING.FLASH_APPROX_USD_PER_HOUR
        : SONIOX_PRICING.TTS_USD_PER_HOUR;
    return {
      session: computeBucketView(this.session),
      today: computeBucketView(this.today),
      allTime: computeBucketView(this.allTime),
      todayKey: this.todayKey,
      rates: {
        sttPerHourUsd: SONIOX_PRICING.STT_TRANSLATION_USD_PER_HOUR,
        ttsPerHourUsd,
        approxUsdPerMin: (SONIOX_PRICING.STT_TRANSLATION_USD_PER_HOUR + ttsPerHourUsd) / 60,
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
