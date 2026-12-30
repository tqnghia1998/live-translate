use crate::audio::speaker_pitch::{SpeakerGender, SpeakerVoiceAssigner};
use crate::config::{
    clamp_inworld_tts_speed, clamp_tts_speed, normalize_inworld_model, SupportedLanguage,
    TtsProvider, INWORLD_FEMALE_VOICES, INWORLD_MALE_VOICES, RECONNECT_BASE_MS, RECONNECT_MAX_MS,
};
use crate::soniox::stt_client::{
    append_rolling_context, connect_soniox_stt, SonioxSttHandle, SttConnectOptions, SttEvent,
};
use crate::soniox::tts_client::VoiceResolver;
use crate::soniox::types::{
    HandshakeTelemetry, PipelineEvent, PoolStatusEvent, SonioxEndpointConfig,
};
use crate::tts::{connect_tts, TtsClientHandle, TtsEvent, TtsFactoryParams};
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

struct ClockAnchor {
    stream_ms: f64,
    wall_ms: f64,
}

struct PipelineInner {
    config: SonioxEndpointConfig,
    target_language: SupportedLanguage,
    tts_enabled: bool,
    cinema_raw_passthrough: bool,
    started: bool,
    lifecycle_epoch: u64,
    stt_seq: u64,
    stt_attempt_seq: u64,
    tts_seq: u64,
    tts_attempt_seq: u64,
    stt: Option<SonioxSttHandle>,
    tts: Option<TtsClientHandle>,
    last_telemetry: Option<HandshakeTelemetry>,
    speaker_assigner: Arc<Mutex<SpeakerVoiceAssigner>>,
    pending_speech_onset_ms: Option<f64>,
    latest_final_source_wall_ms: Option<f64>,
    awaiting_new_utterance: bool,
    last_audio_out_at_ms: f64,
    sent_audio_stream_ms: f64,
    last_audio_frame_wall_ms: f64,
    audio_clock_samples: VecDeque<ClockAnchor>,
    runtime_speed_override: Option<f64>,
    rolling_original_context: String,
    stt_reconnect_attempts: u32,
    tts_reconnect_attempts: u32,
    event_tx: mpsc::UnboundedSender<PipelineEvent>,
}

impl PipelineInner {
    fn apply_config(&mut self, config: SonioxEndpointConfig, speed_explicit: bool) {
        let multi_changed = self.config.multi_speaker_voices != config.multi_speaker_voices;
        self.config = config;
        if multi_changed {
            let mut sa = self.speaker_assigner.lock();
            sa.set_enabled(self.config.multi_speaker_voices);
            if !self.config.multi_speaker_voices {
                sa.reset();
            }
        }
        if speed_explicit {
            self.runtime_speed_override = None;
            if let Some(tts) = &self.tts {
                tts.set_speed(self.effective_speed());
            }
        }
    }

    fn effective_speed(&self) -> f64 {
        let raw = self.runtime_speed_override.unwrap_or(self.config.tts_speed);
        if let Some(tts) = &self.tts {
            tts.capabilities().clamp_speed(raw)
        } else {
            match self.config.tts_provider {
                TtsProvider::Inworld => clamp_inworld_tts_speed(raw),
                TtsProvider::Soniox => clamp_tts_speed(raw),
            }
        }
    }

    fn region_label(&self) -> String {
        match self.config.tts_provider {
            TtsProvider::Soniox => "soniox:stt-v6+tts-v2".to_string(),
            TtsProvider::Inworld => format!(
                "soniox:stt-v6+{}",
                normalize_inworld_model(&self.config.inworld_model)
            ),
        }
    }

    fn tts_provider_display_name(&self) -> &'static str {
        match self.config.tts_provider {
            TtsProvider::Soniox => "Soniox",
            TtsProvider::Inworld => "Inworld",
        }
    }

    fn reset_stt_clock_state(&mut self) {
        self.pending_speech_onset_ms = None;
        self.latest_final_source_wall_ms = None;
        self.awaiting_new_utterance = true;
        self.sent_audio_stream_ms = 0.0;
        self.last_audio_frame_wall_ms = 0.0;
        self.audio_clock_samples.clear();
        self.speaker_assigner.lock().reset();
    }

    fn lookup_wall_ms(&self, target_stream_ms: f64) -> Option<f64> {
        if self.audio_clock_samples.is_empty() {
            return None;
        }
        let mut best = &self.audio_clock_samples[0];
        for s in self.audio_clock_samples.iter().rev() {
            if s.stream_ms <= target_stream_ms {
                best = s;
                break;
            }
        }
        Some(best.wall_ms + (target_stream_ms - best.stream_ms))
    }

    fn emit_status(&self, state: &str, message: Option<String>) {
        let _ = self.event_tx.send(PipelineEvent::Status(PoolStatusEvent {
            target_language: self.target_language,
            state: state.to_string(),
            stt_connected: self.stt.as_ref().is_some_and(|s| s.is_ready()),
            tts_connected: self.tts.as_ref().is_some_and(|t| t.is_ready()),
            region_label: Some(
                self.last_telemetry
                    .as_ref()
                    .map(|t| t.region_label.clone())
                    .unwrap_or_else(|| self.region_label()),
            ),
            handshake_ms: self.last_telemetry.as_ref().map(|t| t.handshake_ms),
            message,
        }));
    }
}

