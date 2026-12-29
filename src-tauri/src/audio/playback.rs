use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SoundMode {
    Mute,
    Bgm,
}

impl SoundMode {
    pub fn parse(raw: &str) -> Self {
        if raw == "bgm" {
            Self::Bgm
        } else {
            Self::Mute
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mute => "mute",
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
    pub original_volume: f64,
    pub continuous_stream: bool,
}

impl Default for PlaybackSettings {
    fn default() -> Self {
        Self {
            play_translated_voice: true,
            original_muted: true,
            remove_voice_only: false,
            original_volume: 0.0,
            continuous_stream: true,
        }
    }
}

pub struct PlaybackController {
    settings: PlaybackSettings,
    preferred_bgm_volume: f64,
}

impl Default for PlaybackController {
    fn default() -> Self {
        Self {
            settings: PlaybackSettings::default(),
            preferred_bgm_volume: 1.0,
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
        } else {
            SoundMode::Mute
        }
    }

    pub fn get_preferred_bgm_volume(&self) -> f64 {
        self.preferred_bgm_volume
    }

    pub fn restore_sound_preference(
        &mut self,
        mode: SoundMode,
        bgm_volume: Option<f64>,
    ) -> PlaybackSettings {
        if let Some(v) = bgm_volume {
            if v.is_finite() {
                self.preferred_bgm_volume = v.clamp(0.1, 1.0);
            }
        }
        self.set_sound_mode(mode, Some(self.preferred_bgm_volume))
    }

    pub fn set_play_translated_voice(&mut self, enabled: bool) -> PlaybackSettings {
        self.settings.play_translated_voice = enabled;
        self.get_settings()
    }

    pub fn set_original_muted(&mut self, muted: bool) -> PlaybackSettings {
        self.settings.original_muted = muted;
        if muted {
            self.settings.remove_voice_only = false;
            if self.settings.original_volume >= 0.99 {
                self.settings.original_volume = 0.0;
            }
        } else if self.settings.original_volume <= 0.01 {
            self.settings.original_volume = self.preferred_bgm_volume;
        }
        self.get_settings()
    }

    pub fn set_remove_voice_only(&mut self, enabled: bool) -> PlaybackSettings {
        self.settings.remove_voice_only = enabled;
        if enabled {
            self.settings.original_muted = false;
            if self.settings.original_volume <= 0.01 {
                self.settings.original_volume = self.preferred_bgm_volume;
            }
        }
        self.get_settings()
    }

    pub fn set_sound_mode(&mut self, mode: SoundMode, bgm_volume: Option<f64>) -> PlaybackSettings {
        match mode {
            SoundMode::Mute => {
                self.settings.original_muted = true;
                self.settings.remove_voice_only = false;
                self.settings.original_volume = 0.0;
            }
            SoundMode::Bgm => {
                self.settings.remove_voice_only = true;
                self.settings.original_muted = false;
                let vol = match bgm_volume {
                    Some(v) if v.is_finite() => v.clamp(0.1, 1.0),
                    _ if self.settings.original_volume > 0.01 => self.settings.original_volume,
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
        if self.settings.original_muted && !self.settings.remove_voice_only && clamped > 0.01 {
            return self.get_settings();
        }
        self.settings.original_volume = clamped;
        self.settings.original_muted = clamped <= 0.01;
        if self.settings.original_muted {
            self.settings.remove_voice_only = false;
        } else if self.settings.remove_voice_only {
            self.preferred_bgm_volume = clamped.max(0.1);
        }
        self.get_settings()
    }

    pub fn should_native_tap_mute(&self) -> bool {
        self.settings.original_muted || self.settings.remove_voice_only
    }

    pub fn should_play_cinema_original_voice(&self, cinema: bool) -> bool {
        cinema && self.should_native_tap_mute() && self.settings.play_translated_voice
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
}
