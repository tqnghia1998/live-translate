use crate::config::{
    clamp_inworld_tts_speed, normalize_inworld_auth_header, normalize_inworld_model,
    SupportedLanguage, TtsProvider, INWORLD_DEFAULT_VOICE, INWORLD_KEEPALIVE_INTERVAL_MS,
    OUTPUT_SAMPLE_RATE,
};
use crate::soniox::phrase_buffer::{FlushedPhrase, SmartPhraseBuffer};
use crate::soniox::tts_client::VoiceResolver;
use crate::tts::{
    OrderedStreamQueue, TtsCapabilities, TtsClientHandle, TtsCommand, TtsEvent, TtsUsageEvent,
};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

pub struct InworldTtsConnectOptions {
    pub api_key: String,
    pub initial_language: SupportedLanguage,
    pub speed: f64,
    pub model: String,
    pub ws_url: String,
    pub voice_override: Option<String>,
    pub voice_resolver: Option<VoiceResolver>,
}

#[derive(Debug, Deserialize)]
struct InworldWsEnvelope {
    result: Option<InworldWsResult>,
    error: Option<InworldWsStatus>,
}

#[derive(Debug, Deserialize)]
struct InworldWsResult {
    #[serde(alias = "contextId", alias = "context_id")]
    context_id: Option<String>,
    #[serde(alias = "audioChunk", alias = "audio_chunk")]
    audio_chunk: Option<InworldAudioChunk>,
    #[serde(alias = "contextClosed", alias = "context_closed")]
    context_closed: Option<serde_json::Value>,
    #[serde(alias = "flushCompleted", alias = "flush_completed")]
    flush_completed: Option<serde_json::Value>,
    status: Option<InworldWsStatus>,
}

#[derive(Debug, Deserialize)]
struct InworldAudioChunk {
    #[serde(alias = "audioContent", alias = "audio_content")]
    audio_content: Option<String>,
    usage: Option<InworldUsage>,
}

#[derive(Debug, Deserialize)]
struct InworldUsage {
    #[serde(alias = "processedCharactersCount", alias = "processed_characters_count")]
    processed_characters_count: Option<u64>,
    #[serde(alias = "modelId", alias = "model_id")]
    model_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InworldWsStatus {
    code: Option<i64>,
    message: Option<String>,
}

pub async fn connect_inworld_tts(
    opts: InworldTtsConnectOptions,
    event_tx: mpsc::UnboundedSender<TtsEvent>,
) -> Result<(TtsClientHandle, u64, bool), String> {
    if opts.api_key.trim().is_empty() {
        return Err("Missing INWORLD_API_KEY.".to_string());
    }

    let model = normalize_inworld_model(&opts.model);
    let start = Instant::now();
    let mut req = opts
        .ws_url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("Invalid Inworld TTS URL: {e}"))?;
    let auth_val = HeaderValue::from_str(&normalize_inworld_auth_header(&opts.api_key))
        .map_err(|e| format!("Invalid Inworld API key header: {e}"))?;
    req.headers_mut().insert("Authorization", auth_val);

    let (mut ws_stream, _) = tokio::time::timeout(
        Duration::from_secs(12),
        tokio_tungstenite::connect_async(req),
    )
    .await
    .map_err(|_| format!("Timed out connecting to Inworld TTS ({})", opts.ws_url))?
    .map_err(|e| format!("Inworld TTS connect error: {e}"))?;

    let handshake_ms = start.elapsed().as_millis().max(1) as u64;
    let tcp_nodelay = match ws_stream.get_mut() {
        tokio_tungstenite::MaybeTlsStream::Plain(tcp) => tcp.set_nodelay(true).is_ok(),
        tokio_tungstenite::MaybeTlsStream::Rustls(tls) => tls.get_ref().0.set_nodelay(true).is_ok(),
        _ => false,
    };

    let ready = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TtsCommand>();
    let handle = TtsClientHandle::new(
        TtsProvider::Inworld,
        model.clone(),
        TtsCapabilities::INWORLD,
        cmd_tx,
        ready.clone(),
    );

