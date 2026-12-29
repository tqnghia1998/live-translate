use crate::config::{
    clamp_tts_speed, SupportedLanguage, KEEPALIVE_INTERVAL_MS, OUTPUT_SAMPLE_RATE,
};
use crate::soniox::phrase_buffer::{FlushedPhrase, SmartPhraseBuffer};
use crate::soniox::types::TranslatedAudioEvent;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

const SILENCE_THRESHOLD_INT16: i32 = 220;
const MIN_TRIM_SAMPLES: usize = 480;
const LEAD_KEEP_SAMPLES: usize = 240;
const LEAD_FADE_SAMPLES: usize = 96;
const TRAIL_KEEP_SAMPLES: usize = 480;
const TRAIL_FADE_SAMPLES: usize = 144;

pub fn trim_leading_silence_pcm16(pcm: &[u8]) -> (Option<Vec<u8>>, bool) {
    let n = pcm.len() / 2;
    let mut first_sound: Option<usize> = None;
    for i in 0..n {
        let s = i16::from_le_bytes([pcm[i * 2], pcm[i * 2 + 1]]) as i32;
        if s.abs() > SILENCE_THRESHOLD_INT16 {
            first_sound = Some(i);
            break;
        }
    }
    let Some(fs) = first_sound else {
        return (None, false);
    };
    if n < MIN_TRIM_SAMPLES {
        return (Some(pcm.to_vec()), true);
    }
    let start = fs.saturating_sub(LEAD_KEEP_SAMPLES);
    if start == 0 {
        return (Some(pcm.to_vec()), true);
    }
    let mut trimmed = pcm[start * 2..].to_vec();
    let fade_len = LEAD_FADE_SAMPLES.min(trimmed.len() / 2);
    for i in 0..fade_len {
        let gain = i as f32 / fade_len as f32;
        let s = i16::from_le_bytes([trimmed[i * 2], trimmed[i * 2 + 1]]) as f32;
        let out = (s * gain).round() as i16;
        let bytes = out.to_le_bytes();
        trimmed[i * 2] = bytes[0];
        trimmed[i * 2 + 1] = bytes[1];
    }
    (Some(trimmed), true)
}

pub fn trim_trailing_silence_pcm16(pcm: &[u8]) -> Option<Vec<u8>> {
    let n = pcm.len() / 2;
    if n < MIN_TRIM_SAMPLES {
        return Some(pcm.to_vec());
    }
    let mut last_sound: Option<usize> = None;
    for i in (0..n).rev() {
        let s = i16::from_le_bytes([pcm[i * 2], pcm[i * 2 + 1]]) as i32;
        if s.abs() > SILENCE_THRESHOLD_INT16 {
            last_sound = Some(i);
            break;
        }
    }
    let ls = last_sound?;
    let end = n.min(ls + 1 + TRAIL_KEEP_SAMPLES);
    if end >= n {
        return Some(pcm.to_vec());
    }
    let mut trimmed = pcm[..end * 2].to_vec();
    let out_samples = trimmed.len() / 2;
    let fade_len = TRAIL_FADE_SAMPLES.min(out_samples);
    for i in 0..fade_len {
        let idx = out_samples - fade_len + i;
        let gain = (fade_len - 1 - i) as f32 / fade_len as f32;
        let s = i16::from_le_bytes([trimmed[idx * 2], trimmed[idx * 2 + 1]]) as f32;
        let out = (s * gain).round() as i16;
        let bytes = out.to_le_bytes();
        trimmed[idx * 2] = bytes[0];
        trimmed[idx * 2 + 1] = bytes[1];
    }
    Some(trimmed)
}

pub type VoiceResolver = Arc<dyn Fn(&str, SupportedLanguage) -> Option<String> + Send + Sync>;

pub struct TtsConnectOptions {
    pub api_key: String,
    pub initial_language: SupportedLanguage,
    pub speed: f64,
    pub model: String,
    pub ws_url: String,
    pub voice_resolver: Option<VoiceResolver>,
}

#[derive(Debug)]
pub enum TtsEvent {
    Audio(TranslatedAudioEvent),
    IdleTimeout(String),
    Error(String),
    Closed { manual: bool },
}

