pub mod inworld;

use crate::config::{
    clamp_tts_speed_range, SupportedLanguage, TtsProvider, INWORLD_DEFAULT_TTS_MODEL,
    INWORLD_TTS_WS_URL, TTS_MODEL, TTS_WS_URL,
};
use crate::soniox::tts_client::{
    connect_soniox_tts, trim_leading_silence_pcm16, trim_trailing_silence_pcm16,
    TtsConnectOptions, VoiceResolver,
};
use crate::soniox::types::TranslatedAudioEvent;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TtsCapabilities {
    pub supports_speed: bool,
    pub min_speed: f64,
    pub max_speed: f64,
}

impl TtsCapabilities {
    pub const SONIOX: Self = Self {
        supports_speed: true,
        min_speed: 0.7,
        max_speed: 1.3,
    };

    pub const INWORLD: Self = Self {
        supports_speed: true,
        min_speed: 0.5,
        max_speed: 1.5,
    };

    pub fn clamp_speed(&self, speed: f64) -> f64 {
        if !self.supports_speed {
            return 1.0;
        }
        clamp_tts_speed_range(speed, self.min_speed, self.max_speed)
    }
}

#[derive(Debug, Clone)]
pub struct TtsUsageEvent {
    pub provider: TtsProvider,
    pub model: String,
    pub chars: u64,
}

#[derive(Debug)]
pub enum TtsEvent {
    Audio(TranslatedAudioEvent),
    Usage(TtsUsageEvent),
    IdleTimeout(String),
    Error(String),
    Closed { manual: bool },
}

pub enum TtsCommand {
    SendText {
        text: String,
        language: SupportedLanguage,
        onset_wall_ms: Option<f64>,
        speaker: Option<String>,
    },
    FlushPending,
    ClearPending,
    SetSpeed(f64),
    StopSpeaking,
    Close,
}

pub struct TtsClientHandle {
    provider: TtsProvider,
    model: String,
    capabilities: TtsCapabilities,
    cmd_tx: mpsc::UnboundedSender<TtsCommand>,
    ready: Arc<std::sync::atomic::AtomicBool>,
}

impl TtsClientHandle {
    pub fn new(
        provider: TtsProvider,
        model: String,
        capabilities: TtsCapabilities,
        cmd_tx: mpsc::UnboundedSender<TtsCommand>,
        ready: Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self {
            provider,
            model,
            capabilities,
            cmd_tx,
            ready,
        }
    }

    pub fn provider(&self) -> TtsProvider {
        self.provider
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn capabilities(&self) -> TtsCapabilities {
        self.capabilities
    }

    pub fn is_ready(&self) -> bool {
        self.ready.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn send_text_chunk(
        &self,
        text: String,
        language: SupportedLanguage,
        onset_wall_ms: Option<f64>,
        speaker: Option<String>,
    ) -> bool {
        if !self.is_ready() || text.is_empty() {
            return false;
        }
        self.cmd_tx
            .send(TtsCommand::SendText {
                text,
                language,
                onset_wall_ms,
                speaker,
            })
            .is_ok()
    }

    pub fn flush_pending_buffer(&self) {
        let _ = self.cmd_tx.send(TtsCommand::FlushPending);
    }

    pub fn clear_pending_buffer(&self) {
        let _ = self.cmd_tx.send(TtsCommand::ClearPending);
    }

    pub fn set_speed(&self, speed: f64) {
        if !self.capabilities.supports_speed {
            return;
        }
        let clamped = self.capabilities.clamp_speed(speed);
        let _ = self.cmd_tx.send(TtsCommand::SetSpeed(clamped));
    }

    pub fn stop_speaking(&self) {
        let _ = self.cmd_tx.send(TtsCommand::StopSpeaking);
    }

    pub fn close(&self) {
        self.ready
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = self.cmd_tx.send(TtsCommand::Close);
    }
}

/// Strip a 44-byte RIFF/WAVE header if a provider ever prefixes PCM chunks with one.
pub fn strip_wav_header_if_present(bytes: &[u8]) -> &[u8] {
    if bytes.len() > 44 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        // Walk subchunks to find the `data` payload safely (handles standard 44-byte and extended headers)
        let mut offset = 12usize;
        while offset + 8 <= bytes.len() {
            let chunk_id = &bytes[offset..offset + 4];
            let chunk_size = u32::from_le_bytes([
                bytes[offset + 4],
                bytes[offset + 5],
                bytes[offset + 6],
                bytes[offset + 7],
            ]) as usize;
            let data_start = offset + 8;
            if chunk_id == b"data" {
                return &bytes[data_start..];
            }
            let next = data_start.saturating_add(chunk_size + (chunk_size & 1));
            if next <= offset || next > bytes.len() {
                break;
            }
            offset = next;
        }
        return &bytes[44..];
    }
    bytes
}

pub struct ActiveTtsStream {
    pub stream_id: String,
    pub direction: String,
    pub text: String,
    pub onset_wall_ms: Option<f64>,
    pub first_audio_received_wall_ms: Option<f64>,
    pub buffered_chunks: VecDeque<Vec<u8>>,
    pub ended: bool,
    pub voice_started: bool,
    pub first_emitted: bool,
    pub last_activity: Instant,
}

/// Strict FIFO emission queue shared across all TTS providers so concurrent pipelined
/// phrases always play in exact spoken order with accurate `is_first_chunk` and `latency_ms`.
pub struct OrderedStreamQueue {
    order: VecDeque<String>,
    streams: HashMap<String, ActiveTtsStream>,
}

impl Default for OrderedStreamQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl OrderedStreamQueue {
    pub fn new() -> Self {
        Self {
            order: VecDeque::new(),
            streams: HashMap::new(),
        }
    }

