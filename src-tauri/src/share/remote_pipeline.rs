use crate::config::{clamp_tts_speed, SupportedLanguage, TranslationTerm, FRAME_BYTES};
use crate::share::protocol::{socket_url, ServerCredentials, PERSONAL_PATH};
use crate::soniox::types::{
    HandshakeTelemetry, PipelineEvent, PoolStatusEvent, TranscriptEvent, TranslatedAudioEvent,
};
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

const SETUP_DEADLINE_SECS: u64 = 15;

#[derive(Debug, Clone)]
pub struct RemoteRuntimeControls {
    pub tts_enabled: bool,
    pub raw_passthrough: bool,
    pub tts_speed: f64,
    pub multi_speaker_voices: bool,
    pub speed_override: Option<f64>,
    pub translation_terms: Vec<TranslationTerm>,
}

struct RemoteInner {
    credentials: ServerCredentials,
    language: SupportedLanguage,
    controls: RemoteRuntimeControls,
    ready: bool,
    reset_epoch: u64,
    lang_req_seq: u64,
    ws_tx: Option<mpsc::UnboundedSender<Message>>,
    pending_lang: Option<(u64, oneshot::Sender<Result<(), String>>)>,
    event_tx: mpsc::UnboundedSender<PipelineEvent>,
}

impl RemoteInner {
    fn emit_status(&self, state: &str) {
        let _ = self.event_tx.send(PipelineEvent::Status(PoolStatusEvent {
            target_language: self.language,
            state: state.to_string(),
            stt_connected: self.ready,
            tts_connected: self.ready,
            region_label: Some("server".to_string()),
            handshake_ms: None,
            message: None,
        }));
    }

    fn send_json(&self, val: serde_json::Value) -> bool {
        if let Some(tx) = &self.ws_tx {
            tx.send(Message::Text(val.to_string().into())).is_ok()
        } else {
            false
        }
    }
}

#[derive(Clone)]
pub struct RemoteTranslationPipeline {
    inner: Arc<Mutex<RemoteInner>>,
}

impl RemoteTranslationPipeline {
    pub fn new(
        credentials: ServerCredentials,
        language: SupportedLanguage,
        controls: RemoteRuntimeControls,
        event_tx: mpsc::UnboundedSender<PipelineEvent>,
    ) -> Self {
        Self {
            inner: Arc::new(Mutex::new(RemoteInner {
                credentials,
                language,
                controls,
                ready: false,
                reset_epoch: 0,
                lang_req_seq: 0,
                ws_tx: None,
                pending_lang: None,
                event_tx,
            })),
        }
    }

    pub fn is_warmed(&self) -> bool {
        self.inner.lock().ready
    }

    pub fn target_language(&self) -> SupportedLanguage {
        self.inner.lock().language
    }

    pub fn reset_speaker_voices(&self) {
        let mut g = self.inner.lock();
        g.reset_epoch += 1;
        let epoch = g.reset_epoch;
        g.send_json(serde_json::json!({ "type": "resetSpeakers", "epoch": epoch }));
    }

    pub fn mark_speech_onset(&self) {
        let g = self.inner.lock();
        if g.ready {
            g.send_json(serde_json::json!({ "type": "onset" }));
        }
    }

    pub fn set_cinema_raw_passthrough(&self, raw_passthrough: bool) {
        let mut g = self.inner.lock();
        g.controls.raw_passthrough = raw_passthrough;
        g.send_json(serde_json::json!({ "type": "configure", "rawPassthrough": raw_passthrough }));
    }

    pub fn set_tts_enabled(&self, tts_enabled: bool) {
        let mut g = self.inner.lock();
        g.controls.tts_enabled = tts_enabled;
        g.send_json(serde_json::json!({ "type": "configure", "ttsEnabled": tts_enabled }));
    }

    pub fn set_runtime_speed_override(&self, speed_override: Option<f64>) {
        let mut g = self.inner.lock();
        let val = speed_override.filter(|v| v.is_finite()).map(clamp_tts_speed);
        g.controls.speed_override = val;
        g.send_json(serde_json::json!({ "type": "configure", "speedOverride": val }));
    }