#[derive(Clone)]
pub struct SonioxTranslationPipeline {
    inner: Arc<Mutex<PipelineInner>>,
    config_update: Arc<tokio::sync::Mutex<()>>,
}

impl SonioxTranslationPipeline {
    pub fn new(
        config: SonioxEndpointConfig,
        target_language: SupportedLanguage,
        tts_enabled: bool,
        event_tx: mpsc::UnboundedSender<PipelineEvent>,
    ) -> Self {
        let multi = config.multi_speaker_voices;
        Self {
            inner: Arc::new(Mutex::new(PipelineInner {
                config,
                target_language,
                tts_enabled,
                cinema_raw_passthrough: false,
                started: false,
                lifecycle_epoch: 0,
                stt_seq: 0,
                stt_attempt_seq: 0,
                tts_seq: 0,
                tts_attempt_seq: 0,
                stt: None,
                tts: None,
                last_telemetry: None,
                speaker_assigner: Arc::new(Mutex::new(SpeakerVoiceAssigner::new(multi))),
                pending_speech_onset_ms: None,
                latest_final_source_wall_ms: None,
                awaiting_new_utterance: true,
                last_audio_out_at_ms: 0.0,
                sent_audio_stream_ms: 0.0,
                last_audio_frame_wall_ms: 0.0,
                audio_clock_samples: VecDeque::with_capacity(300),
                runtime_speed_override: None,
                rolling_original_context: String::new(),
                stt_reconnect_attempts: 0,
                tts_reconnect_attempts: 0,
                event_tx,
            })),
            config_update: Arc::default(),
        }
    }

    pub fn is_warmed(&self) -> bool {
        let g = self.inner.lock();
        g.started
            && g.stt.as_ref().is_some_and(|s| s.is_ready())
            && g.tts.as_ref().is_some_and(|t| t.is_ready())
    }

    pub fn target_language(&self) -> SupportedLanguage {
        self.inner.lock().target_language
    }

    pub fn last_telemetry(&self) -> Option<HandshakeTelemetry> {
        self.inner.lock().last_telemetry.clone()
    }

    pub fn reset_speaker_voices(&self) {
        let mut g = self.inner.lock();
        g.speaker_assigner.lock().reset_speakers_only();
        if let Some(stt) = &g.stt {
            stt.reset_speaker_state();
        }
        if let Some(tts) = &g.tts {
            tts.clear_pending_buffer();
        }
        g.latest_final_source_wall_ms = None;
        g.pending_speech_onset_ms = None;
        g.awaiting_new_utterance = true;
        g.rolling_original_context.clear();
    }

    pub fn set_tts_enabled(&self, enabled: bool) {
        let mut g = self.inner.lock();
        g.tts_enabled = enabled;
        if !enabled {
            g.latest_final_source_wall_ms = None;
            g.pending_speech_onset_ms = None;
            if let Some(tts) = &g.tts {
                tts.stop_speaking();
            }
        }
    }

    pub fn set_cinema_raw_passthrough(&self, enabled: bool) {
        self.inner.lock().cinema_raw_passthrough = enabled;
    }

    pub fn set_runtime_speed_override(&self, speed: Option<f64>) {
        let mut g = self.inner.lock();
        g.runtime_speed_override = speed.filter(|v| v.is_finite()).map(|v| {
            if let Some(tts) = &g.tts {
                tts.capabilities().clamp_speed(v)
            } else {
                match g.config.tts_provider {
                    TtsProvider::Inworld => clamp_inworld_tts_speed(v),
                    TtsProvider::Soniox => clamp_tts_speed(v),
                }
            }
        });
        let eff = g.effective_speed();
        if let Some(tts) = &g.tts {
            tts.set_speed(eff);
        }
    }

    pub fn mark_speech_onset(&self) {
        let now = chrono::Utc::now().timestamp_millis() as f64;
        let mut g = self.inner.lock();
        let tts_quiet = now - g.last_audio_out_at_ms;
        if g.last_audio_out_at_ms > 0.0 && tts_quiet < 600.0 {
            return;
        }
        if !g.awaiting_new_utterance && tts_quiet >= 600.0 {
            g.awaiting_new_utterance = true;
        }
        if g.awaiting_new_utterance && g.pending_speech_onset_ms.is_none() {
            g.pending_speech_onset_ms = Some(now);
        }
    }

