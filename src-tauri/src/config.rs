use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use url::Url;

pub const STT_WS_URL: &str = "wss://stt-rt.soniox.com/transcribe-websocket";
pub const TTS_WS_URL: &str = "wss://tts-rt.soniox.com/tts-websocket";
pub const STT_MODEL: &str = "stt-rt-v6";
pub const TTS_MODEL: &str = "tts-rt-v2";
pub const INWORLD_TTS_WS_URL: &str = "wss://api.inworld.ai/tts/v1/voice:streamBidirectional";
pub const INWORLD_TTS_MODEL_FLASH: &str = "inworld-tts-2-flash";
pub const INWORLD_TTS_MODEL_STANDARD: &str = "inworld-tts-2";
pub const INWORLD_DEFAULT_TTS_MODEL: &str = INWORLD_TTS_MODEL_FLASH;
pub const INWORLD_DEFAULT_VOICE: &str = "Ashley";
pub const INWORLD_FEMALE_VOICES: &[&str] = &["Ashley", "Olivia", "Sarah", "Wendy"];
pub const INWORLD_MALE_VOICES: &[&str] = &["Dennis", "Alex", "Edward", "Mark"];
pub const INWORLD_KEEPALIVE_INTERVAL_MS: u64 = 30_000;
pub const DEFAULT_TTS_SPEED: f64 = 1.15;
pub const MAX_ENDPOINT_DELAY_MS: u32 = 500;
pub const ENDPOINT_LATENCY_ADJUSTMENT_LEVEL: u32 = 1;
pub const KEEPALIVE_INTERVAL_MS: u64 = 10_000;
pub const RECONNECT_BASE_MS: u64 = 1_000;
pub const RECONNECT_MAX_MS: u64 = 15_000;
pub const CONTEXT_MAX_CHARS: usize = 2_000;
pub const MAX_TRANSLATION_TERMS: usize = 100;
pub const MAX_TRANSLATION_TERM_CHARS: usize = 200;
pub const MAX_TRANSLATION_TERMS_BYTES: usize = 128 * 1024;

pub const INPUT_SAMPLE_RATE: u32 = 16_000;
pub const INPUT_CHANNELS: u32 = 1;
pub const FRAME_SAMPLES: usize = 320;
pub const FRAME_BYTES: usize = 640;
pub const OUTPUT_SAMPLE_RATE: u32 = 24_000;
pub const VAD_PREROLL_FRAMES: usize = 5;
pub const VAD_HANGOVER_FRAMES: usize = 75;
pub const VAD_RMS_THRESHOLD: f64 = 0.0035;
pub const VAD_DIGITAL_SILENCE_EPSILON: f64 = 0.00015;

pub const BROWSER_CHROME_BUNDLE_ID: &str = "com.google.Chrome";
pub const BROWSER_EDGE_BUNDLE_ID: &str = "com.microsoft.edgemac";
pub const ZOOM_BUNDLE_ID: &str = "us.zoom.xos";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SupportedLanguage {
    En,
    Zh,
    Id,
    Vi,
}

