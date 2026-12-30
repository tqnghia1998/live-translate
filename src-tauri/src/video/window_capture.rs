use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVideoMeta {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub window_id: u32,
    pub window_title: String,
    pub shows_cursor: bool,
}

#[derive(Debug, Clone)]
pub struct NativeVideoFrame {
    pub data: Vec<u8>,
    pub timestamp_us: i64,
    pub is_key_frame: bool,
    pub captured_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeContentRect {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWindowInfo {
    pub window_id: u32,
    pub title: String,
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenBox {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedWindowInfo {
    pub window_id: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub occluders: Vec<ScreenBox>,
}

#[derive(Debug, Clone)]
pub enum NativeVideoEvent {
    Frame(NativeVideoFrame),
    ContentRect(NativeContentRect),
    Error(String),
    Closed(Option<i32>),
}

#[derive(Debug, Clone, Default)]
pub struct StartNativeVideoOptions {
    pub window_id: Option<u32>,
    pub fps: Option<u32>,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
    pub require_window: bool,
    pub detect_content_rect: bool,
}

pub fn resolve_window_capture_binary_path() -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let bin_name = "window_capture";
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(bin_name));
            candidates.push(dir.join("../Resources/native/bin").join(bin_name));
            candidates.push(dir.join("native/bin").join(bin_name));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("native/bin").join(bin_name));
        candidates.push(cwd.join("../native/bin").join(bin_name));
    }
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../native/bin")
            .join(bin_name),
    );
    candidates.into_iter().find(|p| p.is_file())
}