    pub fn send_audio_frame(&self, pcm16k: Vec<u8>) {
        let mut g = self.inner.lock();
        let bytes = pcm16k.len();
        if bytes == 0 {
            return;
        }
        let sent = if let Some(stt) = &g.stt {
            if stt.is_ready() {
                g.speaker_assigner.lock().push_audio_frame(&pcm16k);
                stt.send_audio_frame(pcm16k)
            } else {
                false
            }
        } else {
            false
        };
        if sent {
            // Record exact audio-stream <-> wall-clock anchor synchronously at capture/send time
            // (identical to TS pipeline.ts) so async TLS/network jitter never biases lookup_wall_ms!
            let now = chrono::Utc::now().timestamp_millis() as f64;
            let frame_ms = bytes as f64 / 32.0;
            let start_stream_ms = g.sent_audio_stream_ms;
            g.sent_audio_stream_ms += frame_ms;
            let wall_jump = if g.last_audio_frame_wall_ms > 0.0 {
                (now - g.last_audio_frame_wall_ms - frame_ms).abs()
            } else {
                0.0
            };
            g.last_audio_frame_wall_ms = now;
            let need_anchor = g
                .audio_clock_samples
                .back()
                .is_none_or(|a| start_stream_ms - a.stream_ms >= 100.0 || wall_jump > 60.0);
            if need_anchor {
                g.audio_clock_samples.push_back(ClockAnchor {
                    stream_ms: start_stream_ms,
                    wall_ms: now - frame_ms,
                });
                if g.audio_clock_samples.len() > 300 {
                    g.audio_clock_samples.pop_front();
                }
            }
            let _ = g.event_tx.send(PipelineEvent::InputAudio { bytes });
        }
    }

    pub async fn prewarm(&self) -> Result<HandshakeTelemetry, String> {
        if self.is_warmed() {
            if let Some(t) = self.last_telemetry() {
                return Ok(t);
            }
        }
        self.start_internal("prewarming", "Pre-warming Soniox STT + TTS...").await
    }

    pub async fn start(&self) -> Result<HandshakeTelemetry, String> {
        if self.is_warmed() {
            let g = self.inner.lock();
            g.emit_status("connected", None);
            if let Some(t) = g.last_telemetry.clone() {
                return Ok(t);
            }
        }
        self.start_internal("connecting", "Connecting to Soniox STT + TTS...").await
    }

    async fn start_internal(
        &self,
        initial_state: &str,
        msg: &str,
    ) -> Result<HandshakeTelemetry, String> {
        let epoch = {
            let mut g = self.inner.lock();
            g.lifecycle_epoch += 1;
            g.started = true;
            g.emit_status(initial_state, Some(msg.to_string()));
            g.lifecycle_epoch
        };

        let start = std::time::Instant::now();
        let (stt_res, tts_res) =
            tokio::join!(self.open_stt(epoch, None), self.open_tts(epoch, None));

        let (stt_ms, nodelay) = match stt_res {
            Ok(v) => v,
            Err(e) => {
                self.stop();
                return Err(e);
            }
        };
        let tts_ms = match tts_res {
            Ok(v) => v,
            Err(e) => {
                self.stop();
                return Err(e);
            }
        };

        let total_ready_ms = start.elapsed().as_millis().max(1) as u64;
        let region_label = self.inner.lock().region_label();
        let telemetry = HandshakeTelemetry {
            provider: "soniox".to_string(),
            region_label,
            stt_handshake_ms: stt_ms,
            tts_handshake_ms: tts_ms,
            handshake_ms: stt_ms.max(tts_ms),
            total_ready_ms,
            tcp_no_delay_applied: nodelay,
            per_message_deflate: false,
        };

        let mut g = self.inner.lock();
        if g.started && g.lifecycle_epoch == epoch {
            g.last_telemetry = Some(telemetry.clone());
            let _ = g.event_tx.send(PipelineEvent::Telemetry(telemetry.clone()));
            g.emit_status("connected", None);
        }
        Ok(telemetry)
    }

    pub async fn set_target_language(&self, next: SupportedLanguage) -> Result<(), String> {
        let _update = self.config_update.lock().await;
        let (started, prev) = {
            let mut g = self.inner.lock();
            if g.target_language == next {
                return Ok(());
            }
            let prev = g.target_language;
            g.target_language = next;
            if !g.started {
                g.emit_status("disconnected", None);
                return Ok(());
            }
            (g.started, prev)
        };
        if !started {
            return Ok(());
        }
        if let Err(e) = self.hot_swap_stt().await {
            self.inner.lock().target_language = prev;
            return Err(e);
        }
        Ok(())
    }

