use crate::config::{
    normalize_translation_terms, SupportedLanguage, TranslationTerm, CONTEXT_MAX_CHARS,
    ENDPOINT_LATENCY_ADJUSTMENT_LEVEL, INPUT_CHANNELS, INPUT_SAMPLE_RATE, KEEPALIVE_INTERVAL_MS,
    MAX_ENDPOINT_DELAY_MS, MAX_TRANSLATION_TERMS,
};
use crate::soniox::types::{
    SameLangWindowEvent, SpeakerSegmentEvent, TranscriptEvent, TranslatedFinalChunkEvent,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone)]
pub struct SttConnectOptions {
    pub api_key: String,
    pub target_language: SupportedLanguage,
    pub enable_speaker_diarization: bool,
    pub context_text: Option<String>,
    pub translation_terms: Vec<TranslationTerm>,
    pub model: String,
    pub ws_url: String,
}

#[derive(Debug)]
pub enum SttEvent {
    InputAudio { bytes: usize },
    SpeakerSegment(SpeakerSegmentEvent),
    SameLangWindow(SameLangWindowEvent),
    InputTranscript(TranscriptEvent),
    TranslatedFinalChunk(TranslatedFinalChunkEvent),
    OutputTranscript(TranscriptEvent),
    Endpoint,
    IdleTimeout(String),
    Error(String),
    Closed { manual: bool },
}

enum SttCommand {
    SendAudio(Vec<u8>),
    ResetSpeaker,
    Close,
}

#[derive(Debug, Deserialize)]
struct SttToken {
    text: Option<String>,
    is_final: Option<bool>,
    translation_status: Option<String>,
    language: Option<String>,
    speaker: Option<String>,
    start_ms: Option<f64>,
    end_ms: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct SttResponseMessage {
    tokens: Option<Vec<SttToken>>,
    #[allow(dead_code)]
    finished: Option<bool>,
    error_code: Option<i64>,
    error_message: Option<String>,
    error_type: Option<String>,
}

fn is_control_token(text: &str) -> bool {
    matches!(text.trim(), "<end>" | "<fin>" | "<eos>")
}

fn slice_context_tail(text: &str, max_chars: usize) -> String {
    if max_chars == 0 || text.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_string();
    }
    let mut start = chars.len() - max_chars;
    if start > 0 && !chars[start - 1].is_whitespace() && !chars[start].is_whitespace() {
        let window_end = chars.len().min(start + 40);
        if let Some(rel_ws) = chars[start..window_end].iter().position(|c| c.is_whitespace()) {
            let mut next = start + rel_ws;
            while next < chars.len() && chars[next].is_whitespace() {
                next += 1;
            }
            if next < chars.len() {
                start = next;
            }
        }
    }
    chars[start..].iter().collect::<String>().trim_start().to_string()
}

pub fn append_rolling_context(current: &str, chunk: &str) -> String {
    if chunk.is_empty() {
        return current.to_string();
    }
    let combined = format!("{}{}", current, chunk.replace("\r\n", "\n"));
    if combined.trim().is_empty() {
        return String::new();
    }
    slice_context_tail(&combined, CONTEXT_MAX_CHARS)
}

