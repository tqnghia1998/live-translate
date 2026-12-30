use crate::audio::mdx_stft::{
    MdxStreamingStft, StereoCubicResampler, MDX_DIM_F, MDX_DIM_T, MDX_HOP, MDX_HOP_FRAMES,
    MDX_SAMPLE_RATE,
};
use crate::audio::vocal_model::{ensure_vocal_model_downloaded, get_vocal_models_dir};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::TensorRef;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc as std_mpsc, Arc};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum VocalSeparatorEvent {
    DownloadProgress(u8),
    Ready { provider: String, load_ms: u64 },
    Instrumental {
        pcm_float32: Vec<u8>,
        sample_rate: u32,
        channels: usize,
        captured_at_ms: f64,
        infer_ms: u64,
    },
    Overloaded { avg_infer_ms: u64 },
    Error(String),
}

struct PcmBatch {
    pcm_float32: Vec<u8>,
    sample_rate: u32,
    channels: usize,
    captured_at_ms: f64,
}

enum WorkerMsg {
    Pcm(PcmBatch),
    Reset(u64),
    Shutdown,
}

/// Fixed-capacity ring buffer for 1.8s instant prefill history (zero per-chunk heap allocations
/// even while Keep BGM is OFF in Mute mode).
struct PrefillRing {
    buf: Vec<u8>,
    write_pos: usize,
    len: usize,
    sample_rate: u32,
    channels: usize,
    last_captured_at_ms: f64,
}

impl PrefillRing {
    fn new() -> Self {
        Self {
            buf: Vec::new(),
            write_pos: 0,
            len: 0,
            sample_rate: 0,
            channels: 0,
            last_captured_at_ms: 0.0,
        }
    }

    fn clear(&mut self) {
        self.write_pos = 0;
        self.len = 0;
        self.last_captured_at_ms = 0.0;
    }

    fn push(&mut self, pcm_float32: &[u8], sample_rate: u32, channels: usize, captured_at_ms: f64) {
        if pcm_float32.is_empty() || sample_rate == 0 || channels == 0 {
            return;
        }
        let bpf = channels * 4;
        let max_bytes =
            ((sample_rate as f64 * (PREFILL_MAX_MS / 1000.0)).round() as usize) * bpf;
        if self.sample_rate != sample_rate || self.channels != channels || self.buf.len() != max_bytes {
            self.sample_rate = sample_rate;
            self.channels = channels;
            self.buf.resize(max_bytes, 0);
            self.write_pos = 0;
            self.len = 0;
        }
        if max_bytes == 0 {
            return;
        }
        let slice = if pcm_float32.len() >= max_bytes {
            &pcm_float32[pcm_float32.len() - max_bytes..]
        } else {
            pcm_float32
        };
        let first = (max_bytes - self.write_pos).min(slice.len());
        self.buf[self.write_pos..self.write_pos + first].copy_from_slice(&slice[..first]);
        let rem = slice.len() - first;
        if rem > 0 {
            self.buf[..rem].copy_from_slice(&slice[first..]);
            self.write_pos = rem;
        } else {
            self.write_pos = (self.write_pos + first) % max_bytes;
        }
        self.len = (self.len + slice.len()).min(max_bytes);
        self.last_captured_at_ms = captured_at_ms;
    }

    fn snapshot(&self) -> Option<PcmBatch> {
        if self.len == 0 || self.buf.is_empty() || self.sample_rate == 0 || self.channels == 0 {
            return None;
        }
        let cap = self.buf.len();
        let start = (self.write_pos + cap - self.len) % cap;
        let mut out = Vec::with_capacity(self.len);
        let first = (cap - start).min(self.len);
        out.extend_from_slice(&self.buf[start..start + first]);
        let rem = self.len - first;
        if rem > 0 {
            out.extend_from_slice(&self.buf[..rem]);
        }
        Some(PcmBatch {
            pcm_float32: out,
            sample_rate: self.sample_rate,
            channels: self.channels,
            captured_at_ms: self.last_captured_at_ms,
        })
    }
}