    pub async fn update_config(
        &self,
        new_cfg: SonioxEndpointConfig,
        speed_explicit: bool,
    ) -> Result<(), String> {
        let _update = self.config_update.lock().await;
        let (epoch, stt_needs_swap, tts_needs_swap) = {
            let mut g = self.inner.lock();
            if !g.started {
                g.apply_config(new_cfg, speed_explicit);
                return Ok(());
            }
            let prev = &g.config;
            let next_key = new_cfg.api_key.trim();
            let key_changed = !next_key.is_empty() && next_key != prev.api_key.trim();
            let voice = |cfg: &SonioxEndpointConfig| {
                cfg.inworld_voice_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
            };
            let inworld_changed = new_cfg.tts_provider == TtsProvider::Inworld
                && (new_cfg.inworld_api_key.trim() != prev.inworld_api_key.trim()
                    || normalize_inworld_model(&new_cfg.inworld_model)
                        != normalize_inworld_model(&prev.inworld_model)
                    || voice(&new_cfg) != voice(prev));
            let soniox_tts_key_changed = new_cfg.tts_provider == TtsProvider::Soniox && key_changed;
            (
                g.lifecycle_epoch,
                key_changed
                    || new_cfg.multi_speaker_voices != prev.multi_speaker_voices
                    || new_cfg.translation_terms != prev.translation_terms,
                new_cfg.tts_provider != prev.tts_provider || inworld_changed || soniox_tts_key_changed,
            )
        };

        if tts_needs_swap {
            self.hot_swap_tts(epoch, new_cfg, speed_explicit, stt_needs_swap).await?;
        } else {
            if stt_needs_swap {
                self.open_stt(epoch, Some(&new_cfg)).await?;
            }
            let mut g = self.inner.lock();
            if g.lifecycle_epoch != epoch {
                return Err("The live session changed while applying settings.".to_string());
            }
            g.apply_config(new_cfg, speed_explicit);
            if stt_needs_swap {
                Self::finish_stt_swap(&g);
            }
        }
        Ok(())
    }

    pub fn stop(&self) {
        let mut g = self.inner.lock();
        g.lifecycle_epoch += 1;
        g.stt_seq += 1;
        g.tts_seq += 1;
        g.started = false;
        g.pending_speech_onset_ms = None;
        g.latest_final_source_wall_ms = None;
        g.awaiting_new_utterance = true;
        g.last_audio_out_at_ms = 0.0;
        g.sent_audio_stream_ms = 0.0;
        g.last_audio_frame_wall_ms = 0.0;
        g.audio_clock_samples.clear();
        g.runtime_speed_override = None;
        g.rolling_original_context.clear();
        g.speaker_assigner.lock().reset();
        g.stt_reconnect_attempts = 0;
        g.tts_reconnect_attempts = 0;

        if let Some(stt) = g.stt.take() {
            stt.close();
        }
        if let Some(tts) = g.tts.take() {
            tts.stop_speaking();
            tts.close();
        }
        g.emit_status("disconnected", None);
    }

    async fn hot_swap_stt(&self) -> Result<(), String> {
        let epoch = self.inner.lock().lifecycle_epoch;
        self.open_stt(epoch, None).await?;
        let g = self.inner.lock();
        Self::finish_stt_swap(&g);
        Ok(())
    }

    fn finish_stt_swap(g: &PipelineInner) {
        if let Some(tts) = &g.tts {
            tts.clear_pending_buffer();
        }
        let state = if g.tts.as_ref().is_some_and(|t| t.is_ready()) {
            "connected"
        } else {
            "reconnecting"
        };
        g.emit_status(state, None);
    }

    async fn hot_swap_tts(
        &self,
        epoch: u64,
        config: SonioxEndpointConfig,
        speed_explicit: bool,
        stt_needs_swap: bool,
    ) -> Result<(), String> {
        let tts_ms = self.open_tts(epoch, Some((config, speed_explicit, stt_needs_swap))).await?;
        let mut g = self.inner.lock();
        let region_label = g.region_label();
        let updated_telemetry = if let Some(ref mut t) = g.last_telemetry {
            t.region_label = region_label;
            t.tts_handshake_ms = tts_ms;
            t.handshake_ms = t.stt_handshake_ms.max(tts_ms);
            Some(t.clone())
        } else {
            None
        };
        if let Some(telem) = updated_telemetry {
            let _ = g.event_tx.send(PipelineEvent::Telemetry(telem));
        }
        let state = if g.stt.as_ref().is_some_and(|s| s.is_ready()) {
            "connected"
        } else {
            "reconnecting"
        };
        g.emit_status(state, None);
        Ok(())
    }

