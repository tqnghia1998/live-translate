use crate::config::{FRAME_SAMPLES, INPUT_SAMPLE_RATE};
use std::f64::consts::PI;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputSampleFormat {
    F32Le,
    S16Le,
}

impl InputSampleFormat {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::F32Le => "f32le",
            Self::S16Le => "s16le",
        }
    }
}

pub struct AudioResampler {
    input_sample_rate: u32,
    input_channels: usize,
    input_format: InputSampleFormat,
    output_sample_rate: u32,
    frame_samples: usize,
    phase: f64,
    mono_remainder: Vec<f32>,
    lp_state: f64,
    lp_alpha: f64,
    byte_remainder: Vec<u8>,
    out_buffer: Vec<i16>,
}

impl AudioResampler {
    pub fn new(input_sample_rate: u32, input_channels: usize, input_format: InputSampleFormat) -> Self {
        let output_sample_rate = INPUT_SAMPLE_RATE;
        let lp_alpha = if input_sample_rate > output_sample_rate {
            let cutoff = 0.42 * output_sample_rate as f64;
            let rc = 1.0 / (2.0 * PI * cutoff);
            let dt = 1.0 / input_sample_rate as f64;
            dt / (rc + dt)
        } else {
            1.0
        };
        Self {
            input_sample_rate,
            input_channels: input_channels.max(1),
            input_format,
            output_sample_rate,
            frame_samples: FRAME_SAMPLES,
            phase: 0.0,
            mono_remainder: Vec::new(),
            lp_state: 0.0,
            lp_alpha,
            byte_remainder: Vec::new(),
            out_buffer: Vec::with_capacity(FRAME_SAMPLES),
        }
    }

    pub fn reset(&mut self) {
        self.phase = 0.0;
        self.mono_remainder.clear();
        self.lp_state = 0.0;
        self.byte_remainder.clear();
        self.out_buffer.clear();
    }

    pub fn process(&mut self, chunk: &[u8]) -> Vec<Vec<u8>> {
        if chunk.is_empty() {
            return Vec::new();
        }
        let combined: Vec<u8>;
        let data: &[u8] = if !self.byte_remainder.is_empty() {
            combined = [&self.byte_remainder[..], chunk].concat();
            &combined
        } else {
            chunk
        };

        let bytes_per_sample = match self.input_format {
            InputSampleFormat::F32Le => 4,
            InputSampleFormat::S16Le => 2,
        };
        let bytes_per_frame = bytes_per_sample * self.input_channels;
        let full_frames = data.len() / bytes_per_frame;
        let consumed = full_frames * bytes_per_frame;

        if consumed < data.len() {
            self.byte_remainder = data[consumed..].to_vec();
        } else {
            self.byte_remainder.clear();
        }
        if full_frames == 0 {
            return Vec::new();
        }

        let inv_ch = 1.0 / self.input_channels as f64;
        let mut mono = Vec::with_capacity(self.mono_remainder.len() + full_frames);
        mono.extend_from_slice(&self.mono_remainder);

        for f in 0..full_frames {
            let base = f * bytes_per_frame;
            let mut sum = 0.0f64;
            for ch in 0..self.input_channels {
                let off = base + ch * bytes_per_sample;
                match self.input_format {
                    InputSampleFormat::F32Le => {
                        let v = f32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]) as f64;
                        if v.is_finite() {
                            sum += v;
                        }
                    }
                    InputSampleFormat::S16Le => {
                        let v = i16::from_le_bytes([data[off], data[off + 1]]) as f64 / 32768.0;
                        sum += v;
                    }
                }
            }
            let raw_mono = sum * inv_ch;
            let filtered = if self.lp_alpha < 1.0 {
                self.lp_state += self.lp_alpha * (raw_mono - self.lp_state);
                self.lp_state
            } else {
                raw_mono
            };
            mono.push(filtered as f32);
        }

        let step = self.input_sample_rate as f64 / self.output_sample_rate as f64;
        let mut emitted = Vec::new();
        let mut pos = self.phase;
        let max_pos = mono.len().saturating_sub(1) as f64;

        while pos < max_pos {
            let idx = pos as usize;
            let frac = pos - idx as f64;
            let s0 = mono[idx] as f64;
            let s1 = mono[idx + 1] as f64;
            let interp = (s0 + (s1 - s0) * frac).clamp(-1.0, 1.0);
            let sample = if interp < 0.0 {
                (interp * 32768.0).round() as i16
            } else {
                (interp * 32767.0).round() as i16
            };
            self.out_buffer.push(sample);

            if self.out_buffer.len() == self.frame_samples {
                let mut frame = Vec::with_capacity(self.frame_samples * 2);
                for &s in &self.out_buffer {
                    frame.extend_from_slice(&s.to_le_bytes());
                }
                emitted.push(frame);
                self.out_buffer.clear();
            }
            pos += step;
        }

        let consumed_idx = (pos as usize).min(mono.len());
        self.mono_remainder = if consumed_idx < mono.len() {
            mono[consumed_idx..].to_vec()
        } else {
            Vec::new()
        };
        self.phase = pos - consumed_idx as f64;
        emitted
    }

    pub fn compute_rms(pcm16: &[u8]) -> f64 {
        let count = pcm16.len() / 2;
        if count == 0 {
            return 0.0;
        }
        let mut sum_sq = 0.0f64;
        for i in 0..count {
            let s = i16::from_le_bytes([pcm16[i * 2], pcm16[i * 2 + 1]]) as f64 / 32768.0;
            sum_sq += s * s;
        }
        (sum_sq / count as f64).sqrt()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resamples_48k_stereo_f32_to_exact_640b_frames() {
        let mut r = AudioResampler::new(48_000, 2, InputSampleFormat::F32Le);
        // 100ms of 48kHz stereo f32le = 4800 frames * 8 bytes = 38400 bytes -> ~5 frames of 20ms
        let mut input = Vec::with_capacity(4800 * 8);
        for i in 0..4800 {
            let s = ((i as f32 / 48_000.0) * 440.0 * std::f32::consts::TAU).sin() * 0.5;
            input.extend_from_slice(&s.to_le_bytes());
            input.extend_from_slice(&s.to_le_bytes());
        }
        let frames = r.process(&input);
        assert!(frames.len() >= 4 && frames.len() <= 5);
        for f in &frames {
            assert_eq!(f.len(), 640);
            assert!(AudioResampler::compute_rms(f) > 0.1);
        }
    }
}