const PREFILL_MAX_MS: f64 = 1800.0;
/// Coalesce 5.33 ms CoreAudio chunks into ~40 ms worker messages so 128 channel slots hold ~5.1 s
/// of audio (>3x the 1.49 s hop budget) without silently dropping PCM during moderate inference hops.
const PCM_COALESCE_MS: f64 = 40.0;
const WORKER_CHANNEL_SLOTS: usize = 128;
/// Auto-unload the 300-500 MB ORT + CoreML session after 90 s of Pause/Mute inactivity
/// (fast to reload on next Keep BGM toggle thanks to persistent CoreML model_cache_dir).
const WORKER_IDLE_UNLOAD_SECS: u64 = 90;

pub struct AiVocalSeparator {
    worker_tx: Option<std_mpsc::SyncSender<WorkerMsg>>,
    worker_alive: Arc<AtomicBool>,
    worker_shutdown: Arc<AtomicBool>,
    reset_epoch: Arc<AtomicU64>,
    prefill: PrefillRing,
    pending_pcm: Vec<u8>,
    pending_sr: u32,
    pending_ch: usize,
    pending_captured_at_ms: f64,
    event_tx: mpsc::UnboundedSender<VocalSeparatorEvent>,
    active: bool,
}

impl AiVocalSeparator {
    pub fn new(event_tx: mpsc::UnboundedSender<VocalSeparatorEvent>) -> Self {
        Self {
            worker_tx: None,
            worker_alive: Arc::new(AtomicBool::new(false)),
            worker_shutdown: Arc::new(AtomicBool::new(false)),
            reset_epoch: Arc::new(AtomicU64::new(0)),
            prefill: PrefillRing::new(),
            pending_pcm: Vec::new(),
            pending_sr: 0,
            pending_ch: 0,
            pending_captured_at_ms: 0.0,
            event_tx,
            active: false,
        }
    }

    pub fn is_ready(&self) -> bool {
        self.active && self.worker_tx.is_some() && self.worker_alive.load(Ordering::Acquire)
    }

    pub fn record_history(
        &mut self,
        pcm_float32: &[u8],
        sample_rate: u32,
        channels: usize,
        captured_at_ms: f64,
    ) {
        self.prefill
            .push(pcm_float32, sample_rate, channels, captured_at_ms);
    }

    pub fn clear_history(&mut self) {
        self.prefill.clear();
    }

    pub fn start_with_model_path(&mut self, model_path: PathBuf) -> Result<(), String> {
        // If previous worker auto-unloaded after idle timeout, drop the stale sender so we respawn.
        if self.worker_tx.is_some() && !self.worker_alive.load(Ordering::Acquire) {
            self.worker_tx = None;
        }
        if self.worker_tx.is_some() {
            self.active = true;
            return Ok(());
        }
        let (tx, rx) = std_mpsc::sync_channel::<WorkerMsg>(WORKER_CHANNEL_SLOTS);
        let evt_tx = self.event_tx.clone();
        let alive = Arc::new(AtomicBool::new(true));
        let shutdown = Arc::new(AtomicBool::new(false));
        let reset_epoch = Arc::new(AtomicU64::new(0));
        let initial_prefill = self.prefill.snapshot();

        let alive_worker = alive.clone();
        let shutdown_worker = shutdown.clone();
        let reset_worker = reset_epoch.clone();
        std::thread::Builder::new()
            .name("vocal-separator-ort".into())
            .spawn(move || {
                run_worker_thread(
                    model_path,
                    rx,
                    evt_tx,
                    initial_prefill,
                    shutdown_worker,
                    reset_worker,
                );
                alive_worker.store(false, Ordering::Release);
            })
            .map_err(|e| format!("Failed to spawn vocal separator thread: {e}"))?;

        self.worker_tx = Some(tx);
        self.worker_alive = alive;
        self.worker_shutdown = shutdown;
        self.reset_epoch = reset_epoch;
        self.pending_pcm.clear();
        self.active = true;
        Ok(())
    }

    pub fn event_sender(&self) -> mpsc::UnboundedSender<VocalSeparatorEvent> {
        self.event_tx.clone()
    }

