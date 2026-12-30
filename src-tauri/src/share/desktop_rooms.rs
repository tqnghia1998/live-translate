use crate::audio::app_discovery::list_audio_apps;
use crate::audio::process_tap::{ProcessTap, TapEvent, TapFormat};
use crate::audio::resampler::AudioResampler;
use crate::audio::vad::SilenceGate;
use crate::config::{SupportedLanguage, TranslationTerm};
use crate::share::protocol::{
    room_id_re, socket_url, token_re, RoomAccess, RoomInvite, ServerCredentials, HEARTBEAT_MS,
    STREAM_PATH,
};
use crate::share::remote_pipeline::{
    omit_oversized_glossary, supports_glossary, LEGACY_GLOSSARY_NOTICE, UNVERIFIED_GLOSSARY_NOTICE,
};
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::share::remote_pipeline::tests::{accept, large_glossary, read_json};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn remote_glossary_compatibility_create() {
        for (modern, large) in [(false, false), (false, true), (true, true)] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let mut terms = large_glossary();
            if !large {
                terms.truncate(1);
            }
            let (event_tx, _) = mpsc::unbounded_channel();
            let rooms = DesktopRooms::new(event_tx, Arc::new(|| false));
            let server = tokio::spawn(async move {
                let mut ws = accept(listener, modern).await;
                let create = read_json(&mut ws).await;
                ws.send(Message::Text(serde_json::json!({
                    "type": "created",
                    "room": "room_1234567890123456",
                    "ownerToken": "owner_12345678901234567890",
                    "listenerToken": "listener_12345678901234567890",
                    "languages": ["vi"],
                }).to_string().into())).await.unwrap();
                create
            });

            let access = rooms.create(
                ServerCredentials { origin, token: "test".into() },
                vec![SupportedLanguage::Vi],
                terms.clone(),
            ).await.unwrap();
            assert_eq!(access.languages, vec![SupportedLanguage::Vi]);
            let skipped = !modern && large;
            assert_eq!(
                rooms.inner.lock().snapshot().notice.as_deref(),
                if skipped {
                    Some(LEGACY_GLOSSARY_NOTICE)
                } else {
                    (!modern).then_some(UNVERIFIED_GLOSSARY_NOTICE)
                }
            );
            let create = server.await.unwrap();
            assert_eq!(create["type"], "create");
            if !skipped {
                assert_eq!(create["translationTerms"], serde_json::json!(terms));
            } else {
                assert!(create.get("translationTerms").is_none());
            }
        }
    }

    #[tokio::test]
    async fn owned_glossary_notice_survives_room_state_updates_until_ended() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (event_tx, mut events) = mpsc::unbounded_channel();
        let rooms = DesktopRooms::new(event_tx, Arc::new(|| false));
        let server = tokio::spawn(async move {
            let mut ws = accept(listener, false).await;
            assert_eq!(read_json(&mut ws).await["type"], "join");
            for state in ["waiting", "live", "ended"] {
                ws.send(Message::Text(
                    serde_json::json!({ "type": "state", "state": state }).to_string().into(),
                )).await.unwrap();
            }
        });
        {
            let mut g = rooms.inner.lock();
            g.owned = Some(RoomAccess {
                origin: origin.clone(),
                room: "room_1234567890123456".into(),
                languages: vec![SupportedLanguage::Vi],
                owner_token: "owner_12345678901234567890".into(),
                listener_token: "listener_12345678901234567890".into(),
                publisher_token: "publisher_12345678901234567890".into(),
            });
            g.owned_glossary_notice = Some(LEGACY_GLOSSARY_NOTICE);
        }
        rooms.join(RoomInvite {
            origin,
            room: "room_1234567890123456".into(),
            language: SupportedLanguage::Vi,
            token: "listener_12345678901234567890".into(),
            role: "listen".into(),
        });

        for state in ["disconnected", "connecting", "waiting", "live", "ended"] {
            loop {
                let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
                    .await.unwrap().unwrap();
                if let RoomEvent::State(snapshot) = event {
                    assert_eq!(snapshot.state, state);
                    assert_eq!(
                        snapshot.notice.as_deref(),
                        (state != "ended").then_some(LEGACY_GLOSSARY_NOTICE)
                    );
                    break;
                }
            }
        }
        server.await.unwrap();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSnapshot {
    pub language: Option<SupportedLanguage>,
    pub owned_language: Option<SupportedLanguage>,
    pub languages: Vec<SupportedLanguage>,
    pub has_owned_room: bool,
    pub hosting: bool,
    pub state: String,    // "disconnected" | "connecting" | "waiting" | "live" | "ended"
    pub provider: String, // "connecting" | "ready" | "unavailable"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RoomAudio {
    pub pcm24k: Vec<u8>,
    pub phrase_start: bool,
    pub text: Option<String>,
    pub latency_ms: Option<f64>,
}