    async fn open_stt(
        &self,
        epoch: u64,
        config: Option<&SonioxEndpointConfig>,
    ) -> Result<(u64, bool), String> {
        let (seq, opts) = {
            let mut g = self.inner.lock();
            g.stt_attempt_seq += 1;
            let seq = g.stt_attempt_seq;
            let config = config.unwrap_or(&g.config);
            let opts = SttConnectOptions {
                api_key: config.api_key.clone(),
                target_language: g.target_language,
                enable_speaker_diarization: config.multi_speaker_voices,
                context_text: if g.rolling_original_context.is_empty() {
                    None
                } else {
                    Some(g.rolling_original_context.clone())
                },
                translation_terms: config.translation_terms.clone(),
                model: config.stt_model.clone(),
                ws_url: config.stt_ws_url.clone(),
            };
            (seq, opts)
        };

        let (tx, mut rx) = mpsc::unbounded_channel::<SttEvent>();
        let (handle, handshake_ms, nodelay) = connect_soniox_stt(opts, tx).await?;

        {
            let mut g = self.inner.lock();
            if !g.started || g.lifecycle_epoch != epoch || g.stt_attempt_seq != seq {
                handle.close();
                if config.is_some() {
                    return Err("The live STT connection changed while applying settings.".to_string());
                }
                return Ok((handshake_ms, nodelay));
            }
            g.stt_seq = seq;
            let prev = g.stt.replace(handle);
            g.reset_stt_clock_state();
            g.stt_reconnect_attempts = 0;
            if let Some(old) = prev {
                old.close();
            }
        }

        let this = self.clone();
        tokio::spawn(async move {
            while let Some(evt) = rx.recv().await {
                // Run YIN + FFT speaker pitch analysis completely outside `this.inner.lock()`
                // and `speaker_assigner.lock()` so 20ms STT audio frames and TTS dispatch never stall.
                if let SttEvent::SpeakerSegment(seg) = evt {
                    let extracted = {
                        let g = this.inner.lock();
                        if g.lifecycle_epoch != epoch || g.stt_seq != seq {
                            break;
                        }
                        let assigner = g.speaker_assigner.clone();
                        drop(g);
                        let samples = assigner.lock().extract_speaker_segment_samples(
                            &seg.speaker,
                            seg.start_ms,
                            seg.end_ms,
                        );
                        samples.map(|s| (assigner, s))
                    };
                    if let Some((assigner, samples)) = extracted {
                        let (turn_f0_opt, frames) =
                            crate::audio::speaker_pitch::analyze_voice_samples(&samples);
                        if let Some(turn_f0) = turn_f0_opt {
                            assigner.lock().commit_speaker_observation(
                                &seg.speaker,
                                seg.start_ms,
                                seg.end_ms,
                                turn_f0,
                                &frames,
                            );
                        }
                    }
                    continue;
                }

                let mut should_reconnect = false;
                {
                    let mut g = this.inner.lock();
                    if g.lifecycle_epoch != epoch || g.stt_seq != seq {
                        break;
                    }
                    match evt {
                        SttEvent::InputAudio { .. } | SttEvent::SpeakerSegment(_) => {}
                        SttEvent::SameLangWindow(win) => {
                            let now = chrono::Utc::now().timestamp_millis() as f64;
                            let start_wall = win
                                .start_ms
                                .and_then(|ms| g.lookup_wall_ms(ms))
                                .unwrap_or(now - 1100.0);
                            let end_wall = win
                                .end_ms
                                .and_then(|ms| g.lookup_wall_ms(ms))
                                .unwrap_or(now)
                                .max(start_wall + 200.0);
                            let _ = g.event_tx.send(PipelineEvent::SameLangWindow {
                                start_wall_ms: start_wall - 180.0,
                                end_wall_ms: end_wall + if win.is_final { 380.0 } else { 550.0 },
                            });
                        }
                        SttEvent::InputTranscript(mut evt) => {
                            let now = chrono::Utc::now().timestamp_millis() as f64;
                            if !evt.final_text.is_empty() {
                                g.rolling_original_context = append_rolling_context(
                                    &g.rolling_original_context,
                                    &evt.final_text,
                                );
                            }
                            let exact_wall = evt
                                .first_token_start_ms
                                .and_then(|ms| g.lookup_wall_ms(ms));
                            if !evt.final_text.is_empty() {
                                if let Some(ew) = exact_wall {
                                    if g.latest_final_source_wall_ms
                                        .is_none_or(|prev| now - prev > 4500.0)
                                    {
                                        g.latest_final_source_wall_ms = Some(ew);
                                    }
                                    if g.awaiting_new_utterance {
                                        g.pending_speech_onset_ms = Some(ew);
                                    }
                                }
                            }
                            evt.source_captured_at_ms = exact_wall;
                            let _ = g.event_tx.send(PipelineEvent::InputTranscript(evt));
                        }
                        SttEvent::OutputTranscript(mut evt) => {
                            if evt.is_same_target_lang == Some(true) {
                                evt.source_captured_at_ms = evt
                                    .first_token_start_ms
                                    .and_then(|ms| g.lookup_wall_ms(ms));
                            }
                            let _ = g.event_tx.send(PipelineEvent::OutputTranscript(evt));
                        }
                        SttEvent::TranslatedFinalChunk(evt) => {
                            if !g.tts_enabled {
                                continue;
                            }
                            if evt.is_same_target_lang && g.cinema_raw_passthrough {
                                continue;
                            }
                            let now = chrono::Utc::now().timestamp_millis() as f64;
                            let mut onset: Option<f64> = None;
                            if let Some(latest) = g.latest_final_source_wall_ms {
                                let age = now - latest;
                                if (80.0..=4500.0).contains(&age) {
                                    onset = Some(latest);
                                } else if age > 4500.0 {
                                    g.latest_final_source_wall_ms = None;
                                }
                            }
                            if onset.is_none() {
                                if let Some(s_ms) = evt.source_start_ms {
                                    if let Some(mapped) = g.lookup_wall_ms(s_ms) {
                                        let age = now - mapped;
                                        if (80.0..=4500.0).contains(&age) {
                                            onset = Some(mapped);
                                        }
                                    }
                                }
                            }
                            if onset.is_none() {
                                if let Some(p) = g.pending_speech_onset_ms {
                                    let age = now - p;
                                    if (80.0..=4500.0).contains(&age) {
                                        onset = Some(p);
                                    }
                                }
                            }
                            if onset.is_some() {
                                g.pending_speech_onset_ms = None;
                                g.latest_final_source_wall_ms = None;
                                g.awaiting_new_utterance = false;
                            }
                            if let Some(tts) = &g.tts {
                                if tts.is_ready() {
                                    tts.send_text_chunk(
                                        evt.text,
                                        evt.target_language,
                                        onset,
                                        evt.speaker,
                                    );
                                }
                            }
                        }
                        SttEvent::Endpoint => {
                            g.awaiting_new_utterance = true;
                            g.pending_speech_onset_ms = None;
                            g.latest_final_source_wall_ms = None;
                            if let Some(tts) = &g.tts {
                                tts.flush_pending_buffer();
                            }
                        }
                        SttEvent::IdleTimeout(_) => {
                            g.stt_reconnect_attempts = 0;
                        }
                        SttEvent::Error(e) => {
                            let _ = g.event_tx.send(PipelineEvent::Error(e));
                        }
                        SttEvent::Closed { manual } => {
                            g.stt = None;
                            if g.started && !manual {
                                should_reconnect = true;
                            }
                        }
                    }
                }
                if should_reconnect {
                    this.spawn_stt_reconnect(epoch);
                    break;
                }
            }
        });

        Ok((handshake_ms, nodelay))
    }