    pub async fn start(&mut self) -> Result<(), String> {
        if self.worker_tx.is_some() && self.worker_alive.load(Ordering::Acquire) {
            self.active = true;
            return Ok(());
        }
        let prog_tx = self.event_tx.clone();
        let model_path = ensure_vocal_model_downloaded(move |pct| {
            let _ = prog_tx.send(VocalSeparatorEvent::DownloadProgress(pct));
        })
        .await?;
        self.start_with_model_path(model_path)
    }

    pub fn push_pcm(
        &mut self,
        pcm_float32: Vec<u8>,
        sample_rate: u32,
        channels: usize,
        captured_at_ms: f64,
    ) {
        if !self.active || pcm_float32.is_empty() || sample_rate == 0 || channels == 0 {
            return;
        }
        if !self.worker_alive.load(Ordering::Acquire) {
            self.worker_tx = None;
            return;
        }
        let Some(tx) = &self.worker_tx else {
            return;
        };

        if !self.pending_pcm.is_empty()
            && (self.pending_sr != sample_rate || self.pending_ch != channels)
        {
            let flushed = std::mem::take(&mut self.pending_pcm);
            let _ = tx.try_send(WorkerMsg::Pcm(PcmBatch {
                pcm_float32: flushed,
                sample_rate: self.pending_sr,
                channels: self.pending_ch,
                captured_at_ms: self.pending_captured_at_ms,
            }));
        }

        self.pending_sr = sample_rate;
        self.pending_ch = channels;
        self.pending_captured_at_ms = captured_at_ms;
        self.pending_pcm.extend_from_slice(&pcm_float32);

        let target_bytes =
            ((sample_rate as f64 * (PCM_COALESCE_MS / 1000.0)).round() as usize) * channels * 4;
        if self.pending_pcm.len() >= target_bytes {
            let batch = std::mem::take(&mut self.pending_pcm);
            let _ = tx.try_send(WorkerMsg::Pcm(PcmBatch {
                pcm_float32: batch,
                sample_rate,
                channels,
                captured_at_ms,
            }));
        }
    }

    pub fn reset(&mut self) {
        self.pending_pcm.clear();
        let next_epoch = self.reset_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        if let Some(tx) = &self.worker_tx {
            let _ = tx.try_send(WorkerMsg::Reset(next_epoch));
        }
    }

    pub fn stop(&mut self) {
        self.active = false;
        self.pending_pcm.clear();
        self.worker_shutdown.store(true, Ordering::Release);
        if let Some(tx) = self.worker_tx.take() {
            let _ = tx.try_send(WorkerMsg::Shutdown);
        }
    }
}

impl Drop for AiVocalSeparator {
    fn drop(&mut self) {
        self.stop();
    }
}

