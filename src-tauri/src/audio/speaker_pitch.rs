use num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::f32::consts::{PI, SQRT_2};
use std::sync::{Arc, OnceLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpeakerGender {
    Female,
    Male,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeakerVoiceSlot {
    pub speaker_id: String,
    pub gender: SpeakerGender,
    pub index: usize,
    pub median_pitch_hz: Option<i32>,
    pub pitch_confirmed: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct VoicedFrameObservation {
    pub f0_hz: f32,
    pub weight: f32,
}

const SAMPLE_RATE: f32 = 16_000.0;
const RING_CAPACITY: usize = 16_000 * 15;
const MIN_LAG: usize = 50;
const MAX_LAG: usize = 228;
const FRAME_SIZE: usize = 640;
const HOP_SIZE: usize = 320;
const MIN_FRAME_RMS: f32 = 0.012;
const YIN_THRESHOLD: f32 = 0.15;

const MALE_FEMALE_SPLIT_HZ: f32 = 165.0;
const RECLASSIFY_MALE_BELOW_HZ: f32 = 156.0;
const RECLASSIFY_FEMALE_ABOVE_HZ: f32 = 174.0;
const STRONG_TURN_MIN_FRAMES: usize = 12;
const STRONG_TURN_MALE_MAX_HZ: f32 = 142.0;
const STRONG_TURN_FEMALE_MIN_HZ: f32 = 198.0;
const MAX_STORED_FRAMES: usize = 45;
const FFT_SIZE: usize = 1024;
const FFT_BIN_HZ: f32 = SAMPLE_RATE / FFT_SIZE as f32;

#[derive(Clone, Copy)]
struct BiquadCoeffs {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

fn design_biquad(highpass: bool, cutoff_hz: f32) -> BiquadCoeffs {
    let w0 = 2.0 * PI * cutoff_hz / SAMPLE_RATE;
    let cos_w0 = w0.cos();
    let alpha = w0.sin() / SQRT_2;
    let a0 = 1.0 + alpha;
    if highpass {
        BiquadCoeffs {
            b0: (1.0 + cos_w0) * 0.5 / a0,
            b1: -(1.0 + cos_w0) / a0,
            b2: (1.0 + cos_w0) * 0.5 / a0,
            a1: -2.0 * cos_w0 / a0,
            a2: (1.0 - alpha) / a0,
        }
    } else {
        BiquadCoeffs {
            b0: (1.0 - cos_w0) * 0.5 / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: (1.0 - cos_w0) * 0.5 / a0,
            a1: -2.0 * cos_w0 / a0,
            a2: (1.0 - alpha) / a0,
        }
    }
}

struct PitchDspResources {
    fft: Arc<dyn Fft<f32>>,
    fft_scratch_len: usize,
    hann: Vec<f32>,
    hp: BiquadCoeffs,
    lp: BiquadCoeffs,
}

fn pitch_dsp() -> &'static PitchDspResources {
    static DSP: OnceLock<PitchDspResources> = OnceLock::new();
    DSP.get_or_init(|| {
        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(FFT_SIZE);
        let fft_scratch_len = fft.get_inplace_scratch_len();
        let hann: Vec<f32> = (0..FRAME_SIZE)
            .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / (FRAME_SIZE - 1) as f32).cos()))
            .collect();
        let hp = design_biquad(true, 80.0);
        let lp = design_biquad(false, 850.0);
        PitchDspResources {
            fft,
            fft_scratch_len,
            hann,
            hp,
            lp,
        }
    })
}