pub async fn list_app_windows(pid: u32) -> Vec<AppWindowInfo> {
    if pid == 0 {
        return Vec::new();
    }
    let Some(bin_path) = resolve_window_capture_binary_path() else {
        return Vec::new();
    };

    tokio::task::spawn_blocking(move || {
        let output = Command::new(&bin_path)
            .args(["--pid", &pid.to_string(), "--list-windows"])
            .output();
        let Ok(out) = output else {
            return Vec::new();
        };
        if !out.status.success() {
            return Vec::new();
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let parsed: serde_json::Value = match serde_json::from_str(text.trim()) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };
        let Some(arr) = parsed.as_array() else {
            return Vec::new();
        };
        arr.iter()
            .filter_map(|item| {
                let obj = item.as_object()?;
                let window_id = obj.get("windowId")?.as_u64()? as u32;
                let width = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let height = obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                if window_id == 0 || width < 160.0 || height < 90.0 {
                    return None;
                }
                Some(AppWindowInfo {
                    window_id,
                    title: obj
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    width,
                    height,
                    x: obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    y: obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
                })
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

struct ActiveCapture {
    child: Arc<Mutex<Child>>,
    stdin: Arc<Mutex<Option<std::process::ChildStdin>>>,
    stopping: Arc<AtomicBool>,
}

pub struct NativeWindowCapture {
    active: Arc<Mutex<Option<ActiveCapture>>>,
    start_seq: Arc<AtomicU64>,
}

impl Default for NativeWindowCapture {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeWindowCapture {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(None)),
            start_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub async fn start_capture(
        &self,
        pid: u32,
        opts: StartNativeVideoOptions,
        event_tx: mpsc::UnboundedSender<NativeVideoEvent>,
    ) -> Result<NativeVideoMeta, String> {
        if opts.require_window && opts.window_id.unwrap_or(0) == 0 {
            return Err("Strict window capture requires an explicit window ID.".to_string());
        }
        let seq = self.start_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.stop_capture();
        if self.start_seq.load(Ordering::SeqCst) != seq {
            return Err("Window capture start superseded by a newer capture request.".to_string());
        }

        let bin_path = resolve_window_capture_binary_path().ok_or_else(|| {
            "Native macOS window_capture helper is not available on this platform.".to_string()
        })?;

        let mut args = vec![
            "--pid".to_string(),
            pid.to_string(),
            "--fps".to_string(),
            opts.fps.unwrap_or(60).to_string(),
        ];
        if let Some(wid) = opts.window_id.filter(|&w| w > 0) {
            args.push("--window-id".to_string());
            args.push(wid.to_string());
        }
        if let Some(mw) = opts.max_width.filter(|&w| w >= 640) {
            args.push("--max-width".to_string());
            args.push(mw.to_string());
        }
        if let Some(mh) = opts.max_height.filter(|&h| h >= 360) {
            args.push("--max-height".to_string());
            args.push(mh.to_string());
        }
        if opts.require_window {
            args.push("--require-window".to_string());
        }
        if opts.detect_content_rect {
            args.push("--detect-content-rect".to_string());
        }

        let mut child = Command::new(&bin_path)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to spawn window_capture: {e}"))?;

        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("Failed to open window_capture stdout")?;
        let stderr = child.stderr.take().ok_or("Failed to open window_capture stderr")?;

        let child_arc = Arc::new(Mutex::new(child));
        let stdin_arc = Arc::new(Mutex::new(stdin));
        let stopping = Arc::new(AtomicBool::new(false));

        {
            let mut slot = self.active.lock();
            *slot = Some(ActiveCapture {
                child: child_arc.clone(),
                stdin: stdin_arc.clone(),
                stopping: stopping.clone(),
            });
        }

        let (ready_tx, ready_rx) = oneshot::channel::<Result<NativeVideoMeta, String>>();
        let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));

        // Stdout thread: 21-byte framed Annex-B H.264 stream
        {
            let stopping = stopping.clone();
            let event_tx = event_tx.clone();
            std::thread::Builder::new()
                .name("window-capture-stdout".to_string())
                .spawn(move || {
                    let mut reader = stdout;
                    let mut buf = [0u8; 65536];
                    let mut remainder: Vec<u8> = Vec::with_capacity(131072);
                    const HEADER_BYTES: usize = 21;

                    while let Ok(n) = reader.read(&mut buf) {
                        if n == 0 || stopping.load(Ordering::Relaxed) {
                            break;
                        }
                        remainder.extend_from_slice(&buf[..n]);

                        let mut offset = 0usize;
                        while offset + HEADER_BYTES <= remainder.len() {
                            let payload_len = u32::from_le_bytes([
                                remainder[offset],
                                remainder[offset + 1],
                                remainder[offset + 2],
                                remainder[offset + 3],
                            ]) as usize;
                            if payload_len == 0 || payload_len > 16 * 1024 * 1024 {
                                remainder.clear();
                                offset = 0;
                                break;
                            }
                            if offset + HEADER_BYTES + payload_len > remainder.len() {
                                break;
                            }

                            let timestamp_us = i64::from_le_bytes(
                                remainder[offset + 4..offset + 12].try_into().unwrap(),
                            );
                            let captured_epoch_ms = i64::from_le_bytes(
                                remainder[offset + 12..offset + 20].try_into().unwrap(),
                            );
                            let flags = remainder[offset + 20];
                            let is_key_frame = (flags & 1) != 0;

                            let start = offset + HEADER_BYTES;
                            let data = remainder[start..start + payload_len].to_vec();
                            let captured_at_ms = if captured_epoch_ms > 0 {
                                captured_epoch_ms
                            } else {
                                chrono::Utc::now().timestamp_millis()
                            };

                            let _ = event_tx.send(NativeVideoEvent::Frame(NativeVideoFrame {
                                data,
                                timestamp_us,
                                is_key_frame,
                                captured_at_ms,
                            }));

                            offset = start + payload_len;
                        }
                        if offset > 0 {
                            remainder.drain(0..offset);
                        }
                    }
                })
                .ok();
        }

        // Stderr thread: NDJSON events (`ready`, `content_rect`, `error`) + exit watcher
        {
            let stopping = stopping.clone();
            let event_tx = event_tx.clone();
            let ready_tx = ready_tx.clone();
            let child_arc = child_arc.clone();
            let active_arc = self.active.clone();
            std::thread::Builder::new()
                .name("window-capture-stderr".to_string())
                .spawn(move || {
                    let mut reader = BufReader::new(stderr);
                    let mut line = String::new();
                    let mut last_lines = String::new();

                    while let Ok(n) = reader.read_line(&mut line) {
                        if n == 0 {
                            break;
                        }
                        let trimmed = line.trim();
                        if !trimmed.is_empty() {
                            if last_lines.len() > 2048 {
                                last_lines.clear();
                            }
                            last_lines.push_str(trimmed);
                            last_lines.push('\n');

                            if let Ok(evt) = serde_json::from_str::<serde_json::Value>(trimmed) {
                                match evt.get("type").and_then(|v| v.as_str()) {
                                    Some("ready") => {
                                        let meta = NativeVideoMeta {
                                            width: evt
                                                .get("width")
                                                .and_then(|v| v.as_u64())
                                                .unwrap_or(1280) as u32,
                                            height: evt
                                                .get("height")
                                                .and_then(|v| v.as_u64())
                                                .unwrap_or(720) as u32,
                                            fps: evt
                                                .get("fps")
                                                .and_then(|v| v.as_u64())
                                                .unwrap_or(60) as u32,
                                            window_id: evt
                                                .get("windowId")
                                                .and_then(|v| v.as_u64())
                                                .unwrap_or(0) as u32,
                                            window_title: evt
                                                .get("windowTitle")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("")
                                                .to_string(),
                                            shows_cursor: evt
                                                .get("showsCursor")
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(false),
                                        };
                                        if let Some(tx) = ready_tx.lock().take() {
                                            let _ = tx.send(Ok(meta));
                                        }
                                    }
                                    Some("content_rect") => {
                                        let left = evt.get("left").and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
                                        let top = evt.get("top").and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
                                        let right = evt.get("right").and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
                                        let bottom = evt.get("bottom").and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
                                        if left.is_finite()
                                            && top.is_finite()
                                            && right.is_finite()
                                            && bottom.is_finite()
                                            && left >= 0.0
                                            && top >= 0.0
                                            && right <= 1.0
                                            && bottom <= 1.0
                                            && right - left >= 0.1
                                            && bottom - top >= 0.1
                                        {
                                            let _ = event_tx.send(NativeVideoEvent::ContentRect(
                                                NativeContentRect {
                                                    left,
                                                    top,
                                                    right,
                                                    bottom,
                                                },
                                            ));
                                        }
                                    }
                                    Some("error") => {
                                        let msg = evt
                                            .get("message")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("ScreenCaptureKit error")
                                            .to_string();
                                        if let Some(tx) = ready_tx.lock().take() {
                                            let _ = tx.send(Err(msg));
                                        } else if !stopping.load(Ordering::Relaxed) {
                                            let _ = event_tx.send(NativeVideoEvent::Error(msg));
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        line.clear();
                    }

                    // Never hold `child_arc.lock()` across blocking `wait()` — otherwise
                    // `emergency_stop_sync()` on the main thread deadlocks trying to call `kill()`.
                    let code = loop {
                        match child_arc.lock().try_wait() {
                            Ok(Some(status)) => break status.code(),
                            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
                            Err(_) => break None,
                        }
                    };
                    {
                        let mut slot = active_arc.lock();
                        if let Some(cur) = slot.as_ref() {
                            if Arc::ptr_eq(&cur.child, &child_arc) {
                                *slot = None;
                            }
                        }
                    }
                    if let Some(tx) = ready_tx.lock().take() {
                        let msg = if stopping.load(Ordering::Relaxed) {
                            "Native video start cancelled.".to_string()
                        } else {
                            format!(
                                "Native window_capture exited prematurely (code={:?}): {}",
                                code,
                                last_lines.trim()
                            )
                        };
                        let _ = tx.send(Err(msg));
                    } else if !stopping.load(Ordering::Relaxed) {
                        let _ = event_tx.send(NativeVideoEvent::Closed(code));
                    }
                })
                .ok();
        }

        match tokio::time::timeout(std::time::Duration::from_secs(8), ready_rx).await {
            Ok(Ok(Ok(meta))) => Ok(meta),
            Ok(Ok(Err(e))) => {
                self.stop_capture();
                Err(e)
            }
            Ok(Err(_)) => {
                self.stop_capture();
                Err("window_capture exited before sending ready.".to_string())
            }
            Err(_) => {
                self.stop_capture();
                Err("Timed out waiting for ScreenCaptureKit window capture to start.".to_string())
            }
        }
    }

    pub fn request_keyframe(&self) {
        let guard = self.active.lock();
        if let Some(cap) = guard.as_ref() {
            if let Some(stdin) = cap.stdin.lock().as_mut() {
                let _ = stdin.write_all(b"KEYFRAME\n");
                let _ = stdin.flush();
            }
        }
    }

    pub fn stop_capture(&self) {
        let Some(cap) = self.active.lock().take() else {
            return;
        };
        cap.stopping.store(true, Ordering::SeqCst);
        if let Some(mut stdin) = cap.stdin.lock().take() {
            let _ = stdin.write_all(b"STOP\n");
            let _ = stdin.flush();
            drop(stdin);
        }
        let child = cap.child;
        std::thread::spawn(move || {
            for _ in 0..8 {
                if let Ok(Some(_)) = child.lock().try_wait() {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            let _ = child.lock().kill();
            let _ = child.lock().wait();
        });
    }

    pub fn emergency_stop_sync(&self) {
        let Some(cap) = self.active.lock().take() else {
            return;
        };
        cap.stopping.store(true, Ordering::SeqCst);
        let _ = cap.stdin.lock().take();
        let _ = cap.child.lock().kill();
    }
}

impl Drop for NativeWindowCapture {
    fn drop(&mut self) {
        self.emergency_stop_sync();
    }
}

struct ActiveTracker {
    pid: u32,
    window_id: Option<u32>,
    child: Arc<Mutex<Child>>,
    stdin: Arc<Mutex<Option<std::process::ChildStdin>>>,
    stopping: Arc<AtomicBool>,
}

pub struct NativeWindowTracker {
    active: Arc<Mutex<Option<ActiveTracker>>>,
}

impl Default for NativeWindowTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeWindowTracker {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(None)),
        }
    }

    pub fn start(
        &self,
        pid: u32,
        window_id: Option<u32>,
        ignore_pid: u32,
        interval_ms: u32,
        on_update: Arc<dyn Fn(Option<Vec<TrackedWindowInfo>>) + Send + Sync>,
    ) -> bool {
        if pid == 0 {
            return false;
        }
        let Some(bin_path) = resolve_window_capture_binary_path() else {
            return false;
        };
        {
            let guard = self.active.lock();
            if let Some(cur) = guard.as_ref() {
                if cur.pid == pid && cur.window_id == window_id {
                    return true;
                }
            }
        }
        self.stop();

        let mut args = vec!["--pid".to_string(), pid.to_string(), "--track-window".to_string()];
        if let Some(wid) = window_id.filter(|&w| w > 0) {
            args.push("--window-id".to_string());
            args.push(wid.to_string());
        }
        if ignore_pid > 0 {
            args.push("--ignore-pid".to_string());
            args.push(ignore_pid.to_string());
        }
        let clamped_interval = interval_ms.clamp(16, 500);
        args.push("--interval-ms".to_string());
        args.push(clamped_interval.to_string());

        let Ok(mut child) = Command::new(&bin_path)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        else {
            return false;
        };

        let stdin = child.stdin.take();
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            return false;
        };

        let child_arc = Arc::new(Mutex::new(child));
        let stdin_arc = Arc::new(Mutex::new(stdin));
        let stopping = Arc::new(AtomicBool::new(false));
        let active_arc = self.active.clone();

        {
            let mut slot = self.active.lock();
            *slot = Some(ActiveTracker {
                pid,
                window_id,
                child: child_arc.clone(),
                stdin: stdin_arc,
                stopping: stopping.clone(),
            });
        }

        std::thread::Builder::new()
            .name("window-tracker-stdout".to_string())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line) {
                    if n == 0 || stopping.load(Ordering::Relaxed) {
                        break;
                    }
                    let trimmed = line.trim();
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                        if parsed.get("type").and_then(|v| v.as_str()) == Some("tracked") {
                            if let Some(arr) = parsed.get("windows").and_then(|v| v.as_array()) {
                                let windows: Vec<TrackedWindowInfo> = arr
                                    .iter()
                                    .filter_map(|w| {
                                        let obj = w.as_object()?;
                                        let window_id = obj.get("windowId")?.as_u64()? as u32;
                                        let width = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                                        let height = obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                                        if window_id == 0 || width < 160.0 || height < 90.0 {
                                            return None;
                                        }
                                        let occluders = obj
                                            .get("occluders")
                                            .and_then(|v| v.as_array())
                                            .map(|oarr| {
                                                oarr.iter()
                                                    .filter_map(|o| {
                                                        let oobj = o.as_object()?;
                                                        Some(ScreenBox {
                                                            x: oobj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                                            y: oobj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                                            width: oobj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                                            height: oobj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                                        })
                                                    })
                                                    .collect()
                                            })
                                            .unwrap_or_default();
                                        Some(TrackedWindowInfo {
                                            window_id,
                                            x: obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                            y: obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
                                            width,
                                            height,
                                            occluders,
                                        })
                                    })
                                    .collect();
                                on_update(Some(windows));
                            }
                        }
                    }
                    line.clear();
                }

                // Never hold `child_arc.lock()` across blocking `wait()` — otherwise
                // `NativeWindowTracker::stop()` on the main thread deadlocks trying to call `kill()`.
                loop {
                    match child_arc.lock().try_wait() {
                        Ok(Some(_)) | Err(_) => break,
                        Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
                    }
                }
                let mut was_current = false;
                {
                    let mut slot = active_arc.lock();
                    if let Some(cur) = slot.as_ref() {
                        if Arc::ptr_eq(&cur.child, &child_arc) {
                            *slot = None;
                            was_current = true;
                        }
                    }
                }
                if was_current && !stopping.load(Ordering::Relaxed) {
                    on_update(None);
                }
            })
            .ok();

        true
    }

    pub fn stop(&self) {
        let Some(t) = self.active.lock().take() else {
            return;
        };
        t.stopping.store(true, Ordering::SeqCst);
        if let Some(mut stdin) = t.stdin.lock().take() {
            let _ = stdin.write_all(b"STOP\n");
            let _ = stdin.flush();
            drop(stdin);
        }
        let _ = t.child.lock().kill();
    }
}

impl Drop for NativeWindowTracker {
    fn drop(&mut self) {
        self.stop();
    }
}