fn build_ort_session(model_path: &PathBuf) -> Result<(Session, String), String> {
    let env = ort::init()
        .build()
        .map_err(|e| format!("ort init error: {e}"))?;
    let cpu_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let intra = (cpu_count / 2).clamp(1, 4);

    #[cfg(target_os = "macos")]
    {
        let cache_dir = get_vocal_models_dir().join("coreml-cache");
        let _ = std::fs::create_dir_all(&cache_dir);
        let cache_str = cache_dir.to_string_lossy().to_string();

        // Prefer CoreML MLProgram with static input shapes & persistent compiled cache so
        // Stop->Start and idle-unload reloads avoid multi-second .mlmodelc recompilation.
        if let Ok(builder) = Session::builder(&env) {
            if let Ok(builder) = builder
                .with_intra_threads(intra)
                .and_then(|b| b.with_inter_threads(1))
                .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3))
                .and_then(|b| {
                    b.with_execution_providers([
                        ort::ep::CoreML::default()
                            .with_model_format(ort::ep::coreml::ModelFormat::MLProgram)
                            .with_static_input_shapes(true)
                            .with_model_cache_dir(cache_str.clone())
                            .build(),
                        ort::ep::CPU::default().build(),
                    ])
                })
            {
                let mut builder = builder;
                if let Ok(sess) = builder.commit_from_file(model_path) {
                    return Ok((sess, "coreml-mlprogram:rust".to_string()));
                }
            }
        }

        // Fallback to default CoreML EP (with cache dir) before CPU
        if let Ok(builder) = Session::builder(&env) {
            if let Ok(mut builder) = builder
                .with_intra_threads(intra)
                .and_then(|b| b.with_inter_threads(1))
                .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3))
                .and_then(|b| {
                    b.with_execution_providers([
                        ort::ep::CoreML::default()
                            .with_model_cache_dir(cache_str)
                            .build(),
                        ort::ep::CPU::default().build(),
                    ])
                })
            {
                if let Ok(sess) = builder.commit_from_file(model_path) {
                    return Ok((sess, "coreml:rust".to_string()));
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(builder) = Session::builder(&env) {
            if let Ok(mut builder) = builder
                .with_intra_threads(intra)
                .and_then(|b| b.with_inter_threads(1))
                .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3))
                .and_then(|b| {
                    b.with_execution_providers([
                        ort::ep::DirectML::default().build(),
                        ort::ep::CPU::default().build(),
                    ])
                })
            {
                if let Ok(sess) = builder.commit_from_file(model_path) {
                    return Ok((sess, "dml:rust".to_string()));
                }
            }
        }
    }

    let sess = Session::builder(&env)
        .map_err(|e| format!("ort builder error: {e}"))?
        .with_intra_threads(intra)
        .map_err(|e| format!("ort thread error: {e}"))?
        .with_inter_threads(1)
        .map_err(|e| format!("ort inter-thread error: {e}"))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| format!("ort opt level error: {e}"))?
        .commit_from_file(model_path)
        .map_err(|e| format!("ort load model error: {e}"))?;
    Ok((sess, "cpu:rust".to_string()))
}

struct WorkerState {
    stft: MdxStreamingStft,
    input_rate: u32,
    down: StereoCubicResampler,
    up: StereoCubicResampler,
    byte_rem: Vec<u8>,
    in_l: Vec<f32>,
    in_r: Vec<f32>,
    current_hop_peak: f32,
    consecutive_silent_hops: u32,
    consecutive_slow_hops: u32,
    slow_sum_ms: u64,
    budget_ms: u64,
    seen_reset_epoch: u64,
}

impl WorkerState {
    fn new() -> Self {
        let budget_ms: u64 =
            ((MDX_HOP_FRAMES * MDX_HOP) as f64 / MDX_SAMPLE_RATE as f64 * 1000.0).round() as u64;
        Self {
            stft: MdxStreamingStft::new(),
            input_rate: 48_000,
            down: StereoCubicResampler::new(48_000, MDX_SAMPLE_RATE as u32),
            up: StereoCubicResampler::new(MDX_SAMPLE_RATE as u32, 48_000),
            byte_rem: Vec::new(),
            in_l: Vec::new(),
            in_r: Vec::new(),
            current_hop_peak: 0.0,
            consecutive_silent_hops: 0,
            consecutive_slow_hops: 0,
            slow_sum_ms: 0,
            budget_ms,
            seen_reset_epoch: 0,
        }
    }

    fn reset(&mut self, epoch: u64) {
        self.stft.reset();
        self.down.reset();
        self.up.reset();
        self.byte_rem.clear();
        self.current_hop_peak = 0.0;
        self.consecutive_silent_hops = 0;
        self.consecutive_slow_hops = 0;
        self.slow_sum_ms = 0;
        self.seen_reset_epoch = epoch;
    }