/// Fused 3-stage bandpass (80 Hz HP × 2 -> 850 Hz LP) in a single pass & single allocation
/// instead of 3 separate `Vec<f32>` passes.
fn bandpass_for_pitch(samples: &[f32], hp: BiquadCoeffs, lp: BiquadCoeffs) -> Vec<f32> {
    let mut out = Vec::with_capacity(samples.len());
    let (mut a_x1, mut a_x2, mut a_y1, mut a_y2) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let (mut b_x1, mut b_x2, mut b_y1, mut b_y2) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let (mut c_x1, mut c_x2, mut c_y1, mut c_y2) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    for &x0 in samples {
        let y_a = hp.b0 * x0 + hp.b1 * a_x1 + hp.b2 * a_x2 - hp.a1 * a_y1 - hp.a2 * a_y2;
        a_x2 = a_x1;
        a_x1 = x0;
        a_y2 = a_y1;
        a_y1 = y_a;

        let y_b = hp.b0 * y_a + hp.b1 * b_x1 + hp.b2 * b_x2 - hp.a1 * b_y1 - hp.a2 * b_y2;
        b_x2 = b_x1;
        b_x1 = y_a;
        b_y2 = b_y1;
        b_y1 = y_b;

        let y_c = lp.b0 * y_b + lp.b1 * c_x1 + lp.b2 * c_x2 - lp.a1 * c_y1 - lp.a2 * c_y2;
        c_x2 = c_x1;
        c_x1 = y_b;
        c_y2 = c_y1;
        c_y1 = y_c;

        out.push(y_c);
    }
    out
}

fn weighted_percentile(frames: &[VoicedFrameObservation], percentile: f32) -> f32 {
    let mut pairs: Vec<(f32, f32)> = frames.iter().map(|f| (f.f0_hz, f.weight.max(1e-4))).collect();
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total_w: f32 = pairs.iter().map(|p| p.1).sum();
    let target = total_w * percentile.clamp(0.0, 1.0);
    let mut acc = 0.0f32;
    for (v, w) in &pairs {
        acc += w;
        if acc >= target {
            return *v;
        }
    }
    pairs.last().map(|p| p.0).unwrap_or(165.0)
}

fn peak_mag_near(spec: &[Complex32], freq_hz: f32) -> f32 {
    let center = (freq_hz / FFT_BIN_HZ).round() as isize;
    let lo = (center - 1).max(1) as usize;
    let hi = (center + 1).min((FFT_SIZE / 2 - 1) as isize) as usize;
    let mut best = 0.0f32;
    for c in &spec[lo..=hi] {
        let m = c.norm();
        if m > best {
            best = m;
        }
    }
    best
}

fn has_odd_subharmonics(
    filtered: &[f32],
    offset: usize,
    candidate_f0: f32,
    fft: &dyn Fft<f32>,
    hann: &[f32],
    buf: &mut [Complex32],
    scratch: &mut [Complex32],
) -> bool {
    if !(160.0..=315.0).contains(&candidate_f0) {
        return false;
    }
    for i in 0..FRAME_SIZE {
        buf[i] = Complex32::new(filtered[offset + i] * hann[i], 0.0);
    }
    for slot in &mut buf[FRAME_SIZE..FFT_SIZE] {
        *slot = Complex32::new(0.0, 0.0);
    }
    fft.process_with_scratch(buf, scratch);

    let e1 = peak_mag_near(buf, candidate_f0);
    if e1 <= 1e-6 {
        return false;
    }
    let e2 = peak_mag_near(buf, candidate_f0 * 2.0);
    let e3 = peak_mag_near(buf, candidate_f0 * 3.0);
    let even_sum = e1 + e2 + e3;
    let ref_peak = e1.max(e2);

    let o0 = peak_mag_near(buf, candidate_f0 * 0.5);
    let o1 = peak_mag_near(buf, candidate_f0 * 1.5);
    let o2 = peak_mag_near(buf, candidate_f0 * 2.5);
    let odd_sum = o0 + o1 + o2;

    let strong_odd_count = (o0 > ref_peak * 0.25) as u8
        + (o1 > ref_peak * 0.25) as u8
        + (o2 > ref_peak * 0.20) as u8;

    (o0 > ref_peak * 0.55 && odd_sum / even_sum > 0.35)
        || (strong_odd_count >= 2 && odd_sum / even_sum > 0.38)
}

