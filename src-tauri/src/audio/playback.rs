use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SoundMode {
    Mute,
    Mix,
    Bgm,
}

impl SoundMode {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "bgm" => Self::Bgm,
            "mix" => Self::Mix,
            _ => Self::Mute,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mute => "mute",
            Self::Mix => "mix",
            Self::Bgm => "bgm",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSettings {
    pub play_translated_voice: bool,
    pub original_muted: bool,
    pub remove_voice_only: bool,
    #[serde(default)]
    pub mix_original: bool,
    pub original_volume: f64,
    pub continuous_stream: bool,
}

impl Default for PlaybackSettings {
    fn default() -> Self {
        Self {
            play_translated_voice: true,
            original_muted: true,
            remove_voice_only: false,
            mix_original: false,
            original_volume: 0.0,
            continuous_stream: true,
        }
    }
}

pub struct PlaybackController {
    settings: PlaybackSettings,
    preferred_bgm_volume: f64,
    preferred_mix_volume: f64,
}

impl Default for PlaybackController {
    fn default() -> Self {
        Self {
            settings: PlaybackSettings::default(),
            preferred_bgm_volume: 1.0,
            preferred_mix_volume: 0.8,
        }
    }
}

impl PlaybackController {
    pub fn get_settings(&self) -> PlaybackSettings {
        self.settings.clone()
    }

    pub fn get_sound_mode(&self) -> SoundMode {
        if self.settings.remove_voice_only && !self.settings.original_muted {
            SoundMode::Bgm
        } else if self.settings.mix_original && !self.settings.original_muted {
            SoundMode::Mix
        } else {
            SoundMode::Mute
        }
    }

    pub fn get_preferred_bgm_volume(&self) -> f64 {
        self.preferred_bgm_volume
    }

    pub fn get_preferred_mix_volume(&self) -> f64 {
        self.preferred_mix_volume
    }

    pub fn restore_sound_preference(
        &mut self,
        mode: SoundMode,
        bgm_volume: Option<f64>,
        mix_volume: Option<f64>,
    ) -> PlaybackSettings {
        if let Some(v) = bgm_volume {
            if v.is_finite() {
                self.preferred_bgm_volume = v.clamp(0.1, 1.0);
            }
        }
        if let Some(v) = mix_volume {
            if v.is_finite() {
                self.preferred_mix_volume = v.clamp(0.1, 1.0);
            }
        }
        let vol = match mode {
            SoundMode::Bgm => Some(self.preferred_bgm_volume),
            SoundMode::Mix => Some(self.preferred_mix_volume),
            SoundMode::Mute => None,
        };
        self.set_sound_mode(mode, vol)
    }

    pub fn set_play_translated_voice(&mut self, enabled: bool) -> PlaybackSettings {
        self.settings.play_translated_voice = enabled;
        self.get_settings()
    }

    pub fn set_sound_mode(&mut self, mode: SoundMode, volume: Option<f64>) -> PlaybackSettings {
        match mode {
            SoundMode::Mute => {
                self.settings.original_muted = true;
                self.settings.remove_voice_only = false;
                self.settings.mix_original = false;
                self.settings.original_volume = 0.0;
            }
            SoundMode::Mix => {
                self.settings.remove_voice_only = false;
                self.settings.mix_original = true;
                self.settings.original_muted = false;
                let vol = match volume {
                    Some(v) if v.is_finite() => v.clamp(0.1, 1.0),
                    _ => self.preferred_mix_volume,
                };
                self.preferred_mix_volume = vol;
                self.settings.original_volume = vol;
            }
            SoundMode::Bgm => {
                self.settings.remove_voice_only = true;
                self.settings.mix_original = false;
                self.settings.original_muted = false;
                let vol = match volume {
                    Some(v) if v.is_finite() => v.clamp(0.1, 1.0),
                    _ => self.preferred_bgm_volume,
                };
                self.preferred_bgm_volume = vol;
                self.settings.original_volume = vol;
            }
        }
        self.get_settings()
    }