pub struct SonioxSttHandle {
    cmd_tx: mpsc::UnboundedSender<SttCommand>,
    ready: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl SonioxSttHandle {
    pub fn is_ready(&self) -> bool {
        self.ready.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn send_audio_frame(&self, pcm16k: Vec<u8>) -> bool {
        if !self.is_ready() || pcm16k.is_empty() {
            return false;
        }
        self.cmd_tx.send(SttCommand::SendAudio(pcm16k)).is_ok()
    }

    pub fn reset_speaker_state(&self) {
        let _ = self.cmd_tx.send(SttCommand::ResetSpeaker);
    }

    pub fn close(&self) {
        self.ready
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = self.cmd_tx.send(SttCommand::Close);
    }
}

pub async fn connect_soniox_stt(
    opts: SttConnectOptions,
    event_tx: mpsc::UnboundedSender<SttEvent>,
) -> Result<(SonioxSttHandle, u64, bool), String> {
    if opts.api_key.trim().is_empty() {
        return Err("Missing SONIOX_API_KEY. Set it in .env or Settings.".to_string());
    }

    let start = Instant::now();
    let mut req = opts
        .ws_url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("Invalid Soniox STT URL: {e}"))?;
    let auth_val = HeaderValue::from_str(&format!("Bearer {}", opts.api_key.trim()))
        .map_err(|e| format!("Invalid API key header: {e}"))?;
    req.headers_mut().insert("Authorization", auth_val);

    let (mut ws_stream, _) = tokio::time::timeout(
        Duration::from_secs(12),
        tokio_tungstenite::connect_async(req),
    )
    .await
    .map_err(|_| format!("Timed out connecting to Soniox STT ({})", opts.ws_url))?
    .map_err(|e| format!("Soniox STT connect error: {e}"))?;

    let handshake_ms = start.elapsed().as_millis().max(1) as u64;
    let tcp_nodelay = match ws_stream.get_mut() {
        tokio_tungstenite::MaybeTlsStream::Plain(tcp) => tcp.set_nodelay(true).is_ok(),
        tokio_tungstenite::MaybeTlsStream::Rustls(tls) => tls.get_ref().0.set_nodelay(true).is_ok(),
        _ => false,
    };

    // Build initial stt-rt-v6 config JSON
    let mut cfg = json!({
        "model": opts.model,
        "audio_format": "pcm_s16le",
        "sample_rate": INPUT_SAMPLE_RATE,
        "num_channels": INPUT_CHANNELS,
        "enable_endpoint_detection": true,
        "max_endpoint_delay_ms": MAX_ENDPOINT_DELAY_MS,
        "endpoint_latency_adjustment_level": ENDPOINT_LATENCY_ADJUSTMENT_LEVEL,
        "translation": {
            "type": "one_way",
            "target_language": opts.target_language.as_str()
        }
    });
    if opts.enable_speaker_diarization {
        cfg["enable_speaker_diarization"] = json!(true);
    }
    let clean_ctx = opts
        .context_text
        .as_deref()
        .map(|s| slice_context_tail(&s.replace("\r\n", "\n"), CONTEXT_MAX_CHARS).trim().to_string())
        .filter(|s| !s.is_empty());
    let clean_terms = normalize_translation_terms(&opts.translation_terms, MAX_TRANSLATION_TERMS);
    if clean_ctx.is_some() || !clean_terms.is_empty() {
        let mut ctx_obj = serde_json::Map::new();
        if let Some(t) = clean_ctx {
            ctx_obj.insert("text".to_string(), json!(t));
        }
        if !clean_terms.is_empty() {
            ctx_obj.insert("translation_terms".to_string(), json!(clean_terms));
        }
        cfg["context"] = serde_json::Value::Object(ctx_obj);
    }

    ws_stream
        .send(Message::Text(cfg.to_string().into()))
        .await
        .map_err(|e| format!("Failed sending Soniox STT config: {e}"))?;

    let ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<SttCommand>();
    let (ready_tx, _ready_rx) = oneshot::channel::<()>();
    let _ = ready_tx.send(());

    let handle = SonioxSttHandle {
        cmd_tx,
        ready: ready.clone(),
    };

    let target_language = opts.target_language;
    let diarization = opts.enable_speaker_diarization;

    tokio::spawn(async move {
        let (mut write, mut read) = ws_stream.split();
        let mut keepalive_interval = tokio::time::interval(Duration::from_millis(2000));
        let mut last_audio_sent = Instant::now();
        let mut last_known_speaker: Option<String> = None;
        let mut manual_close = false;

        loop {
            tokio::select! {
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(SttCommand::SendAudio(frame)) => {
                            let len = frame.len();
                            if write.send(Message::Binary(frame.into())).await.is_err() {
                                break;
                            }
                            last_audio_sent = Instant::now();
                            let _ = event_tx.send(SttEvent::InputAudio { bytes: len });
                        }
                        Some(SttCommand::ResetSpeaker) => {
                            last_known_speaker = None;
                        }
                        Some(SttCommand::Close) | None => {
                            manual_close = true;
                            let _ = write.send(Message::Binary(Vec::new().into())).await;
                            let _ = write.close().await;
                            break;
                        }
                    }
                }
                _ = keepalive_interval.tick() => {
                    if last_audio_sent.elapsed() >= Duration::from_millis(KEEPALIVE_INTERVAL_MS) {
                        if write.send(Message::Text(r#"{"type":"ping"}"#.into())).await.is_err() {
                            break;
                        }
                        last_audio_sent = Instant::now();
                    }
                }
                msg = read.next() => {
                    match msg {
                        Some(Ok(Message::Text(txt))) => {
                            if let Ok(parsed) = serde_json::from_str::<SttResponseMessage>(&txt) {
                                if handle_stt_message(
                                    parsed,
                                    target_language,
                                    diarization,
                                    &mut last_known_speaker,
                                    &event_tx,
                                ) {
                                    break;
                                }
                            }
                        }
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Err(e)) => {
                            if !manual_close {
                                let _ = event_tx.send(SttEvent::Error(format!("Soniox STT error: {e}")));
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        ready.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = event_tx.send(SttEvent::Closed { manual: manual_close });
    });

    Ok((handle, handshake_ms, tcp_nodelay))
}

/// Returns true if socket should close & reconnect.
fn handle_stt_message(
    msg: SttResponseMessage,
    target_language: SupportedLanguage,
    enable_diarization: bool,
    last_known_speaker: &mut Option<String>,
    event_tx: &mpsc::UnboundedSender<SttEvent>,
) -> bool {
    if msg.error_message.is_some() || msg.error_code.is_some() || msg.error_type.is_some() {
        if msg.error_code == Some(408) || msg.error_type.as_deref() == Some("request_timeout") {
            let _ = event_tx.send(SttEvent::IdleTimeout(
                msg.error_message.unwrap_or_else(|| "Request timeout.".into()),
            ));
            return true;
        }
        let err_text = msg
            .error_message
            .or(msg.error_type)
            .unwrap_or_else(|| format!("STT error {:?}", msg.error_code));
        let _ = event_tx.send(SttEvent::Error(format!("Soniox STT error: {err_text}")));
        let terminal = matches!(msg.error_code, Some(401 | 402 | 403));
        return !terminal;
    }

    let Some(tokens) = msg.tokens else {
        return false;
    };
    if tokens.is_empty() {
        return false;
    }

    let mut orig_final = String::new();
    let mut orig_interim = String::new();
    let mut first_orig_start: Option<f64> = None;
    let mut first_final_orig_start: Option<f64> = None;
    let mut trans_final = String::new();
    let mut trans_interim = String::new();
    let mut endpoint_reached = false;
    let mut last_final_orig_speaker: Option<String> = None;
    let mut last_orig_speaker: Option<String> = None;
    let mut last_trans_speaker: Option<String> = None;

    struct Seg {
        text: String,
        speaker: Option<String>,
        start_ms: Option<f64>,
        is_same_target_lang: bool,
    }
    let mut trans_segments: Vec<Seg> = Vec::new();
    let mut speaker_spans: Vec<SpeakerSegmentEvent> = Vec::new();
    let mut first_final_orig_by_speaker: HashMap<String, f64> = HashMap::new();

    let non_matching_fallback = if target_language == SupportedLanguage::En {
        SupportedLanguage::Zh
    } else {
        SupportedLanguage::En
    };

    let mut next_passthrough_new_sentence = false;
    let mut same_lang_saw_token = false;
    let mut same_lang_saw_final = false;
    let mut same_lang_start_ms: Option<f64> = None;
    let mut same_lang_end_ms: Option<f64> = None;

    for tok in tokens {
        let Some(text) = tok.text else { continue };
        if is_control_token(&text) {
            endpoint_reached = true;
            continue;
        }
        let status = tok.translation_status.as_deref().unwrap_or("original");
        let is_final = tok.is_final == Some(true);
        let tok_speaker = if enable_diarization {
            tok.speaker
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        } else {
            None
        };

        if status == "translation" {
            if is_final {
                let eff_sp = tok_speaker
                    .clone()
                    .or_else(|| last_trans_speaker.clone())
                    .or_else(|| last_final_orig_speaker.clone())
                    .or_else(|| last_known_speaker.clone());
                if let Some(sp) = &eff_sp {
                    last_trans_speaker = Some(sp.clone());
                    *last_known_speaker = Some(sp.clone());
                }
                trans_final.push_str(&text);
                if let Some(tail) = trans_segments.last_mut() {
                    if tail.speaker == eff_sp && !tail.is_same_target_lang {
                        tail.text.push_str(&text);
                    } else {
                        trans_segments.push(Seg {
                            text,
                            speaker: eff_sp,
                            start_ms: None,
                            is_same_target_lang: false,
                        });
                    }
                } else {
                    trans_segments.push(Seg {
                        text,
                        speaker: eff_sp,
                        start_ms: None,
                        is_same_target_lang: false,
                    });
                }
            } else {
                trans_interim.push_str(&text);
            }
        } else {
            if let Some(sp) = &tok_speaker {
                last_orig_speaker = Some(sp.clone());
                if is_final {
                    last_final_orig_speaker = Some(sp.clone());
                    *last_known_speaker = Some(sp.clone());
                }
            }
            if let Some(s_ms) = tok.start_ms.filter(|v| v.is_finite()) {
                if first_orig_start.map_or(true, |cur| s_ms < cur) {
                    first_orig_start = Some(s_ms);
                }
                if is_final && first_final_orig_start.map_or(true, |cur| s_ms < cur) {
                    first_final_orig_start = Some(s_ms);
                }
                if is_final {
                    if let Some(sp) = &tok_speaker {
                        first_final_orig_by_speaker
                            .entry(sp.clone())
                            .and_modify(|e| {
                                if s_ms < *e {
                                    *e = s_ms;
                                }
                            })
                            .or_insert(s_ms);
                        let end_ms = tok
                            .end_ms
                            .filter(|v| v.is_finite() && *v > s_ms)
                            .unwrap_or(s_ms + 120.0);
                        if let Some(prev) = speaker_spans.last_mut() {
                            if prev.speaker == *sp && s_ms - prev.end_ms <= 450.0 {
                                prev.start_ms = prev.start_ms.min(s_ms);
                                prev.end_ms = prev.end_ms.max(end_ms);
                            } else {
                                speaker_spans.push(SpeakerSegmentEvent {
                                    speaker: sp.clone(),
                                    start_ms: s_ms,
                                    end_ms,
                                });
                            }
                        } else {
                            speaker_spans.push(SpeakerSegmentEvent {
                                speaker: sp.clone(),
                                start_ms: s_ms,
                                end_ms,
                            });
                        }
                    }
                }
            }

            if is_final {
                orig_final.push_str(&text);
            } else {
                orig_interim.push_str(&text);
            }

            let has_lang_match = tok
                .language
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|l| SupportedLanguage::normalize(Some(l), non_matching_fallback) == target_language);
            let is_trailing_punct_on_passthrough = tok
                .language
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
                && trans_segments.last().is_some_and(|s| s.is_same_target_lang)
                && text.chars().all(|c| c.is_whitespace() || !c.is_alphanumeric());

            if status == "none" && (has_lang_match || is_trailing_punct_on_passthrough) {
                same_lang_saw_token = true;
                if is_final {
                    same_lang_saw_final = true;
                }
                if let Some(s_ms) = tok.start_ms.filter(|v| v.is_finite()) {
                    if same_lang_start_ms.map_or(true, |cur| s_ms < cur) {
                        same_lang_start_ms = Some(s_ms);
                    }
                    let t_end = tok
                        .end_ms
                        .filter(|v| v.is_finite() && *v > s_ms)
                        .unwrap_or(s_ms + 160.0);
                    if same_lang_end_ms.map_or(true, |cur| t_end > cur) {
                        same_lang_end_ms = Some(t_end);
                    }
                }
                if is_final {
                    let starts_new =
                        next_passthrough_new_sentence && text.chars().any(|c| c.is_alphanumeric());
                    if starts_new {
                        next_passthrough_new_sentence = false;
                    }
                    let eff_sp = tok_speaker
                        .clone()
                        .or_else(|| last_trans_speaker.clone())
                        .or_else(|| last_final_orig_speaker.clone())
                        .or_else(|| last_known_speaker.clone());
                    if let Some(sp) = &eff_sp {
                        last_trans_speaker = Some(sp.clone());
                        *last_known_speaker = Some(sp.clone());
                    }
                    trans_final.push_str(&text);
                    let tok_start = tok.start_ms.filter(|v| v.is_finite());
                    if !starts_new {
                        if let Some(tail) = trans_segments.last_mut() {
                            if tail.speaker == eff_sp && tail.is_same_target_lang {
                                tail.text.push_str(&text);
                                if tail.start_ms.is_none() {
                                    tail.start_ms = tok_start;
                                }
                            } else {
                                trans_segments.push(Seg {
                                    text: text.clone(),
                                    speaker: eff_sp,
                                    start_ms: tok_start,
                                    is_same_target_lang: true,
                                });
                            }
                        } else {
                            trans_segments.push(Seg {
                                text: text.clone(),
                                speaker: eff_sp,
                                start_ms: tok_start,
                                is_same_target_lang: true,
                            });
                        }
                    } else {
                        trans_segments.push(Seg {
                            text: text.clone(),
                            speaker: eff_sp,
                            start_ms: tok_start,
                            is_same_target_lang: true,
                        });
                    }
                    if text.trim_end().ends_with(['.', '!', '?', '。', '！', '？']) {
                        next_passthrough_new_sentence = true;
                    }
                } else {
                    trans_interim.push_str(&text);
                }
            }
        }
    }

    let active_dir = format!("to-{}", target_language.as_str());

    for span in speaker_spans {
        let _ = event_tx.send(SttEvent::SpeakerSegment(span));
    }

    if same_lang_saw_token {
        let _ = event_tx.send(SttEvent::SameLangWindow(SameLangWindowEvent {
            start_ms: same_lang_start_ms,
            end_ms: same_lang_end_ms,
            is_final: same_lang_saw_final,
        }));
    }

    if !orig_final.is_empty() || !orig_interim.is_empty() {
        let text = if !orig_final.is_empty() {
            orig_final.clone()
        } else {
            orig_interim.clone()
        };
        let _ = event_tx.send(SttEvent::InputTranscript(TranscriptEvent {
            is_final: !orig_final.is_empty() && orig_interim.is_empty(),
            final_text: orig_final,
            interim_text: orig_interim,
            text,
            direction: active_dir.clone(),
            speaker: last_final_orig_speaker.or(last_orig_speaker),
            first_token_start_ms: first_final_orig_start.or(first_orig_start),
            source_captured_at_ms: None,
            is_same_target_lang: None,
            latency_ms: None,
        }));
    }

    for seg in &trans_segments {
        if seg.text.is_empty() {
            continue;
        }
        let sp_start = seg
            .start_ms
            .or_else(|| {
                seg.speaker
                    .as_ref()
                    .and_then(|s| first_final_orig_by_speaker.get(s).copied())
            })
            .or(first_final_orig_start);
        let _ = event_tx.send(SttEvent::TranslatedFinalChunk(TranslatedFinalChunkEvent {
            text: seg.text.clone(),
            target_language,
            direction: active_dir.clone(),
            speaker: seg.speaker.clone(),
            source_start_ms: sp_start,
            is_same_target_lang: seg.is_same_target_lang,
        }));
    }

    if !trans_final.is_empty() || !trans_interim.is_empty() {
        let only_same = same_lang_saw_token
            && trans_segments.iter().all(|s| s.is_same_target_lang);
        let text = if !trans_final.is_empty() {
            trans_final.clone()
        } else {
            trans_interim.clone()
        };
        let _ = event_tx.send(SttEvent::OutputTranscript(TranscriptEvent {
            is_final: !trans_final.is_empty() && trans_interim.is_empty(),
            final_text: trans_final,
            interim_text: trans_interim,
            text,
            direction: active_dir,
            speaker: last_trans_speaker,
            first_token_start_ms: if only_same { same_lang_start_ms } else { None },
            source_captured_at_ms: None,
            is_same_target_lang: if only_same { Some(true) } else { None },
            latency_ms: None,
        }));
    }

    if endpoint_reached {
        let _ = event_tx.send(SttEvent::Endpoint);
    }

    false
}