enum TtsCommand {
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

#[derive(Debug, Deserialize)]
struct TtsResponseMessage {
    stream_id: Option<String>,
    audio: Option<String>,
    audio_end: Option<bool>,
    terminated: Option<bool>,
    error_code: Option<i64>,
    error_message: Option<String>,
    error_type: Option<String>,
}

struct ActiveTtsStream {
    stream_id: String,
    direction: String,
    text: String,
    onset_wall_ms: Option<f64>,
    first_audio_received_wall_ms: Option<f64>,
    buffered_chunks: VecDeque<Vec<u8>>,
    ended: bool,
    voice_started: bool,
    first_emitted: bool,
    last_activity: Instant,
}

pub struct SonioxTtsHandle {
    cmd_tx: mpsc::UnboundedSender<TtsCommand>,
    ready: Arc<std::sync::atomic::AtomicBool>,
}

impl SonioxTtsHandle {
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
        let _ = self.cmd_tx.send(TtsCommand::SetSpeed(clamp_tts_speed(speed)));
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

pub async fn connect_soniox_tts(
    opts: TtsConnectOptions,
    event_tx: mpsc::UnboundedSender<TtsEvent>,
) -> Result<(SonioxTtsHandle, u64, bool), String> {
    if opts.api_key.trim().is_empty() {
        return Err("Missing SONIOX_API_KEY.".to_string());
    }

    let start = Instant::now();
    let mut req = opts
        .ws_url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("Invalid Soniox TTS URL: {e}"))?;
    let auth_val = HeaderValue::from_str(&format!("Bearer {}", opts.api_key.trim()))
        .map_err(|e| format!("Invalid API key header: {e}"))?;
    req.headers_mut().insert("Authorization", auth_val);

    let (mut ws_stream, _) = tokio::time::timeout(
        Duration::from_secs(12),
        tokio_tungstenite::connect_async(req),
    )
    .await
    .map_err(|_| format!("Timed out connecting to Soniox TTS ({})", opts.ws_url))?
    .map_err(|e| format!("Soniox TTS connect error: {e}"))?;

    let handshake_ms = start.elapsed().as_millis().max(1) as u64;
    let tcp_nodelay = match ws_stream.get_mut() {
        tokio_tungstenite::MaybeTlsStream::Plain(tcp) => tcp.set_nodelay(true).is_ok(),
        tokio_tungstenite::MaybeTlsStream::Rustls(tls) => tls.get_ref().0.set_nodelay(true).is_ok(),
        _ => false,
    };

    let ready = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TtsCommand>();
    let handle = SonioxTtsHandle {
        cmd_tx,
        ready: ready.clone(),
    };

    tokio::spawn(async move {
        let (mut write, mut read) = ws_stream.split();
        let mut phrase_buffer = SmartPhraseBuffer::new_soniox_tts();
        let mut speed = clamp_tts_speed(opts.speed);
        let mut stream_seq: u64 = 0;
        let mut stream_order: VecDeque<String> = VecDeque::new();
        let mut active_streams: HashMap<String, ActiveTtsStream> = HashMap::new();
        let mut last_activity = Instant::now();
        let mut debounce_deadline: Option<tokio::time::Instant> = None;
        let mut maintenance_ticker = tokio::time::interval(Duration::from_millis(1000));
        let mut manual_close = false;

        async fn dispatch_phrase<S>(
            write: &mut S,
            flushed: FlushedPhrase,
            model: &str,
            speed: f64,
            initial_lang: SupportedLanguage,
            voice_resolver: &Option<VoiceResolver>,
            stream_seq: &mut u64,
            stream_order: &mut VecDeque<String>,
            active_streams: &mut HashMap<String, ActiveTtsStream>,
            last_activity: &mut Instant,
        ) -> bool
        where
            S: futures_util::Sink<Message> + Unpin,
        {
            if flushed.phrase.trim().is_empty() {
                return true;
            }
            let lang = SupportedLanguage::normalize(Some(&flushed.language), initial_lang);
            *stream_seq += 1;
            let stream_id = format!("tts-{}", *stream_seq);
            let direction = format!("to-{}", lang.as_str());
            let voice = flushed
                .speaker
                .as_deref()
                .and_then(|sp| voice_resolver.as_ref().and_then(|f| f(sp, lang)))
                .unwrap_or_else(|| lang.default_voice().to_string());

            let init_msg = json!({
                "model": model,
                "stream_id": stream_id,
                "language": lang.as_str(),
                "voice": voice,
                "audio_format": "pcm_s16le",
                "sample_rate": OUTPUT_SAMPLE_RATE,
                "speed": speed,
                "reduce_silence": true
            });
            let text_msg = json!({
                "stream_id": stream_id,
                "text": flushed.phrase,
                "text_end": true
            });

            if write.send(Message::Text(init_msg.to_string().into())).await.is_err() {
                return false;
            }
            if write.send(Message::Text(text_msg.to_string().into())).await.is_err() {
                return false;
            }
            *last_activity = Instant::now();
            active_streams.insert(
                stream_id.clone(),
                ActiveTtsStream {
                    stream_id: stream_id.clone(),
                    direction,
                    text: flushed.phrase.trim().to_string(),
                    onset_wall_ms: flushed.onset_wall_ms,
                    first_audio_received_wall_ms: None,
                    buffered_chunks: VecDeque::new(),
                    ended: false,
                    voice_started: false,
                    first_emitted: false,
                    last_activity: Instant::now(),
                },
            );
            stream_order.push_back(stream_id);
            true
        }

        fn flush_ordered(
            stream_order: &mut VecDeque<String>,
            active_streams: &mut HashMap<String, ActiveTtsStream>,
            event_tx: &mpsc::UnboundedSender<TtsEvent>,
        ) {
            while let Some(head_id) = stream_order.front().cloned() {
                let Some(head) = active_streams.get_mut(&head_id) else {
                    stream_order.pop_front();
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
                        text: if is_first_chunk { Some(head.text.clone()) } else { None },
                        latency_ms,
                    }));
                }
                if head.ended {
                    active_streams.remove(&head_id);
                    stream_order.pop_front();
                    continue;
                }
                break;
            }
        }