    pub fn register(
        &mut self,
        stream_id: String,
        direction: String,
        text: String,
        onset_wall_ms: Option<f64>,
    ) {
        self.streams.insert(
            stream_id.clone(),
            ActiveTtsStream {
                stream_id: stream_id.clone(),
                direction,
                text,
                onset_wall_ms,
                first_audio_received_wall_ms: None,
                buffered_chunks: VecDeque::new(),
                ended: false,
                voice_started: false,
                first_emitted: false,
                last_activity: Instant::now(),
            },
        );
        self.order.push_back(stream_id);
    }

    pub fn head_id(&self) -> Option<String> {
        self.order.front().cloned()
    }

    pub fn active_ids(&self) -> Vec<String> {
        self.order.iter().cloned().collect()
    }

    pub fn push_chunk(
        &mut self,
        stream_id: &str,
        raw_pcm: Option<&[u8]>,
        ended: bool,
        event_tx: &mpsc::UnboundedSender<TtsEvent>,
    ) {
        if let Some(stream) = self.streams.get_mut(stream_id) {
            stream.last_activity = Instant::now();
            if let Some(bytes) = raw_pcm {
                let pcm_slice = strip_wav_header_if_present(bytes);
                if !pcm_slice.is_empty() {
                    let mut processed = Some(pcm_slice.to_vec());
                    if !stream.voice_started {
                        let (trimmed, started) =
                            trim_leading_silence_pcm16(processed.as_ref().unwrap());
                        stream.voice_started = started;
                        processed = trimmed;
                    }
                    if ended {
                        if let Some(p) = processed {
                            processed = trim_trailing_silence_pcm16(&p);
                        }
                    }
                    if let Some(p) = processed {
                        if !p.is_empty() {
                            if stream.first_audio_received_wall_ms.is_none() {
                                stream.first_audio_received_wall_ms =
                                    Some(chrono::Utc::now().timestamp_millis() as f64);
                            }
                            stream.buffered_chunks.push_back(p);
                        }
                    }
                }
            }
            if ended {
                stream.ended = true;
            }
            self.flush(event_tx);
        }
    }

    pub fn mark_ended(&mut self, stream_id: &str, event_tx: &mpsc::UnboundedSender<TtsEvent>) {
        if let Some(stream) = self.streams.get_mut(stream_id) {
            stream.ended = true;
        }
        self.flush(event_tx);
    }

    pub fn expire_stale(
        &mut self,
        max_idle: Duration,
        event_tx: &mpsc::UnboundedSender<TtsEvent>,
    ) {
        let mut expired_any = false;
        for s in self.streams.values_mut() {
            if !s.ended && s.last_activity.elapsed() >= max_idle {
                s.ended = true;
                expired_any = true;
            }
        }
        if expired_any {
            self.flush(event_tx);
        }
    }

    pub fn clear(&mut self) {
        self.streams.clear();
        self.order.clear();
    }

