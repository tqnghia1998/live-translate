use num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use std::f32::consts::PI;
use std::sync::Arc;

pub const MDX_SAMPLE_RATE: usize = 44_100;
pub const MDX_N_FFT: usize = 5120;
pub const MDX_HOP: usize = 1024;
pub const MDX_DIM_F: usize = 2560;
pub const MDX_DIM_T: usize = 256;
pub const MDX_COMPENSATE: f32 = 1.019;
pub const MDX_COLA_SUM: f32 = 1.875;
pub const MDX_HOP_FRAMES: usize = 64;
pub const MDX_RIGHT_MARGIN_FRAMES: usize = 10;
pub const MDX_XFADE_SAMPLES: usize = 704;

pub struct StereoCubicResampler {
    ratio: f64,
    hist_l: [f32; 4],
    hist_r: [f32; 4],
    frac_pos: f64,
}

impl StereoCubicResampler {
    pub fn new(input_rate: u32, output_rate: u32) -> Self {
        Self {
            ratio: input_rate as f64 / output_rate as f64,
            hist_l: [0.0; 4],
            hist_r: [0.0; 4],
            frac_pos: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.hist_l = [0.0; 4];
        self.hist_r = [0.0; 4];
        self.frac_pos = 0.0;
    }

    pub fn process(&mut self, in_l: &[f32], in_r: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let n = in_l.len().min(in_r.len());
        if n == 0 {
            return (Vec::new(), Vec::new());
        }
        if (self.ratio - 1.0).abs() < 1e-6 {
            return (in_l[..n].to_vec(), in_r[..n].to_vec());
        }
        let mut buf_l = Vec::with_capacity(4 + n);
        let mut buf_r = Vec::with_capacity(4 + n);
        buf_l.extend_from_slice(&self.hist_l);
        buf_r.extend_from_slice(&self.hist_r);
        buf_l.extend_from_slice(&in_l[..n]);
        buf_r.extend_from_slice(&in_r[..n]);

        let max_pos = (n + 1) as f64;
        let est = ((max_pos - self.frac_pos) / self.ratio).ceil().max(1.0) as usize + 2;
        let mut out_l = Vec::with_capacity(est);
        let mut out_r = Vec::with_capacity(est);
        let mut pos = self.frac_pos + 1.0;

        while pos < max_pos {
            let idx = pos as usize;
            let t = (pos - idx as f64) as f32;
            out_l.push(cubic_hermite(
                buf_l[idx - 1],
                buf_l[idx],
                buf_l[idx + 1],
                buf_l[idx + 2],
                t,
            ));
            out_r.push(cubic_hermite(
                buf_r[idx - 1],
                buf_r[idx],
                buf_r[idx + 1],
                buf_r[idx + 2],
                t,
            ));
            pos += self.ratio;
        }
        self.frac_pos = pos - 1.0 - n as f64;
        self.hist_l.copy_from_slice(&buf_l[n..n + 4]);
        self.hist_r.copy_from_slice(&buf_r[n..n + 4]);
        (out_l, out_r)
    }
}

#[inline]
fn cubic_hermite(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

pub struct MdxStreamingStft {
    fft_fwd: Arc<dyn Fft<f32>>,
    fft_inv: Arc<dyn Fft<f32>>,
    win: Vec<f32>,
    pcm_win_l: Vec<f32>,
    pcm_win_r: Vec<f32>,
    hop_stage_l: Vec<f32>,
    hop_stage_r: Vec<f32>,
    hop_stage_fill: usize,
    ring_l_re: Vec<f32>,
    ring_l_im: Vec<f32>,
    ring_r_re: Vec<f32>,
    ring_r_im: Vec<f32>,
    frame_wall_ms: Vec<f64>,
    tensor_buf: Vec<f32>,
    fft_buf: Vec<Complex32>,
    prev_tail_l: Vec<f32>,
    prev_tail_r: Vec<f32>,
    has_prev_tail: bool,
    total_frames: usize,
    frames_since_hop: usize,
}

impl Default for MdxStreamingStft {
    fn default() -> Self {
        Self::new()
    }
}

impl MdxStreamingStft {
    pub fn new() -> Self {
        let mut planner = FftPlanner::<f32>::new();
        let fft_fwd = planner.plan_fft_forward(MDX_N_FFT);
        let fft_inv = planner.plan_fft_inverse(MDX_N_FFT);
        let win: Vec<f32> = (0..MDX_N_FFT)
            .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / MDX_N_FFT as f32).cos()))
            .collect();
        Self {
            fft_fwd,
            fft_inv,
            win,
            pcm_win_l: vec![0.0; MDX_N_FFT],
            pcm_win_r: vec![0.0; MDX_N_FFT],
            hop_stage_l: vec![0.0; MDX_HOP],
            hop_stage_r: vec![0.0; MDX_HOP],
            hop_stage_fill: 0,
            ring_l_re: vec![0.0; MDX_DIM_T * MDX_DIM_F],
            ring_l_im: vec![0.0; MDX_DIM_T * MDX_DIM_F],
            ring_r_re: vec![0.0; MDX_DIM_T * MDX_DIM_F],
            ring_r_im: vec![0.0; MDX_DIM_T * MDX_DIM_F],
            frame_wall_ms: vec![0.0; MDX_DIM_T],
            tensor_buf: vec![0.0; 4 * MDX_DIM_F * MDX_DIM_T],
            fft_buf: vec![Complex32::new(0.0, 0.0); MDX_N_FFT],
            prev_tail_l: vec![0.0; MDX_XFADE_SAMPLES],
            prev_tail_r: vec![0.0; MDX_XFADE_SAMPLES],
            has_prev_tail: false,
            total_frames: 0,
            frames_since_hop: 0,
        }
    }

    pub fn reset(&mut self) {
        self.pcm_win_l.fill(0.0);
        self.pcm_win_r.fill(0.0);
        self.hop_stage_l.fill(0.0);
        self.hop_stage_r.fill(0.0);
        self.hop_stage_fill = 0;
        self.ring_l_re.fill(0.0);
        self.ring_l_im.fill(0.0);
        self.ring_r_re.fill(0.0);
        self.ring_r_im.fill(0.0);
        self.frame_wall_ms.fill(0.0);
        self.prev_tail_l.fill(0.0);
        self.prev_tail_r.fill(0.0);
        self.has_prev_tail = false;
        self.total_frames = 0;
        self.frames_since_hop = 0;
    }

    pub fn clear_prev_tail(&mut self) {
        self.has_prev_tail = false;
        self.prev_tail_l.fill(0.0);
        self.prev_tail_r.fill(0.0);
    }

    pub fn push_44k(&mut self, left: &[f32], right: &[f32], chunk_end_wall_ms: f64) -> bool {
        let n = left.len().min(right.len());
        let mut offset = 0;
        let mut ready = false;
        while offset < n {
            let take = (MDX_HOP - self.hop_stage_fill).min(n - offset);
            self.hop_stage_l[self.hop_stage_fill..self.hop_stage_fill + take]
                .copy_from_slice(&left[offset..offset + take]);
            self.hop_stage_r[self.hop_stage_fill..self.hop_stage_fill + take]
                .copy_from_slice(&right[offset..offset + take]);
            self.hop_stage_fill += take;
            offset += take;
            if self.hop_stage_fill == MDX_HOP {
                let rem = n - offset;
                let frame_end_ms =
                    chunk_end_wall_ms - (rem as f64 / MDX_SAMPLE_RATE as f64) * 1000.0;
                self.compute_one_stft_frame(frame_end_ms);
                self.hop_stage_fill = 0;
                self.frames_since_hop += 1;
                if self.frames_since_hop >= MDX_HOP_FRAMES {
                    ready = true;
                }
            }
        }
        ready
    }

    pub fn consume_model_input(&mut self) -> (Vec<f32>, f64) {
        self.frames_since_hop = self.frames_since_hop.saturating_sub(MDX_HOP_FRAMES);
        let plane = MDX_DIM_F * MDX_DIM_T;
        let oldest = self.total_frames as isize - MDX_DIM_T as isize;
        for t in 0..MDX_DIM_T {
            let fi = oldest + t as isize;
            if fi < 0 {
                for f in 0..MDX_DIM_F {
                    let idx = f * MDX_DIM_T + t;
                    self.tensor_buf[idx] = 0.0;
                    self.tensor_buf[plane + idx] = 0.0;
                    self.tensor_buf[2 * plane + idx] = 0.0;
                    self.tensor_buf[3 * plane + idx] = 0.0;
                }
            } else {
                let slot = (fi as usize) % MDX_DIM_T;
                let base = slot * MDX_DIM_F;
                for f in 0..MDX_DIM_F {
                    let idx = f * MDX_DIM_T + t;
                    self.tensor_buf[idx] = self.ring_l_re[base + f];
                    self.tensor_buf[plane + idx] = self.ring_l_im[base + f];
                    self.tensor_buf[2 * plane + idx] = self.ring_r_re[base + f];
                    self.tensor_buf[3 * plane + idx] = self.ring_r_im[base + f];
                }
            }
        }

        let t_start = MDX_DIM_T - MDX_RIGHT_MARGIN_FRAMES - MDX_HOP_FRAMES;
        let raw_slice_idx = oldest + t_start as isize;
        let slice_idx = raw_slice_idx.max(0) as usize;
        let frame_end_ms = self.frame_wall_ms[slice_idx % MDX_DIM_T];
        let window_ms = (MDX_N_FFT as f64 / MDX_SAMPLE_RATE as f64) * 1000.0;
        let leading_zero_ms = if raw_slice_idx < 0 {
            ((-raw_slice_idx) as f64 * MDX_HOP as f64 / MDX_SAMPLE_RATE as f64) * 1000.0
        } else {
            0.0
        };
        let slice_captured_at_ms = if frame_end_ms > 0.0 {
            frame_end_ms - window_ms - leading_zero_ms
        } else {
            chrono::Utc::now().timestamp_millis() as f64 - 1400.0
        };

        (self.tensor_buf.clone(), slice_captured_at_ms)
    }

    pub fn synthesize_hop_output(&mut self, model_output: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let t_start = MDX_DIM_T - MDX_RIGHT_MARGIN_FRAMES - MDX_HOP_FRAMES;
        let left_pad = 4usize;
        let right_pad = 1usize;
        let first_frame = t_start - left_pad;
        let num_frames = left_pad + MDX_HOP_FRAMES + right_pad;
        let span = (num_frames - 1) * MDX_HOP + MDX_N_FFT;

        let mut acc_l = vec![0.0f32; span];
        let mut acc_r = vec![0.0f32; span];
        let plane = MDX_DIM_F * MDX_DIM_T;
        let inv_n = 1.0 / MDX_N_FFT as f32;
        let scale = (MDX_COMPENSATE / MDX_COLA_SUM) * inv_n;

        for k in 0..num_frames {
            let t = first_frame + k;
            let start = k * MDX_HOP;

            // Left channel iFFT
            self.fft_buf.fill(Complex32::new(0.0, 0.0));
            for f in 0..MDX_DIM_F {
                let idx = f * MDX_DIM_T + t;
                let r = model_output[idx];
                let im = model_output[plane + idx];
                self.fft_buf[f] = Complex32::new(r, im);
                if f > 0 {
                    self.fft_buf[MDX_N_FFT - f] = Complex32::new(r, -im);
                }
            }
            self.fft_inv.process(&mut self.fft_buf);
            for i in 0..MDX_N_FFT {
                acc_l[start + i] += self.fft_buf[i].re * self.win[i] * scale;
            }

            // Right channel iFFT
            self.fft_buf.fill(Complex32::new(0.0, 0.0));
            for f in 0..MDX_DIM_F {
                let idx = f * MDX_DIM_T + t;
                let r = model_output[2 * plane + idx];
                let im = model_output[3 * plane + idx];
                self.fft_buf[f] = Complex32::new(r, im);
                if f > 0 {
                    self.fft_buf[MDX_N_FFT - f] = Complex32::new(r, -im);
                }
            }
            self.fft_inv.process(&mut self.fft_buf);
            for i in 0..MDX_N_FFT {
                acc_r[start + i] += self.fft_buf[i].re * self.win[i] * scale;
            }
        }

        let extract_start = left_pad * MDX_HOP;
        let out_samples = MDX_HOP_FRAMES * MDX_HOP;
        let mut out_l = acc_l[extract_start..extract_start + out_samples].to_vec();
        let mut out_r = acc_r[extract_start..extract_start + out_samples].to_vec();

        if self.has_prev_tail {
            for i in 0..MDX_XFADE_SAMPLES {
                let alpha = i as f32 / MDX_XFADE_SAMPLES as f32;
                out_l[i] = self.prev_tail_l[i] * (1.0 - alpha) + out_l[i] * alpha;
                out_r[i] = self.prev_tail_r[i] * (1.0 - alpha) + out_r[i] * alpha;
            }
        }
        self.prev_tail_l.copy_from_slice(
            &acc_l[extract_start + out_samples..extract_start + out_samples + MDX_XFADE_SAMPLES],
        );
        self.prev_tail_r.copy_from_slice(
            &acc_r[extract_start + out_samples..extract_start + out_samples + MDX_XFADE_SAMPLES],
        );
        self.has_prev_tail = true;
        (out_l, out_r)
    }

    fn compute_one_stft_frame(&mut self, frame_end_wall_ms: f64) {
        self.pcm_win_l.copy_within(MDX_HOP..MDX_N_FFT, 0);
        self.pcm_win_r.copy_within(MDX_HOP..MDX_N_FFT, 0);
        self.pcm_win_l[MDX_N_FFT - MDX_HOP..].copy_from_slice(&self.hop_stage_l);
        self.pcm_win_r[MDX_N_FFT - MDX_HOP..].copy_from_slice(&self.hop_stage_r);

        let slot = self.total_frames % MDX_DIM_T;
        let base = slot * MDX_DIM_F;

        for i in 0..MDX_N_FFT {
            self.fft_buf[i] = Complex32::new(self.pcm_win_l[i] * self.win[i], 0.0);
        }
        self.fft_fwd.process(&mut self.fft_buf);
        for f in 0..MDX_DIM_F {
            self.ring_l_re[base + f] = self.fft_buf[f].re;
            self.ring_l_im[base + f] = self.fft_buf[f].im;
        }

        for i in 0..MDX_N_FFT {
            self.fft_buf[i] = Complex32::new(self.pcm_win_r[i] * self.win[i], 0.0);
        }
        self.fft_fwd.process(&mut self.fft_buf);
        for f in 0..MDX_DIM_F {
            self.ring_r_re[base + f] = self.fft_buf[f].re;
            self.ring_r_im[base + f] = self.fft_buf[f].im;
        }

        self.frame_wall_ms[slot] = frame_end_wall_ms;
        self.total_frames += 1;
    }
}