impl SupportedLanguage {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::En => "en",
            Self::Zh => "zh",
            Self::Id => "id",
            Self::Vi => "vi",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        let lower = raw.trim().to_lowercase();
        if lower == "en" || lower.starts_with("en-") {
            Some(Self::En)
        } else if lower == "zh" || lower.starts_with("zh-") || lower.starts_with("cmn") || lower.starts_with("yue") {
            Some(Self::Zh)
        } else if lower == "id" || lower.starts_with("id-") || lower == "in" {
            Some(Self::Id)
        } else if lower == "vi" || lower.starts_with("vi-") || lower == "vn" {
            Some(Self::Vi)
        } else {
            None
        }
    }

    pub fn normalize(raw: Option<&str>, fallback: Self) -> Self {
        raw.and_then(Self::from_str_opt).unwrap_or(fallback)
    }

    pub fn default_voice(&self) -> &'static str {
        match self {
            Self::En => "Brooke",
            Self::Zh => "Meilin",
            Self::Id => "Sari",
            Self::Vi => "Huong",
        }
    }

    pub fn female_voices(&self) -> &'static [&'static str] {
        match self {
            Self::En => &["Brooke", "Nina", "Emma", "Grace"],
            Self::Zh => &["Meilin", "Colleen", "Sloane"],
            Self::Id => &["Sari", "Colleen", "Grace"],
            Self::Vi => &["Huong", "Linh", "Mai"],
        }
    }

    pub fn male_voices(&self) -> &'static [&'static str] {
        match self {
            Self::En => &["Logan", "Daniel", "Mateo", "Oliver"],
            Self::Zh => &["Wei", "Haoran", "Zihan"],
            Self::Id => &["Bayu", "Rizky", "Wahyu", "Gilang"],
            Self::Vi => &["Logan", "Daniel", "Wei"],
        }
    }

    pub fn bcp47_tag(&self) -> &'static str {
        match self {
            Self::En => "en-US",
            Self::Zh => "zh-CN",
            Self::Id => "id-ID",
            Self::Vi => "vi-VN",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum TtsProvider {
    #[default]
    Soniox,
    Inworld,
}

impl TtsProvider {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Soniox => "soniox",
            Self::Inworld => "inworld",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "soniox" => Some(Self::Soniox),
            "inworld" => Some(Self::Inworld),
            _ => None,
        }
    }
}

pub fn clamp_tts_speed_range(value: f64, min: f64, max: f64) -> f64 {
    let clamped = value.clamp(min, max);
    (clamped * 100.0).round() / 100.0
}

pub fn clamp_tts_speed(value: f64) -> f64 {
    clamp_tts_speed_range(value, 0.7, 1.3)
}

pub fn clamp_inworld_tts_speed(value: f64) -> f64 {
    clamp_tts_speed_range(value, 0.5, 1.5)
}

pub fn is_valid_soniox_api_key(raw: &str) -> bool {
    let key = raw.trim();
    !key.is_empty() && key != "your_soniox_api_key_here"
}

pub fn is_valid_inworld_api_key(raw: &str) -> bool {
    let key = raw.trim();
    !key.is_empty() && key != "your_inworld_api_key_here"
}

pub fn normalize_inworld_auth_header(raw: &str) -> String {
    let trimmed = raw.trim();
    let lowered = trimmed.to_ascii_lowercase();
    if lowered.starts_with("basic ") {
        format!("Basic {}", trimmed[6..].trim())
    } else {
        format!("Basic {trimmed}")
    }
}