    pub fn flush(&mut self, event_tx: &mpsc::UnboundedSender<TtsEvent>) {
        while let Some(head_id) = self.order.front().cloned() {
            let Some(head) = self.streams.get_mut(&head_id) else {
                self.order.pop_front();
                continue;
            };
            while let Some(chunk) = head.buffered_chunks.pop_front() {
                let is_first_chunk = !head.first_emitted;
                let mut latency_ms = None;
                if is_first_chunk {
                    head.first_emitted = true;
                    if let Some(onset) = head.onset_wall_ms {
                        let recv = head
                            .first_audio_received_wall_ms
                            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis() as f64);
                        let elapsed = (recv - onset).max(0.0);
                        if (350.0..=8000.0).contains(&elapsed) {
                            latency_ms = Some(elapsed);
                        }
                    }
                }
                let _ = event_tx.send(TtsEvent::Audio(TranslatedAudioEvent {
                    pcm24k: chunk,
                    direction: head.direction.clone(),
                    stream_id: Some(head.stream_id.clone()),
                    is_first_chunk,
                    text: if is_first_chunk {
                        Some(head.text.clone())
                    } else {
                        None
                    },
                    latency_ms,
                }));
            }
            if head.ended {
                self.streams.remove(&head_id);
                self.order.pop_front();
                continue;
            }
            break;
        }
    }
}

pub struct TtsFactoryParams {
    pub provider: TtsProvider,
    pub soniox_api_key: String,
    pub soniox_model: String,
    pub soniox_ws_url: String,
    pub inworld_api_key: String,
    pub inworld_model: String,
    pub inworld_ws_url: String,
    pub inworld_voice_id: Option<String>,
    pub initial_language: SupportedLanguage,
    pub speed: f64,
    pub voice_resolver: Option<VoiceResolver>,
}

pub async fn connect_tts(
    params: TtsFactoryParams,
    event_tx: mpsc::UnboundedSender<TtsEvent>,
) -> Result<(TtsClientHandle, u64, bool), String> {
    match params.provider {
        TtsProvider::Soniox => {
            let model = if params.soniox_model.trim().is_empty() {
                TTS_MODEL.to_string()
            } else {
                params.soniox_model
            };
            let ws_url = if params.soniox_ws_url.trim().is_empty() {
                TTS_WS_URL.to_string()
            } else {
                params.soniox_ws_url
            };
            connect_soniox_tts(
                TtsConnectOptions {
                    api_key: params.soniox_api_key,
                    initial_language: params.initial_language,
                    speed: params.speed,
                    model,
                    ws_url,
                    voice_resolver: params.voice_resolver,
                },
                event_tx,
            )
            .await
        }
        TtsProvider::Inworld => {
            let model = if params.inworld_model.trim().is_empty() {
                INWORLD_DEFAULT_TTS_MODEL.to_string()
            } else {
                params.inworld_model
            };
            let ws_url = if params.inworld_ws_url.trim().is_empty() {
                INWORLD_TTS_WS_URL.to_string()
            } else {
                params.inworld_ws_url
            };
            inworld::connect_inworld_tts(
                inworld::InworldTtsConnectOptions {
                    api_key: params.inworld_api_key,
                    initial_language: params.initial_language,
                    speed: params.speed,
                    model,
                    ws_url,
                    voice_override: params.inworld_voice_id,
                    voice_resolver: params.voice_resolver,
                },
                event_tx,
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_standard_wav_header() {
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&44u32.to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&[0u8; 16]);
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&8u32.to_le_bytes());
        let pcm = [1u8, 2, 3, 4, 5, 6, 7, 8];
        wav.extend_from_slice(&pcm);

        assert_eq!(strip_wav_header_if_present(&wav), &pcm);
        assert_eq!(strip_wav_header_if_present(&pcm), &pcm);
    }

    #[test]
    fn enforces_fifo_order_across_concurrent_streams() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut q = OrderedStreamQueue::new();
        q.register("s1".into(), "to-en".into(), "First".into(), None);
        q.register("s2".into(), "to-en".into(), "Second".into(), None);

        // Stream 2 arrives before stream 1 — must stay buffered until s1 finishes
        let loud = vec![0x00, 0x20, 0x00, 0x20];
        q.push_chunk("s2", Some(&loud), true, &tx);
        assert!(rx.try_recv().is_err());

        // Now s1 arrives and ends — both s1 then s2 emit in strict order
        q.push_chunk("s1", Some(&loud), true, &tx);
        let first = match rx.try_recv().unwrap() {
            TtsEvent::Audio(a) => a,
            other => panic!("unexpected: {other:?}"),
        };
        let second = match rx.try_recv().unwrap() {
            TtsEvent::Audio(a) => a,
            other => panic!("unexpected: {other:?}"),
        };
        assert_eq!(first.stream_id.as_deref(), Some("s1"));
        assert!(first.is_first_chunk);
        assert_eq!(second.stream_id.as_deref(), Some("s2"));
        assert!(second.is_first_chunk);
    }
}