    let voice_override = opts
        .voice_override
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    tokio::spawn(async move {
        let (mut write, mut read) = ws_stream.split();
        let mut phrase_buffer = SmartPhraseBuffer::new_soniox_tts();
        let mut speed = clamp_inworld_tts_speed(opts.speed);
        let mut context_seq: u64 = 0;
        let mut queue = OrderedStreamQueue::new();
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
            voice_override: &Option<String>,
            voice_resolver: &Option<VoiceResolver>,
            context_seq: &mut u64,
            queue: &mut OrderedStreamQueue,
            last_activity: &mut Instant,
        ) -> bool
        where
            S: futures_util::Sink<Message> + Unpin,
        {
            let trimmed = flushed.phrase.trim();
            if trimmed.is_empty() {
                return true;
            }
            let lang = SupportedLanguage::normalize(Some(&flushed.language), initial_lang);
            *context_seq += 1;
            let context_id = format!("inworld-{}", *context_seq);
            let direction = format!("to-{}", lang.as_str());
            let voice_id = flushed
                .speaker
                .as_deref()
                .and_then(|sp| voice_resolver.as_ref().and_then(|f| f(sp, lang)))
                .or_else(|| voice_override.clone())
                .unwrap_or_else(|| INWORLD_DEFAULT_VOICE.to_string());

            // Inworld supports full message pipelining: send `create`, `send_text`, and `close_context`
            // back-to-back without waiting for `contextCreated`. `close_context` flushes buffered text
            // and closes the context once audio finishes.
            let create_msg = json!({
                "contextId": context_id,
                "create": {
                    "voiceId": voice_id,
                    "modelId": model,
                    "language": lang.bcp47_tag(),
                    "autoMode": false,
                    "audioConfig": {
                        "audioEncoding": "PCM",
                        "sampleRateHertz": OUTPUT_SAMPLE_RATE,
                        "speakingRate": speed
                    }
                }
            });
            let send_text_msg = json!({
                "contextId": context_id,
                "send_text": {
                    "text": trimmed
                }
            });
            let close_ctx_msg = json!({
                "contextId": context_id,
                "close_context": {}
            });

            if write
                .send(Message::Text(create_msg.to_string().into()))
                .await
                .is_err()
            {
                return false;
            }
            if write
                .send(Message::Text(send_text_msg.to_string().into()))
                .await
                .is_err()
            {
                return false;
            }
            if write
                .send(Message::Text(close_ctx_msg.to_string().into()))
                .await
                .is_err()
            {
                return false;
            }

            *last_activity = Instant::now();
            queue.register(
                context_id,
                direction,
                trimmed.to_string(),
                flushed.onset_wall_ms,
            );
            true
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
                            let phrases = phrase_buffer.push(
                                &text,
                                language.as_str(),
                                onset_wall_ms,
                                speaker.as_deref(),
                            );
                            for p in phrases {
                                if !dispatch_phrase(
                                    &mut write,
                                    p,
                                    &model,
                                    speed,
                                    opts.initial_language,
                                    &voice_override,
                                    &opts.voice_resolver,
                                    &mut context_seq,
                                    &mut queue,
                                    &mut last_activity,
                                ).await {
                                    break;
                                }
                            }
                            if phrase_buffer.has_buffered_text() {
                                debounce_deadline =
                                    Some(tokio::time::Instant::now() + Duration::from_millis(220));
                            } else {
                                debounce_deadline = None;
                            }
                        }
                        Some(TtsCommand::FlushPending) => {
                            debounce_deadline = None;
                            if let Some(p) = phrase_buffer.flush_now() {
                                let _ = dispatch_phrase(
                                    &mut write,
                                    p,
                                    &model,
                                    speed,
                                    opts.initial_language,
                                    &voice_override,
                                    &opts.voice_resolver,
                                    &mut context_seq,
                                    &mut queue,
                                    &mut last_activity,
                                ).await;
                            }
                        }
                        Some(TtsCommand::ClearPending) => {
                            debounce_deadline = None;
                            phrase_buffer.clear();
                        }
                        Some(TtsCommand::SetSpeed(s)) => {
                            speed = clamp_inworld_tts_speed(s);
                        }
                        Some(TtsCommand::StopSpeaking) => {
                            debounce_deadline = None;
                            phrase_buffer.clear();
                            // Cancel active Inworld contexts so unprocessed text is neither synthesized nor billed
                            for cid in queue.active_ids() {
                                let cancel_msg = json!({
                                    "contextId": cid,
                                    "cancel_context": {}
                                });
                                let _ = write.send(Message::Text(cancel_msg.to_string().into())).await;
                            }
                            queue.clear();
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
                            &mut write,
                            p,
                            &model,
                            speed,
                            opts.initial_language,
                            &voice_override,
                            &opts.voice_resolver,
                            &mut context_seq,
                            &mut queue,
                            &mut last_activity,
                        ).await {
                            break;
                        }
                    }
                }
                _ = maintenance_ticker.tick() => {
                    queue.expire_stale(Duration::from_secs(12), &event_tx);
                    if last_activity.elapsed() >= Duration::from_millis(INWORLD_KEEPALIVE_INTERVAL_MS) {
                        if write.send(Message::Ping(Vec::new().into())).await.is_err() {
                            break;
                        }
                        last_activity = Instant::now();
                    }
                }
                msg = read.next() => {
                    match msg {
                        Some(Ok(Message::Text(txt))) => {
                            last_activity = Instant::now();
                            if let Ok(env) = serde_json::from_str::<InworldWsEnvelope>(&txt) {
                                if let Some(err) = env.error {
                                    let code = err.code.unwrap_or(0);
                                    let msg = err.message.unwrap_or_else(|| "Inworld TTS error".into());
                                    if code == 4 {
                                        let _ = event_tx.send(TtsEvent::IdleTimeout(msg));
                                        break;
                                    }
                                    let _ = event_tx.send(TtsEvent::Error(format!("Inworld TTS error: {msg}")));
                                    // gRPC 16=UNAUTHENTICATED, 7=PERMISSION_DENIED
                                    if !matches!(code, 16 | 7) {
                                        break;
                                    }
                                    continue;
                                }

                                let Some(res) = env.result else { continue };
                                let ctx_id = res.context_id.clone();

                                if let Some(status) = &res.status {
                                    let code = status.code.unwrap_or(0);
                                    if code != 0 {
                                        let err_msg = status
                                            .message
                                            .clone()
                                            .unwrap_or_else(|| format!("gRPC status {code}"));
                                        if let Some(cid) = &ctx_id {
                                            queue.mark_ended(cid, &event_tx);
                                        }
                                        if code == 4 {
                                            if ctx_id.is_none() {
                                                let _ = event_tx.send(TtsEvent::IdleTimeout(err_msg));
                                                break;
                                            }
                                            continue;
                                        }
                                        let _ = event_tx.send(TtsEvent::Error(format!("Inworld TTS error: {err_msg}")));
                                        if ctx_id.is_none() && !matches!(code, 16 | 7) {
                                            break;
                                        }
                                        continue;
                                    }
                                }

                                let Some(cid) = ctx_id else { continue };

                                let mut pcm_bytes: Option<Vec<u8>> = None;
                                if let Some(chunk) = res.audio_chunk {
                                    if let Some(usage) = chunk.usage {
                                        if let Some(chars) = usage.processed_characters_count {
                                            if chars > 0 {
                                                let _ = event_tx.send(TtsEvent::Usage(TtsUsageEvent {
                                                    provider: TtsProvider::Inworld,
                                                    model: usage
                                                        .model_id
                                                        .unwrap_or_else(|| model.clone()),
                                                    chars,
                                                }));
                                            }
                                        }
                                    }
                                    if let Some(b64) = chunk.audio_content {
                                        if !b64.is_empty() {
                                            pcm_bytes = base64::engine::general_purpose::STANDARD
                                                .decode(b64)
                                                .ok();
                                        }
                                    }
                                }

                                let ended = res.context_closed.is_some()
                                    || res.flush_completed.is_some();

                                if pcm_bytes.is_some() || ended {
                                    queue.push_chunk(
                                        &cid,
                                        pcm_bytes.as_deref(),
                                        ended,
                                        &event_tx,
                                    );
                                }
                            }
                        }
                        Some(Ok(Message::Pong(_))) => {
                            last_activity = Instant::now();
                        }
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Err(e)) => {
                            if !manual_close {
                                let _ = event_tx.send(TtsEvent::Error(format!("Inworld TTS error: {e}")));
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        ready.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = event_tx.send(TtsEvent::Closed {
            manual: manual_close,
        });
    });

    Ok((handle, handshake_ms, tcp_nodelay))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn streams_pipelined_inworld_pcm_and_usage() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut captured_auth: Option<String> = None;
            let ws = tokio_tungstenite::accept_hdr_async(
                stream,
                |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    captured_auth = req
                        .headers()
                        .get("Authorization")
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string());
                    Ok(resp)
                },
            )
            .await
            .unwrap();
            assert_eq!(captured_auth.as_deref(), Some("Basic test-inworld-key"));

            let (mut write, mut read) = ws.split();
            let mut received = Vec::new();
            while let Some(Ok(Message::Text(t))) = read.next().await {
                let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                received.push(v.clone());
                if v.get("close_context").is_some() {
                    let cid = v["contextId"].as_str().unwrap().to_string();
                    // Send a 4-sample loud PCM24k chunk + usage, then contextClosed
                    let pcm = vec![0x00u8, 0x20, 0x00, 0x20, 0x00, 0x20, 0x00, 0x20];
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&pcm);
                    let chunk_msg = json!({
                        "result": {
                            "contextId": cid,
                            "audioChunk": {
                                "audioContent": b64,
                                "usage": {
                                    "processedCharactersCount": 11,
                                    "modelId": "inworld-tts-2-flash"
                                }
                            },
                            "status": { "code": 0, "message": "" }
                        }
                    });
                    write
                        .send(Message::Text(chunk_msg.to_string().into()))
                        .await
                        .unwrap();
                    let closed_msg = json!({
                        "result": {
                            "contextId": cid,
                            "contextClosed": {},
                            "status": { "code": 0, "message": "" }
                        }
                    });
                    write
                        .send(Message::Text(closed_msg.to_string().into()))
                        .await
                        .unwrap();
                    break;
                }
            }
            received
        });

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (handle, _, _) = connect_inworld_tts(
            InworldTtsConnectOptions {
                api_key: "test-inworld-key".into(),
                initial_language: SupportedLanguage::Vi,
                speed: 1.25,
                model: "inworld-tts-2-flash".into(),
                ws_url: format!("ws://{addr}"),
                voice_override: Some("Olivia".into()),
                voice_resolver: None,
            },
            tx,
        )
        .await
        .unwrap();

        assert_eq!(handle.provider(), TtsProvider::Inworld);
        assert_eq!(handle.capabilities(), TtsCapabilities::INWORLD);
        assert!(handle.send_text_chunk("Xin chao ban.".into(), SupportedLanguage::Vi, None, None));
        handle.flush_pending_buffer();

        let mut got_audio = false;
        let mut got_chars = 0u64;
        for _ in 0..4 {
            match tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
            {
                Some(TtsEvent::Usage(u)) => {
                    got_chars += u.chars;
                    assert_eq!(u.provider, TtsProvider::Inworld);
                    assert_eq!(u.model, "inworld-tts-2-flash");
                }
                Some(TtsEvent::Audio(a)) => {
                    got_audio = true;
                    assert_eq!(a.direction, "to-vi");
                    assert!(a.is_first_chunk);
                    assert!(!a.pcm24k.is_empty());
                }
                _ => {}
            }
            if got_audio && got_chars > 0 {
                break;
            }
        }
        assert!(got_audio);
        assert_eq!(got_chars, 11);

        handle.close();
        let sent = server.await.unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0]["create"]["voiceId"], "Olivia");
        assert_eq!(sent[0]["create"]["modelId"], "inworld-tts-2-flash");
        assert_eq!(sent[0]["create"]["language"], "vi-VN");
        assert_eq!(sent[0]["create"]["audioConfig"]["audioEncoding"], "PCM");
        assert_eq!(sent[0]["create"]["audioConfig"]["sampleRateHertz"], 24000);
        assert_eq!(sent[0]["create"]["audioConfig"]["speakingRate"], 1.25);
        assert_eq!(sent[1]["send_text"]["text"], "Xin chao ban.");
        assert!(sent[2].get("close_context").is_some());
    }
}