#[derive(Debug, Clone)]
pub enum RoomEvent {
    State(RoomSnapshot),
    ResetPlayback,
    Audio(RoomAudio),
    SameLangWindow { start_wall_ms: f64, end_wall_ms: f64 },
    PublisherPcm { pcm: Vec<u8>, format: TapFormat },
}

async fn request_stream(
    origin: &str,
    mut first: serde_json::Value,
    expect_type: &str,
    second: Option<serde_json::Value>,
    translation_terms: &[TranslationTerm],
) -> Result<(serde_json::Value, Option<&'static str>), String> {
    let url = socket_url(origin, STREAM_PATH)?;
    let (mut ws, response) = tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(&url))
        .await
        .map_err(|_| "Timed out connecting to room server.".to_string())?
        .map_err(|e| format!("Could not connect to room server: {e}"))?;
    let _ = match ws.get_mut() {
        tokio_tungstenite::MaybeTlsStream::Plain(tcp) => tcp.set_nodelay(true),
        tokio_tungstenite::MaybeTlsStream::Rustls(tls) => tls.get_ref().0.set_nodelay(true),
        _ => Ok(()),
    };

    if !translation_terms.is_empty() {
        first["translationTerms"] = serde_json::json!(translation_terms);
    }
    let supported = supports_glossary(&response);
    let glossary_notice = if omit_oversized_glossary(&mut first, supported) {
        Some(LEGACY_GLOSSARY_NOTICE)
    } else {
        (!supported && !translation_terms.is_empty()).then_some(UNVERIFIED_GLOSSARY_NOTICE)
    };
    let (mut sink, mut stream) = ws.split();
    sink.send(Message::Text(first.to_string().into()))
        .await
        .map_err(|e| format!("Room request failed: {e}"))?;
    if let Some(msg2) = second {
        sink.send(Message::Text(msg2.to_string().into()))
            .await
            .map_err(|e| format!("Room request failed: {e}"))?;
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, stream.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(txt.as_str()) {
                    if val.get("type").and_then(|v| v.as_str()) == Some(expect_type) {
                        let _ = sink.close().await;
                        return Ok((val, glossary_notice));
                    }
                    if val.get("type").and_then(|v| v.as_str()) == Some("error") {
                        let msg = val
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Room server rejected request.")
                            .to_string();
                        return Err(msg);
                    }
                }
            }
            Ok(Some(Ok(Message::Close(cf)))) => {
                let reason = cf
                    .map(|c| c.reason.to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Room server closed connection.".to_string());
                return Err(reason);
            }
            Ok(Some(Err(e))) => return Err(format!("Room server error: {e}")),
            Ok(None) => return Err("Room server disconnected.".to_string()),
            Err(_) => return Err("Timed out waiting for room server.".to_string()),
            _ => {}
        }
    }
    Err("Timed out waiting for room server.".to_string())
}

struct RoomsInner {
    owned: Option<RoomAccess>,
    owned_glossary_notice: Option<&'static str>,
    invite: Option<RoomInvite>,
    languages: Vec<SupportedLanguage>,
    ws_tx: Option<mpsc::UnboundedSender<Message>>,
    cancel_tx: Option<tokio::sync::watch::Sender<bool>>,
    conn_seq: u64,
    phase: u64,
    generation: Option<u32>,
    state: String,
    provider: String,
    hosting: bool,
    source: Option<String>,
    source_pid: Option<u32>,
    notice: Option<String>,
    device: String,
    skip_phrase: bool,
    tap: Arc<tokio::sync::Mutex<ProcessTap>>,
    should_mute_publisher_tap: Arc<dyn Fn() -> bool + Send + Sync>,
    event_tx: mpsc::UnboundedSender<RoomEvent>,
}