    pub fn update_config(
        &self,
        tts_speed: Option<f64>,
        multi_speaker_voices: Option<bool>,
        translation_terms: Option<Vec<TranslationTerm>>,
    ) {
        let mut g = self.inner.lock();
        let mut patch = serde_json::Map::new();
        patch.insert("type".to_string(), serde_json::Value::String("configure".to_string()));
        let mut any = false;
        if let Some(s) = tts_speed {
            let clamped = clamp_tts_speed(s);
            if (clamped - g.controls.tts_speed).abs() > 1e-6 || g.controls.speed_override.is_some() {
                g.controls.tts_speed = clamped;
                g.controls.speed_override = None;
                patch.insert("ttsSpeed".to_string(), serde_json::json!(clamped));
                any = true;
            }
        }
        if let Some(m) = multi_speaker_voices {
            if m != g.controls.multi_speaker_voices {
                g.controls.multi_speaker_voices = m;
                patch.insert("multiSpeakerVoices".to_string(), serde_json::json!(m));
                any = true;
            }
        }
        if let Some(terms) = translation_terms {
            if terms != g.controls.translation_terms {
                g.controls.translation_terms = terms.clone();
                patch.insert("translationTerms".to_string(), serde_json::json!(terms));
                any = true;
            }
        }
        if any {
            g.send_json(serde_json::Value::Object(patch));
        }
    }

    pub fn send_audio_frame(&self, frame: Vec<u8>) {
        if frame.len() != FRAME_BYTES {
            return;
        }
        let g = self.inner.lock();
        if !g.ready {
            return;
        }
        if let Some(tx) = &g.ws_tx {
            let mut packet = Vec::with_capacity(8 + FRAME_BYTES);
            let now_ms = chrono::Utc::now().timestamp_millis() as f64;
            packet.extend_from_slice(&now_ms.to_le_bytes());
            packet.extend_from_slice(&frame);
            let _ = tx.send(Message::Binary(packet.into()));
        }
    }

    pub async fn set_target_language(&self, language: SupportedLanguage) -> Result<(), String> {
        let (rx, id) = {
            let mut g = self.inner.lock();
            if g.language == language && g.pending_lang.is_none() {
                return Ok(());
            }
            if g.ws_tx.is_none() {
                g.language = language;
                return Ok(());
            }
            if let Some((_, old_tx)) = g.pending_lang.take() {
                let _ = old_tx.send(Err("Superseded by a newer language switch.".to_string()));
            }
            g.lang_req_seq += 1;
            let id = g.lang_req_seq;
            let (tx, rx) = oneshot::channel();
            g.pending_lang = Some((id, tx));
            if !g.send_json(serde_json::json!({
                "type": "setLanguage",
                "language": language.as_str(),
                "id": id
            })) {
                g.pending_lang = None;
                return Err("Translation server is not connected.".to_string());
            }
            (rx, id)
        };

        match tokio::time::timeout(Duration::from_secs(10), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Language switch cancelled.".to_string()),
            Err(_) => {
                let mut g = self.inner.lock();
                if g.pending_lang.as_ref().map(|(pid, _)| *pid) == Some(id) {
                    g.pending_lang = None;
                }
                Err("Timed out switching language on server.".to_string())
            }
        }
    }

