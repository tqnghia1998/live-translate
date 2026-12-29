use crate::config::{SupportedLanguage, TranslationTerm, TtsProvider};
use crate::tts::TtsUsageEvent;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeTelemetry {
    pub provider: String,
    pub region_label: String,
    pub stt_handshake_ms: u64,
    pub tts_handshake_ms: u64,
    pub handshake_ms: u64,
    pub total_ready_ms: u64,
    pub tcp_no_delay_applied: bool,
    pub per_message_deflate: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeakerSegmentEvent {
    pub speaker: String,
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatedFinalChunkEvent {
    pub text: String,
    pub target_language: SupportedLanguage,
    pub direction: String,
    pub speaker: Option<String>,
    pub source_start_ms: Option<f64>,
    pub is_same_target_lang: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SameLangWindowEvent {
    pub start_ms: Option<f64>,
    pub end_ms: Option<f64>,
    pub is_final: bool,
}

#[derive(Debug, Clone)]
pub struct TranslatedAudioEvent {
    pub pcm24k: Vec<u8>,
    pub direction: String,
    pub stream_id: Option<String>,
    pub is_first_chunk: bool,
    pub text: Option<String>,
    pub latency_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptEvent {
    pub final_text: String,
    pub interim_text: String,
    pub text: String,
    pub direction: String,
    pub is_final: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_token_start_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_captured_at_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_same_target_lang: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolStatusEvent {
    pub target_language: SupportedLanguage,
    pub state: String,
    pub stt_connected: bool,
    pub tts_connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handshake_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SonioxEndpointConfig {
    pub api_key: String,
    pub tts_provider: TtsProvider,
    pub inworld_api_key: String,
    pub inworld_model: String,
    pub inworld_ws_url: String,
    pub inworld_voice_id: Option<String>,
    pub tts_speed: f64,
    pub multi_speaker_voices: bool,
    pub translation_terms: Vec<TranslationTerm>,
    pub stt_model: String,
    pub tts_model: String,
    pub stt_ws_url: String,
    pub tts_ws_url: String,
}

#[derive(Debug, Clone)]
pub enum PipelineEvent {
    InputAudio { bytes: usize },
    InputTranscript(TranscriptEvent),
    OutputTranscript(TranscriptEvent),
    Audio(TranslatedAudioEvent),
    TtsUsage(TtsUsageEvent),
    SameLangWindow { start_wall_ms: f64, end_wall_ms: f64 },
    Telemetry(HandshakeTelemetry),
    Status(PoolStatusEvent),
    Interrupted,
    Error(String),
}