fn find_deepest_local_min(cmndf: &[f32], from_tau: usize, to_tau: usize) -> Option<usize> {
    let lo = from_tau.max(MIN_LAG);
    let hi = to_tau.min(MAX_LAG - 1);
    let mut best: Option<usize> = None;
    let mut best_val = f32::INFINITY;
    for tau in lo..=hi {
        let v = cmndf[tau];
        if v <= cmndf[tau - 1] && v <= cmndf[tau + 1] && v < best_val {
            best_val = v;
            best = Some(tau);
        }
    }
    best
}

pub fn analyze_voice_samples(samples: &[f32]) -> (Option<f32>, Vec<VoicedFrameObservation>) {
    if samples.len() < FRAME_SIZE {
        return (None, Vec::new());
    }
    let dsp = pitch_dsp();
    let filtered = bandpass_for_pitch(samples, dsp.hp, dsp.lp);
    let half_window = FRAME_SIZE - MAX_LAG;
    let mut diff = [0.0f32; MAX_LAG + 1];
    let mut cmndf = [0.0f32; MAX_LAG + 1];
    let mut fft_buf = vec![Complex32::new(0.0, 0.0); FFT_SIZE];
    let mut fft_scratch = vec![Complex32::new(0.0, 0.0); dsp.fft_scratch_len];
    let mut frames = Vec::new();

    let mut offset = 0;
    while offset + FRAME_SIZE <= samples.len() {
        let mut raw_sum_sq = 0.0f32;
        let mut filt_sum_sq = 0.0f32;
        for i in 0..FRAME_SIZE {
            let r = samples[offset + i];
            let f = filtered[offset + i];
            raw_sum_sq += r * r;
            filt_sum_sq += f * f;
        }
        let raw_rms = (raw_sum_sq / FRAME_SIZE as f32).sqrt();
        let filt_rms = (filt_sum_sq / FRAME_SIZE as f32).sqrt();
        if raw_rms < MIN_FRAME_RMS || filt_rms < MIN_FRAME_RMS * 0.45 {
            offset += HOP_SIZE;
            continue;
        }

        diff[0] = 0.0;
        cmndf[0] = 1.0;
        let mut running_sum = 0.0f32;
        let win = &filtered[offset..offset + FRAME_SIZE];
        for tau in 1..=MAX_LAG {
            let mut acc = 0.0f32;
            let a_slice = &win[..half_window];
            let b_slice = &win[tau..tau + half_window];
            for j in 0..half_window {
                let d = a_slice[j] - b_slice[j];
                acc += d * d;
            }
            diff[tau] = acc;
            running_sum += acc;
            cmndf[tau] = if running_sum > 0.0 {
                (acc * tau as f32) / running_sum
            } else {
                1.0
            };
        }

        let mut best_tau: Option<usize> = None;
        let mut tau = MIN_LAG;
        while tau < MAX_LAG {
            if cmndf[tau] < YIN_THRESHOLD {
                while tau + 1 < MAX_LAG && cmndf[tau + 1] < cmndf[tau] {
                    tau += 1;
                }
                best_tau = Some(tau);
                break;
            }
            tau += 1;
        }

        let Some(mut bt) = best_tau else {
            offset += HOP_SIZE;
            continue;
        };
        if !(MIN_LAG..MAX_LAG).contains(&bt) {
            offset += HOP_SIZE;
            continue;
        }

        let base_val = cmndf[bt];
        if bt * 2 <= MAX_LAG - 2 {
            if let Some(tau2) = find_deepest_local_min(
                &cmndf,
                (bt as f32 * 1.85).round() as usize,
                (bt as f32 * 2.15).round() as usize,
            ) {
                if (base_val > 0.045 && cmndf[tau2] < base_val * 0.65)
                    || (base_val > 0.01
                        && cmndf[tau2] < base_val * 0.55
                        && diff[tau2] < diff[bt] * 0.7)
                {
                    bt = tau2;
                }
            }
        }
        if base_val > 0.045 && bt * 3 <= MAX_LAG - 2 {
            if let Some(tau3) = find_deepest_local_min(
                &cmndf,
                (bt as f32 * 2.85).round() as usize,
                (bt as f32 * 3.15).round() as usize,
            ) {
                if cmndf[tau3] < cmndf[bt] * 0.5 {
                    bt = tau3;
                }
            }
        }

        let s0 = cmndf[bt - 1];
        let s1 = cmndf[bt];
        let s2 = cmndf[bt + 1];
        let denom = 2.0 * (2.0 * s1 - s2 - s0);
        let refined_tau = if denom.abs() > 1e-6 {
            bt as f32 + (s2 - s0) / denom
        } else {
            bt as f32
        };
        let mut f0 = SAMPLE_RATE / refined_tau;
        if !(72.0..=315.0).contains(&f0) {
            offset += HOP_SIZE;
            continue;
        }

        if f0 >= 160.0
            && has_odd_subharmonics(
                &filtered,
                offset,
                f0,
                dsp.fft.as_ref(),
                &dsp.hann,
                &mut fft_buf,
                &mut fft_scratch,
            )
        {
            let halved = f0 * 0.5;
            if halved >= 72.0 {
                f0 = halved;
            }
        }

        let periodicity = (1.0 - s1 / YIN_THRESHOLD).clamp(0.1, 1.0);
        frames.push(VoicedFrameObservation {
            f0_hz: f0,
            weight: periodicity,
        });
        offset += HOP_SIZE;
    }

    if frames.len() < 2 {
        return (None, Vec::new());
    }
    let f0_hz = weighted_percentile(&frames, 0.45);
    (Some(f0_hz), frames)
}