    fn process_batch(
        &mut self,
        batch: PcmBatch,
        session: &mut Session,
        event_tx: &mpsc::UnboundedSender<VocalSeparatorEvent>,
        shutdown: &AtomicBool,
        reset_epoch: &AtomicU64,
    ) {
        let cur_epoch = reset_epoch.load(Ordering::Acquire);
        if cur_epoch != self.seen_reset_epoch {
            self.reset(cur_epoch);
        }

        let sr = if batch.sample_rate > 0 {
            batch.sample_rate
        } else {
            48_000
        };
        if sr != self.input_rate {
            self.input_rate = sr;
            self.down = StereoCubicResampler::new(sr, MDX_SAMPLE_RATE as u32);
            self.up = StereoCubicResampler::new(MDX_SAMPLE_RATE as u32, sr);
            self.stft.reset();
            self.byte_rem.clear();
            self.current_hop_peak = 0.0;
            self.consecutive_silent_hops = 0;
        }
        let ch = batch.channels.max(1);
        let bpf = ch * 4;
        let data: Vec<u8> = if !self.byte_rem.is_empty() {
            let mut merged = Vec::with_capacity(self.byte_rem.len() + batch.pcm_float32.len());
            merged.extend_from_slice(&self.byte_rem);
            merged.extend_from_slice(&batch.pcm_float32);
            self.byte_rem.clear();
            merged
        } else {
            batch.pcm_float32
        };
        let frames = data.len() / bpf;
        let consumed = frames * bpf;
        if consumed < data.len() {
            self.byte_rem.extend_from_slice(&data[consumed..]);
        }
        if frames == 0 {
            return;
        }

        self.in_l.clear();
        self.in_r.clear();
        self.in_l.reserve(frames);
        self.in_r.reserve(frames);
        for f in 0..frames {
            let base = f * bpf;
            let l = f32::from_le_bytes([data[base], data[base + 1], data[base + 2], data[base + 3]]);
            let r = if ch >= 2 {
                f32::from_le_bytes([
                    data[base + 4],
                    data[base + 5],
                    data[base + 6],
                    data[base + 7],
                ])
            } else {
                l
            };
            self.in_l.push(l);
            self.in_r.push(r);
            self.current_hop_peak = self.current_hop_peak.max(l.abs()).max(r.abs());
        }

        let (dl, dr) = self.down.process(&self.in_l, &self.in_r);
        self.stft.push_44k(dl, dr, batch.captured_at_ms);

        while self.stft.has_hop_ready() {
            if shutdown.load(Ordering::Acquire) {
                return;
            }
            let cur_epoch = reset_epoch.load(Ordering::Acquire);
            if cur_epoch != self.seen_reset_epoch {
                self.reset(cur_epoch);
                return;
            }

            let raw_silent = self.current_hop_peak < 0.0015;
            self.current_hop_peak = 0.0;
            self.consecutive_silent_hops = if raw_silent {
                self.consecutive_silent_hops + 1
            } else {
                0
            };

            let (tensor_data, slice_captured_at_ms) = self.stft.consume_model_input();
            if self.consecutive_silent_hops >= 2 {
                self.stft.clear_prev_tail();
                let silent_frames = ((MDX_HOP_FRAMES * MDX_HOP) as f64
                    / MDX_SAMPLE_RATE as f64
                    * self.input_rate as f64)
                    .round() as usize;
                let _ = event_tx.send(VocalSeparatorEvent::Instrumental {
                    pcm_float32: vec![0u8; silent_frames * 2 * 4],
                    sample_rate: self.input_rate,
                    channels: 2,
                    captured_at_ms: slice_captured_at_ms,
                    infer_ms: 0,
                });
                continue;
            }

            let infer_start = Instant::now();
            let input_val = match TensorRef::from_array_view((
                [1usize, 4, MDX_DIM_F, MDX_DIM_T],
                tensor_data,
            )) {
                Ok(t) => t,
                Err(e) => {
                    let _ = event_tx.send(VocalSeparatorEvent::Error(format!(
                        "ort tensor err: {e}"
                    )));
                    continue;
                }
            };
            let outputs = match session.run(ort::inputs![input_val]) {
                Ok(o) => o,
                Err(e) => {
                    let _ = event_tx.send(VocalSeparatorEvent::Error(format!("ort run err: {e}")));
                    continue;
                }
            };
            if shutdown.load(Ordering::Acquire)
                || reset_epoch.load(Ordering::Acquire) != self.seen_reset_epoch
            {
                return;
            }
            let Ok((_, out_slice)) = outputs[0].try_extract_tensor::<f32>() else {
                continue;
            };
            let (sl, sr_slice) = self.stft.synthesize_hop_output(out_slice);
            let (ul, ur) = self.up.process(sl, sr_slice);
            let out_n = ul.len().min(ur.len());
            let mut out_bytes = Vec::with_capacity(out_n * 8);
            for i in 0..out_n {
                out_bytes.extend_from_slice(&ul[i].clamp(-0.98, 0.98).to_le_bytes());
                out_bytes.extend_from_slice(&ur[i].clamp(-0.98, 0.98).to_le_bytes());
            }
            let infer_ms = infer_start.elapsed().as_millis() as u64;
            let _ = event_tx.send(VocalSeparatorEvent::Instrumental {
                pcm_float32: out_bytes,
                sample_rate: self.input_rate,
                channels: 2,
                captured_at_ms: slice_captured_at_ms,
                infer_ms,
            });

            if infer_ms > self.budget_ms.saturating_sub(80) {
                self.consecutive_slow_hops += 1;
                self.slow_sum_ms += infer_ms;
                if self.consecutive_slow_hops >= 4 {
                    let avg = self.slow_sum_ms / self.consecutive_slow_hops as u64;
                    self.consecutive_slow_hops = 0;
                    self.slow_sum_ms = 0;
                    let _ = event_tx.send(VocalSeparatorEvent::Overloaded { avg_infer_ms: avg });
                }
            } else {
                self.consecutive_slow_hops = 0;
                self.slow_sum_ms = 0;
            }
        }
    }
}

