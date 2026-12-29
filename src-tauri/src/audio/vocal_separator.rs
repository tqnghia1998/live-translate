use crate::audio::mdx_stft::{
    MdxStreamingStft, StereoCubicResampler, MDX_DIM_F, MDX_DIM_T, MDX_HOP, MDX_HOP_FRAMES,
    MDX_SAMPLE_RATE,
};
use crate::audio::vocal_model::ensure_vocal_model_downloaded;
use ort::session::Session;
use ort::value::TensorRef;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::mpsc as std_mpsc;
use std::time::Instant;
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

enum WorkerMsg {
    Pcm {
        pcm_float32: Vec<u8>,
        sample_rate: u32,
        channels: usize,
        captured_at_ms: f64,
    },
    Reset,
    Shutdown,
}

struct PrefillChunk {
    pcm_float32: Vec<u8>,
    sample_rate: u32,
    channels: usize,
    captured_at_ms: f64,
}

const PREFILL_MAX_MS: f64 = 1800.0;

pub struct AiVocalSeparator {
    worker_tx: Option<std_mpsc::SyncSender<WorkerMsg>>,
    prefill: VecDeque<PrefillChunk>,
    prefill_ms: f64,
    event_tx: mpsc::UnboundedSender<VocalSeparatorEvent>,
    active: bool,
}

impl AiVocalSeparator {
    pub fn new(event_tx: mpsc::UnboundedSender<VocalSeparatorEvent>) -> Self {
        Self {
            worker_tx: None,
            prefill: VecDeque::new(),
            prefill_ms: 0.0,
            event_tx,
            active: false,
        }
    }

    pub fn is_ready(&self) -> bool {
        self.active && self.worker_tx.is_some()
    }

    pub fn record_history(
        &mut self,
        pcm_float32: &[u8],
        sample_rate: u32,
        channels: usize,
        captured_at_ms: f64,
    ) {
        if pcm_float32.is_empty() || sample_rate == 0 || channels == 0 {
            return;
        }
        let frames = pcm_float32.len() / (channels * 4);
        let dur_ms = (frames as f64 / sample_rate as f64) * 1000.0;
        self.prefill.push_back(PrefillChunk {
            pcm_float32: pcm_float32.to_vec(),
            sample_rate,
            channels,
            captured_at_ms,
        });
        self.prefill_ms += dur_ms;
        while self.prefill_ms > PREFILL_MAX_MS && self.prefill.len() > 1 {
            if let Some(old) = self.prefill.pop_front() {
                let f = old.pcm_float32.len() / (old.channels.max(1) * 4);
                self.prefill_ms -= (f as f64 / old.sample_rate.max(1) as f64) * 1000.0;
            }
        }
    }

    pub fn clear_history(&mut self) {
        self.prefill.clear();
        self.prefill_ms = 0.0;
    }

    pub fn start_with_model_path(&mut self, model_path: PathBuf) -> Result<(), String> {
        if self.worker_tx.is_some() {
            self.active = true;
            return Ok(());
        }
        let (tx, rx) = std_mpsc::sync_channel::<WorkerMsg>(64);
        let evt_tx = self.event_tx.clone();
        std::thread::Builder::new()
            .name("vocal-separator-ort".into())
            .spawn(move || run_worker_thread(model_path, rx, evt_tx))
            .map_err(|e| format!("Failed to spawn vocal separator thread: {e}"))?;

        self.worker_tx = Some(tx);
        self.active = true;

        // Replay 1.8s instant prefill history so Hop #1 lands cleanly when Keep BGM toggles ON
        let history: Vec<PrefillChunk> = self.prefill.iter().map(|c| PrefillChunk {
            pcm_float32: c.pcm_float32.clone(),
            sample_rate: c.sample_rate,
            channels: c.channels,
            captured_at_ms: c.captured_at_ms,
        }).collect();
        for c in history {
            self.push_pcm(c.pcm_float32, c.sample_rate, c.channels, c.captured_at_ms);
        }
        Ok(())
    }

    pub fn event_sender(&self) -> mpsc::UnboundedSender<VocalSeparatorEvent> {
        self.event_tx.clone()
    }