pub fn normalize_inworld_model(raw: &str) -> String {
    match raw.trim() {
        INWORLD_TTS_MODEL_STANDARD => INWORLD_TTS_MODEL_STANDARD.to_string(),
        _ => INWORLD_TTS_MODEL_FLASH.to_string(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranslationTerm {
    pub source: String,
    pub target: String,
}

pub fn sanitize_persisted_translation_terms(terms: &[TranslationTerm]) -> Vec<TranslationTerm> {
    terms
        .iter()
        .filter_map(|term| {
            let source = term.source.trim();
            let target = term.target.trim();
            (!source.is_empty() && !target.is_empty()).then(|| TranslationTerm {
                source: source.to_string(),
                target: target.to_string(),
            })
        })
        .collect()
}

fn normalize_translation_term(value: &str) -> String {
    let trimmed = value.trim();
    let end = trimmed
        .char_indices()
        .nth(MAX_TRANSLATION_TERM_CHARS)
        .map_or(trimmed.len(), |(index, _)| index);
    trimmed[..end].trim_end().to_string()
}

/// Byte size of the compact UTF-8 JSON glossary, including array and object syntax.
pub fn translation_terms_json_bytes(terms: &[TranslationTerm]) -> usize {
    serde_json::to_vec(terms)
        .expect("translation glossary contains only strings")
        .len()
}

pub fn normalize_translation_terms(
    terms: &[TranslationTerm],
    max_terms: usize,
) -> Vec<TranslationTerm> {
    if terms.is_empty() || max_terms == 0 {
        return Vec::new();
    }
    let mut order: Vec<String> = Vec::new();
    let mut by_source: HashMap<String, TranslationTerm> = HashMap::new();
    for term in terms {
        let source = normalize_translation_term(&term.source);
        let target = normalize_translation_term(&term.target);
        if source.is_empty() || target.is_empty() {
            continue;
        }
        if !by_source.contains_key(&source) {
            order.push(source.clone());
        }
        by_source.insert(source.clone(), TranslationTerm { source, target });
    }
    let mut bytes = 2; // []
    let mut has_term = false;
    order
        .into_iter()
        .filter_map(|k| by_source.remove(&k))
        .take(max_terms)
        .take_while(|term| {
            bytes += translation_terms_json_bytes(std::slice::from_ref(term)) - 2
                + usize::from(has_term);
            has_term = true;
            bytes <= MAX_TRANSLATION_TERMS_BYTES
        })
        .collect()
}

pub fn is_supported_browser_bundle_id(bundle_id: &str) -> bool {
    bundle_id == BROWSER_CHROME_BUNDLE_ID || bundle_id == BROWSER_EDGE_BUNDLE_ID
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RememberedApp {
    pub name: String,
    pub bundle_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePreferences {
    pub last_app: Option<RememberedApp>,
    pub chrome_preset: String, // "window" | "player"
    pub zoom_preset: String,   // "window" | "shared-screen"
    pub browser_tab_urls: HashMap<String, String>,
}

impl Default for CapturePreferences {
    fn default() -> Self {
        Self {
            last_app: None,
            chrome_preset: "window".to_string(),
            zoom_preset: "window".to_string(),
            browser_tab_urls: HashMap::new(),
        }
    }
}

pub fn clean_tab_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    let mut parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    let cleaned = parsed.to_string();
    if cleaned.len() <= 512 {
        Some(cleaned)
    } else {
        None
    }
}

pub fn canonical_tab_key(raw_url: &str) -> Option<(String, String)> {
    let u = Url::parse(raw_url).ok()?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return None;
    }
    let origin = u.origin().ascii_serialization();
    let host = u.host_str().unwrap_or("");
    let is_yt_watch = (host == "www.youtube.com" || host == "m.youtube.com") && u.path() == "/watch";
    let video_id = if is_yt_watch {
        u.query_pairs()
            .find(|(k, _)| k == "v")
            .map(|(_, v)| v.into_owned())
    } else {
        None
    };
    let key = match video_id {
        Some(v) => format!("{}{}?v={}", origin, u.path(), v),
        None => format!("{}{}", origin, u.path()),
    };
    Some((origin, key))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSettings {
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub tts_provider: TtsProvider,
    #[serde(default)]
    pub inworld_api_key: String,
    #[serde(default = "default_inworld_model")]
    pub inworld_model: String,
    #[serde(default = "default_tts_speed")]
    pub tts_speed: f64,
    #[serde(default = "default_true")]
    pub multi_speaker_voices: bool,
    #[serde(default)]
    pub translation_terms: Vec<TranslationTerm>,
    #[serde(default = "default_sound_mode")]
    pub sound_mode: String,
    #[serde(default = "default_bgm_volume")]
    pub bgm_volume: f64,
    #[serde(default = "default_mix_volume")]
    pub mix_volume: f64,
    #[serde(default)]
    pub server_origin: String,
    #[serde(default)]
    pub server_token: String,
    #[serde(default)]
    pub use_server: bool,
    #[serde(default)]
    pub engine_mode: Option<String>,
    #[serde(default)]
    pub room_invite: String,
    #[serde(default)]
    pub capture_preferences: CapturePreferences,
    #[serde(default)]
    pub target_language: Option<SupportedLanguage>,
}

fn default_inworld_model() -> String {
    INWORLD_DEFAULT_TTS_MODEL.to_string()
}
fn default_tts_speed() -> f64 {
    DEFAULT_TTS_SPEED
}
fn default_true() -> bool {
    true
}
fn default_sound_mode() -> String {
    "mute".to_string()
}
fn default_bgm_volume() -> f64 {
    1.0
}
fn default_mix_volume() -> f64 {
    0.8
}

impl Default for PersistedSettings {
    fn default() -> Self {
        Self {
            api_key: String::new(),
            tts_provider: TtsProvider::Soniox,
            inworld_api_key: String::new(),
            inworld_model: INWORLD_DEFAULT_TTS_MODEL.to_string(),
            tts_speed: DEFAULT_TTS_SPEED,
            multi_speaker_voices: true,
            translation_terms: Vec::new(),
            sound_mode: "mute".to_string(),
            bgm_volume: 1.0,
            mix_volume: 0.8,
            server_origin: String::new(),
            server_token: String::new(),
            use_server: false,
            engine_mode: Some("local".to_string()),
            room_invite: String::new(),
            capture_preferences: CapturePreferences::default(),
            target_language: Some(SupportedLanguage::En),
        }
    }
}

pub fn user_data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            return home
                .join("Library")
                .join("Application Support")
                .join("universal-live-translator");
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(roaming) = dirs::config_dir() {
            return roaming.join("universal-live-translator");
        }
    }
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("universal-live-translator")
}

pub fn settings_path() -> PathBuf {
    user_data_dir().join("soniox-settings.json")
}

pub fn usage_stats_path() -> PathBuf {
    user_data_dir().join("soniox-usage-stats.json")
}

pub fn write_private_file(path: &Path, content: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn load_persisted_settings() -> PersistedSettings {
    let path = settings_path();
    let mut settings = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<PersistedSettings>(&raw).ok())
        .unwrap_or_default();

    // Migrate legacy chromePreset "youtube" -> "player"
    if settings.capture_preferences.chrome_preset == "youtube" {
        settings.capture_preferences.chrome_preset = "player".to_string();
    }
    settings.tts_speed = clamp_tts_speed(settings.tts_speed);
    settings.bgm_volume = settings.bgm_volume.clamp(0.1, 1.0);
    settings.mix_volume = settings.mix_volume.clamp(0.1, 1.0);
    settings.inworld_model = normalize_inworld_model(&settings.inworld_model);
    settings.translation_terms = sanitize_persisted_translation_terms(&settings.translation_terms);

    // .env SONIOX_API_KEY takes precedence when non-empty
    if let Ok(env_key) = std::env::var("SONIOX_API_KEY") {
        if is_valid_soniox_api_key(&env_key) {
            settings.api_key = env_key.trim().to_string();
        }
    }
    if let Ok(env_provider) = std::env::var("TTS_PROVIDER") {
        if let Some(p) = TtsProvider::from_str_opt(&env_provider) {
            settings.tts_provider = p;
        }
    }
    if let Ok(env_inworld_key) = std::env::var("INWORLD_API_KEY") {
        if is_valid_inworld_api_key(&env_inworld_key) {
            settings.inworld_api_key = env_inworld_key.trim().to_string();
        }
    }
    if let Ok(env_inworld_model) = std::env::var("INWORLD_TTS_MODEL") {
        if !env_inworld_model.trim().is_empty() {
            settings.inworld_model = normalize_inworld_model(&env_inworld_model);
        }
    }
    if let Ok(env_lang) = std::env::var("DEFAULT_TARGET_LANGUAGE") {
        if settings.target_language.is_none() {
            settings.target_language = SupportedLanguage::from_str_opt(&env_lang);
        }
    }
    if let Ok(env_speed) = std::env::var("SONIOX_TTS_SPEED") {
        if let Ok(parsed) = env_speed.trim().parse::<f64>() {
            if parsed.is_finite() && (0.7..=1.3).contains(&parsed) {
                settings.tts_speed = clamp_tts_speed(parsed);
            }
        }
    }
    settings
}

pub fn save_persisted_settings(settings: &PersistedSettings) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_private_file(&settings_path(), json.as_bytes())
}

pub fn detect_hardware_tier() -> &'static str {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.refresh_cpu_list(sysinfo::CpuRefreshKind::nothing());
    let total_gb = sys.total_memory() as f64 / (1024.0 * 1024.0 * 1024.0);
    let cores = sys.cpus().len();
    let is_intel_mac = cfg!(all(target_os = "macos", target_arch = "x86_64"));
    if total_gb <= 8.5 || cores <= 4 || is_intel_mac {
        "light"
    } else {
        "standard"
    }
}