fn run_worker_thread(
    model_path: PathBuf,
    rx: std_mpsc::Receiver<WorkerMsg>,
    event_tx: mpsc::UnboundedSender<VocalSeparatorEvent>,
    initial_prefill: Option<PcmBatch>,
    shutdown: Arc<AtomicBool>,
    reset_epoch: Arc<AtomicU64>,
) {
    let t0 = Instant::now();
    let (mut session, provider) = match build_ort_session(&model_path) {
        Ok(v) => v,
        Err(e) => {
            let _ = event_tx.send(VocalSeparatorEvent::Error(e));
            return;
        }
    };

    if shutdown.load(Ordering::Acquire) {
        return;
    }

    // Warm-up pass
    let warm_data = vec![0.0f32; 4 * MDX_DIM_F * MDX_DIM_T];
    if let Ok(t) =
        TensorRef::from_array_view(([1usize, 4, MDX_DIM_F, MDX_DIM_T], warm_data.as_slice()))
    {
        let _ = session.run(ort::inputs![t]);
    }
    drop(warm_data);
    if shutdown.load(Ordering::Acquire) {
        return;
    }
    let _ = event_tx.send(VocalSeparatorEvent::Ready {
        provider,
        load_ms: t0.elapsed().as_millis() as u64,
    });

    let mut worker = WorkerState::new();
    // Replay the full 1.8s prefill history cleanly AFTER session init (zero dropped prefill chunks!)
    if let Some(prefill_batch) = initial_prefill {
        worker.process_batch(
            prefill_batch,
            &mut session,
            &event_tx,
            &shutdown,
            &reset_epoch,
        );
    }

    let idle_timeout = Duration::from_secs(WORKER_IDLE_UNLOAD_SECS);
    loop {
        if shutdown.load(Ordering::Acquire) {
            break;
        }
        match rx.recv_timeout(idle_timeout) {
            Ok(WorkerMsg::Shutdown) => break,
            Ok(WorkerMsg::Reset(epoch)) => {
                worker.reset(epoch);
            }
            Ok(WorkerMsg::Pcm(batch)) => {
                worker.process_batch(batch, &mut session, &event_tx, &shutdown, &reset_epoch);
            }
            Err(std_mpsc::RecvTimeoutError::Timeout) => {
                // Idle for 90 s (Pause/Mute) -> drop ORT/CoreML session to reclaim 300-500 MB RAM
                break;
            }
            Err(std_mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}