    pub fn set_original_volume(&mut self, volume: f64) -> PlaybackSettings {
        let clamped = volume.clamp(0.0, 1.0);
        if self.settings.original_muted
            && !self.settings.remove_voice_only
            && !self.settings.mix_original
            && clamped > 0.01
        {
            return self.get_settings();
        }
        self.settings.original_volume = clamped;
        self.settings.original_muted = clamped <= 0.01;
        if self.settings.original_muted {
            self.settings.remove_voice_only = false;
            self.settings.mix_original = false;
        } else if self.settings.remove_voice_only {
            self.preferred_bgm_volume = clamped.max(0.1);
        } else if self.settings.mix_original {
            self.preferred_mix_volume = clamped.max(0.1);
        }
        self.get_settings()
    }

    pub fn should_native_tap_mute(&self) -> bool {
        self.settings.original_muted
            || self.settings.remove_voice_only
            || self.settings.mix_original
    }

    pub fn should_play_cinema_original_voice(&self, cinema: bool) -> bool {
        cinema && self.should_native_tap_mute() && self.settings.play_translated_voice
    }

    /// Suppress redundant same-target-language TTS whenever the original speaker's voice is
    /// already audible via Cinema raw passthrough or continuous Mix mode.
    pub fn should_suppress_same_lang_tts(&self, cinema: bool) -> bool {
        self.should_play_cinema_original_voice(cinema)
            || (self.get_raw_mix_gain() > 0.0 && self.settings.play_translated_voice)
    }

    pub fn get_bgm_gain(&self) -> f64 {
        if !self.settings.remove_voice_only
            || self.settings.original_muted
            || self.settings.original_volume <= 0.01
        {
            0.0
        } else {
            self.settings.original_volume
        }
    }

    pub fn get_raw_mix_gain(&self) -> f64 {
        if !self.settings.mix_original
            || self.settings.original_muted
            || self.settings.original_volume <= 0.01
        {
            0.0
        } else {
            self.settings.original_volume
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cycles_and_persists_mute_mix_bgm_independently() {
        let mut ctrl = PlaybackController::default();
        assert_eq!(ctrl.get_sound_mode(), SoundMode::Mute);
        assert_eq!(ctrl.get_raw_mix_gain(), 0.0);
        assert_eq!(ctrl.get_bgm_gain(), 0.0);
        assert!(ctrl.should_native_tap_mute());

        ctrl.set_sound_mode(SoundMode::Mix, None);
        assert_eq!(ctrl.get_sound_mode(), SoundMode::Mix);
        assert!(ctrl.should_native_tap_mute());
        assert!((ctrl.get_raw_mix_gain() - 0.8).abs() < 1e-6);
        assert_eq!(ctrl.get_bgm_gain(), 0.0);
        assert!(ctrl.should_suppress_same_lang_tts(false));

        ctrl.set_original_volume(0.45);
        assert!((ctrl.get_raw_mix_gain() - 0.45).abs() < 1e-6);
        assert!((ctrl.get_preferred_mix_volume() - 0.45).abs() < 1e-6);

        ctrl.set_sound_mode(SoundMode::Bgm, None);
        assert_eq!(ctrl.get_sound_mode(), SoundMode::Bgm);
        assert_eq!(ctrl.get_raw_mix_gain(), 0.0);
        assert!((ctrl.get_bgm_gain() - 1.0).abs() < 1e-6);

        ctrl.set_original_volume(0.65);
        assert!((ctrl.get_bgm_gain() - 0.65).abs() < 1e-6);
        assert!((ctrl.get_preferred_mix_volume() - 0.45).abs() < 1e-6);

        ctrl.set_sound_mode(SoundMode::Mix, None);
        assert!((ctrl.get_raw_mix_gain() - 0.45).abs() < 1e-6);

        ctrl.restore_sound_preference(SoundMode::Mute, Some(0.7), Some(0.55));
        assert_eq!(ctrl.get_sound_mode(), SoundMode::Mute);
        assert!((ctrl.get_preferred_bgm_volume() - 0.7).abs() < 1e-6);
        assert!((ctrl.get_preferred_mix_volume() - 0.55).abs() < 1e-6);
    }
}