impl RoomsInner {
    fn snapshot(&self) -> RoomSnapshot {
        RoomSnapshot {
            language: self
                .invite
                .as_ref()
                .map(|i| i.language)
                .or_else(|| self.owned.as_ref().and_then(|o| o.languages.first().copied())),
            owned_language: self.owned.as_ref().and_then(|o| o.languages.first().copied()),
            languages: if !self.languages.is_empty() {
                self.languages.clone()
            } else {
                self.owned
                    .as_ref()
                    .map(|o| o.languages.clone())
                    .unwrap_or_default()
            },
            has_owned_room: self.owned.is_some(),
            hosting: self.hosting,
            state: self.state.clone(),
            provider: self.provider.clone(),
            source: self.source.clone(),
            notice: self.notice.clone().or_else(|| self.owned_glossary_notice.map(str::to_string)),
        }
    }

    fn clear_ended_room_glossary_notice(&mut self) {
        if let (Some(owned), Some(invite)) = (&self.owned, &self.invite) {
            if owned.room == invite.room && owned.origin == invite.origin {
                self.owned_glossary_notice = None;
            }
        }
    }

    fn emit_changed(&self) {
        let _ = self.event_tx.send(RoomEvent::State(self.snapshot()));
    }

    fn reset_playback(&mut self) {
        self.skip_phrase = true;
        let _ = self.event_tx.send(RoomEvent::ResetPlayback);
    }

    fn release_tap(&mut self) {
        if let Ok(mut tap) = self.tap.try_lock() {
            tap.emergency_restore_sync();
        } else {
            let tap = self.tap.clone();
            tokio::spawn(async move {
                tap.lock().await.emergency_restore_sync();
            });
        }
        self.hosting = false;
        self.source = None;
        self.source_pid = None;
    }

    fn disconnect(&mut self) {
        self.conn_seq += 1;
        if let Some(cancel) = self.cancel_tx.take() {
            let _ = cancel.send(true);
        }
        self.ws_tx = None;
        self.generation = None;
        self.reset_playback();
    }
}

#[derive(Clone)]
pub struct DesktopRooms {
    inner: Arc<Mutex<RoomsInner>>,
}

impl DesktopRooms {
    pub fn new(
        event_tx: mpsc::UnboundedSender<RoomEvent>,
        should_mute_publisher_tap: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Self {
        let mut dev_bytes = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut dev_bytes);
        Self {
            inner: Arc::new(Mutex::new(RoomsInner {
                owned: None,
                owned_glossary_notice: None,
                invite: None,
                languages: Vec::new(),
                ws_tx: None,
                cancel_tx: None,
                conn_seq: 0,
                phase: 0,
                generation: None,
                state: "disconnected".to_string(),
                provider: "connecting".to_string(),
                hosting: false,
                source: None,
                source_pid: None,
                notice: None,
                device: hex::encode(dev_bytes),
                skip_phrase: true,
                tap: Arc::new(tokio::sync::Mutex::new(ProcessTap::new())),
                should_mute_publisher_tap,
                event_tx,
            })),
        }
    }

    pub fn is_joined(&self) -> bool {
        self.inner.lock().invite.is_some()
    }

    pub fn has_owned_room(&self) -> bool {
        self.inner.lock().owned.is_some()
    }

    pub fn is_hosting(&self) -> bool {
        self.inner.lock().hosting
    }

    pub fn get_owned_room(&self) -> Option<RoomAccess> {
        self.inner.lock().owned.clone()
    }

    pub fn snapshot(&self) -> RoomSnapshot {
        self.inner.lock().snapshot()
    }

    pub fn set_capture_muted(&self, muted: bool) {
        let tap = self.inner.lock().tap.clone();
        let locked = if let Ok(mut t) = tap.try_lock() {
            if t.is_capturing() {
                t.set_original_muted(muted);
            }
            true
        } else {
            false
        };
        if !locked {
            tokio::spawn(async move {
                let mut t = tap.lock().await;
                if t.is_capturing() {
                    t.set_original_muted(muted);
                }
            });
        }
    }

