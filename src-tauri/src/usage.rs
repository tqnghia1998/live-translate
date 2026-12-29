use crate::config::{
    normalize_inworld_model, write_private_file, TtsProvider, INWORLD_DEFAULT_TTS_MODEL,
    INWORLD_TTS_MODEL_STANDARD,
};
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

pub const STT_TRANSLATION_USD_PER_HOUR: f64 = 0.18;
pub const TTS_USD_PER_HOUR: f64 = 0.70;
pub const INWORLD_FLASH_USD_PER_MILLION_CHARS: f64 = 15.0;
pub const INWORLD_STANDARD_USD_PER_MILLION_CHARS: f64 = 25.0;
/// Approx live EN speaking throughput (~54k chars/hr) for estimated hourly display.
pub const INWORLD_FLASH_APPROX_USD_PER_HOUR: f64 = 0.81;
pub const INWORLD_STANDARD_APPROX_USD_PER_HOUR: f64 = 1.35;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    #[serde(default)]
    pub input_audio_sec: f64,
    #[serde(default)]
    pub output_audio_sec: f64,
    #[serde(default)]
    pub inworld_output_audio_sec: f64,
    #[serde(default)]
    pub inworld_flash_chars: u64,
    #[serde(default)]
    pub inworld_standard_chars: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucketView {
    pub input_audio_sec: f64,
    pub output_audio_sec: f64,
    pub estimated_cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRates {
    pub stt_per_hour_usd: f64,
    pub tts_per_hour_usd: f64,
    pub approx_usd_per_min: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshot {
    pub session: UsageBucketView,
    pub today: UsageBucketView,
    pub all_time: UsageBucketView,
    pub today_key: String,
    pub rates: UsageRates,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUsageFile {
    today_key: String,
    today: UsageBucket,
    all_time: UsageBucket,
}

fn local_date_key() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

fn compute_view(bucket: &UsageBucket) -> UsageBucketView {
    let stt_usd = (bucket.input_audio_sec / 3600.0) * STT_TRANSLATION_USD_PER_HOUR;
    let soniox_output_sec = (bucket.output_audio_sec - bucket.inworld_output_audio_sec).max(0.0);
    let soniox_tts_usd = (soniox_output_sec / 3600.0) * TTS_USD_PER_HOUR;
    let inworld_tts_usd = (bucket.inworld_flash_chars as f64 / 1_000_000.0)
        * INWORLD_FLASH_USD_PER_MILLION_CHARS
        + (bucket.inworld_standard_chars as f64 / 1_000_000.0)
            * INWORLD_STANDARD_USD_PER_MILLION_CHARS;
    UsageBucketView {
        input_audio_sec: bucket.input_audio_sec,
        output_audio_sec: bucket.output_audio_sec,
        estimated_cost_usd: stt_usd + soniox_tts_usd + inworld_tts_usd,
    }
}

pub struct UsageTracker {
    persist_path: Option<PathBuf>,
    active_tts_provider: TtsProvider,
    active_inworld_model: String,
    session: UsageBucket,
    today: UsageBucket,
    all_time: UsageBucket,
    today_key: String,
    dirty: bool,
}

impl UsageTracker {
    pub fn new(persist_path: Option<PathBuf>) -> Self {
        let today_key = local_date_key();
        let mut tracker = Self {
            persist_path,
            active_tts_provider: TtsProvider::Soniox,
            active_inworld_model: INWORLD_DEFAULT_TTS_MODEL.to_string(),
            session: UsageBucket::default(),
            today: UsageBucket::default(),
            all_time: UsageBucket::default(),
            today_key,
            dirty: false,
        };
        tracker.load_from_disk();
        tracker
    }

    pub fn set_tts_engine(&mut self, provider: TtsProvider, inworld_model: &str) {
        self.active_tts_provider = provider;
        self.active_inworld_model = normalize_inworld_model(inworld_model);
    }

    fn ensure_today_current(&mut self) {
        let key = local_date_key();
        if key != self.today_key {
            self.today_key = key;
            self.today = UsageBucket::default();
            self.dirty = true;
        }
    }

    pub fn record_input_audio_bytes(&mut self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        self.ensure_today_current();
        let sec = bytes as f64 / 32_000.0;
        self.session.input_audio_sec += sec;
        self.today.input_audio_sec += sec;
        self.all_time.input_audio_sec += sec;
        self.dirty = true;
    }

    pub fn record_output_audio_bytes(&mut self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        self.ensure_today_current();
        let sec = bytes as f64 / 48_000.0;
        self.session.output_audio_sec += sec;
        self.today.output_audio_sec += sec;
        self.all_time.output_audio_sec += sec;
        if self.active_tts_provider == TtsProvider::Inworld {
            self.session.inworld_output_audio_sec += sec;
            self.today.inworld_output_audio_sec += sec;
            self.all_time.inworld_output_audio_sec += sec;
        }
        self.dirty = true;
    }

    pub fn record_inworld_chars(&mut self, chars: u64, model: &str) {
        if chars == 0 {
            return;
        }
        self.ensure_today_current();
        if normalize_inworld_model(model) == INWORLD_TTS_MODEL_STANDARD {
            self.session.inworld_standard_chars += chars;
            self.today.inworld_standard_chars += chars;
            self.all_time.inworld_standard_chars += chars;
        } else {
            self.session.inworld_flash_chars += chars;
            self.today.inworld_flash_chars += chars;
            self.all_time.inworld_flash_chars += chars;
        }
        self.dirty = true;
    }

    pub fn reset_session(&mut self) {
        self.ensure_today_current();
        self.session = UsageBucket::default();
    }

    pub fn reset_all(&mut self) {
        self.today_key = local_date_key();
        self.session = UsageBucket::default();
        self.today = UsageBucket::default();
        self.all_time = UsageBucket::default();
        self.dirty = true;
        self.flush_to_disk();
    }

    pub fn snapshot(&mut self) -> UsageSnapshot {
        self.ensure_today_current();
        let tts_per_hour_usd = match self.active_tts_provider {
            TtsProvider::Soniox => TTS_USD_PER_HOUR,
            TtsProvider::Inworld => {
                if self.active_inworld_model == INWORLD_TTS_MODEL_STANDARD {
                    INWORLD_STANDARD_APPROX_USD_PER_HOUR
                } else {
                    INWORLD_FLASH_APPROX_USD_PER_HOUR
                }
            }
        };
        UsageSnapshot {
            session: compute_view(&self.session),
            today: compute_view(&self.today),
            all_time: compute_view(&self.all_time),
            today_key: self.today_key.clone(),
            rates: UsageRates {
                stt_per_hour_usd: STT_TRANSLATION_USD_PER_HOUR,
                tts_per_hour_usd,
                approx_usd_per_min: (STT_TRANSLATION_USD_PER_HOUR + tts_per_hour_usd) / 60.0,
            },
        }
    }

    pub fn flush_to_disk(&mut self) {
        if !self.dirty {
            return;
        }
        let Some(path) = self.persist_path.clone() else {
            return;
        };
        let payload = PersistedUsageFile {
            today_key: self.today_key.clone(),
            today: self.today.clone(),
            all_time: self.all_time.clone(),
        };
        if let Ok(json) = serde_json::to_string_pretty(&payload) {
            if write_private_file(&path, json.as_bytes()).is_ok() {
                self.dirty = false;
            }
        }
    }

    fn load_from_disk(&mut self) {
        let Some(path) = &self.persist_path else {
            return;
        };
        let Ok(raw) = fs::read_to_string(path) else {
            return;
        };
        let Ok(parsed) = serde_json::from_str::<PersistedUsageFile>(&raw) else {
            return;
        };
        let sanitize = |v: f64| if v.is_finite() && v >= 0.0 { v } else { 0.0 };
        self.all_time = UsageBucket {
            input_audio_sec: sanitize(parsed.all_time.input_audio_sec),
            output_audio_sec: sanitize(parsed.all_time.output_audio_sec),
            inworld_output_audio_sec: sanitize(parsed.all_time.inworld_output_audio_sec),
            inworld_flash_chars: parsed.all_time.inworld_flash_chars,
            inworld_standard_chars: parsed.all_time.inworld_standard_chars,
        };
        if parsed.today_key == self.today_key {
            self.today = UsageBucket {
                input_audio_sec: sanitize(parsed.today.input_audio_sec),
                output_audio_sec: sanitize(parsed.today.output_audio_sec),
                inworld_output_audio_sec: sanitize(parsed.today.inworld_output_audio_sec),
                inworld_flash_chars: parsed.today.inworld_flash_chars,
                inworld_standard_chars: parsed.today.inworld_standard_chars,
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_stt_and_tts_costs() {
        let mut tracker = UsageTracker::new(None);
        tracker.record_input_audio_bytes(32_000 * 3600); // 1 hr STT
        tracker.record_output_audio_bytes(48_000 * 3600); // 1 hr TTS
        let snap = tracker.snapshot();
        assert!((snap.session.estimated_cost_usd - 0.88).abs() < 1e-6);
    }

    #[test]
    fn computes_inworld_char_costs_without_double_billing_soniox_tts() {
        let mut tracker = UsageTracker::new(None);
        tracker.set_tts_engine(TtsProvider::Inworld, "inworld-tts-2-flash");
        tracker.record_input_audio_bytes(32_000 * 3600); // 1 hr Soniox STT ($0.18)
        tracker.record_output_audio_bytes(48_000 * 3600); // 1 hr Inworld PCM (tracked for duration, $0 Soniox TTS)
        tracker.record_inworld_chars(100_000, "inworld-tts-2-flash"); // 0.1M chars * $15 = $1.50
        let snap = tracker.snapshot();
        assert!((snap.session.output_audio_sec - 3600.0).abs() < 1e-3);
        assert!((snap.session.estimated_cost_usd - 1.68).abs() < 1e-6);
    }
}