pub struct PcmPitchRingBuffer {
    ring: Vec<f32>,
    total_samples: usize,
}

impl Default for PcmPitchRingBuffer {
    fn default() -> Self {
        Self {
            ring: vec![0.0; RING_CAPACITY],
            total_samples: 0,
        }
    }
}

impl PcmPitchRingBuffer {
    pub fn push_frame(&mut self, pcm16k: &[u8]) {
        let count = pcm16k.len() / 2;
        for i in 0..count {
            let idx = (self.total_samples + i) % RING_CAPACITY;
            let sample = i16::from_le_bytes([pcm16k[i * 2], pcm16k[i * 2 + 1]]) as f32 / 32768.0;
            self.ring[idx] = sample;
        }
        self.total_samples += count;
    }

    pub fn extract_segment_samples(
        &self,
        start_stream_ms: f64,
        end_stream_ms: f64,
    ) -> Option<Vec<f32>> {
        if self.total_samples < FRAME_SIZE {
            return None;
        }
        let end_sample = self
            .total_samples
            .min(((end_stream_ms / 1000.0) * SAMPLE_RATE as f64).round().max(0.0) as usize);
        let oldest = self.total_samples.saturating_sub(RING_CAPACITY);
        let mut start_sample = oldest
            .max(((start_stream_ms / 1000.0) * SAMPLE_RATE as f64).round().max(0.0) as usize);

        let max_window = (0.9 * SAMPLE_RATE) as usize;
        if end_sample.saturating_sub(start_sample) > max_window {
            start_sample = end_sample - max_window;
        }
        let len = end_sample.saturating_sub(start_sample);
        if len < FRAME_SIZE {
            return None;
        }
        let mut slice = Vec::with_capacity(len);
        for i in 0..len {
            slice.push(self.ring[(start_sample + i) % RING_CAPACITY]);
        }
        Some(slice)
    }

