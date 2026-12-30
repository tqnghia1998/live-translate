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
use tokio_tungstenite::tungstenite::handshake::client::Response;
use tokio_tungstenite::tungstenite::Message;

const SETUP_DEADLINE_SECS: u64 = 15;
const LEGACY_MAX_PAYLOAD_BYTES: usize = 2048;
pub(super) const LEGACY_GLOSSARY_NOTICE: &str =
    "This translation server did not advertise extended glossary support; your saved glossary was skipped. Upgrade the server to use large glossaries.";
pub(super) const UNVERIFIED_GLOSSARY_NOTICE: &str =
    "This translation server did not confirm glossary support; saved terms were sent but may be ignored unless the server is upgraded.";
const SKIPPED_GLOSSARY_SAVE_WARNING: &str =
    "Saved locally, but this translation server did not advertise extended glossary support so the large glossary was skipped for this session. Upgrade the server to apply it.";

pub(super) fn supports_glossary(response: &Response) -> bool {
    response
        .headers()
        .get("x-translation-glossary")
        .is_some_and(|value| value == "1")
}

pub(super) fn omit_oversized_glossary(frame: &mut serde_json::Value, supports_glossary: bool) -> bool {
    if !supports_glossary
        && frame
            .get("translationTerms")
            .and_then(|terms| terms.as_array())
            .is_some_and(|terms| !terms.is_empty())
        && frame.to_string().len() > LEGACY_MAX_PAYLOAD_BYTES
    {
        frame.as_object_mut().unwrap().remove("translationTerms");
        return true;
    }
    false
}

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
    supports_glossary: bool,
    glossary_skipped: bool,
    server_has_glossary: bool,
    reset_epoch: u64,
    lang_req_seq: u64,
    ws_tx: Option<mpsc::UnboundedSender<Message>>,
    cancel_tx: Option<tokio::sync::watch::Sender<bool>>,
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
            message: if self.ready { self.glossary_notice().map(str::to_string) } else { None },
        }));
    }

    fn glossary_notice(&self) -> Option<&'static str> {
        if self.supports_glossary {
            None
        } else if self.glossary_skipped {
            Some(LEGACY_GLOSSARY_NOTICE)
        } else {
            self.server_has_glossary.then_some(UNVERIFIED_GLOSSARY_NOTICE)
        }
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
                supports_glossary: false,
                glossary_skipped: false,
                server_has_glossary: false,
                reset_epoch: 0,
                lang_req_seq: 0,
                ws_tx: None,
                cancel_tx: None,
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
    ) -> Option<String> {
        let mut g = self.inner.lock();
        let mut patch = serde_json::Map::new();
        patch.insert("type".to_string(), serde_json::Value::String("configure".to_string()));
        if let Some(s) = tts_speed {
            let clamped = clamp_tts_speed(s);
            if (clamped - g.controls.tts_speed).abs() > 1e-6 || g.controls.speed_override.is_some() {
                g.controls.tts_speed = clamped;
                g.controls.speed_override = None;
                patch.insert("ttsSpeed".to_string(), serde_json::json!(clamped));
            }
        }
        if let Some(m) = multi_speaker_voices {
            if m != g.controls.multi_speaker_voices {
                g.controls.multi_speaker_voices = m;
                patch.insert("multiSpeakerVoices".to_string(), serde_json::json!(m));
            }
        }
        let mut warn_on_save = false;
        let mut standalone = None;
        if let Some(terms) = translation_terms {
            warn_on_save = !terms.is_empty();
            if terms != g.controls.translation_terms || g.glossary_skipped {
                g.controls.translation_terms = terms;
                if g.ws_tx.is_some() {
                    patch.insert("translationTerms".to_string(), serde_json::json!(g.controls.translation_terms));
                }
            }
        }
        let mut frame = serde_json::Value::Object(patch);
        if frame.get("translationTerms").is_some() {
            g.glossary_skipped = omit_oversized_glossary(&mut frame, g.supports_glossary);
            if g.glossary_skipped {
                if frame.as_object().unwrap().len() > 1 {
                    let terms_frame = serde_json::json!({
                        "type": "configure", "translationTerms": g.controls.translation_terms,
                    });
                    if terms_frame.to_string().len() <= LEGACY_MAX_PAYLOAD_BYTES {
                        standalone = Some(terms_frame);
                        g.glossary_skipped = false;
                    }
                }
                if g.glossary_skipped && g.server_has_glossary {
                    frame["translationTerms"] = serde_json::json!([]);
                }
            }
        }
        for frame in std::iter::once(frame).chain(standalone) {
            let has_terms = frame.get("translationTerms").and_then(|terms| terms.as_array())
                .map(|terms| !terms.is_empty());
            if frame.as_object().unwrap().len() > 1 && g.send_json(frame) {
                if let Some(has_terms) = has_terms {
                    g.server_has_glossary = has_terms;
                }
            }
        }
        if g.ready && warn_on_save && !g.supports_glossary {
            if g.glossary_skipped {
                return Some(SKIPPED_GLOSSARY_SAVE_WARNING.to_string());
            }
            if g.server_has_glossary {
                return Some(UNVERIFIED_GLOSSARY_NOTICE.to_string());
            }
        }
        None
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
        let (ws_url, mut start_payload) = {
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
            g.emit_status("connecting");
            (url, payload)
        };

        let (mut ws_stream, response) = tokio::time::timeout(
            Duration::from_secs(SETUP_DEADLINE_SECS),
            tokio_tungstenite::connect_async(&ws_url),
        )
        .await
        .map_err(|_| "Timed out connecting to translation server.".to_string())?
        .map_err(|e| format!("Could not connect to translation server: {e}"))?;

        let _ = match ws_stream.get_mut() {
            tokio_tungstenite::MaybeTlsStream::Plain(tcp) => tcp.set_nodelay(true),
            tokio_tungstenite::MaybeTlsStream::Rustls(tls) => tls.get_ref().0.set_nodelay(true),
            _ => Ok(()),
        };

        let (mut sink, mut stream) = ws_stream.split();
        let (ws_tx, mut ws_rx) = mpsc::unbounded_channel::<Message>();
        let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);

        {
            let mut g = self.inner.lock();
            g.supports_glossary = supports_glossary(&response);
            if !g.controls.translation_terms.is_empty() {
                start_payload["translationTerms"] = serde_json::json!(g.controls.translation_terms);
            }
            g.glossary_skipped = omit_oversized_glossary(&mut start_payload, g.supports_glossary);
            g.server_has_glossary = ws_tx.send(Message::Text(start_payload.to_string().into())).is_ok()
                && start_payload.get("translationTerms").is_some();
            g.ws_tx = Some(ws_tx.clone());
            if let Some(prev_cancel) = g.cancel_tx.replace(cancel_tx) {
                let _ = prev_cancel.send(true);
            }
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

            loop {
                let msg_res = tokio::select! {
                    _ = cancel_rx.changed() => break,
                    next = stream.next() => match next {
                        Some(m) => m,
                        None => break,
                    }
                };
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
                                    .is_some_and(|(pid, _)| msg_id.is_none() || msg_id == Some(*pid));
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
            g.server_has_glossary = false;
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
        if let Some(cancel) = g.cancel_tx.take() {
            let _ = cancel.send(true);
        }
        g.ws_tx = None;
        g.server_has_glossary = false;
        g.ready = false;
        if let Some((_, tx)) = g.pending_lang.take() {
            let _ = tx.send(Err("Translation stopped.".to_string()));
        }
        g.emit_status("disconnected");
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::tungstenite::{
        handshake::server::{Request, Response},
        protocol::WebSocketConfig,
    };
    use tokio_tungstenite::{accept_hdr_async_with_config, WebSocketStream};

    pub(in crate::share) fn large_glossary() -> Vec<TranslationTerm> {
        let terms: Vec<_> = (0..60)
            .map(|i| TranslationTerm {
                source: format!("glossary source term {i}"),
                target: format!("glossary translated term {i}"),
            })
            .collect();
        assert!(serde_json::to_vec(&terms).unwrap().len() > 2048);
        terms
    }

    pub(in crate::share) async fn accept(listener: TcpListener, modern: bool) -> WebSocketStream<TcpStream> {
        let (tcp, _) = listener.accept().await.unwrap();
        let config = WebSocketConfig::default().max_message_size(Some(if modern { 8192 } else { 2048 }));
        accept_hdr_async_with_config(
            tcp,
            move |_: &Request, mut response: Response| {
                if modern {
                    response.headers_mut().insert("X-Translation-Glossary", "1".parse().unwrap());
                }
                Ok(response)
            },
            Some(config),
        )
        .await
        .unwrap()
    }

    pub(in crate::share) async fn read_json(ws: &mut WebSocketStream<TcpStream>) -> serde_json::Value {
        let msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await.unwrap().unwrap().unwrap();
        serde_json::from_str(msg.to_text().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn remote_glossary_compatibility_start_and_configure() {
        for (modern, large) in [(false, false), (false, true), (true, true)] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let mut terms = large_glossary();
            if !large {
                terms.truncate(1);
            }
            let (event_tx, mut event_rx) = mpsc::unbounded_channel();
            let pipeline = RemoteTranslationPipeline::new(
                ServerCredentials { origin, token: "test".into() },
                SupportedLanguage::Vi,
                RemoteRuntimeControls {
                    tts_enabled: true,
                    raw_passthrough: false,
                    tts_speed: 1.0,
                    multi_speaker_voices: false,
                    speed_override: None,
                    translation_terms: terms.clone(),
                },
                event_tx,
            );
            let server = tokio::spawn(async move {
                let mut ws = accept(listener, modern).await;
                let start = read_json(&mut ws).await;
                ws.send(Message::Text(r#"{"type":"provider","status":"ready"}"#.into()))
                    .await.unwrap();
                let configure = read_json(&mut ws).await;
                (start, configure)
            });

            pipeline.start().await.unwrap();
            let PipelineEvent::Status(status) = event_rx.try_recv().unwrap() else { panic!("expected connecting status") };
            assert_eq!(status.state, "connecting");
            let PipelineEvent::Status(status) = event_rx.try_recv().unwrap() else { panic!("expected connected status") };
            assert_eq!(status.state, "connected");
            let skipped = !modern && large;
            assert_eq!(status.message.as_deref(), if skipped {
                Some(LEGACY_GLOSSARY_NOTICE)
            } else {
                (!modern).then_some(UNVERIFIED_GLOSSARY_NOTICE)
            });
            let mut updated = terms.clone();
            updated[0].target.push_str(" updated");
            let warning = pipeline.update_config(Some(1.2), None, Some(updated.clone()));
            assert_eq!(warning.as_deref(), if skipped {
                Some(SKIPPED_GLOSSARY_SAVE_WARNING)
            } else {
                (!modern).then_some(UNVERIFIED_GLOSSARY_NOTICE)
            });
            let (start, configure) = server.await.unwrap();
            assert_eq!(start["type"], "start");
            assert_eq!(configure["type"], "configure");
            assert_eq!(configure["ttsSpeed"], 1.2);
            if !skipped {
                assert_eq!(start["translationTerms"], serde_json::json!(terms));
                assert_eq!(configure["translationTerms"], serde_json::json!(updated));
            } else {
                assert!(start.get("translationTerms").is_none());
                assert!(configure.get("translationTerms").is_none());
            }
            pipeline.stop();
        }
    }

    #[tokio::test]
    async fn headerless_live_glossary_clears_stale_terms_and_splits_near_limit_updates() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let small = vec![large_glossary().remove(0)];
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let pipeline = RemoteTranslationPipeline::new(
            ServerCredentials { origin, token: "test".into() },
            SupportedLanguage::Vi,
            RemoteRuntimeControls {
                tts_enabled: true,
                raw_passthrough: false,
                tts_speed: 1.0,
                multi_speaker_voices: false,
                speed_override: None,
                translation_terms: small.clone(),
            },
            event_tx,
        );
        let mut near_limit = small.clone();
        let terms_frame = |terms: &[TranslationTerm]| serde_json::json!({
            "type": "configure", "translationTerms": terms,
        });
        near_limit[0].target.push_str(&"x".repeat(2048 - terms_frame(&small).to_string().len()));
        let near_limit_frame = terms_frame(&near_limit);
        assert_eq!(near_limit_frame.to_string().len(), 2048);
        let server = tokio::spawn(async move {
            let mut ws = accept(listener, false).await;
            assert_eq!(read_json(&mut ws).await["translationTerms"], serde_json::json!(small));
            ws.send(Message::Text(r#"{"type":"provider","status":"ready"}"#.into()))
                .await.unwrap();
            assert_eq!(read_json(&mut ws).await, serde_json::json!({
                "type": "configure", "translationTerms": [],
            }));
            assert_eq!(read_json(&mut ws).await, serde_json::json!({
                "type": "configure", "ttsSpeed": 1.2,
            }));
            assert_eq!(read_json(&mut ws).await, near_limit_frame);
        });

        pipeline.start().await.unwrap();
        event_rx.try_recv().unwrap();
        event_rx.try_recv().unwrap();
        let oversized = large_glossary();
        for _ in 0..2 {
            assert_eq!(
                pipeline.update_config(None, None, Some(oversized.clone())).as_deref(),
                Some(SKIPPED_GLOSSARY_SAVE_WARNING),
            );
        }
        assert_eq!(pipeline.inner.lock().controls.translation_terms, oversized);
        assert!(event_rx.try_recv().is_err(), "Save warning should not also emit a status event");
        assert_eq!(
            pipeline.update_config(Some(1.2), None, Some(near_limit.clone())).as_deref(),
            Some(UNVERIFIED_GLOSSARY_NOTICE),
        );
        server.await.unwrap();
        pipeline.stop();
    }
}