pub fn allowed_bundle_ids() -> HashSet<&'static str> {
    HashSet::from([BROWSER_CHROME_BUNDLE_ID, BROWSER_EDGE_BUNDLE_ID])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_languages_and_glossary() {
        assert_eq!(SupportedLanguage::from_str_opt("zh-CN"), Some(SupportedLanguage::Zh));
        assert_eq!(SupportedLanguage::from_str_opt("vn"), Some(SupportedLanguage::Vi));
        assert_eq!(SupportedLanguage::from_str_opt("en-US"), Some(SupportedLanguage::En));
        assert_eq!(SupportedLanguage::from_str_opt("in"), Some(SupportedLanguage::Id));

        let terms = vec![
            TranslationTerm { source: " Soniox ".into(), target: "Soniox".into() },
            TranslationTerm { source: "Soniox".into(), target: "Soniox AI".into() },
            TranslationTerm { source: "".into(), target: "ignored".into() },
        ];
        let norm = normalize_translation_terms(&terms, 100);
        assert_eq!(norm.len(), 1);
        assert_eq!(norm[0].target, "Soniox AI");
    }

    #[test]
    fn persisted_glossary_preserves_long_distinct_entries() {
        let prefix = "a".repeat(200);
        let source = format!("{prefix}{}", "b".repeat(16));
        let other_source = format!("{prefix}c");
        let terms = [
            TranslationTerm { source: format!(" {source} "), target: format!(" {source} ") },
            TranslationTerm { source: other_source.clone(), target: "other".into() },
            TranslationTerm { source: " ".into(), target: "ignored".into() },
        ];

        assert_eq!(
            sanitize_persisted_translation_terms(&terms),
            [
                TranslationTerm { source: source.clone(), target: source },
                TranslationTerm { source: other_source, target: "other".into() },
            ]
        );
        assert_eq!(
            normalize_translation_terms(&terms, MAX_TRANSLATION_TERMS),
            [TranslationTerm { source: prefix, target: "other".into() }]
        );
    }

    #[test]
    fn glossary_caps_unicode_characters_and_compact_json_bytes() {
        let terms: Vec<_> = (0..100)
            .map(|i| TranslationTerm {
                source: format!("{i:02}{}", "\0".repeat(200)),
                target: "\u{1f600}".repeat(201),
            })
            .collect();
        assert_eq!(sanitize_persisted_translation_terms(&terms), terms);
        let normalized = normalize_translation_terms(&terms, MAX_TRANSLATION_TERMS);
        assert_eq!(normalized.len(), 65);
        assert_eq!(normalized[0].source, format!("00{}", "\0".repeat(198)));
        assert_eq!(normalized[0].target, "\u{1f600}".repeat(200));
        assert!(translation_terms_json_bytes(&normalized) <= MAX_TRANSLATION_TERMS_BYTES);
        assert_eq!(normalize_translation_terms(&normalized, MAX_TRANSLATION_TERMS), normalized);
    }

    #[test]
    fn cleans_credentials_from_tab_urls() {
        let cleaned = clean_tab_url("https://user:pass@www.youtube.com/watch?v=abc123&t=4s").unwrap();
        assert!(!cleaned.contains("user"));
        assert!(!cleaned.contains("pass"));
        assert_eq!(cleaned, "https://www.youtube.com/watch?v=abc123&t=4s");
        assert!(clean_tab_url("chrome://extensions").is_none());
    }
}