    pub async fn start(&mut self) -> Result<(), String> {
        if self.worker_tx.is_some() {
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
        &self,
        pcm_float32: Vec<u8>,
        sample_rate: u32,
        channels: usize,
        captured_at_ms: f64,
    ) {
        if !self.active {
            return;
        }
        if let Some(tx) = &self.worker_tx {
            let _ = tx.try_send(WorkerMsg::Pcm {
                pcm_float32,
                sample_rate,
                channels,
                captured_at_ms,
            });
        }
    }

    pub fn reset(&self) {
        if let Some(tx) = &self.worker_tx {
            let _ = tx.try_send(WorkerMsg::Reset);
        }
    }

    pub fn stop(&mut self) {
        self.active = false;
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
        if let Ok(builder) = Session::builder(&env) {
            if let Ok(builder) = builder.with_intra_threads(intra) {
                if let Ok(mut builder) = builder.with_execution_providers([
                    ort::ep::CoreML::default().build(),
                    ort::ep::CPU::default().build(),
                ]) {
                    if let Ok(sess) = builder.commit_from_file(model_path) {
                        return Ok((sess, "coreml:rust".to_string()));
                    }
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(mut builder) = Session::builder(&env) {
            if let Ok(mut builder) = builder.with_intra_threads(intra) {
                if let Ok(mut builder) = builder.with_execution_providers([
                    ort::ep::DirectML::default().build(),
                    ort::ep::CPU::default().build(),
                ]) {
                    if let Ok(sess) = builder.commit_from_file(model_path) {
                        return Ok((sess, "dml:rust".to_string()));
                    }
                }
            }
        }
    }

    let sess = Session::builder(&env)
        .map_err(|e| format!("ort builder error: {e}"))?
        .with_intra_threads(intra)
        .map_err(|e| format!("ort thread error: {e}"))?
        .commit_from_file(model_path)
        .map_err(|e| format!("ort load model error: {e}"))?;
    Ok((sess, "cpu:rust".to_string()))
}

fn run_worker_thread(
    model_path: PathBuf,
    rx: std_mpsc::Receiver<WorkerMsg>,
    event_tx: mpsc::UnboundedSender<VocalSeparatorEvent>,
) {
    let t0 = Instant::now();
    let (mut session, provider) = match build_ort_session(&model_path) {
        Ok(v) => v,
        Err(e) => {
            let _ = event_tx.send(VocalSeparatorEvent::Error(e));
            return;
        }
    };

    // Warm-up pass
    let warm_data = vec![0.0f32; 4 * MDX_DIM_F * MDX_DIM_T];
    if let Ok(t) = TensorRef::from_array_view(([1usize, 4, MDX_DIM_F, MDX_DIM_T], warm_data.as_slice())) {
        let _ = session.run(ort::inputs![t]);
    }
    let _ = event_tx.send(VocalSeparatorEvent::Ready {
        provider,
        load_ms: t0.elapsed().as_millis() as u64,
    });

    let mut stft = MdxStreamingStft::new();
    let mut input_rate: u32 = 48_000;
    let mut down = StereoCubicResampler::new(48_000, MDX_SAMPLE_RATE as u32);
    let mut up = StereoCubicResampler::new(MDX_SAMPLE_RATE as u32, 48_000);
    let mut byte_rem: Vec<u8> = Vec::new();
    let mut current_hop_peak = 0.0f32;
    let mut consecutive_silent_hops = 0u32;
    let mut consecutive_slow_hops = 0u32;
    let mut slow_sum_ms = 0u64;
    let budget_ms: u64 = ((MDX_HOP_FRAMES * MDX_HOP) as f64 / MDX_SAMPLE_RATE as f64 * 1000.0).round() as u64;

    while let Ok(msg) = rx.recv() {
        match msg {
            WorkerMsg::Shutdown => break,
            WorkerMsg::Reset => {
                stft.reset();
                down.reset();
                up.reset();
                byte_rem.clear();
                current_hop_peak = 0.0;
                consecutive_silent_hops = 0;
                consecutive_slow_hops = 0;
                slow_sum_ms = 0;
            }
            WorkerMsg::Pcm {
                pcm_float32,
                sample_rate,
                channels,
                captured_at_ms,
            } => {
                let sr = if sample_rate > 0 { sample_rate } else { 48_000 };
                if sr != input_rate {
                    input_rate = sr;
                    down = StereoCubicResampler::new(sr, MDX_SAMPLE_RATE as u32);
                    up = StereoCubicResampler::new(MDX_SAMPLE_RATE as u32, sr);
                    stft.reset();
                    byte_rem.clear();
                    current_hop_peak = 0.0;
                    consecutive_silent_hops = 0;
                }
                let ch = channels.max(1);
                let bpf = ch * 4;
                let data: Vec<u8> = if !byte_rem.is_empty() {
                    [&byte_rem[..], &pcm_float32[..]].concat()
                } else {
                    pcm_float32
                };
                let frames = data.len() / bpf;
                let consumed = frames * bpf;
                byte_rem = if consumed < data.len() {
                    data[consumed..].to_vec()
                } else {
                    Vec::new()
                };
                if frames == 0 {
                    continue;
                }

                let mut in_l = Vec::with_capacity(frames);
                let mut in_r = Vec::with_capacity(frames);
                for f in 0..frames {
                    let base = f * bpf;
                    let l = f32::from_le_bytes([data[base], data[base + 1], data[base + 2], data[base + 3]]);
                    let r = if ch >= 2 {
                        f32::from_le_bytes([data[base + 4], data[base + 5], data[base + 6], data[base + 7]])
                    } else {
                        l
                    };
                    in_l.push(l);
                    in_r.push(r);
                    current_hop_peak = current_hop_peak.max(l.abs()).max(r.abs());
                }

                let (dl, dr) = down.process(&in_l, &in_r);
                if stft.push_44k(&dl, &dr, captured_at_ms) {
                    let (tensor_data, slice_captured_at_ms) = stft.consume_model_input();
                    let raw_silent = current_hop_peak < 0.0015;
                    current_hop_peak = 0.0;
                    consecutive_silent_hops = if raw_silent { consecutive_silent_hops + 1 } else { 0 };
                    if consecutive_silent_hops >= 2 {
                        stft.clear_prev_tail();
                        let silent_frames = ((MDX_HOP_FRAMES * MDX_HOP) as f64
                            / MDX_SAMPLE_RATE as f64
                            * input_rate as f64)
                            .round() as usize;
                        let _ = event_tx.send(VocalSeparatorEvent::Instrumental {
                            pcm_float32: vec![0u8; silent_frames * 2 * 4],
                            sample_rate: input_rate,
                            channels: 2,
                            captured_at_ms: slice_captured_at_ms,
                            infer_ms: 0,
                        });
                        continue;
                    }

                    let infer_start = Instant::now();
                    let input_val = match TensorRef::from_array_view((
                        [1usize, 4, MDX_DIM_F, MDX_DIM_T],
                        tensor_data.as_slice(),
                    )) {
                        Ok(t) => t,
                        Err(e) => {
                            let _ = event_tx.send(VocalSeparatorEvent::Error(format!("ort tensor err: {e}")));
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
                    let Ok((_, out_slice)) = outputs[0].try_extract_tensor::<f32>() else {
                        continue;
                    };
                    let (sl, sr_vec) = stft.synthesize_hop_output(out_slice);
                    let (ul, ur) = up.process(&sl, &sr_vec);
                    let out_n = ul.len().min(ur.len());
                    let mut out_bytes = Vec::with_capacity(out_n * 8);
                    for i in 0..out_n {
                        out_bytes.extend_from_slice(&ul[i].clamp(-0.98, 0.98).to_le_bytes());
                        out_bytes.extend_from_slice(&ur[i].clamp(-0.98, 0.98).to_le_bytes());
                    }
                    let infer_ms = infer_start.elapsed().as_millis() as u64;
                    let _ = event_tx.send(VocalSeparatorEvent::Instrumental {
                        pcm_float32: out_bytes,
                        sample_rate: input_rate,
                        channels: 2,
                        captured_at_ms: slice_captured_at_ms,
                        infer_ms,
                    });

                    if infer_ms > budget_ms.saturating_sub(80) {
                        consecutive_slow_hops += 1;
                        slow_sum_ms += infer_ms;
                        if consecutive_slow_hops >= 4 {
                            let avg = slow_sum_ms / consecutive_slow_hops as u64;
                            consecutive_slow_hops = 0;
                            slow_sum_ms = 0;
                            let _ = event_tx.send(VocalSeparatorEvent::Overloaded { avg_infer_ms: avg });
                        }
                    } else {
                        consecutive_slow_hops = 0;
                        slow_sum_ms = 0;
                    }
                }
            }
        }
    }
}
