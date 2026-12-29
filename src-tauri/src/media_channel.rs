use crate::overlay::STICKY_WINDOW_LABEL;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};

/// Compact binary framing tags sent over Tauri v2 raw `Channel<InvokeResponseBody>`
/// so high-frequency H.264 video packets and PCM audio buffers never pay JSON/base64 overhead.
pub const TAG_TRANSLATED_AUDIO: u8 = 1;
pub const TAG_BGM_AUDIO: u8 = 2;
pub const TAG_RAW_AUDIO: u8 = 3;
pub const TAG_NATIVE_VIDEO_FRAME: u8 = 4;
pub const TAG_YOUTUBE_VIDEO_FRAME: u8 = 5;

#[derive(Clone, Default)]
pub struct MediaBroadcaster {
    /// Dedicated low-latency audio channel (`main` only) — never head-of-line blocked by 60fps video!
    audio_channels: Arc<Mutex<HashMap<String, Channel<InvokeResponseBody>>>>,
    /// Dedicated video channel (`main` in Cinema mode, `sticky-overlay` exclusively in Sticky mode).
    video_channels: Arc<Mutex<HashMap<String, Channel<InvokeResponseBody>>>>,
}

impl MediaBroadcaster {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_audio(&self, window_label: String, channel: Channel<InvokeResponseBody>) {
        self.audio_channels.lock().insert(window_label, channel);
    }

    pub fn register_video(&self, window_label: String, channel: Channel<InvokeResponseBody>) {
        self.video_channels.lock().insert(window_label, channel);
    }

    pub fn unregister(&self, window_label: &str) {
        self.audio_channels.lock().remove(window_label);
        self.video_channels.lock().remove(window_label);
    }

    fn send_audio_to(&self, window_label: &str, payload: Vec<u8>) {
        if let Some(ch) = self.audio_channels.lock().get(window_label) {
            let _ = ch.send(InvokeResponseBody::Raw(payload));
        }
    }

    /// Route 60fps H.264 frames exclusively to `sticky-overlay` while Sticky mode owns rendering,
    /// avoiding wasted IPC + CPU decode on the hidden `main` window; otherwise send to `main`.
    fn send_video(&self, payload: Vec<u8>) {
        let guard = self.video_channels.lock();
        if let Some(sticky_ch) = guard.get(STICKY_WINDOW_LABEL) {
            let _ = sticky_ch.send(InvokeResponseBody::Raw(payload));
            return;
        }
        if let Some(main_ch) = guard.get("main") {
            let _ = main_ch.send(InvokeResponseBody::Raw(payload));
        }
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
    ) {
        let mut buf = Vec::with_capacity(1 + 8 + 8 + 1 + h264.len());
        buf.push(TAG_NATIVE_VIDEO_FRAME);
        buf.extend_from_slice(&timestamp_us.to_le_bytes());
        buf.extend_from_slice(&captured_at_ms.to_le_bytes());
        buf.push(if is_key_frame { 1 } else { 0 });
        buf.extend_from_slice(h264);
        self.send_video(buf);
    }

    /// `[5u8][i64le run_id][i64le timestamp_us][i64le captured_at_ms][u8 is_keyframe][h264_bytes]`
    pub fn send_youtube_video_frame(
        &self,
        run_id: i64,
        timestamp_us: i64,
        captured_at_ms: i64,
        is_key_frame: bool,
        h264: &[u8],
    ) {
        let mut buf = Vec::with_capacity(1 + 8 + 8 + 8 + 1 + h264.len());
        buf.push(TAG_YOUTUBE_VIDEO_FRAME);
        buf.extend_from_slice(&run_id.to_le_bytes());
        buf.extend_from_slice(&timestamp_us.to_le_bytes());
        buf.extend_from_slice(&captured_at_ms.to_le_bytes());
        buf.push(if is_key_frame { 1 } else { 0 });
        buf.extend_from_slice(h264);
        self.send_video(buf);
    }
}