    pub async fn start(&self) -> Result<(), String> {
        let (ws_url, start_payload) = {
            let g = self.inner.lock();
            if g.ready {
                return Ok(());
            }
            let url = socket_url(&g.credentials.origin, PERSONAL_PATH)?;
            let mut payload = serde_json::json!({
                "type": "start",
                "token": g.credentials.token,
                "language": g.language.as_str(),
                "epoch": g.reset_epoch,
                "ttsEnabled": g.controls.tts_enabled,
                "rawPassthrough": g.controls.raw_passthrough,
                "ttsSpeed": g.controls.tts_speed,
                "multiSpeakerVoices": g.controls.multi_speaker_voices,
            });
            if let Some(ov) = g.controls.speed_override {
                payload["speedOverride"] = serde_json::json!(ov);
            }
            if !g.controls.translation_terms.is_empty() {
                payload["translationTerms"] = serde_json::json!(g.controls.translation_terms);
            }
            g.emit_status("connecting");
            (url, payload)
        };

        let (ws_stream, _) = tokio::time::timeout(
            Duration::from_secs(SETUP_DEADLINE_SECS),
            tokio_tungstenite::connect_async(&ws_url),
        )
        .await
        .map_err(|_| "Timed out connecting to translation server.".to_string())?
        .map_err(|e| format!("Could not connect to translation server: {e}"))?;

        let (mut sink, mut stream) = ws_stream.split();
        let (ws_tx, mut ws_rx) = mpsc::unbounded_channel::<Message>();
        let _ = ws_tx.send(Message::Text(start_payload.to_string().into()));

        {
            let mut g = self.inner.lock();
            g.ws_tx = Some(ws_tx.clone());
        }

        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
        let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
        let this = self.clone();

        let writer = tokio::spawn(async move {
            while let Some(msg) = ws_rx.recv().await {
                if sink.send(msg).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        let ready_tx_task = ready_tx.clone();
        tokio::spawn(async move {
            let mut authenticated = false;
            let mut close_code: Option<u16> = None;
            let mut close_reason = String::new();

            while let Some(msg_res) = stream.next().await {
                match msg_res {
                    Ok(Message::Text(txt)) => {
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(txt.as_str()) else {
                            continue;
                        };
                        let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        match kind {
                            "provider" => {
                                let st = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
                                if st == "ready" {
                                    authenticated = true;
                                    {
                                        let mut g = this.inner.lock();
                                        g.ready = true;
                                        g.emit_status("connected");
                                    }
                                    if let Some(tx) = ready_tx_task.lock().take() {
                                        let _ = tx.send(Ok(()));
                                    }
                                } else if st == "unavailable" {
                                    if let Some(tx) = ready_tx_task.lock().take() {
                                        let _ = tx.send(Err("Server translation is unavailable.".to_string()));
                                    }
                                    let was_auth = authenticated;
                                    this.stop();
                                    if was_auth {
                                        let _ = this
                                            .inner
                                            .lock()
                                            .event_tx
                                            .send(PipelineEvent::Error("Server translation is unavailable.".to_string()));
                                    }
                                    break;
                                } else {
                                    let mut g = this.inner.lock();
                                    let was_ready = g.ready;
                                    g.ready = false;
                                    if was_ready {
                                        let _ = g.event_tx.send(PipelineEvent::Interrupted);
                                    }
                                    g.emit_status(if authenticated { "reconnecting" } else { "connecting" });
                                }
                            }
                            "language" => {
                                let mut g = this.inner.lock();
                                if let Some(lang_str) = val.get("language").and_then(|v| v.as_str()) {
                                    if let Some(l) = SupportedLanguage::from_str_opt(lang_str) {
                                        g.language = l;
                                    }
                                }
                                let msg_id = val.get("id").and_then(|v| v.as_u64());
                                let matches = g
                                    .pending_lang
                                    .as_ref()
                                    .map_or(false, |(pid, _)| msg_id.is_none() || msg_id == Some(*pid));
                                if matches {
                                    if let Some((_, tx)) = g.pending_lang.take() {
                                        if let Some(err) = val.get("error").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                                            let _ = tx.send(Err(err.to_string()));
                                        } else {
                                            let _ = tx.send(Ok(()));
                                        }
                                    }
                                }
                            }
                            "telemetry" => {
                                if let Some(t) = val.get("telemetry") {
                                    if let Ok(telem) = serde_json::from_value::<HandshakeTelemetry>(t.clone()) {
                                        let _ = this.inner.lock().event_tx.send(PipelineEvent::Telemetry(telem));
                                    }
                                }
                            }
                            "audio" => {
                                let g = this.inner.lock();
                                if !g.ready {
                                    continue;
                                }
                                if let Some(ep) = val.get("epoch").and_then(|v| v.as_u64()) {
                                    if ep != g.reset_epoch {
                                        continue;
                                    }
                                }
                                let Some(pcm_b64) = val.get("pcm").and_then(|v| v.as_str()) else {
                                    continue;
                                };
                                let Ok(pcm24k) = base64::engine::general_purpose::STANDARD.decode(pcm_b64) else {
                                    continue;
                                };
                                if pcm24k.is_empty() || pcm24k.len() % 2 != 0 {
                                    continue;
                                }
                                let latency_ms = val.get("sourceAt").and_then(|v| v.as_f64()).and_then(|sa| {
                                    let d = chrono::Utc::now().timestamp_millis() as f64 - sa;
                                    if (0.0..30000.0).contains(&d) {
                                        Some(d)
                                    } else {
                                        None
                                    }
                                });
                                let dir = val
                                    .get("direction")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.to_string())
                                    .unwrap_or_else(|| format!("auto→{}", g.language.as_str()));
                                let _ = g.event_tx.send(PipelineEvent::Audio(TranslatedAudioEvent {
                                    pcm24k,
                                    direction: dir,
                                    stream_id: val.get("streamId").and_then(|v| v.as_str()).map(|s| s.to_string()),
                                    is_first_chunk: val.get("phraseStart").and_then(|v| v.as_bool()).unwrap_or(false),
                                    text: val.get("text").and_then(|v| v.as_str()).map(|s| s.to_string()),
                                    latency_ms,
                                }));
                            }
                            "subtitle" => {
                                let g = this.inner.lock();
                                if !g.ready {
                                    continue;
                                }
                                if let Some(ep) = val.get("epoch").and_then(|v| v.as_u64()) {
                                    if ep != g.reset_epoch {
                                        continue;
                                    }
                                }
                                if let Ok(evt) = serde_json::from_value::<TranscriptEvent>(val.clone()) {
                                    let is_source = val.get("kind").and_then(|v| v.as_str()) == Some("source");
                                    let _ = g.event_tx.send(if is_source {
                                        PipelineEvent::InputTranscript(evt)
                                    } else {
                                        PipelineEvent::OutputTranscript(evt)
                                    });
                                }
                            }
                            "same-language" => {
                                let g = this.inner.lock();
                                if !g.ready {
                                    continue;
                                }
                                if let Some(ep) = val.get("epoch").and_then(|v| v.as_u64()) {
                                    if ep != g.reset_epoch {
                                        continue;
                                    }
                                }
                                if let (Some(sw), Some(ew)) = (
                                    val.get("startWallMs").and_then(|v| v.as_f64()),
                                    val.get("endWallMs").and_then(|v| v.as_f64()),
                                ) {
                                    let _ = g.event_tx.send(PipelineEvent::SameLangWindow {
                                        start_wall_ms: sw,
                                        end_wall_ms: ew,
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        let _ = ws_tx.send(Message::Pong(payload));
                    }
                    Ok(Message::Close(frame)) => {
                        if let Some(cf) = frame {
                            close_code = Some(cf.code.into());
                            close_reason = cf.reason.to_string();
                        }
                        break;
                    }
                    Err(_) => break,
                    _ => {}
                }
            }

            writer.abort();
            let err_msg = match close_code {
                Some(1008) => "Server access token was rejected.".to_string(),
                Some(1013) => "Translation server is at capacity.".to_string(),
                Some(1000) if !close_reason.is_empty() => close_reason,
                _ => "Translation server disconnected.".to_string(),
            };
            if let Some(tx) = ready_tx_task.lock().take() {
                let _ = tx.send(Err(err_msg.clone()));
            }
            let mut g = this.inner.lock();
            if let Some((_, tx)) = g.pending_lang.take() {
                let _ = tx.send(Err(err_msg.clone()));
            }
            let still_active = g.ws_tx.is_some();
            g.ws_tx = None;
            g.ready = false;
            g.emit_status("disconnected");
            if still_active && authenticated {
                let _ = g.event_tx.send(PipelineEvent::Error(err_msg));
            }
        });

        match tokio::time::timeout(Duration::from_secs(SETUP_DEADLINE_SECS), ready_rx).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(e))) => {
                self.stop();
                Err(e)
            }
            Ok(Err(_)) => {
                self.stop();
                Err("Translation server disconnected.".to_string())
            }
            Err(_) => {
                self.stop();
                Err("Timed out waiting for translation server readiness.".to_string())
            }
        }
    }

    pub fn stop(&self) {
        let mut g = self.inner.lock();
        g.ws_tx = None;
        g.ready = false;
        if let Some((_, tx)) = g.pending_lang.take() {
            let _ = tx.send(Err("Translation stopped.".to_string()));
        }
        g.emit_status("disconnected");
    }
}