    pub fn analyze_segment(
        &self,
        start_stream_ms: f64,
        end_stream_ms: f64,
    ) -> (Option<f32>, Vec<VoicedFrameObservation>) {
        match self.extract_segment_samples(start_stream_ms, end_stream_ms) {
            Some(slice) => analyze_voice_samples(&slice),
            None => (None, Vec::new()),
        }
    }

    pub fn reset(&mut self) {
        self.total_samples = 0;
    }
}

struct SpeakerProfile {
    frames: Vec<VoicedFrameObservation>,
    burst_frames: Vec<VoicedFrameObservation>,
    last_burst_end_ms: f64,
    active_slot: Option<SpeakerVoiceSlot>,
    slot_by_gender: HashMap<SpeakerGender, SpeakerVoiceSlot>,
}

pub struct SpeakerVoiceAssigner {
    pcm_ring: PcmPitchRingBuffer,
    profiles: HashMap<String, SpeakerProfile>,
    next_female: usize,
    next_male: usize,
    total_assigned: usize,
    enabled: bool,
}

impl SpeakerVoiceAssigner {
    pub fn new(enabled: bool) -> Self {
        Self {
            pcm_ring: PcmPitchRingBuffer::default(),
            profiles: HashMap::new(),
            next_female: 0,
            next_male: 0,
            total_assigned: 0,
            enabled,
        }
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
    }

    pub fn push_audio_frame(&mut self, pcm16k: &[u8]) {
        if !self.enabled {
            return;
        }
        self.pcm_ring.push_frame(pcm16k);
    }

    /// Extracts the raw PCM window for lock-free pitch analysis outside `PipelineInner` / assigner locks.
    pub fn extract_speaker_segment_samples(
        &self,
        speaker_id: &str,
        start_stream_ms: f64,
        end_stream_ms: f64,
    ) -> Option<Vec<f32>> {
        if !self.enabled || speaker_id.is_empty() {
            return None;
        }
        self.pcm_ring
            .extract_segment_samples(start_stream_ms, end_stream_ms)
    }

    pub fn observe_speaker_segment(
        &mut self,
        speaker_id: &str,
        start_stream_ms: f64,
        end_stream_ms: f64,
    ) -> Option<f32> {
        let slice = self.extract_speaker_segment_samples(speaker_id, start_stream_ms, end_stream_ms)?;
        let (turn_f0_opt, frames) = analyze_voice_samples(&slice);
        let turn_f0 = turn_f0_opt?;
        self.commit_speaker_observation(speaker_id, start_stream_ms, end_stream_ms, turn_f0, &frames)
    }

