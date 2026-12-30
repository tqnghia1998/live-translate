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
    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    out_l: Vec<f32>,
    out_r: Vec<f32>,
}

impl StereoCubicResampler {
    pub fn new(input_rate: u32, output_rate: u32) -> Self {
        Self {
            ratio: input_rate as f64 / output_rate as f64,
            hist_l: [0.0; 4],
            hist_r: [0.0; 4],
            frac_pos: 0.0,
            buf_l: Vec::new(),
            buf_r: Vec::new(),
            out_l: Vec::new(),
            out_r: Vec::new(),
        }
    }

    pub fn reset(&mut self) {
        self.hist_l = [0.0; 4];
        self.hist_r = [0.0; 4];
        self.frac_pos = 0.0;
    }

    pub fn process(&mut self, in_l: &[f32], in_r: &[f32]) -> (&[f32], &[f32]) {
        let n = in_l.len().min(in_r.len());
        self.out_l.clear();
        self.out_r.clear();
        if n == 0 {
            return (&self.out_l, &self.out_r);
        }
        if (self.ratio - 1.0).abs() < 1e-6 {
            self.out_l.extend_from_slice(&in_l[..n]);
            self.out_r.extend_from_slice(&in_r[..n]);
            return (&self.out_l, &self.out_r);
        }
        self.buf_l.clear();
        self.buf_r.clear();
        self.buf_l.reserve(4 + n);
        self.buf_r.reserve(4 + n);
        self.buf_l.extend_from_slice(&self.hist_l);
        self.buf_r.extend_from_slice(&self.hist_r);
        self.buf_l.extend_from_slice(&in_l[..n]);
        self.buf_r.extend_from_slice(&in_r[..n]);

        let max_pos = (n + 1) as f64;
        let est = ((max_pos - self.frac_pos) / self.ratio).ceil().max(1.0) as usize + 2;
        self.out_l.reserve(est);
        self.out_r.reserve(est);
        let mut pos = self.frac_pos + 1.0;

        while pos < max_pos {
            let idx = pos as usize;
            let t = (pos - idx as f64) as f32;
            self.out_l.push(cubic_hermite(
                self.buf_l[idx - 1],
                self.buf_l[idx],
                self.buf_l[idx + 1],
                self.buf_l[idx + 2],
                t,
            ));
            self.out_r.push(cubic_hermite(
                self.buf_r[idx - 1],
                self.buf_r[idx],
                self.buf_r[idx + 1],
                self.buf_r[idx + 2],
                t,
            ));
            pos += self.ratio;
        }
        self.frac_pos = pos - 1.0 - n as f64;
        self.hist_l.copy_from_slice(&self.buf_l[n..n + 4]);
        self.hist_r.copy_from_slice(&self.buf_r[n..n + 4]);
        (&self.out_l, &self.out_r)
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
    fft_scratch: Vec<Complex32>,
    synth_acc_l: Vec<f32>,
    synth_acc_r: Vec<f32>,
    synth_out_l: Vec<f32>,
    synth_out_r: Vec<f32>,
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
        let scratch_len = fft_fwd
            .get_inplace_scratch_len()
            .max(fft_inv.get_inplace_scratch_len());
        let win: Vec<f32> = (0..MDX_N_FFT)
            .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / MDX_N_FFT as f32).cos()))
            .collect();
        let synth_num_frames = 4 + MDX_HOP_FRAMES + 1;
        let synth_span = (synth_num_frames - 1) * MDX_HOP + MDX_N_FFT;
        let out_samples = MDX_HOP_FRAMES * MDX_HOP;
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
            fft_scratch: vec![Complex32::new(0.0, 0.0); scratch_len],
            synth_acc_l: vec![0.0; synth_span],
            synth_acc_r: vec![0.0; synth_span],
            synth_out_l: vec![0.0; out_samples],
            synth_out_r: vec![0.0; out_samples],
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

    pub fn has_hop_ready(&self) -> bool {
        self.frames_since_hop >= MDX_HOP_FRAMES
    }

    pub fn push_44k(&mut self, left: &[f32], right: &[f32], chunk_end_wall_ms: f64) -> bool {
        let n = left.len().min(right.len());
        let mut offset = 0;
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
            }
        }
        self.frames_since_hop >= MDX_HOP_FRAMES
    }

    /// Packs the `[1, 4, 2560, 256]` STFT tensor in-place and returns a zero-copy borrow
    /// alongside the exact wall-clock timestamp of the extracted hop start.
    pub fn consume_model_input(&mut self) -> (&[f32], f64) {
        self.frames_since_hop = self.frames_since_hop.saturating_sub(MDX_HOP_FRAMES);
        let plane = MDX_DIM_F * MDX_DIM_T;
        let oldest = self.total_frames as isize - MDX_DIM_T as isize;
        let (p0, rest) = self.tensor_buf.split_at_mut(plane);
        let (p1, rest) = rest.split_at_mut(plane);
        let (p2, p3) = rest.split_at_mut(plane);

        // Tile across frequency (16 bins × 256 time slots) to reduce cache conflict misses
        // versus writing a 1024-byte power-of-2 stride across 4 planes simultaneously.
        const F_TILE: usize = 16;
        for f0 in (0..MDX_DIM_F).step_by(F_TILE) {
            let f1 = (f0 + F_TILE).min(MDX_DIM_F);
            for t in 0..MDX_DIM_T {
                let fi = oldest + t as isize;
                if fi < 0 {
                    for f in f0..f1 {
                        let idx = f * MDX_DIM_T + t;
                        p0[idx] = 0.0;
                        p1[idx] = 0.0;
                        p2[idx] = 0.0;
                        p3[idx] = 0.0;
                    }
                } else {
                    let slot = (fi as usize) % MDX_DIM_T;
                    let base = slot * MDX_DIM_F;
                    for f in f0..f1 {
                        let idx = f * MDX_DIM_T + t;
                        p0[idx] = self.ring_l_re[base + f];
                        p1[idx] = self.ring_l_im[base + f];
                        p2[idx] = self.ring_r_re[base + f];
                        p3[idx] = self.ring_r_im[base + f];
                    }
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

        (&self.tensor_buf, slice_captured_at_ms)
    }

    pub fn synthesize_hop_output(&mut self, model_output: &[f32]) -> (&[f32], &[f32]) {
        self.synthesize_hop_output_with_gain(model_output, MDX_COMPENSATE)
    }

    pub fn synthesize_hop_output_with_gain(
        &mut self,
        model_output: &[f32],
        compensate: f32,
    ) -> (&[f32], &[f32]) {
        let t_start = MDX_DIM_T - MDX_RIGHT_MARGIN_FRAMES - MDX_HOP_FRAMES;
        let left_pad = 4usize;
        let right_pad = 1usize;
        let first_frame = t_start - left_pad;
        let num_frames = left_pad + MDX_HOP_FRAMES + right_pad;

        self.synth_acc_l.fill(0.0);
        self.synth_acc_r.fill(0.0);
        let plane = MDX_DIM_F * MDX_DIM_T;
        let inv_n = 1.0 / MDX_N_FFT as f32;
        let scale = (compensate / MDX_COLA_SUM) * inv_n;

        // Dual-real stereo packing: Z[k] = X_L[k] + j * X_R[k] -> single complex IFFT yields
        // Re(z[n]) = y_L[n], Im(z[n]) = y_R[n], cutting iSTFT FFT work by 50%.
        for k in 0..num_frames {
            let t = first_frame + k;
            let start = k * MDX_HOP;

            // DC (f = 0)
            let lr0 = model_output[t];
            let li0 = model_output[plane + t];
            let rr0 = model_output[2 * plane + t];
            let ri0 = model_output[3 * plane + t];
            self.fft_buf[0] = Complex32::new(lr0 - ri0, li0 + rr0);
            // Nyquist (f = MDX_DIM_F = MDX_N_FFT / 2) is zeroed by MDX_DIM_F truncation
            self.fft_buf[MDX_DIM_F] = Complex32::new(0.0, 0.0);

            for f in 1..MDX_DIM_F {
                let idx = f * MDX_DIM_T + t;
                let lr = model_output[idx];
                let li = model_output[plane + idx];
                let rr = model_output[2 * plane + idx];
                let ri = model_output[3 * plane + idx];
                self.fft_buf[f] = Complex32::new(lr - ri, li + rr);
                self.fft_buf[MDX_N_FFT - f] = Complex32::new(lr + ri, rr - li);
            }

            self.fft_inv
                .process_with_scratch(&mut self.fft_buf, &mut self.fft_scratch);
            for i in 0..MDX_N_FFT {
                let ws = self.win[i] * scale;
                self.synth_acc_l[start + i] += self.fft_buf[i].re * ws;
                self.synth_acc_r[start + i] += self.fft_buf[i].im * ws;
            }
        }

        let extract_start = left_pad * MDX_HOP;
        let out_samples = MDX_HOP_FRAMES * MDX_HOP;
        self.synth_out_l
            .copy_from_slice(&self.synth_acc_l[extract_start..extract_start + out_samples]);
        self.synth_out_r
            .copy_from_slice(&self.synth_acc_r[extract_start..extract_start + out_samples]);

        if self.has_prev_tail {
            for i in 0..MDX_XFADE_SAMPLES {
                let alpha = i as f32 / MDX_XFADE_SAMPLES as f32;
                self.synth_out_l[i] =
                    self.prev_tail_l[i] * (1.0 - alpha) + self.synth_out_l[i] * alpha;
                self.synth_out_r[i] =
                    self.prev_tail_r[i] * (1.0 - alpha) + self.synth_out_r[i] * alpha;
            }
        }
        self.prev_tail_l.copy_from_slice(
            &self.synth_acc_l[extract_start + out_samples..extract_start + out_samples + MDX_XFADE_SAMPLES],
        );
        self.prev_tail_r.copy_from_slice(
            &self.synth_acc_r[extract_start + out_samples..extract_start + out_samples + MDX_XFADE_SAMPLES],
        );
        self.has_prev_tail = true;
        (&self.synth_out_l, &self.synth_out_r)
    }

    fn compute_one_stft_frame(&mut self, frame_end_wall_ms: f64) {
        self.pcm_win_l.copy_within(MDX_HOP..MDX_N_FFT, 0);
        self.pcm_win_r.copy_within(MDX_HOP..MDX_N_FFT, 0);
        self.pcm_win_l[MDX_N_FFT - MDX_HOP..].copy_from_slice(&self.hop_stage_l);
        self.pcm_win_r[MDX_N_FFT - MDX_HOP..].copy_from_slice(&self.hop_stage_r);

        let slot = self.total_frames % MDX_DIM_T;
        let base = slot * MDX_DIM_F;

        // Dual-real stereo packing: z[n] = (x_L[n] + j * x_R[n]) * win[n] -> single complex FFT
        // unpacked via conjugate symmetry, cutting forward STFT FFT work by 50%.
        for i in 0..MDX_N_FFT {
            let w = self.win[i];
            self.fft_buf[i] = Complex32::new(self.pcm_win_l[i] * w, self.pcm_win_r[i] * w);
        }
        self.fft_fwd
            .process_with_scratch(&mut self.fft_buf, &mut self.fft_scratch);

        // DC bin (f = 0)
        self.ring_l_re[base] = self.fft_buf[0].re;
        self.ring_l_im[base] = 0.0;
        self.ring_r_re[base] = self.fft_buf[0].im;
        self.ring_r_im[base] = 0.0;

        for f in 1..MDX_DIM_F {
            let zp = self.fft_buf[f];
            let zn = self.fft_buf[MDX_N_FFT - f];
            self.ring_l_re[base + f] = 0.5 * (zp.re + zn.re);
            self.ring_l_im[base + f] = 0.5 * (zp.im - zn.im);
            self.ring_r_re[base + f] = 0.5 * (zp.im + zn.im);
            self.ring_r_im[base + f] = 0.5 * (zn.re - zp.re);
        }

        self.frame_wall_ms[slot] = frame_end_wall_ms;
        self.total_frames += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dual_real_stereo_stft_identity_reconstructs_continuous_sine_waves() {
        let mut stft = MdxStreamingStft::new();
        let sr = MDX_SAMPLE_RATE as f32;
        let total = (sr * 4.8) as usize;
        let src_l: Vec<f32> = (0..total)
            .map(|i| 0.4 * (2.0 * PI * 440.0 * i as f32 / sr).sin())
            .collect();
        let src_r: Vec<f32> = (0..total)
            .map(|i| 0.35 * (2.0 * PI * 660.0 * i as f32 / sr).sin())
            .collect();

        let mut hops_l: Vec<Vec<f32>> = Vec::new();
        let mut hops_r: Vec<Vec<f32>> = Vec::new();
        let t0 = 1_700_000_000_000.0;
        let chunk = 1024;
        let mut off = 0;
        while off + chunk <= total {
            let end_ms = t0 + ((off + chunk) as f64 / MDX_SAMPLE_RATE as f64) * 1000.0;
            if stft.push_44k(&src_l[off..off + chunk], &src_r[off..off + chunk], end_ms) {
                let tensor = stft.consume_model_input().0.to_vec();
                let (ol, or) = stft.synthesize_hop_output_with_gain(&tensor, 1.0);
                hops_l.push(ol.to_vec());
                hops_r.push(or.to_vec());
            }
            off += chunk;
        }

        assert!(hops_l.len() >= 3);
        let rms = |v: &[f32]| (v.iter().map(|x| x * x).sum::<f32>() / v.len() as f32).sqrt();
        let rms_l = rms(&hops_l[1]);
        let rms_r = rms(&hops_r[1]);
        assert!((rms_l - 0.4 / std::f32::consts::SQRT_2).abs() < 0.01, "rms_l={rms_l}");
        assert!((rms_r - 0.35 / std::f32::consts::SQRT_2).abs() < 0.01, "rms_r={rms_r}");
        let seam_step = (hops_l[2][0] - *hops_l[1].last().unwrap()).abs();
        assert!(seam_step < 0.05, "seam_step={seam_step}");
    }
}