        loop {
            let debounce_sleep = async {
                if let Some(dl) = debounce_deadline {
                    tokio::time::sleep_until(dl).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(TtsCommand::SendText { text, language, onset_wall_ms, speaker }) => {
                            let phrases = phrase_buffer.push(&text, language.as_str(), onset_wall_ms, speaker.as_deref());
                            for p in phrases {
                                if !dispatch_phrase(
                                    &mut write, p, &opts.model, speed, opts.initial_language, &opts.voice_resolver,
                                    &mut stream_seq, &mut stream_order, &mut active_streams, &mut last_activity
                                ).await {
                                    break;
                                }
                            }
                            if phrase_buffer.has_buffered_text() {
                                debounce_deadline = Some(tokio::time::Instant::now() + Duration::from_millis(220));
                            } else {
                                debounce_deadline = None;
                            }
                        }
                        Some(TtsCommand::FlushPending) => {
                            debounce_deadline = None;
                            if let Some(p) = phrase_buffer.flush_now() {
                                let _ = dispatch_phrase(
                                    &mut write, p, &opts.model, speed, opts.initial_language, &opts.voice_resolver,
                                    &mut stream_seq, &mut stream_order, &mut active_streams, &mut last_activity
                                ).await;
                            }
                        }
                        Some(TtsCommand::ClearPending) => {
                            debounce_deadline = None;
                            phrase_buffer.clear();
                        }
                        Some(TtsCommand::SetSpeed(s)) => {
                            speed = clamp_tts_speed(s);
                        }
                        Some(TtsCommand::StopSpeaking) => {
                            debounce_deadline = None;
                            phrase_buffer.clear();
                            active_streams.clear();
                            stream_order.clear();
                        }
                        Some(TtsCommand::Close) | None => {
                            manual_close = true;
                            let _ = write.close().await;
                            break;
                        }
                    }
                }
                _ = debounce_sleep => {
                    debounce_deadline = None;
                    if let Some(p) = phrase_buffer.flush_now() {
                        if !dispatch_phrase(
                            &mut write, p, &opts.model, speed, opts.initial_language, &opts.voice_resolver,
                            &mut stream_seq, &mut stream_order, &mut active_streams, &mut last_activity
                        ).await {
                            break;
                        }
                    }
                }
                _ = maintenance_ticker.tick() => {
                    // Expire wedged head streams (>12s idle)
                    let mut expired_any = false;
                    for s in active_streams.values_mut() {
                        if !s.ended && s.last_activity.elapsed() >= Duration::from_secs(12) {
                            s.ended = true;
                            expired_any = true;
                        }
                    }
                    if expired_any {
                        flush_ordered(&mut stream_order, &mut active_streams, &event_tx);
                    }
                    // CRITICAL INVARIANT: Soniox TTS requires {"keep_alive":true} every 10s (NOT {"type":"ping"})
                    if last_activity.elapsed() >= Duration::from_millis(KEEPALIVE_INTERVAL_MS) {
                        if write.send(Message::Text(r#"{"keep_alive":true}"#.into())).await.is_err() {
                            break;
                        }
                        last_activity = Instant::now();
                    }
                }
                msg = read.next() => {
                    match msg {
                        Some(Ok(Message::Text(txt))) => {
                            last_activity = Instant::now();
                            if let Ok(parsed) = serde_json::from_str::<TtsResponseMessage>(&txt) {
                                if parsed.error_message.is_some() || parsed.error_code.is_some() || parsed.error_type.is_some() {
                                    let timed_out = parsed.error_code == Some(408)
                                        || parsed.error_type.as_deref() == Some("request_timeout");
                                    if let Some(sid) = &parsed.stream_id {
                                        if let Some(s) = active_streams.get_mut(sid) {
                                            s.ended = true;
                                        }
                                        flush_ordered(&mut stream_order, &mut active_streams, &event_tx);
                                    }
                                    if timed_out {
                                        if parsed.stream_id.is_none() {
                                            let _ = event_tx.send(TtsEvent::IdleTimeout(
                                                parsed.error_message.unwrap_or_else(|| "TTS request timeout.".into())
                                            ));
                                            break;
                                        }
                                        continue;
                                    }
                                    let err_txt = parsed.error_message.or(parsed.error_type).unwrap_or_else(|| "TTS error".into());
                                    let _ = event_tx.send(TtsEvent::Error(format!("Soniox TTS error: {err_txt}")));
                                    let terminal = matches!(parsed.error_code, Some(401 | 402 | 403));
                                    if parsed.stream_id.is_none() && !terminal {
                                        break;
                                    }
                                    continue;
                                }

                                let Some(stream_id) = parsed.stream_id else { continue };
                                let pcm = parsed.audio.as_deref().and_then(|b64| {
                                    if b64.is_empty() { None } else { base64::engine::general_purpose::STANDARD.decode(b64).ok() }
                                });
                                let ended = parsed.audio_end == Some(true) || parsed.terminated == Some(true);

                                if let Some(stream) = active_streams.get_mut(&stream_id) {
                                    stream.last_activity = Instant::now();
                                    if let Some(raw_pcm) = pcm {
                                        if !raw_pcm.is_empty() {
                                            let mut processed = Some(raw_pcm);
                                            if !stream.voice_started {
                                                let (trimmed, started) = trim_leading_silence_pcm16(processed.as_ref().unwrap());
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
                                    flush_ordered(&mut stream_order, &mut active_streams, &event_tx);
                                }
                            }
                        }
                        Some(Ok(Message::Binary(bin))) => {
                            last_activity = Instant::now();
                            if !bin.is_empty() {
                                if let Some(head_id) = stream_order.front().cloned() {
                                    if let Some(stream) = active_streams.get_mut(&head_id) {
                                        stream.last_activity = Instant::now();
                                        let mut processed = Some(bin.to_vec());
                                        if !stream.voice_started {
                                            let (trimmed, started) = trim_leading_silence_pcm16(processed.as_ref().unwrap());
                                            stream.voice_started = started;
                                            processed = trimmed;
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
                                        flush_ordered(&mut stream_order, &mut active_streams, &event_tx);
                                    }
                                }
                            }
                        }
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Err(e)) => {
                            if !manual_close {
                                let _ = event_tx.send(TtsEvent::Error(format!("Soniox TTS error: {e}")));
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        ready.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = event_tx.send(TtsEvent::Closed { manual: manual_close });
    });

    Ok((handle, handshake_ms, tcp_nodelay))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_leading_and_trailing_silence() {
        let mut pcm = vec![0u8; 2000 * 2];
        for i in 1000..1200 {
            let b = 5000i16.to_le_bytes();
            pcm[i * 2] = b[0];
            pcm[i * 2 + 1] = b[1];
        }
        let (lead, started) = trim_leading_silence_pcm16(&pcm);
        assert!(started);
        let lead = lead.unwrap();
        assert!(lead.len() < pcm.len());
        let trail = trim_trailing_silence_pcm16(&lead).unwrap();
        assert!(trail.len() < lead.len());
    }
}