    pub fn commit_speaker_observation(
        &mut self,
        speaker_id: &str,
        start_stream_ms: f64,
        end_stream_ms: f64,
        turn_f0: f32,
        frames: &[VoicedFrameObservation],
    ) -> Option<f32> {
        if !self.enabled || speaker_id.is_empty() || frames.is_empty() {
            return None;
        }

        if !self.profiles.contains_key(speaker_id) {
            self.profiles.insert(
                speaker_id.to_string(),
                SpeakerProfile {
                    frames: Vec::new(),
                    burst_frames: Vec::new(),
                    last_burst_end_ms: -10_000.0,
                    active_slot: None,
                    slot_by_gender: HashMap::new(),
                },
            );
        }

        let next_gender_override = {
            let profile = self.profiles.get_mut(speaker_id).unwrap();
            if start_stream_ms - profile.last_burst_end_ms > 1500.0 {
                profile.burst_frames.clear();
            }
            profile.burst_frames.extend_from_slice(&frames);
            if profile.burst_frames.len() > MAX_STORED_FRAMES {
                let excess = profile.burst_frames.len() - MAX_STORED_FRAMES;
                profile.burst_frames.drain(0..excess);
            }
            profile.last_burst_end_ms = profile.last_burst_end_ms.max(end_stream_ms);

            let burst_count = profile.burst_frames.len();
            let burst_f0 = if burst_count >= STRONG_TURN_MIN_FRAMES {
                weighted_percentile(&profile.burst_frames, 0.45)
            } else {
                turn_f0
            };

            let mut strong_override: Option<(SpeakerGender, f32)> = None;
            if let Some(slot) = &profile.active_slot {
                if slot.pitch_confirmed && burst_count >= STRONG_TURN_MIN_FRAMES {
                    if slot.gender == SpeakerGender::Female && burst_f0 <= STRONG_TURN_MALE_MAX_HZ {
                        strong_override = Some((SpeakerGender::Male, burst_f0));
                    } else if slot.gender == SpeakerGender::Male && burst_f0 >= STRONG_TURN_FEMALE_MIN_HZ {
                        strong_override = Some((SpeakerGender::Female, burst_f0));
                    }
                }
            }
            if strong_override.is_some() {
                profile.frames = profile.burst_frames.clone();
            } else {
                profile.frames.extend_from_slice(&frames);
                if profile.frames.len() > MAX_STORED_FRAMES {
                    let excess = profile.frames.len() - MAX_STORED_FRAMES;
                    profile.frames.drain(0..excess);
                }
            }
            strong_override
        };

        if let Some((next_gender, burst_f0)) = next_gender_override {
            let slot = self.get_or_create_gender_slot(
                speaker_id,
                next_gender,
                Some(burst_f0.round() as i32),
                true,
            );
            if let Some(profile) = self.profiles.get_mut(speaker_id) {
                profile.active_slot = Some(slot);
            }
            return Some(burst_f0);
        }

        let (pitch_hz, frame_count, active_copy) = {
            let profile = self.profiles.get(speaker_id).unwrap();
            let p = if profile.frames.is_empty() {
                return Some(turn_f0);
            } else {
                weighted_percentile(&profile.frames, 0.45)
            };
            (p, profile.frames.len(), profile.active_slot.clone())
        };
        let median_pitch = pitch_hz.round() as i32;

        if let Some(slot) = active_copy {
            if !slot.pitch_confirmed {
                let g = if pitch_hz < MALE_FEMALE_SPLIT_HZ {
                    SpeakerGender::Male
                } else {
                    SpeakerGender::Female
                };
                let upgraded = self.get_or_create_gender_slot(speaker_id, g, Some(median_pitch), true);
                if let Some(profile) = self.profiles.get_mut(speaker_id) {
                    profile.active_slot = Some(upgraded);
                }
            } else {
                let mut flipped: Option<SpeakerGender> = None;
                if frame_count >= 10 {
                    if slot.gender == SpeakerGender::Female && pitch_hz < RECLASSIFY_MALE_BELOW_HZ {
                        flipped = Some(SpeakerGender::Male);
                    } else if slot.gender == SpeakerGender::Male && pitch_hz > RECLASSIFY_FEMALE_ABOVE_HZ {
                        flipped = Some(SpeakerGender::Female);
                    }
                }
                if let Some(next_g) = flipped {
                    let next_slot =
                        self.get_or_create_gender_slot(speaker_id, next_g, Some(median_pitch), true);
                    if let Some(profile) = self.profiles.get_mut(speaker_id) {
                        profile.active_slot = Some(next_slot);
                    }
                } else if let Some(profile) = self.profiles.get_mut(speaker_id) {
                    if let Some(s) = profile.active_slot.as_mut() {
                        s.median_pitch_hz = Some(median_pitch);
                    }
                }
            }
        }
        Some(turn_f0)
    }

