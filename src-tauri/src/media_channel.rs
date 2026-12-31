use crate::overlay::STICKY_WINDOW_LABEL;
use futures_util::SinkExt;
use parking_lot::Mutex;
use rand::RngCore;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::Message;

/// Compact binary framing tags sent over the local loopback binary WebSocket
/// (with Tauri `Channel<InvokeResponseBody>` fallback) so 60fps 4K H.264 video packets
/// and real-time PCM audio buffers bypass `WKWebView.evaluateJavaScript` + `fetch()` overhead.
pub const TAG_TRANSLATED_AUDIO: u8 = 1;
pub const TAG_BGM_AUDIO: u8 = 2;
pub const TAG_RAW_AUDIO: u8 = 3;
pub const TAG_NATIVE_VIDEO_FRAME: u8 = 4;
pub const TAG_YOUTUBE_VIDEO_FRAME: u8 = 5;

const AUDIO_WS_QUEUE_CAPACITY: usize = 256;
const VIDEO_WS_QUEUE_CAPACITY: usize = 180;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaWsEndpoint {
    pub port: u16,
    pub token: String,
}

type WsSenderMap = Arc<Mutex<HashMap<String, (u64, mpsc::Sender<Vec<u8>>)>>>;

#[derive(Clone, Default)]
pub struct MediaBroadcaster {
    /// Fallback Tauri Channel audio transport (`main` only).
    audio_channels: Arc<Mutex<HashMap<String, Channel<InvokeResponseBody>>>>,
    /// Fallback Tauri Channel video transport (`main` / `sticky-overlay`).
    video_channels: Arc<Mutex<HashMap<String, Channel<InvokeResponseBody>>>>,
    /// High-throughput loopback binary WebSocket senders (zero JS eval / fetch overhead).
    audio_ws_senders: WsSenderMap,
    video_ws_senders: WsSenderMap,
    /// Explicit gate so hiding (without destroying) `sticky-overlay` immediately returns video to `main`.
    sticky_video_active: Arc<AtomicBool>,
    /// Set when the bounded video WebSocket queue overflows so dependent P-frames are dropped
    /// until the next IDR keyframe arrives (prevents WebCodecs macroblock corruption).
    video_needs_keyframe: Arc<AtomicBool>,
    /// Lazily initialized loopback WebSocket endpoint (`127.0.0.1:<ephemeral>`).
    ws_endpoint: Arc<Mutex<Option<MediaWsEndpoint>>>,
    ws_conn_seq: Arc<std::sync::atomic::AtomicU64>,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

impl MediaBroadcaster {
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts (or returns the existing) authenticated `127.0.0.1:0` binary WebSocket server
    /// for low-latency audio/video streaming directly to WebViews with `TCP_NODELAY`.
    pub async fn ensure_ws_server(&self) -> Result<MediaWsEndpoint, String> {
        if let Some(existing) = self.ws_endpoint.lock().clone() {
            return Ok(existing);
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind local media WebSocket: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect local media WebSocket addr: {e}"))?
            .port();

        let mut token_bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut token_bytes);
        let token = hex::encode(token_bytes);
        let endpoint = MediaWsEndpoint {
            port,
            token: token.clone(),
        };

        {
            let mut slot = self.ws_endpoint.lock();
            if let Some(existing) = slot.clone() {
                return Ok(existing);
            }
            *slot = Some(endpoint.clone());
        }

        let broadcaster = self.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _peer)) = listener.accept().await else {
                    break;
                };
                let _ = stream.set_nodelay(true);
                let expected_token = token.clone();
                let b = broadcaster.clone();
                tokio::spawn(async move {
                    let parsed_route: Arc<Mutex<Option<(String, String)>>> =
                        Arc::new(Mutex::new(None));
                    let route_capture = parsed_route.clone();
                    let ws_res = tokio_tungstenite::accept_hdr_async(
                        stream,
                        move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                            let path = req.uri().path();
                            let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
                            if parts.len() == 3
                                && constant_time_eq(parts[0].as_bytes(), expected_token.as_bytes())
                                && (parts[1] == "audio" || parts[1] == "video")
                                && (parts[2] == "main" || parts[2] == STICKY_WINDOW_LABEL)
                            {
                                *route_capture.lock() =
                                    Some((parts[1].to_string(), parts[2].to_string()));
                                Ok(resp)
                            } else {
                                Err(Response::builder()
                                    .status(403)
                                    .body(Some("Forbidden".to_string()))
                                    .unwrap())
                            }
                        },
                    )
                    .await;

                    let Ok(mut ws) = ws_res else {
                        return;
                    };
                    let Some((kind, label)) = parsed_route.lock().take() else {
                        return;
                    };

                    let cap = if kind == "audio" {
                        AUDIO_WS_QUEUE_CAPACITY
                    } else {
                        VIDEO_WS_QUEUE_CAPACITY
                    };
                    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(cap);
                    let conn_id = b
                        .ws_conn_seq
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                        + 1;

                    if kind == "audio" {
                        b.audio_ws_senders
                            .lock()
                            .insert(label.clone(), (conn_id, tx));
                    } else {
                        b.video_ws_senders
                            .lock()
                            .insert(label.clone(), (conn_id, tx));
                        b.video_needs_keyframe.store(true, Ordering::Release);
                    }

                    while let Some(payload) = rx.recv().await {
                        if ws.send(Message::Binary(payload.into())).await.is_err() {
                            break;
                        }
                    }

                    if kind == "audio" {
                        let mut guard = b.audio_ws_senders.lock();
                        if guard.get(&label).is_some_and(|(id, _)| *id == conn_id) {
                            guard.remove(&label);
                        }
                    } else {
                        let mut guard = b.video_ws_senders.lock();
                        if guard.get(&label).is_some_and(|(id, _)| *id == conn_id) {
                            guard.remove(&label);
                        }
                    }
                });
            }
        });

        Ok(endpoint)
    }

    pub fn register_audio(&self, window_label: String, channel: Channel<InvokeResponseBody>) {
        self.audio_channels.lock().insert(window_label, channel);
    }

    pub fn register_video(&self, window_label: String, channel: Channel<InvokeResponseBody>) {
        self.video_channels.lock().insert(window_label, channel);
        self.video_needs_keyframe.store(true, Ordering::Release);
    }

    pub fn unregister(&self, window_label: &str) {
        self.audio_channels.lock().remove(window_label);
        self.video_channels.lock().remove(window_label);
        self.audio_ws_senders.lock().remove(window_label);
        self.video_ws_senders.lock().remove(window_label);
        if window_label == STICKY_WINDOW_LABEL {
            self.sticky_video_active.store(false, Ordering::SeqCst);
            self.video_needs_keyframe.store(true, Ordering::Release);
        }
    }

    pub fn set_video_route_sticky(&self, active: bool) {
        let prev = self.sticky_video_active.swap(active, Ordering::SeqCst);
        if prev != active {
            self.video_needs_keyframe.store(true, Ordering::Release);
        }
    }

    /// Forces the next forwarded video packet to be an IDR keyframe, dropping orphan delta
    /// P-frames in the meantime so WebCodecs decoders never suffer macroblock corruption
    /// across Sticky route switches or un-occlude transitions.
    pub fn require_video_keyframe(&self) {
        self.video_needs_keyframe.store(true, Ordering::Release);
    }

    fn send_audio_to(&self, window_label: &str, payload: Vec<u8>) {
        if let Some((_, tx)) = self.audio_ws_senders.lock().get(window_label) {
            let _ = tx.try_send(payload);
            return;
        }
        if let Some(ch) = self.audio_channels.lock().get(window_label) {
            let _ = ch.send(InvokeResponseBody::Raw(payload));
        }
    }

    /// Route 60fps H.264 frames exclusively to `sticky-overlay` only while Sticky mode is active
    /// and its video transport is registered; otherwise always route to `main`.
    /// Returns `true` when the bounded queue overflowed so the caller can request a fresh IDR keyframe.
    fn send_video(&self, payload: Vec<u8>, is_key_frame: bool) -> bool {
        if !is_key_frame && self.video_needs_keyframe.load(Ordering::Acquire) {
            return false;
        }
        let sticky_active = self.sticky_video_active.load(Ordering::Relaxed);
        {
            let ws_guard = self.video_ws_senders.lock();
            if sticky_active {
                if let Some((_, tx)) = ws_guard.get(STICKY_WINDOW_LABEL) {
                    return match tx.try_send(payload) {
                        Ok(()) => {
                            if is_key_frame {
                                self.video_needs_keyframe.store(false, Ordering::Release);
                            }
                            false
                        }
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            self.video_needs_keyframe.store(true, Ordering::Release);
                            true
                        }
                        Err(mpsc::error::TrySendError::Closed(_)) => false,
                    };
                }
            }
            if !sticky_active || !self.video_channels.lock().contains_key(STICKY_WINDOW_LABEL) {
                if let Some((_, tx)) = ws_guard.get("main") {
                    return match tx.try_send(payload) {
                        Ok(()) => {
                            if is_key_frame {
                                self.video_needs_keyframe.store(false, Ordering::Release);
                            }
                            false
                        }
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            self.video_needs_keyframe.store(true, Ordering::Release);
                            true
                        }
                        Err(mpsc::error::TrySendError::Closed(_)) => false,
                    };
                }
            }
        }
        let guard = self.video_channels.lock();
        if sticky_active {
            if let Some(sticky_ch) = guard.get(STICKY_WINDOW_LABEL) {
                if sticky_ch.send(InvokeResponseBody::Raw(payload)).is_ok() && is_key_frame {
                    self.video_needs_keyframe.store(false, Ordering::Release);
                }
                return false;
            }
        }
        if let Some(main_ch) = guard.get("main") {
            if main_ch.send(InvokeResponseBody::Raw(payload)).is_ok() && is_key_frame {
                self.video_needs_keyframe.store(false, Ordering::Release);
            }
        }
        false
    }

    /// `[1u8][u32le json_meta_len][json_meta_utf8][pcm24k_bytes]`
    pub fn send_translated_audio(
        &self,
        direction: &str,
        stream_id: Option<&str>,
        is_first_chunk: bool,
        text: Option<&str>,
        latency_ms: Option<f64>,
        pcm24k: &[u8],
    ) {
        let meta = serde_json::json!({
            "direction": direction,
            "streamId": stream_id,
            "isFirstChunk": is_first_chunk,
            "text": text,
            "latencyMs": latency_ms,
        })
        .to_string();
        let meta_bytes = meta.as_bytes();
        let mut buf = Vec::with_capacity(1 + 4 + meta_bytes.len() + pcm24k.len());
        buf.push(TAG_TRANSLATED_AUDIO);
        buf.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
        buf.extend_from_slice(meta_bytes);
        buf.extend_from_slice(pcm24k);
        self.send_audio_to("main", buf);
    }

    /// `[2u8][u32le sample_rate][u32le channels][f64le gain][f64le captured_at_ms][pcm_f32_bytes]`
    pub fn send_bgm_audio(
        &self,
        sample_rate: u32,
        channels: u32,
        gain: f64,
        captured_at_ms: f64,
        pcm_f32: &[u8],
    ) {
        let mut buf = Vec::with_capacity(1 + 4 + 4 + 8 + 8 + pcm_f32.len());
        buf.push(TAG_BGM_AUDIO);
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&channels.to_le_bytes());
        buf.extend_from_slice(&gain.to_le_bytes());
        buf.extend_from_slice(&captured_at_ms.to_le_bytes());
        buf.extend_from_slice(pcm_f32);
        self.send_audio_to("main", buf);
    }

    /// `[3u8][u32le sample_rate][u32le channels][u8 format (0=f32le,1=s16le)][f64le end_wall_ms][pcm_bytes]`
    pub fn send_raw_audio(
        &self,
        sample_rate: u32,
        channels: u32,
        format: &str,
        end_wall_ms: f64,
        pcm_bytes: &[u8],
    ) {
        let fmt_byte: u8 = if format == "s16le" { 1 } else { 0 };
        let mut buf = Vec::with_capacity(1 + 4 + 4 + 1 + 8 + pcm_bytes.len());
        buf.push(TAG_RAW_AUDIO);
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&channels.to_le_bytes());
        buf.push(fmt_byte);
        buf.extend_from_slice(&end_wall_ms.to_le_bytes());
        buf.extend_from_slice(pcm_bytes);
        self.send_audio_to("main", buf);
    }

    /// `[4u8][i64le timestamp_us][i64le captured_at_ms][u8 is_keyframe][h264_bytes]`
    pub fn send_native_video_frame(
        &self,
        timestamp_us: i64,
        captured_at_ms: i64,
        is_key_frame: bool,
        h264: &[u8],
    ) -> bool {
        let mut buf = Vec::with_capacity(1 + 8 + 8 + 1 + h264.len());
        buf.push(TAG_NATIVE_VIDEO_FRAME);
        buf.extend_from_slice(&timestamp_us.to_le_bytes());
        buf.extend_from_slice(&captured_at_ms.to_le_bytes());
        buf.push(if is_key_frame { 1 } else { 0 });
        buf.extend_from_slice(h264);
        self.send_video(buf, is_key_frame)
    }

    /// `[5u8][i64le run_id][i64le timestamp_us][i64le captured_at_ms][u8 is_keyframe][h264_bytes]`
    pub fn send_youtube_video_frame(
        &self,
        run_id: i64,
        timestamp_us: i64,
        captured_at_ms: i64,
        is_key_frame: bool,
        h264: &[u8],
    ) -> bool {
        let mut buf = Vec::with_capacity(1 + 8 + 8 + 8 + 1 + h264.len());
        buf.push(TAG_YOUTUBE_VIDEO_FRAME);
        buf.extend_from_slice(&run_id.to_le_bytes());
        buf.extend_from_slice(&timestamp_us.to_le_bytes());
        buf.extend_from_slice(&captured_at_ms.to_le_bytes());
        buf.push(if is_key_frame { 1 } else { 0 });
        buf.extend_from_slice(h264);
        self.send_video(buf, is_key_frame)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn counting_channel(counter: Arc<AtomicUsize>) -> Channel<InvokeResponseBody> {
        Channel::new(move |_body| {
            counter.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    }

    #[test]
    fn sticky_to_cinema_returns_video_to_main_even_while_sticky_channel_stays_registered() {
        let media = MediaBroadcaster::new();
        let main_video = Arc::new(AtomicUsize::new(0));
        let sticky_video = Arc::new(AtomicUsize::new(0));
        let main_audio = Arc::new(AtomicUsize::new(0));

        media.register_video("main".to_string(), counting_channel(main_video.clone()));
        media.register_audio("main".to_string(), counting_channel(main_audio.clone()));

        // Cinema mode: video goes to main
        media.send_native_video_frame(1000, 2000, true, &[0, 0, 0, 1, 0x67]);
        assert_eq!(main_video.load(Ordering::SeqCst), 1);
        assert_eq!(sticky_video.load(Ordering::SeqCst), 0);

        // Enter Sticky mode before sticky window finishes registering:
        // route switch gates on keyframe so orphan mid-GOP deltas are dropped,
        // and keyframe falls back to main until sticky registers.
        media.set_video_route_sticky(true);
        media.send_native_video_frame(2000, 2016, false, &[0, 0, 0, 1, 0x41]);
        assert_eq!(main_video.load(Ordering::SeqCst), 1);
        media.send_native_video_frame(2500, 2024, true, &[0, 0, 0, 1, 0x67]);
        assert_eq!(main_video.load(Ordering::SeqCst), 2);

        // Sticky window registers its video channel: video routes exclusively to sticky-overlay
        // once a clean keyframe arrives.
        media.register_video(
            STICKY_WINDOW_LABEL.to_string(),
            counting_channel(sticky_video.clone()),
        );
        media.send_native_video_frame(2800, 2028, false, &[0, 0, 0, 1, 0x41]);
        assert_eq!(sticky_video.load(Ordering::SeqCst), 0);
        media.send_native_video_frame(3000, 2032, true, &[0, 0, 0, 1, 0x67]);
        media.send_youtube_video_frame(1, 4000, 2048, false, &[0, 0, 0, 1, 0x41]);
        assert_eq!(main_video.load(Ordering::SeqCst), 2);
        assert_eq!(sticky_video.load(Ordering::SeqCst), 2);

        // Explicit un-occlude keyframe gate drops stale deltas until next IDR keyframe
        media.require_video_keyframe();
        media.send_native_video_frame(4500, 2056, false, &[0, 0, 0, 1, 0x41]);
        assert_eq!(sticky_video.load(Ordering::SeqCst), 2);
        media.send_native_video_frame(4800, 2060, true, &[0, 0, 0, 1, 0x67]);
        assert_eq!(sticky_video.load(Ordering::SeqCst), 3);

        // Audio ALWAYS routes to main even while Sticky mode owns video
        media.send_translated_audio("en", Some("s1"), true, Some("hi"), Some(400.0), &[1, 2, 3, 4]);
        assert_eq!(main_audio.load(Ordering::SeqCst), 1);

        // Exit Sticky -> Cinema (sticky window is hidden, NOT destroyed, so its channel stays registered!):
        // video MUST immediately return to main on the next keyframe instead of black-screening Cinema.
        media.set_video_route_sticky(false);
        media.send_native_video_frame(4900, 2062, false, &[0, 0, 0, 1, 0x41]);
        assert_eq!(main_video.load(Ordering::SeqCst), 2);
        media.send_native_video_frame(5000, 2064, true, &[0, 0, 0, 1, 0x67]);
        assert_eq!(main_video.load(Ordering::SeqCst), 3);
        assert_eq!(sticky_video.load(Ordering::SeqCst), 3);

        // Re-enter Sticky mode: immediately resumes routing to the reused sticky channel on next IDR
        media.set_video_route_sticky(true);
        media.send_native_video_frame(6000, 2080, true, &[0, 0, 0, 1, 0x67]);
        assert_eq!(main_video.load(Ordering::SeqCst), 3);
        assert_eq!(sticky_video.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn loopback_ws_authenticates_and_switches_video_cleanly_between_main_and_sticky() {
        use futures_util::StreamExt;
        use tokio_tungstenite::connect_async;

        let media = MediaBroadcaster::new();
        let ep = media.ensure_ws_server().await.unwrap();

        // Wrong token must be rejected
        let bad_url = format!("ws://127.0.0.1:{}/wrongtoken/video/main", ep.port);
        assert!(connect_async(&bad_url).await.is_err());

        // Connect main audio + video and sticky video WebSockets
        let (mut main_vid_ws, _) = connect_async(format!(
            "ws://127.0.0.1:{}/{}/video/main",
            ep.port, ep.token
        ))
        .await
        .unwrap();
        let (mut sticky_vid_ws, _) = connect_async(format!(
            "ws://127.0.0.1:{}/{}/video/{}",
            ep.port, ep.token, STICKY_WINDOW_LABEL
        ))
        .await
        .unwrap();
        let (mut main_aud_ws, _) = connect_async(format!(
            "ws://127.0.0.1:{}/{}/audio/main",
            ep.port, ep.token
        ))
        .await
        .unwrap();

        // Give server tasks a moment to register senders
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;

        // Cinema mode: video arrives on main_vid_ws
        media.send_native_video_frame(111, 222, true, &[0, 0, 0, 1, 0x67]);
        let msg = tokio::time::timeout(std::time::Duration::from_secs(2), main_vid_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        match msg {
            Message::Binary(b) => {
                assert_eq!(b[0], TAG_NATIVE_VIDEO_FRAME);
                assert_eq!(b[17], 1);
            }
            other => panic!("expected binary frame, got {other:?}"),
        }

        // Sticky mode: post-switch orphan deltas are dropped until an IDR keyframe arrives,
        // while audio still routes to main_aud_ws
        media.set_video_route_sticky(true);
        media.send_native_video_frame(333, 444, false, &[0, 0, 0, 1, 0x41]);
        media.send_native_video_frame(350, 460, true, &[0, 0, 0, 1, 0x67]);
        media.send_translated_audio("en", Some("s1"), true, Some("ok"), Some(320.0), &[9, 8]);
        let s_msg = tokio::time::timeout(std::time::Duration::from_secs(2), sticky_vid_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(s_msg, Message::Binary(ref b) if b[0] == TAG_NATIVE_VIDEO_FRAME && b[17] == 1));
        let a_msg = tokio::time::timeout(std::time::Duration::from_secs(2), main_aud_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(a_msg, Message::Binary(ref b) if b[0] == TAG_TRANSLATED_AUDIO));

        // Return to Cinema while sticky_vid_ws remains connected: video immediately returns to main_vid_ws
        media.set_video_route_sticky(false);
        media.send_native_video_frame(555, 666, true, &[0, 0, 0, 1, 0x67]);
        let m2 = tokio::time::timeout(std::time::Duration::from_secs(2), main_vid_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(m2, Message::Binary(ref b) if b[0] == TAG_NATIVE_VIDEO_FRAME));
    }
}
