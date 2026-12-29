use crate::audio::resampler::AudioResampler;
use crate::config::{
    VAD_DIGITAL_SILENCE_EPSILON, VAD_HANGOVER_FRAMES, VAD_PREROLL_FRAMES, VAD_RMS_THRESHOLD,
};

#[derive(Debug)]
pub struct VadResult {
    pub frames_to_send: Vec<Vec<u8>>,
    pub is_speech_active: bool,
    pub speech_started: bool,
    pub utterance_started: bool,
    pub speech_ended: bool,
    pub rms: f64,
}

pub struct SilenceGate {
    rms_threshold: f64,
    pre_roll_capacity: usize,
    hangover_capacity: usize,
    continuous_mode: bool,
    pre_roll_slots: Vec<Option<Vec<u8>>>,
    pre_roll_write_idx: usize,
    pre_roll_count: usize,
    speaking: bool,
    hangover_remaining: usize,
    noise_floor: f64,
    utterance_active: bool,
    utterance_quiet_frames: usize,
}

impl SilenceGate {
    pub fn new(continuous_mode: bool) -> Self {
        Self {
            rms_threshold: VAD_RMS_THRESHOLD,
            pre_roll_capacity: VAD_PREROLL_FRAMES,
            hangover_capacity: VAD_HANGOVER_FRAMES,
            continuous_mode,
            pre_roll_slots: vec![None; VAD_PREROLL_FRAMES],
            pre_roll_write_idx: 0,
            pre_roll_count: 0,
            speaking: false,
            hangover_remaining: 0,
            noise_floor: 0.004,
            utterance_active: false,
            utterance_quiet_frames: 12,
        }
    }

    pub fn set_continuous_mode(&mut self, enabled: bool) {
        self.continuous_mode = enabled;
    }

    pub fn reset(&mut self) {
        for slot in &mut self.pre_roll_slots {
            *slot = None;
        }
        self.pre_roll_write_idx = 0;
        self.pre_roll_count = 0;
        self.speaking = false;
        self.hangover_remaining = 0;
        self.noise_floor = 0.004;
        self.utterance_active = false;
        self.utterance_quiet_frames = 12;
    }

    fn detect_utterance_onset(&mut self, rms: f64) -> bool {
        if rms < self.noise_floor * 1.4 {
            self.noise_floor = self.noise_floor * 0.96 + rms * 0.04;
        } else {
            self.noise_floor = self.noise_floor * 0.998 + rms * 0.002;
        }
        self.noise_floor = self.noise_floor.clamp(0.002, 0.035);
        let speech_threshold = self.rms_threshold.max(self.noise_floor * 2.1);
        if rms >= speech_threshold {
            let started = !self.utterance_active && self.utterance_quiet_frames >= 12;
            self.utterance_active = true;
            self.utterance_quiet_frames = 0;
            return started;
        }
        self.utterance_quiet_frames += 1;
        if self.utterance_quiet_frames >= 12 {
            self.utterance_active = false;
        }
        false
    }

    pub fn process_frame(&mut self, frame: Vec<u8>) -> VadResult {
        let rms = AudioResampler::compute_rms(&frame);
        let utterance_started = self.detect_utterance_onset(rms);
        let active_threshold = if self.continuous_mode {
            VAD_DIGITAL_SILENCE_EPSILON
        } else {
            self.rms_threshold
        };
        let has_energy = rms >= active_threshold;

        if !self.speaking {
            if has_energy {
                self.speaking = true;
                self.hangover_remaining = self.hangover_capacity;
                let mut frames_to_send = self.drain_pre_roll();
                frames_to_send.push(frame);
                return VadResult {
                    frames_to_send,
                    is_speech_active: true,
                    speech_started: true,
                    utterance_started: true,
                    speech_ended: false,
                    rms,
                };
            }
            if self.pre_roll_capacity > 0 {
                self.pre_roll_slots[self.pre_roll_write_idx] = Some(frame);
                self.pre_roll_write_idx = (self.pre_roll_write_idx + 1) % self.pre_roll_capacity;
                if self.pre_roll_count < self.pre_roll_capacity {
                    self.pre_roll_count += 1;
                }
            }
            return VadResult {
                frames_to_send: Vec::new(),
                is_speech_active: false,
                speech_started: false,
                utterance_started: false,
                speech_ended: false,
                rms,
            };
        }

        if has_energy {
            self.hangover_remaining = self.hangover_capacity;
            return VadResult {
                frames_to_send: vec![frame],
                is_speech_active: true,
                speech_started: false,
                utterance_started,
                speech_ended: false,
                rms,
            };
        }

        self.hangover_remaining = self.hangover_remaining.saturating_sub(1);
        if self.hangover_remaining == 0 {
            self.speaking = false;
            return VadResult {
                frames_to_send: vec![frame],
                is_speech_active: false,
                speech_started: false,
                utterance_started: false,
                speech_ended: true,
                rms,
            };
        }

        VadResult {
            frames_to_send: vec![frame],
            is_speech_active: true,
            speech_started: false,
            utterance_started,
            speech_ended: false,
            rms,
        }
    }

    fn drain_pre_roll(&mut self) -> Vec<Vec<u8>> {
        if self.pre_roll_count == 0 || self.pre_roll_capacity == 0 {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(self.pre_roll_count);
        let start =
            (self.pre_roll_write_idx + self.pre_roll_capacity - self.pre_roll_count) % self.pre_roll_capacity;
        for i in 0..self.pre_roll_count {
            let idx = (start + i) % self.pre_roll_capacity;
            if let Some(buf) = self.pre_roll_slots[idx].take() {
                out.push(buf);
            }
        }
        self.pre_roll_write_idx = 0;
        self.pre_roll_count = 0;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_preroll_and_hangover() {
        let mut gate = SilenceGate::new(true);
        let silent = vec![0u8; 640];
        for _ in 0..3 {
            let r = gate.process_frame(silent.clone());
            assert!(r.frames_to_send.is_empty());
        }
        let mut loud = Vec::with_capacity(640);
        for _ in 0..320 {
            loud.extend_from_slice(&4000i16.to_le_bytes());
        }
        let r = gate.process_frame(loud);
        assert!(r.speech_started);
        assert_eq!(r.frames_to_send.len(), 4); // 3 pre-roll + 1 active
    }
}