    async fn open_tts(
        &self,
        epoch: u64,
        update: Option<(SonioxEndpointConfig, bool, bool)>,
    ) -> Result<u64, String> {
        let (seq, params) = {
            let mut g = self.inner.lock();
            g.tts_attempt_seq += 1;
            let seq = g.tts_attempt_seq;
            let config = update.as_ref().map(|(cfg, _, _)| cfg).unwrap_or(&g.config);
            let assigner = g.speaker_assigner.clone();
            let provider = config.tts_provider;
            let inworld_override = config
                .inworld_voice_id
                .as_deref()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            let resolver: VoiceResolver = match provider {
                TtsProvider::Soniox => Arc::new(move |speaker_id, lang| {
                    let slot = assigner.lock().resolve_slot(Some(speaker_id))?;
                    let pool = match slot.gender {
                        SpeakerGender::Female => lang.female_voices(),
                        SpeakerGender::Male => lang.male_voices(),
                    };
                    Some(pool[slot.index % pool.len()].to_string())
                }),
                TtsProvider::Inworld => {
                    let pinned = inworld_override.clone();
                    Arc::new(move |speaker_id, _lang| {
                        let slot = assigner.lock().resolve_slot(Some(speaker_id))?;
                        if slot.index == 0 {
                            if let Some(ref custom) = pinned {
                                return Some(custom.clone());
                            }
                        }
                        let pool = match slot.gender {
                            SpeakerGender::Female => INWORLD_FEMALE_VOICES,
                            SpeakerGender::Male => INWORLD_MALE_VOICES,
                        };
                        Some(pool[slot.index % pool.len()].to_string())
                    })
                }
            };
            let params = TtsFactoryParams {
                provider,
                soniox_api_key: config.api_key.clone(),
                soniox_model: config.tts_model.clone(),
                soniox_ws_url: config.tts_ws_url.clone(),
                inworld_api_key: config.inworld_api_key.clone(),
                inworld_model: config.inworld_model.clone(),
                inworld_ws_url: config.inworld_ws_url.clone(),
                inworld_voice_id: inworld_override,
                initial_language: g.target_language,
                speed: g.runtime_speed_override.unwrap_or(config.tts_speed),
                voice_resolver: Some(resolver),
            };
            (seq, params)
        };

        let (tx, mut rx) = mpsc::unbounded_channel::<TtsEvent>();
        let (handle, handshake_ms, _) = connect_tts(params, tx).await?;

        if let Some((config, _, true)) = &update {
            if let Err(e) = self.open_stt(epoch, Some(config)).await {
                handle.close();
                return Err(e);
            }
        }
        {
            let mut g = self.inner.lock();
            if !g.started || g.lifecycle_epoch != epoch || g.tts_attempt_seq != seq {
                handle.close();
                if update.is_some() {
                    return Err("The live TTS connection changed while applying settings.".to_string());
                }
                return Ok(handshake_ms);
            }
            g.tts_seq = seq;
            let prev = g.tts.replace(handle);
            if let Some((config, speed_explicit, _)) = update {
                g.apply_config(config, speed_explicit);
            }
            if let Some(tts) = &g.tts {
                tts.set_speed(g.effective_speed());
            }
            g.tts_reconnect_attempts = 0;
            if let Some(old) = prev {
                old.stop_speaking();
                old.close();
            }
        }

        let this = self.clone();
        tokio::spawn(async move {
            while let Some(evt) = rx.recv().await {
                let mut should_reconnect = false;
                {
                    let mut g = this.inner.lock();
                    if g.lifecycle_epoch != epoch || g.tts_seq != seq {
                        break;
                    }
                    match evt {
                        TtsEvent::Audio(mut audio) => {
                            let now = chrono::Utc::now().timestamp_millis() as f64;
                            if !audio.is_first_chunk {
                                audio.latency_ms = None;
                            } else {
                                g.last_audio_out_at_ms = now;
                            }
                            let _ = g.event_tx.send(PipelineEvent::Audio(audio));
                        }
                        TtsEvent::Usage(u) => {
                            let _ = g.event_tx.send(PipelineEvent::TtsUsage(u));
                        }
                        TtsEvent::IdleTimeout(_) => {
                            g.tts_reconnect_attempts = 0;
                        }
                        TtsEvent::Error(e) => {
                            let _ = g.event_tx.send(PipelineEvent::Error(e));
                        }
                        TtsEvent::Closed { manual } => {
                            g.tts = None;
                            if g.started && !manual {
                                should_reconnect = true;
                            }
                        }
                    }
                }
                if should_reconnect {
                    this.spawn_tts_reconnect(epoch);
                    break;
                }
            }
        });

        Ok(handshake_ms)
    }

