use crate::audio::app_discovery::resolve_audio_tap_binary;
use crate::audio::resampler::InputSampleFormat;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TapFormat {
    pub sample_rate: u32,
    pub channels: usize,
    pub format: String, // "f32le" | "s16le"
    pub muted: bool,
    pub target_pid: u32,
    pub tapped_pids: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_hw_latency_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_device_name: Option<String>,
}

impl TapFormat {
    pub fn sample_format(&self) -> InputSampleFormat {
        if self.format == "s16le" {
            InputSampleFormat::S16Le
        } else {
            InputSampleFormat::F32Le
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputRouteInfo {
    pub output_hw_latency_ms: f64,
    pub output_transport: String,
    pub output_device_name: String,
}

#[derive(Debug)]
pub enum TapEvent {
    Pcm { data: Vec<u8>, captured_at_ms: i64 },
    FormatChanged { sample_rate: u32, channels: usize, format: InputSampleFormat },
    MuteChanged { muted: bool, note: Option<String> },
    OutputRouteChanged(OutputRouteInfo),
    ProcessesUpdated(Vec<u32>),
    Error(String),
    Closed(Option<i32>),
}

/// Independent lock-free-friendly emergency unmute handle shared with `AppState`.
/// Allows `emergency_fail_safe_cleanup()` to immediately send `STOP\n` / `MUTE 0\nSTOP\n`
/// and close stdin on exit even while `ProcessTap::start_capture()` holds the async mutex
/// awaiting the helper's `ready` handshake.
struct EmergencyTapSlot {
    stdin: Option<ChildStdin>,
    stopping: Arc<AtomicBool>,
}

pub struct ProcessTapEmergencyHandle {
    slot: parking_lot::Mutex<Option<EmergencyTapSlot>>,
}

impl Default for ProcessTapEmergencyHandle {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessTapEmergencyHandle {
    pub fn new() -> Self {
        Self {
            slot: parking_lot::Mutex::new(None),
        }
    }

    fn set_active(&self, stdin: Option<ChildStdin>, stopping: Arc<AtomicBool>) {
        let mut g = self.slot.lock();
        if let Some(mut prev) = g.take() {
            prev.stopping.store(true, Ordering::SeqCst);
            Self::write_stop_and_drop(prev.stdin.take());
        }
        *g = Some(EmergencyTapSlot { stdin, stopping });
    }

    fn write_mute(&self, muted: bool) {
        let mut g = self.slot.lock();
        if let Some(slot) = g.as_mut() {
            if let Some(stdin) = slot.stdin.as_mut() {
                let cmd = if muted { b"MUTE 1\n" } else { b"MUTE 0\n" };
                let _ = stdin.write_all(cmd);
                let _ = stdin.flush();
            }
        }
    }

    fn write_stop_and_drop(stdin: Option<ChildStdin>) {
        if let Some(mut stdin) = stdin {
            let stop_cmd: &[u8] = if cfg!(target_os = "macos") {
                b"STOP\n"
            } else {
                b"MUTE 0\nSTOP\n"
            };
            let _ = stdin.write_all(stop_cmd);
            let _ = stdin.flush();
            drop(stdin); // EOF also guarantees helper unmutes immediately
        }
    }

    /// Crash-safe immediate unmute + stop: never blocks on async locks or process waits.
    pub fn emergency_restore_sync(&self) {
        let taken = self.slot.lock().take();
        if let Some(mut slot) = taken {
            slot.stopping.store(true, Ordering::SeqCst);
            Self::write_stop_and_drop(slot.stdin.take());
        }
    }
}

/// Crash-safe per-app native audio tap wrapper (CoreAudio Process Tap on macOS, WASAPI on Windows).
/// Drop / stop_capture always writes STOP (and MUTE 0 on Windows) + closes stdin so the helper
/// immediately restores original speaker audio even on unexpected teardown.
pub struct ProcessTap {
    child: Option<Child>,
    emergency: Arc<ProcessTapEmergencyHandle>,
    stopping: Arc<AtomicBool>,
    target_pid: Option<u32>,
    original_muted: bool,
    format: Option<TapFormat>,
}

impl Default for ProcessTap {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessTap {
    pub fn new() -> Self {
        Self::new_with_emergency(Arc::new(ProcessTapEmergencyHandle::new()))
    }

    pub fn new_with_emergency(emergency: Arc<ProcessTapEmergencyHandle>) -> Self {
        Self {
            child: None,
            emergency,
            stopping: Arc::new(AtomicBool::new(false)),
            target_pid: None,
            original_muted: false,
            format: None,
        }
    }

    pub fn emergency_handle(&self) -> Arc<ProcessTapEmergencyHandle> {
        self.emergency.clone()
    }

    pub fn is_capturing(&self) -> bool {
        self.child.is_some()
    }

    pub fn target_pid(&self) -> Option<u32> {
        self.target_pid
    }

    pub fn format(&self) -> Option<&TapFormat> {
        self.format.as_ref()
    }

    pub async fn start_capture(
        &mut self,
        resource_dir: Option<&Path>,
        pid: u32,
        muted: bool,
        event_tx: mpsc::UnboundedSender<TapEvent>,
    ) -> Result<TapFormat, String> {
        self.stop_capture();

        let bin = resolve_audio_tap_binary(resource_dir).ok_or_else(|| {
            "Native audio helper binary missing. Run `npm run build` first.".to_string()
        })?;

        let stopping = Arc::new(AtomicBool::new(false));
        let mut child = Command::new(&bin)
            .args(["--tap", &pid.to_string(), "--muted", if muted { "1" } else { "0" }])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to spawn native audio tap: {e}"))?;

        let stdin = child.stdin.take();
        // Register stdin in the emergency handle immediately after spawn so exit cleanup
        // can ALWAYS unmute even if the app quits during the 10s `ready_rx` await.
        self.emergency.set_active(stdin, stopping.clone());
        let stdout = child.stdout.take().ok_or("Missing stdout on audio tap")?;
        let stderr = child.stderr.take().ok_or("Missing stderr on audio tap")?;

        // Stdout PCM reader thread (blocking OS read -> lock-free mpsc channel)
        let pcm_tx = event_tx.clone();
        let pcm_stop = stopping.clone();
        std::thread::Builder::new()
            .name("audio-tap-stdout".into())
            .spawn(move || {
                use std::io::Read;
                let mut reader = stdout;
                let mut buf = vec![0u8; 16 * 1024];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if pcm_stop.load(Ordering::Relaxed) {
                                break;
                            }
                            let now_ms = chrono::Utc::now().timestamp_millis();
                            if pcm_tx
                                .send(TapEvent::Pcm {
                                    data: buf[..n].to_vec(),
                                    captured_at_ms: now_ms,
                                })
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn stdout reader: {e}"))?;

        // Stderr NDJSON event reader thread
        let (ready_tx, ready_rx) = oneshot::channel::<Result<TapFormat, String>>();
        let err_tx = event_tx.clone();
        let err_stop = stopping.clone();
        std::thread::Builder::new()
            .name("audio-tap-stderr".into())
            .spawn(move || {
                use std::io::{BufRead, BufReader};
                let mut ready_tx = Some(ready_tx);
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(evt) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    let kind = evt.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    match kind {
                        "ready" => {
                            let sample_rate = evt.get("sampleRate").and_then(|v| v.as_u64()).unwrap_or(48_000) as u32;
                            let channels = evt.get("channels").and_then(|v| v.as_u64()).unwrap_or(2) as usize;
                            let format = if evt.get("format").and_then(|v| v.as_str()) == Some("s16le") {
                                "s16le".to_string()
                            } else {
                                "f32le".to_string()
                            };
                            let muted_flag = evt.get("muted").and_then(|v| v.as_bool()).unwrap_or(muted);
                            let target_pid = evt.get("targetPid").and_then(|v| v.as_u64()).unwrap_or(pid as u64) as u32;
                            let tapped_pids = evt
                                .get("tappedPids")
                                .and_then(|v| v.as_array())
                                .map(|arr| arr.iter().filter_map(|x| x.as_u64().map(|n| n as u32)).collect())
                                .unwrap_or_else(|| vec![pid]);
                            let output_hw_latency_ms = evt.get("outputHwLatencyMs").and_then(|v| v.as_f64());
                            let output_transport = evt.get("outputTransport").and_then(|v| v.as_str()).map(str::to_string);
                            let output_device_name = evt.get("outputDeviceName").and_then(|v| v.as_str()).map(str::to_string);

                            let tf = TapFormat {
                                sample_rate,
                                channels,
                                format,
                                muted: muted_flag,
                                target_pid,
                                tapped_pids,
                                output_hw_latency_ms,
                                output_transport: output_transport.clone(),
                                output_device_name: output_device_name.clone(),
                            };
                            if let Some(hw_ms) = output_hw_latency_ms {
                                let _ = err_tx.send(TapEvent::OutputRouteChanged(OutputRouteInfo {
                                    output_hw_latency_ms: hw_ms,
                                    output_transport: output_transport.unwrap_or_else(|| "other".into()),
                                    output_device_name: output_device_name.unwrap_or_else(|| "Default Output".into()),
                                }));
                            }
                            if let Some(tx) = ready_tx.take() {
                                let _ = tx.send(Ok(tf));
                            }
                        }
                        "format_changed" => {
                            let sr = evt.get("sampleRate").and_then(|v| v.as_u64()).unwrap_or(48_000) as u32;
                            let ch = evt.get("channels").and_then(|v| v.as_u64()).unwrap_or(2) as usize;
                            let fmt = if evt.get("format").and_then(|v| v.as_str()) == Some("s16le") {
                                InputSampleFormat::S16Le
                            } else {
                                InputSampleFormat::F32Le
                            };
                            let _ = err_tx.send(TapEvent::FormatChanged { sample_rate: sr, channels: ch, format: fmt });
                        }
                        "mute_changed" => {
                            let m = evt.get("muted").and_then(|v| v.as_bool()).unwrap_or(false);
                            let note = evt.get("note").and_then(|v| v.as_str()).map(str::to_string);
                            let _ = err_tx.send(TapEvent::MuteChanged { muted: m, note });
                        }
                        "output_route_changed" => {
                            let info = OutputRouteInfo {
                                output_hw_latency_ms: evt.get("outputHwLatencyMs").and_then(|v| v.as_f64()).unwrap_or(15.0),
                                output_transport: evt.get("outputTransport").and_then(|v| v.as_str()).unwrap_or("other").to_string(),
                                output_device_name: evt.get("outputDeviceName").and_then(|v| v.as_str()).unwrap_or("Default Output").to_string(),
                            };
                            let _ = err_tx.send(TapEvent::OutputRouteChanged(info));
                        }
                        "processes_updated" => {
                            let pids = evt
                                .get("tappedPids")
                                .and_then(|v| v.as_array())
                                .map(|arr| arr.iter().filter_map(|x| x.as_u64().map(|n| n as u32)).collect())
                                .unwrap_or_default();
                            let _ = err_tx.send(TapEvent::ProcessesUpdated(pids));
                        }
                        "error" => {
                            let msg = evt.get("message").and_then(|v| v.as_str()).unwrap_or("Unknown native audio tap error").to_string();
                            if let Some(tx) = ready_tx.take() {
                                let _ = tx.send(Err(msg));
                            } else if !err_stop.load(Ordering::Relaxed) {
                                let _ = err_tx.send(TapEvent::Error(msg));
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(Err("Native audio tap exited before ready.".to_string()));
                }
                if !err_stop.load(Ordering::Relaxed) {
                    let _ = err_tx.send(TapEvent::Closed(None));
                }
            })
            .map_err(|e| format!("Failed to spawn stderr reader: {e}"))?;

        self.child = Some(child);
        self.stopping = stopping;
        self.target_pid = Some(pid);
        self.original_muted = muted;

        match tokio::time::timeout(Duration::from_secs(10), ready_rx).await {
            Ok(Ok(Ok(tf))) => {
                self.format = Some(tf.clone());
                Ok(tf)
            }
            Ok(Ok(Err(e))) => {
                self.stop_capture();
                Err(e)
            }
            Ok(Err(_)) => {
                self.stop_capture();
                Err("Native audio tap closed during initialization.".to_string())
            }
            Err(_) => {
                self.stop_capture();
                Err("Timed out waiting for native audio tap. Check macOS System Audio Recording permissions.".to_string())
            }
        }
    }

    pub fn set_original_muted(&mut self, muted: bool) {
        self.original_muted = muted;
        self.emergency.write_mute(muted);
    }

    pub fn stop_capture(&mut self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.original_muted = false;
        self.emergency.emergency_restore_sync();
        if let Some(mut child) = self.child.take() {
            // Reap the helper off the Tokio worker / main thread so stop/switch never stalls up to 600ms.
            // Stdin was already closed above, so the helper immediately unmutes & exits cleanly.
            std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + Duration::from_millis(600);
                loop {
                    if let Ok(Some(_)) = child.try_wait() {
                        return;
                    }
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(15));
                }
            });
        }
        self.target_pid = None;
        self.format = None;
    }

    pub fn emergency_restore_sync(&mut self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.original_muted = false;
        self.emergency.emergency_restore_sync();
        if let Some(mut child) = self.child.take() {
            let deadline = std::time::Instant::now() + Duration::from_millis(150);
            loop {
                if let Ok(Some(_)) = child.try_wait() {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        self.target_pid = None;
        self.format = None;
    }
}

impl Drop for ProcessTap {
    fn drop(&mut self) {
        self.emergency_restore_sync();
    }
}