    pub fn resolve_slot(&mut self, speaker_id: Option<&str>) -> Option<SpeakerVoiceSlot> {
        let speaker_id = speaker_id?;
        if !self.enabled || speaker_id.is_empty() {
            return None;
        }
        if !self.profiles.contains_key(speaker_id) {
            self.profiles.insert(
                speaker_id.to_string(),
                SpeakerProfile {
                    frames: Vec::new(),
                    burst_frames: Vec::new(),
                    last_burst_end_ms: -10_000.0,
                    active_slot: None,
                    slot_by_gender: HashMap::new(),
                },
            );
        }
        if let Some(existing) = self.profiles.get(speaker_id).and_then(|p| p.active_slot.clone()) {
            return Some(existing);
        }
        let pitch_opt = self.profiles.get(speaker_id).and_then(|p| {
            if p.frames.is_empty() {
                None
            } else {
                Some(weighted_percentile(&p.frames, 0.45))
            }
        });
        if let Some(pitch_hz) = pitch_opt {
            let g = if pitch_hz < MALE_FEMALE_SPLIT_HZ {
                SpeakerGender::Male
            } else {
                SpeakerGender::Female
            };
            let slot = self.get_or_create_gender_slot(speaker_id, g, Some(pitch_hz.round() as i32), true);
            if let Some(p) = self.profiles.get_mut(speaker_id) {
                p.active_slot = Some(slot.clone());
            }
            return Some(slot);
        }
        // Provisional slot does NOT burn voice pool indices until real F0 confirms gender
        let provisional = SpeakerVoiceSlot {
            speaker_id: speaker_id.to_string(),
            gender: if self.total_assigned.is_multiple_of(2) {
                SpeakerGender::Female
            } else {
                SpeakerGender::Male
            },
            index: 0,
            median_pitch_hz: None,
            pitch_confirmed: false,
        };
        if let Some(p) = self.profiles.get_mut(speaker_id) {
            p.active_slot = Some(provisional.clone());
        }
        Some(provisional)
    }

    pub fn reset_speakers_only(&mut self) {
        self.profiles.clear();
        self.next_female = 0;
        self.next_male = 0;
        self.total_assigned = 0;
    }

    pub fn reset(&mut self) {
        self.pcm_ring.reset();
        self.reset_speakers_only();
    }

    fn get_or_create_gender_slot(
        &mut self,
        speaker_id: &str,
        gender: SpeakerGender,
        median_pitch_hz: Option<i32>,
        pitch_confirmed: bool,
    ) -> SpeakerVoiceSlot {
        if let Some(profile) = self.profiles.get_mut(speaker_id) {
            if let Some(existing) = profile.slot_by_gender.get_mut(&gender) {
                existing.median_pitch_hz = median_pitch_hz;
                existing.pitch_confirmed = existing.pitch_confirmed || pitch_confirmed;
                return existing.clone();
            }
        }
        let index = match gender {
            SpeakerGender::Female => {
                let i = self.next_female;
                self.next_female += 1;
                i
            }
            SpeakerGender::Male => {
                let i = self.next_male;
                self.next_male += 1;
                i
            }
        };
        self.total_assigned += 1;
        let slot = SpeakerVoiceSlot {
            speaker_id: speaker_id.to_string(),
            gender,
            index,
            median_pitch_hz,
            pitch_confirmed,
        };
        if let Some(profile) = self.profiles.get_mut(speaker_id) {
            profile.slot_by_gender.insert(gender, slot.clone());
        }
        slot
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synth_tone(freq_hz: f32, duration_sec: f32) -> Vec<f32> {
        let n = (SAMPLE_RATE * duration_sec) as usize;
        (0..n)
            .map(|i| {
                let t = i as f32 / SAMPLE_RATE;
                0.35 * (2.0 * PI * freq_hz * t).sin() + 0.15 * (4.0 * PI * freq_hz * t).sin()
            })
            .collect()
    }

    #[test]
    fn distinguishes_male_and_female_pitch() {
        let (male_f0, _) = analyze_voice_samples(&synth_tone(115.0, 0.3));
        let (female_f0, _) = analyze_voice_samples(&synth_tone(220.0, 0.3));
        assert!(male_f0.unwrap() < 140.0);
        assert!(female_f0.unwrap() > 190.0);
    }
}