    fn spawn_stt_reconnect(&self, epoch: u64) {
        let delay_ms = {
            let mut g = self.inner.lock();
            if !g.started || g.lifecycle_epoch != epoch {
                return;
            }
            g.stt_reconnect_attempts += 1;
            let shift = (g.stt_reconnect_attempts - 1).min(5);
            let d = (RECONNECT_BASE_MS.saturating_mul(1 << shift)).min(RECONNECT_MAX_MS);
            g.emit_status(
                "reconnecting",
                Some(format!("Reconnecting Soniox STT in {}s...", (d / 1000).max(1))),
            );
            d
        };
        let this = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let _update = this.config_update.lock().await;
            {
                let g = this.inner.lock();
                if !g.started || g.lifecycle_epoch != epoch || g.stt.is_some() {
                    return;
                }
            }
            match this.open_stt(epoch, None).await {
                Ok(_) => {
                    let g = this.inner.lock();
                    if g.started && g.lifecycle_epoch == epoch {
                        let st = if g.tts.as_ref().is_some_and(|t| t.is_ready()) {
                            "connected"
                        } else {
                            "reconnecting"
                        };
                        g.emit_status(st, None);
                    }
                }
                Err(e) => {
                    let _ = this.inner.lock().event_tx.send(PipelineEvent::Error(e));
                    this.spawn_stt_reconnect(epoch);
                }
            }
        });
    }

    fn spawn_tts_reconnect(&self, epoch: u64) {
        let delay_ms = {
            let mut g = self.inner.lock();
            if !g.started || g.lifecycle_epoch != epoch {
                return;
            }
            g.tts_reconnect_attempts += 1;
            let shift = (g.tts_reconnect_attempts - 1).min(5);
            let d = (RECONNECT_BASE_MS.saturating_mul(1 << shift)).min(RECONNECT_MAX_MS);
            let provider_name = g.tts_provider_display_name();
            g.emit_status(
                "reconnecting",
                Some(format!(
                    "Reconnecting {provider_name} TTS in {}s...",
                    (d / 1000).max(1)
                )),
            );
            d
        };
        let this = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let _update = this.config_update.lock().await;
            {
                let g = this.inner.lock();
                if !g.started || g.lifecycle_epoch != epoch || g.tts.is_some() {
                    return;
                }
            }
            match this.open_tts(epoch, None).await {
                Ok(_) => {
                    let g = this.inner.lock();
                    if g.started && g.lifecycle_epoch == epoch {
                        let st = if g.stt.as_ref().is_some_and(|s| s.is_ready()) {
                            "connected"
                        } else {
                            "reconnecting"
                        };
                        g.emit_status(st, None);
                    }
                }
                Err(e) => {
                    let _ = this.inner.lock().event_tx.send(PipelineEvent::Error(e));
                    this.spawn_tts_reconnect(epoch);
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use tokio::net::TcpListener;
    use tokio::time::timeout;
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    #[tokio::test]
    async fn failed_tts_swap_keeps_forwarding_audio_and_can_retry_the_same_config() {
        timeout(Duration::from_secs(5), async {
            let soniox = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let inworld = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let config = SonioxEndpointConfig {
                api_key: "test-soniox-key".into(),
                tts_provider: TtsProvider::Soniox,
                inworld_api_key: String::new(),
                inworld_model: "inworld-tts-2-flash".into(),
                inworld_ws_url: format!("ws://{}", inworld.local_addr().unwrap()),
                inworld_voice_id: None,
                tts_speed: 1.0,
                multi_speaker_voices: false,
                translation_terms: Vec::new(),
                stt_model: "stt-rt-v6".into(),
                tts_model: "tts-rt-v2".into(),
                stt_ws_url: String::new(),
                tts_ws_url: format!("ws://{}", soniox.local_addr().unwrap()),
            };
            let mut candidate = config.clone();
            candidate.tts_provider = TtsProvider::Inworld;
            candidate.inworld_api_key = "test-inworld-key".into();
            candidate.inworld_voice_id = Some("Ashley".into());
            let pcm = vec![0, 32, 0, 32, 0, 32, 0, 32];
            let encoded = base64::engine::general_purpose::STANDARD.encode(&pcm);
            let soniox_server = tokio::spawn(async move {
                let mut ws = accept_async(soniox.accept().await.unwrap().0).await.unwrap();
                while let Some(Ok(Message::Text(text))) = ws.next().await {
                    let msg: Value = serde_json::from_str(&text).unwrap();
                    if msg["text_end"] == true {
                        ws.send(Message::Text(
                            json!({"stream_id": msg["stream_id"], "audio": encoded, "audio_end": true})
                                .to_string()
                                .into(),
                        )).await.unwrap();
                    }
                }
            });
            let inworld_server = tokio::spawn(async move {
                // Drop the first handshake; serve the second with the same settings.
                drop(inworld.accept().await.unwrap().0);
                let mut ws = accept_async(inworld.accept().await.unwrap().0).await.unwrap();
                while let Some(Ok(_)) = ws.next().await {}
            });
            let (tx, mut rx) = mpsc::unbounded_channel();
            let pipeline = SonioxTranslationPipeline::new(config, SupportedLanguage::En, true, tx);
            pipeline.inner.lock().started = true;
            pipeline.open_tts(0, None).await.unwrap();
            pipeline.set_runtime_speed_override(Some(1.2));

            assert!(pipeline.update_config(candidate.clone(), true).await.is_err());
            {
                let g = pipeline.inner.lock();
                assert_eq!(g.config.tts_provider, TtsProvider::Soniox);
                assert_eq!(g.runtime_speed_override, Some(1.2));
                assert!(g.tts.as_ref().unwrap().send_text_chunk(
                    "Hello from Soniox.".into(), SupportedLanguage::En, None, None,
                ));
            }
            loop {
                if let PipelineEvent::Audio(audio) = rx.recv().await.unwrap() {
                    assert_eq!(audio.pcm24k, pcm);
                    break;
                }
            }

            pipeline.update_config(candidate, false).await.unwrap();
            {
                let g = pipeline.inner.lock();
                assert_eq!(g.config.tts_provider, TtsProvider::Inworld);
                assert_eq!(g.config.inworld_voice_id.as_deref(), Some("Ashley"));
                assert_eq!(g.tts.as_ref().unwrap().provider(), TtsProvider::Inworld);
                assert_eq!(g.runtime_speed_override, Some(1.2));
            }
            pipeline.stop();
            soniox_server.abort();
            inworld_server.abort();
        })
        .await
        .expect("TTS swap or audio forwarding timed out");
    }
}