    pub async fn create(
        &self,
        credentials: ServerCredentials,
        languages: Vec<SupportedLanguage>,
        translation_terms: Vec<TranslationTerm>,
    ) -> Result<RoomAccess, String> {
        let revision = self.inner.lock().phase;
        let lang_strs: Vec<&str> = languages.iter().map(|l| l.as_str()).collect();
        let req_payload = serde_json::json!({
            "type": "create",
            "token": credentials.token,
            "languages": lang_strs,
        });
        let (data, glossary_notice) = request_stream(
            &credentials.origin,
            req_payload,
            "created",
            None,
            &translation_terms,
        )
        .await?;

        let room = data.get("room").and_then(|v| v.as_str()).unwrap_or("");
        let owner_token = data.get("ownerToken").and_then(|v| v.as_str()).unwrap_or("");
        let listener_token = data.get("listenerToken").and_then(|v| v.as_str()).unwrap_or("");
        let publisher_token = data
            .get("publisherToken")
            .and_then(|v| v.as_str())
            .unwrap_or(owner_token);
        let accepted: Vec<SupportedLanguage> = data
            .get("languages")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().and_then(SupportedLanguage::from_str_opt))
                    .collect()
            })
            .unwrap_or_default();

        if !room_id_re().is_match(room)
            || !token_re().is_match(owner_token)
            || !token_re().is_match(listener_token)
            || accepted.is_empty()
        {
            return Err("Invalid room response.".to_string());
        }

        let mut g = self.inner.lock();
        if g.phase != revision {
            return Err("Room creation was superseded.".to_string());
        }
        let access = RoomAccess {
            origin: credentials.origin,
            room: room.to_string(),
            languages: accepted.clone(),
            owner_token: owner_token.to_string(),
            listener_token: listener_token.to_string(),
            publisher_token: publisher_token.to_string(),
        };
        g.owned = Some(access.clone());
        g.owned_glossary_notice = glossary_notice;
        g.languages = accepted;
        g.notice = None;
        g.emit_changed();
        Ok(access)
    }

    pub async fn start_hosting(
        &self,
        pid: u32,
        language: Option<SupportedLanguage>,
    ) -> Result<(), String> {
        let (owned, revision) = {
            let mut g = self.inner.lock();
            let owned = g.owned.clone().ok_or("Create a room first.")?;
            g.phase += 1;
            (owned, g.phase)
        };
        let target_lang = language
            .filter(|l| owned.languages.contains(l))
            .unwrap_or(owned.languages[0]);

        let apps = list_audio_apps(None, false).await.unwrap_or_default();
        if self.inner.lock().phase != revision {
            return Ok(());
        }
        let Some(source) = apps.into_iter().find(|a| a.pid == pid) else {
            return Err("Select the call app, not Live Translator.".to_string());
        };
        let lower_name = source.name.to_lowercase();
        if source.pid == std::process::id()
            || lower_name.contains("live translator")
            || lower_name.contains("electron")
        {
            return Err("Select the call app, not Live Translator.".to_string());
        }

        self.stop_session();
        {
            let mut g = self.inner.lock();
            g.invite = Some(RoomInvite {
                origin: owned.origin.clone(),
                room: owned.room.clone(),
                language: target_lang,
                token: owned.listener_token.clone(),
                role: "listen".to_string(),
            });
            g.languages = owned.languages.clone();
            g.source = Some(source.name);
            g.source_pid = Some(pid);
            g.hosting = true;
            g.notice = None;
        }
        self.connect(Some((pid, owned.owner_token)));
        Ok(())
    }

    pub fn join(&self, invite: RoomInvite) {
        self.stop_session();
        {
            let mut g = self.inner.lock();
            g.languages = vec![invite.language];
            g.invite = Some(invite);
        }
        self.connect(None);
    }

    pub fn select(&self, language: SupportedLanguage) -> Result<(), String> {
        let publish_args = {
            let mut g = self.inner.lock();
            if g.invite.is_none() || !g.languages.contains(&language) {
                return Err("Unknown room language.".to_string());
            }
            if let Some(inv) = g.invite.as_mut() {
                inv.language = language;
            }
            if g.hosting {
                if let (Some(pid), Some(owned)) = (g.source_pid, g.owned.clone()) {
                    g.disconnect();
                    Some((pid, owned.owner_token))
                } else {
                    None
                }
            } else {
                let inv = g.invite.clone().unwrap();
                drop(g);
                self.join(inv);
                return Ok(());
            }
        };
        self.connect(publish_args);
        Ok(())
    }

    pub fn stop_session(&self) {
        let mut g = self.inner.lock();
        g.phase += 1;
        g.invite = None;
        g.release_tap();
        g.disconnect();
        g.state = "disconnected".to_string();
        g.provider = "connecting".to_string();
        g.notice = None;
        g.emit_changed();
    }

    pub fn leave(&self) {
        self.stop_session();
    }

    pub fn link(&self) -> Result<String, String> {
        let g = self.inner.lock();
        if let Some(owned) = &g.owned {
            let lang = g
                .invite
                .as_ref()
                .map(|i| i.language)
                .unwrap_or(owned.languages[0]);
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("room", &owned.room)
                .append_pair("language", lang.as_str())
                .append_pair("token", &owned.listener_token)
                .append_pair("role", "listen")
                .finish();
            return Ok(format!("{}/#{}", owned.origin, query));
        }
        if let Some(inv) = &g.invite {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("room", &inv.room)
                .append_pair("language", inv.language.as_str())
                .append_pair("token", &inv.token)
                .append_pair("role", "listen")
                .finish();
            return Ok(format!("{}/#{}", inv.origin, query));
        }
        Err("No active room link to copy.".to_string())
    }

    pub async fn end_owned_room(&self) {
        let owned = {
            let mut g = self.inner.lock();
            let o = g.owned.take();
            g.owned_glossary_notice = None;
            g.languages.clear();
            o
        };
        self.stop_session();
        if let Some(owned) = owned {
            for lang in owned.languages {
                let _ = request_stream(
                    &owned.origin,
                    serde_json::json!({
                        "type": "join",
                        "role": "owner",
                        "room": owned.room,
                        "language": lang.as_str(),
                        "token": owned.owner_token,
                    }),
                    "ack",
                    Some(serde_json::json!({ "type": "end" })),
                    &[],
                )
                .await;
            }
        }
    }

    fn connect(&self, publish: Option<(u32, String)>) {
        let (invite, device, conn_seq) = {
            let mut g = self.inner.lock();
            let Some(inv) = g.invite.clone() else { return; };
            g.conn_seq += 1;
            let seq = g.conn_seq;
            g.state = "connecting".to_string();
            g.provider = "connecting".to_string();
            g.emit_changed();
            (inv, g.device.clone(), seq)
        };

        let this = self.clone();
        tokio::spawn(async move {
            let Ok(ws_url) = socket_url(&invite.origin, STREAM_PATH) else {
                return;
            };
            let ws_res = tokio::time::timeout(
                Duration::from_secs(12),
                tokio_tungstenite::connect_async(&ws_url),
            )
            .await;
            let Ok(Ok((mut ws_stream, _))) = ws_res else {
                this.handle_disconnect(conn_seq, None, publish);
                return;
            };
            let _ = match ws_stream.get_mut() {
                tokio_tungstenite::MaybeTlsStream::Plain(tcp) => tcp.set_nodelay(true),
                tokio_tungstenite::MaybeTlsStream::Rustls(tls) => tls.get_ref().0.set_nodelay(true),
                _ => Ok(()),
            };

            let (mut sink, mut stream) = ws_stream.split();
            let (ws_tx, mut ws_rx) = mpsc::unbounded_channel::<Message>();
            let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);

            let join_msg = if let Some((_, ref pub_token)) = publish {
                serde_json::json!({
                    "type": "join",
                    "room": invite.room,
                    "language": invite.language.as_str(),
                    "role": "publish",
                    "token": pub_token,
                    "device": device,
                    "speaking": "target-language",
                    "consent": true,
                })
            } else {
                serde_json::json!({
                    "type": "join",
                    "room": invite.room,
                    "language": invite.language.as_str(),
                    "role": "listen",
                    "token": invite.token,
                })
            };
            let _ = ws_tx.send(Message::Text(join_msg.to_string().into()));

            {
                let mut g = this.inner.lock();
                if g.conn_seq != conn_seq {
                    return;
                }
                g.ws_tx = Some(ws_tx.clone());
                if let Some(prev_cancel) = g.cancel_tx.replace(cancel_tx) {
                    let _ = prev_cancel.send(true);
                }
            }

            let writer = tokio::spawn(async move {
                while let Some(msg) = ws_rx.recv().await {
                    if sink.send(msg).await.is_err() {
                        break;
                    }
                }
                let _ = sink.close().await;
            });

            let lease: Arc<Mutex<Option<u32>>> = Arc::new(Mutex::new(None));
            let sequence = Arc::new(std::sync::atomic::AtomicU32::new(0));
            let resampler_slot: Arc<Mutex<Option<AudioResampler>>> = Arc::new(Mutex::new(None));
            let gate_slot: Arc<Mutex<SilenceGate>> =
                Arc::new(Mutex::new(SilenceGate::new(true)));
            let tap_started = Arc::new(std::sync::atomic::AtomicBool::new(false));

            // Heartbeat for publisher
            let hb_task = publish.as_ref().map(|_| {
                let ws_tx_hb = ws_tx.clone();
                let lease_hb = lease.clone();
                let this_hb = this.clone();
                tokio::spawn(async move {
                    let mut iv = tokio::time::interval(Duration::from_millis(HEARTBEAT_MS));
                    loop {
                        iv.tick().await;
                        if this_hb.inner.lock().conn_seq != conn_seq {
                            break;
                        }
                        let gen = *lease_hb.lock();
                        let _ = ws_tx_hb.send(Message::Text(
                            serde_json::json!({ "type": "heartbeat", "generation": gen })
                                .to_string()
                                .into(),
                        ));
                    }
                })
            });

            let mut close_code: Option<u16> = None;

            loop {
                let msg_res = tokio::select! {
                    _ = cancel_rx.changed() => break,
                    next = stream.next() => match next {
                        Some(m) => m,
                        None => break,
                    }
                };
                if this.inner.lock().conn_seq != conn_seq {
                    break;
                }
                match msg_res {
                    Ok(Message::Ping(p)) => {
                        let _ = ws_tx.send(Message::Pong(p));
                    }
                    Ok(Message::Close(cf)) => {
                        close_code = cf.map(|c| c.code.into());
                        break;
                    }
                    Ok(Message::Text(txt)) => {
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(txt.as_str()) else {
                            continue;
                        };
                        let mtype = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        match mtype {
                            "joined" => {
                                if let Some(arr) = val.get("languages").and_then(|v| v.as_array()) {
                                    let langs: Vec<SupportedLanguage> = arr
                                        .iter()
                                        .filter_map(|v| {
                                            v.as_str().and_then(SupportedLanguage::from_str_opt)
                                        })
                                        .collect();
                                    if !langs.is_empty() && langs.contains(&invite.language) {
                                        let mut g = this.inner.lock();
                                        g.languages = langs;
                                        g.emit_changed();
                                    }
                                }
                                if let Some((pub_pid, _)) = publish {
                                    if !tap_started.swap(true, std::sync::atomic::Ordering::SeqCst) {
                                        let (tap, muted) = {
                                            let g = this.inner.lock();
                                            (g.tap.clone(), (g.should_mute_publisher_tap)())
                                        };
                                        let (tap_tx, mut tap_rx) = mpsc::unbounded_channel::<TapEvent>();
                                        let ws_tx_p = ws_tx.clone();
                                        let lease_p = lease.clone();
                                        let seq_p = sequence.clone();
                                        let resampler_p = resampler_slot.clone();
                                        let gate_p = gate_slot.clone();
                                        let this_p = this.clone();
                                        tokio::spawn(async move {
                                            let start_res = {
                                                let mut t = tap.lock().await;
                                                t.start_capture(None, pub_pid, muted, tap_tx).await
                                            };
                                            match start_res {
                                                Ok(mut fmt) => {
                                                    if this_p.inner.lock().conn_seq != conn_seq {
                                                        tap.lock().await.stop_capture();
                                                        return;
                                                    }
                                                    *resampler_p.lock() = Some(AudioResampler::new(
                                                        fmt.sample_rate,
                                                        fmt.channels,
                                                        fmt.sample_format(),
                                                    ));
                                                    gate_p.lock().reset();
                                                    let _ = ws_tx_p.send(Message::Text(
                                                        r#"{"type":"available"}"#.to_string().into(),
                                                    ));
                                                    this_p.inner.lock().emit_changed();

                                                    while let Some(ev) = tap_rx.recv().await {
                                                        if this_p.inner.lock().conn_seq != conn_seq {
                                                            break;
                                                        }
                                                        match ev {
                                                            TapEvent::FormatChanged { sample_rate, channels, format } => {
                                                                fmt.sample_rate = sample_rate;
                                                                fmt.channels = channels;
                                                                fmt.format = format.as_str().to_string();
                                                                *resampler_p.lock() = Some(AudioResampler::new(sample_rate, channels, format));
                                                                gate_p.lock().reset();
                                                            }
                                                            TapEvent::Pcm { data: chunk, .. } => {
                                                                let _ = this_p.inner.lock().event_tx.send(
                                                                    RoomEvent::PublisherPcm {
                                                                        pcm: chunk.clone(),
                                                                        format: fmt.clone(),
                                                                    },
                                                                );
                                                                let cur_lease = *lease_p.lock();
                                                                if let Some(gen) = cur_lease {
                                                                    let frames = resampler_p
                                                                        .lock()
                                                                        .as_mut()
                                                                        .map(|r| r.process(&chunk))
                                                                        .unwrap_or_default();
                                                                    for f in frames {
                                                                        let vad = gate_p.lock().process_frame(f);
                                                                        for audio in vad.frames_to_send {
                                                                            let s = seq_p.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                                                                            let mut pkt = Vec::with_capacity(8 + audio.len());
                                                                            pkt.extend_from_slice(&gen.to_le_bytes());
                                                                            pkt.extend_from_slice(&s.to_le_bytes());
                                                                            pkt.extend_from_slice(&audio);
                                                                            let _ = ws_tx_p.send(Message::Binary(pkt.into()));
                                                                        }
                                                                    }
                                                                }
                                                            }
                                                            TapEvent::Error(_) | TapEvent::Closed(_) => {
                                                                let mut g = this_p.inner.lock();
                                                                if g.conn_seq == conn_seq {
                                                                    g.notice = Some("Capture stopped. Check the selected app and audio permissions.".to_string());
                                                                }
                                                                drop(g);
                                                                this_p.stop_session();
                                                                break;
                                                            }
                                                            _ => {}
                                                        }
                                                    }
                                                }
                                                Err(_) => {
                                                    let mut g = this_p.inner.lock();
                                                    if g.conn_seq == conn_seq {
                                                        g.notice = Some("Capture stopped. Check the selected app and audio permissions.".to_string());
                                                    }
                                                    drop(g);
                                                    this_p.stop_session();
                                                }
                                            }
                                        });
                                    }
                                }
                            }
                            "state" => {
                                let st = val.get("state").and_then(|v| v.as_str()).unwrap_or("");
                                if st == "waiting" || st == "live" || st == "ended" {
                                    let mut g = this.inner.lock();
                                    g.state = st.to_string();
                                    g.generation = val.get("generation").and_then(|v| v.as_u64()).map(|x| x as u32);
                                    g.provider = "connecting".to_string();
                                    g.reset_playback();
                                    if st == "ended" {
                                        g.clear_ended_room_glossary_notice();
                                        g.release_tap();
                                        g.disconnect();
                                    } else {
                                        g.notice = None;
                                    }
                                    g.emit_changed();
                                }
                            }
                            "provider" => {
                                let st = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
                                if st == "connecting" || st == "ready" || st == "unavailable" {
                                    let mut g = this.inner.lock();
                                    g.provider = st.to_string();
                                    if st != "ready" {
                                        g.reset_playback();
                                    }
                                    g.emit_changed();
                                }
                            }
                            "audio" => {
                                let mut g = this.inner.lock();
                                let msg_gen = val.get("generation").and_then(|v| v.as_u64()).map(|x| x as u32);
                                if g.state == "live" && g.provider == "ready" && g.generation == msg_gen {
                                    if let Some(pcm_b64) = val.get("pcm").and_then(|v| v.as_str()) {
                                        if let Ok(pcm) = base64::engine::general_purpose::STANDARD.decode(pcm_b64) {
                                            if !pcm.is_empty() && pcm.len() % 2 == 0 {
                                                let phrase_start = val.get("phraseStart").and_then(|v| v.as_bool()).unwrap_or(false);
                                                if phrase_start {
                                                    g.skip_phrase = false;
                                                }
                                                if !g.skip_phrase {
                                                    let latency_ms = val
                                                        .get("latencyMs")
                                                        .and_then(|v| v.as_f64())
                                                        .filter(|v| v.is_finite() && *v >= 0.0);
                                                    let _ = g.event_tx.send(RoomEvent::Audio(RoomAudio {
                                                        pcm24k: pcm,
                                                        phrase_start,
                                                        text: val.get("text").and_then(|v| v.as_str()).map(|s| s.to_string()),
                                                        latency_ms,
                                                    }));
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            "same-language" => {
                                let g = this.inner.lock();
                                let msg_gen = val.get("generation").and_then(|v| v.as_u64()).map(|x| x as u32);
                                if g.state == "live" && g.provider == "ready" && g.generation == msg_gen {
                                    if let (Some(age_start), Some(age_end)) = (
                                        val.get("ageStartMs").and_then(|v| v.as_f64()),
                                        val.get("ageEndMs").and_then(|v| v.as_f64()),
                                    ) {
                                        if age_start.is_finite() && age_end.is_finite() && age_start >= age_end && age_end >= 0.0 {
                                            let now = chrono::Utc::now().timestamp_millis() as f64;
                                            let _ = g.event_tx.send(RoomEvent::SameLangWindow {
                                                start_wall_ms: now - age_start,
                                                end_wall_ms: now - age_end,
                                            });
                                        }
                                    }
                                }
                            }
                            "prepare" if publish.is_some() => {
                                let tap_arc = this.inner.lock().tap.clone();
                                let ready = tap_arc.try_lock().is_ok_and(|t| t.is_capturing())
                                    && resampler_slot.lock().is_some();
                                let _ = ws_tx.send(Message::Text(
                                    serde_json::json!({
                                        "type": "ready",
                                        "offer": val.get("offer"),
                                        "ready": ready
                                    })
                                    .to_string()
                                    .into(),
                                ));
                            }
                            "grant" if publish.is_some() => {
                                if let Some(gen) = val.get("generation").and_then(|v| v.as_u64()) {
                                    if gen > 0 && gen <= u32::MAX as u64 {
                                        if let Some(r) = resampler_slot.lock().as_mut() {
                                            r.reset();
                                        }
                                        gate_slot.lock().reset();
                                        sequence.store(0, std::sync::atomic::Ordering::Relaxed);
                                        *lease.lock() = Some(gen as u32);
                                        let _ = ws_tx.send(Message::Text(
                                            serde_json::json!({ "type": "heartbeat", "generation": gen })
                                                .to_string()
                                                .into(),
                                        ));
                                        this.inner.lock().emit_changed();
                                    }
                                }
                            }
                            "revoke" if publish.is_some() => {
                                *lease.lock() = None;
                                let mut g = this.inner.lock();
                                g.release_tap();
                                g.notice = Some("Sharing stopped.".to_string());
                                g.emit_changed();
                            }
                            _ => {}
                        }
                    }
                    Err(_) => break,
                    _ => {}
                }
            }

            if let Some(h) = hb_task {
                h.abort();
            }
            writer.abort();
            this.handle_disconnect(conn_seq, close_code, publish);
        });
    }

    fn handle_disconnect(&self, conn_seq: u64, code: Option<u16>, publish: Option<(u32, String)>) {
        let should_retry = {
            let mut g = self.inner.lock();
            if g.conn_seq != conn_seq {
                return;
            }
            g.ws_tx = None;
            g.release_tap();
            g.reset_playback();
            if code == Some(1008) || g.state == "ended" {
                g.state = "ended".to_string();
                g.clear_ended_room_glossary_notice();
                if code == Some(1008) {
                    g.notice = Some("Invitation rejected or room ended.".to_string());
                }
                g.emit_changed();
                false
            } else {
                g.notice = Some("Disconnected. Reconnecting...".to_string());
                g.state = "connecting".to_string();
                g.emit_changed();
                true
            }
        };

        if should_retry {
            let this = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(1200)).await;
                let (still_same, invite_opt, has_owned) = {
                    let g = this.inner.lock();
                    (g.conn_seq == conn_seq, g.invite.clone(), g.owned.is_some())
                };
                if !still_same || invite_opt.is_none() {
                    return;
                }
                if let (Some((pid, _)), true) = (publish, has_owned) {
                    let lang = invite_opt.unwrap().language;
                    if this.start_hosting(pid, Some(lang)).await.is_err() {
                        let mut g = this.inner.lock();
                        g.state = "ended".to_string();
                        g.clear_ended_room_glossary_notice();
                        g.notice = Some("Could not resume audio capture.".to_string());
                        g.emit_changed();
                    }
                } else {
                    this.connect(None);
                }
            });
        }
    }
}
