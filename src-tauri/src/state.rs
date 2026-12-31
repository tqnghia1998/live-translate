use crate::audio::app_discovery::{
    find_remembered_app, list_audio_apps, resolve_audio_tap_binary, AppInfo,
};
use crate::audio::playback::{PlaybackController, PlaybackSettings, SoundMode};
use crate::audio::process_tap::{ProcessTap, ProcessTapEmergencyHandle, TapEvent, TapFormat};
use crate::audio::resampler::AudioResampler;
use crate::audio::vad::SilenceGate;
use crate::audio::vocal_separator::{AiVocalSeparator, VocalSeparatorEvent};
use crate::config::{
    canonical_tab_key, clamp_tts_speed, clean_tab_url, detect_hardware_tier,
    is_supported_browser_bundle_id, is_valid_inworld_api_key, is_valid_soniox_api_key,
    load_persisted_settings, normalize_inworld_model, normalize_translation_terms,
    sanitize_persisted_translation_terms, save_persisted_settings, usage_stats_path,
    CapturePreferences, PersistedSettings,
    RememberedApp, SupportedLanguage, TranslationTerm, TtsProvider, BROWSER_CHROME_BUNDLE_ID,
    BROWSER_EDGE_BUNDLE_ID, DEFAULT_TTS_SPEED, INWORLD_TTS_WS_URL, MAX_TRANSLATION_TERMS,
    STT_MODEL, STT_WS_URL, TTS_MODEL, TTS_WS_URL,
};
use crate::media_channel::MediaBroadcaster;
use crate::overlay::{
    apply_sticky_bounds_on_main_thread, destroy_sticky_window, ensure_sticky_window,
    get_all_display_metrics, get_cursor_screen_point, select_display_metrics,
    set_latency_critical_activity, set_window_logical_bounds, STICKY_WINDOW_LABEL,
};
use crate::share::desktop_rooms::{DesktopRooms, RoomEvent};
use crate::share::protocol::{validate_server_credentials, RoomInvite, ServerCredentials};
use crate::share::remote_pipeline::{RemoteRuntimeControls, RemoteTranslationPipeline};
use crate::soniox::pipeline::SonioxTranslationPipeline;
use crate::soniox::types::{HandshakeTelemetry, PipelineEvent, SonioxEndpointConfig};
use crate::usage::UsageTracker;
use crate::video::sticky_math::{
    compute_floating_bar_bounds, compute_native_bottom_peek_px, compute_native_window_sticky_layout,
    compute_sticky_overlay_layout, detect_native_window_fullscreen, is_cursor_in_bottom_peek_zone,
    is_cursor_in_top_bar_zone, NormalizedCrop, FULL_CROP, HOVER_PEEK_BOTTOM_PX,
    ZOOM_HOVER_PEEK_BOTTOM_PX,
};
use crate::video::window_capture::{
    list_app_windows, AppWindowInfo, NativeContentRect, NativeVideoEvent, NativeVideoMeta,
    NativeWindowCapture, NativeWindowTracker, ScreenBox, StartNativeVideoOptions,
    TrackedWindowInfo,
};
use crate::video::youtube_capture::{
    read_browser_bridge_key, BrowserVideoGeometry, VideoLimits, YoutubeBridgeEvent, YoutubeCapture,
    YoutubeTabState, YOUTUBE_BRIDGE_PORT,
};
use crate::video::zoom_windows::{pick_zoom_shared_screen_window, sort_zoom_windows_for_menu};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, LogicalSize, Manager};
use tokio::sync::mpsc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomInviteSummary {
    pub origin: String,
    pub language: SupportedLanguage,
    pub languages: Vec<SupportedLanguage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayLayoutPayload {
    pub visible: bool,
    pub occluded: bool,
    pub crop: NormalizedCrop,
    pub hover_peeking: bool,
    pub top_bar_visible: bool,
    pub floating_bar_only: bool,
    pub is_fullscreen: bool,
    pub window_attached: bool,
    pub content_cropped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatorStateSnapshot {
    pub running: bool,
    pub paused: bool,
    pub prewarmed: bool,
    pub selected_pid: Option<u32>,
    pub selected_app_name: Option<String>,
    pub target_language: SupportedLanguage,
    pub has_credentials: bool,
    pub provider_label: String,
    pub tts_speed: f64,
    pub multi_speaker_voices: bool,
    pub translation_terms: Vec<TranslationTerm>,
    pub has_api_key: bool,
    pub tts_provider: TtsProvider,
    pub has_inworld_api_key: bool,
    pub inworld_model: String,
    pub server_origin: String,
    pub use_server: bool,
    pub engine_mode: String, // "local" | "server" | "room"
    pub room_invite_configured: bool,
    pub room_invite_summary: Option<RoomInviteSummary>,
    pub capture_preferences: CapturePreferences,
    pub playback: PlaybackSettings,
    pub connection_state: String,
    pub tapped_pids: Vec<u32>,
    pub platform: String,
    pub hardware_tier: String,
    pub native_ready: bool,
    pub pinned: bool,
    pub view_mode: String, // "cinema" | "sticky" | "audio"
    pub telemetry: Option<HandshakeTelemetry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomWindowsSnapshot {
    pub windows: Vec<AppWindowInfo>,
    pub shared_screen_window_id: Option<u32>,
}

#[derive(Clone)]
pub enum ActivePipeline {
    Local(SonioxTranslationPipeline),
    Remote(RemoteTranslationPipeline),
}

impl ActivePipeline {
    pub fn is_warmed(&self) -> bool {
        match self {
            Self::Local(p) => p.is_warmed(),
            Self::Remote(p) => p.is_warmed(),
        }
    }
    pub fn target_language(&self) -> SupportedLanguage {
        match self {
            Self::Local(p) => p.target_language(),
            Self::Remote(p) => p.target_language(),
        }
    }
    pub fn is_remote(&self) -> bool {
        matches!(self, Self::Remote(_))
    }
    pub fn reset_speaker_voices(&self) {
        match self {
            Self::Local(p) => p.reset_speaker_voices(),
            Self::Remote(p) => p.reset_speaker_voices(),
        }
    }
    pub fn set_tts_enabled(&self, enabled: bool) {
        match self {
            Self::Local(p) => p.set_tts_enabled(enabled),
            Self::Remote(p) => p.set_tts_enabled(enabled),
        }
    }
    pub fn set_cinema_raw_passthrough(&self, enabled: bool) {
        match self {
            Self::Local(p) => p.set_cinema_raw_passthrough(enabled),
            Self::Remote(p) => p.set_cinema_raw_passthrough(enabled),
        }
    }
    pub fn set_runtime_speed_override(&self, speed: Option<f64>) {
        match self {
            Self::Local(p) => p.set_runtime_speed_override(speed),
            Self::Remote(p) => p.set_runtime_speed_override(speed),
        }
    }
    pub fn mark_speech_onset(&self) {
        match self {
            Self::Local(p) => p.mark_speech_onset(),
            Self::Remote(p) => p.mark_speech_onset(),
        }
    }
    pub fn send_audio_frame(&self, frame: Vec<u8>) {
        match self {
            Self::Local(p) => p.send_audio_frame(frame),
            Self::Remote(p) => p.send_audio_frame(frame),
        }
    }
    pub async fn start(&self) -> Result<(), String> {
        match self {
            Self::Local(p) => p.start().await.map(|_| ()),
            Self::Remote(p) => p.start().await,
        }
    }
    pub async fn set_target_language(&self, lang: SupportedLanguage) -> Result<(), String> {
        match self {
            Self::Local(p) => p.set_target_language(lang).await,
            Self::Remote(p) => p.set_target_language(lang).await,
        }
    }
    pub fn stop(&self) {
        match self {
            Self::Local(p) => p.stop(),
            Self::Remote(p) => p.stop(),
        }
    }
}

pub struct RawPassBatch {
    chunks: Vec<u8>,
    last_flush_ms: i64,
}

pub struct CoreState {
    pub settings: PersistedSettings,
    pub target_language: SupportedLanguage,
    pub server_credentials: Option<ServerCredentials>,
    pub use_server: bool,
    pub engine_mode: String,
    pub configured_room_invite: Option<RoomInvite>,
    pub configured_room_languages: Vec<SupportedLanguage>,
    pub active_run_mode: Option<String>, // "local" | "server" | "room" | "room-host"
    pub starting_personal: bool,
    pub running: bool,
    pub paused: bool,
    pub pause_transitioning: bool,
    pub switching_app: bool,
    pub session_seq: u64,
    pub pause_seq: u64,
    pub switch_app_seq: u64,
    pub lang_switch_seq: u64,
    pub selected_pid: Option<u32>,
    pub selected_app_name: Option<String>,
    pub connection_state: String,
    pub current_tap_format: Option<TapFormat>,
    pub latest_telemetry: Option<HandshakeTelemetry>,
    pub playback: PlaybackController,
    pub cinema_original_voice: bool,
    pub pinned: bool,
    pub view_mode: String,
    pub sync_mode_enabled: bool,
    pub compact_bounds: (f64, f64),
    pub cinema_bounds: Option<(f64, f64, f64, f64)>,
    pub hardware_tier: String,
    pub resource_dir: Option<PathBuf>,
    pub app_icon_cache: HashMap<String, Option<String>>,
    pub youtube_run_id: Option<i64>,
    pub youtube_pid: Option<u32>,
    pub active_native_capture_pid: Option<u32>,
    pub active_native_capture_window_id: Option<u32>,
    pub latest_native_content_rect: Option<NativeContentRect>,
    pub latest_browser_geometry: Option<BrowserVideoGeometry>,
    pub latest_tracked_windows: Option<Vec<TrackedWindowInfo>>,
    pub last_tracked_target_key: String,
    pub last_overlay_bounds: Option<ScreenBox>,
    pub last_full_visible_bounds: Option<ScreenBox>,
    pub last_overlay_visible: bool,
    pub last_overlay_interactive: bool,
    pub last_overlay_fullscreen: bool,
    pub last_overlay_layout_json: String,
    pub desired_overlay_visible: bool,
    pub desired_overlay_bounds: Option<ScreenBox>,
    pub desired_overlay_interactive: bool,
    pub desired_overlay_fullscreen: bool,
    pub desired_overlay_layout: Option<OverlayLayoutPayload>,
    pub last_emitted_overlay_layout_json: String,
    pub pending_hide_main_for_sticky: bool,
    pub main_window_focused: bool,
    pub sticky_hover_peeking: bool,
    pub sticky_peek_outside_since_ms: i64,
    pub sticky_top_bar_hovered: bool,
    pub sticky_top_bar_outside_since_ms: i64,
    pub sticky_intro_until_ms: i64,
    pub has_shown_overlay_this_run: bool,
    pub last_video_visible_at_ms: i64,
    pub last_auto_follow_tab_at_ms: i64,
    pub pipeline: Option<ActivePipeline>,
    pipeline_generation: u64,
    pub raw_pass_batch: RawPassBatch,
}

#[derive(Debug, Clone)]
struct StickyOverlayReconcileDiff {
    want_visible: bool,
    bounds_to_apply: Option<ScreenBox>,
    level_to_apply: Option<bool>,
    interactive_to_apply: Option<bool>,
    need_show: bool,
    need_hide: bool,
    hide_main: bool,
    layout_to_emit: Option<OverlayLayoutPayload>,
}

impl CoreState {
    fn take_sticky_reconcile_diff(&mut self, force_hide: bool) -> StickyOverlayReconcileDiff {
        let want_vis = self.desired_overlay_visible && self.desired_overlay_bounds.is_some();
        let mut bounds_to_apply = None;
        let mut level_to_apply = None;
        let mut interactive_to_apply = None;
        let mut need_show = false;
        let mut need_hide = false;
        let mut hide_main = false;

        if want_vis {
            let b = self.desired_overlay_bounds.unwrap();
            if self.last_overlay_interactive != self.desired_overlay_interactive {
                self.last_overlay_interactive = self.desired_overlay_interactive;
                interactive_to_apply = Some(self.desired_overlay_interactive);
            }
            if self.last_overlay_fullscreen != self.desired_overlay_fullscreen {
                self.last_overlay_fullscreen = self.desired_overlay_fullscreen;
                level_to_apply = Some(self.desired_overlay_fullscreen);
            }
            if self.last_overlay_bounds != Some(b) {
                self.last_overlay_bounds = Some(b);
                bounds_to_apply = Some(b);
            }
            if !self.last_overlay_visible {
                self.last_overlay_visible = true;
                need_show = true;
            }
            if self.pending_hide_main_for_sticky {
                self.pending_hide_main_for_sticky = false;
                self.main_window_focused = false;
                hide_main = true;
            }
        } else {
            let was_vis = self.last_overlay_visible;
            self.last_overlay_visible = false;
            self.last_overlay_interactive = false;
            self.pending_hide_main_for_sticky = false;
            if was_vis || force_hide {
                need_hide = true;
            }
        }

        let layout_to_emit = if !self.last_overlay_layout_json.is_empty()
            && self.last_emitted_overlay_layout_json != self.last_overlay_layout_json
        {
            self.last_emitted_overlay_layout_json = self.last_overlay_layout_json.clone();
            self.desired_overlay_layout.clone()
        } else {
            None
        };

        StickyOverlayReconcileDiff {
            want_visible: want_vis,
            bounds_to_apply,
            level_to_apply,
            interactive_to_apply,
            need_show,
            need_hide,
            hide_main,
            layout_to_emit,
        }
    }

    pub fn soniox_endpoint_config(&self) -> SonioxEndpointConfig {
        SonioxEndpointConfig {
            api_key: self.settings.api_key.clone(),
            tts_provider: self.settings.tts_provider,
            inworld_api_key: self.settings.inworld_api_key.clone(),
            inworld_model: normalize_inworld_model(&self.settings.inworld_model),
            inworld_ws_url: INWORLD_TTS_WS_URL.to_string(),
            inworld_voice_id: None,
            tts_speed: clamp_tts_speed(self.settings.tts_speed),
            multi_speaker_voices: self.settings.multi_speaker_voices,
            translation_terms: normalize_translation_terms(
                &self.settings.translation_terms,
                MAX_TRANSLATION_TERMS,
            ),
            stt_model: STT_MODEL.to_string(),
            tts_model: TTS_MODEL.to_string(),
            stt_ws_url: STT_WS_URL.to_string(),
            tts_ws_url: TTS_WS_URL.to_string(),
        }
    }

    pub fn has_valid_soniox_key(&self) -> bool {
        is_valid_soniox_api_key(&self.settings.api_key)
    }

    pub fn has_valid_inworld_key(&self) -> bool {
        is_valid_inworld_api_key(&self.settings.inworld_api_key)
    }

    pub fn has_personal_credentials(&self) -> bool {
        match self.engine_mode.as_str() {
            "room" => self.configured_room_invite.is_some(),
            "server" => self.server_credentials.is_some(),
            _ => {
                if !self.has_valid_soniox_key() {
                    return false;
                }
                match self.settings.tts_provider {
                    TtsProvider::Soniox => true,
                    TtsProvider::Inworld => self.has_valid_inworld_key(),
                }
            }
        }
    }

    pub fn provider_label(&self) -> String {
        match self.engine_mode.as_str() {
            "room" => "Shared audio".to_string(),
            "server" => "Translation server".to_string(),
            _ => match self.settings.tts_provider {
                TtsProvider::Soniox => "Soniox".to_string(),
                TtsProvider::Inworld => "Soniox + Inworld".to_string(),
            },
        }
    }

    pub fn room_invite_summary(&self) -> Option<RoomInviteSummary> {
        let inv = self.configured_room_invite.as_ref()?;
        let langs = if !self.configured_room_languages.is_empty()
            && self.configured_room_languages.contains(&inv.language)
        {
            self.configured_room_languages.clone()
        } else {
            vec![inv.language]
        };
        Some(RoomInviteSummary {
            origin: inv.origin.clone(),
            language: inv.language,
            languages: langs,
        })
    }

    pub fn is_room_run(&self) -> bool {
        matches!(
            self.active_run_mode.as_deref(),
            Some("room") | Some("room-host")
        )
    }

    pub fn is_native_window_sticky_active(&self) -> bool {
        self.active_native_capture_pid.is_some()
            && self.active_native_capture_pid == self.selected_pid
            && self.active_native_capture_window_id.is_some()
    }

    pub fn save_settings_now(&mut self) {
        self.settings.target_language = Some(self.target_language);
        self.settings.use_server = self.use_server;
        self.settings.engine_mode = Some(self.engine_mode.clone());
        self.settings.sound_mode = self.playback.get_sound_mode().as_str().to_string();
        self.settings.bgm_volume = self.playback.get_preferred_bgm_volume();
        self.settings.mix_volume = self.playback.get_preferred_mix_volume();
        if let Some(ref creds) = self.server_credentials {
            self.settings.server_origin = creds.origin.clone();
            self.settings.server_token = creds.token.clone();
        } else {
            self.settings.server_origin.clear();
            self.settings.server_token.clear();
        }
        let _ = save_persisted_settings(&self.settings);
    }

    pub fn snapshot(&self) -> TranslatorStateSnapshot {
        TranslatorStateSnapshot {
            running: self.running,
            paused: self.paused,
            prewarmed: self.pipeline.as_ref().is_some_and(|p| p.is_warmed()),
            selected_pid: self.selected_pid,
            selected_app_name: self.selected_app_name.clone(),
            target_language: self.target_language,
            has_credentials: self.has_personal_credentials(),
            provider_label: self.provider_label(),
            tts_speed: clamp_tts_speed(self.settings.tts_speed),
            multi_speaker_voices: self.settings.multi_speaker_voices,
            translation_terms: sanitize_persisted_translation_terms(&self.settings.translation_terms),
            has_api_key: self.has_valid_soniox_key(),
            tts_provider: self.settings.tts_provider,
            has_inworld_api_key: self.has_valid_inworld_key(),
            inworld_model: normalize_inworld_model(&self.settings.inworld_model),
            server_origin: self
                .server_credentials
                .as_ref()
                .map(|c| c.origin.clone())
                .unwrap_or_default(),
            use_server: self.use_server,
            engine_mode: self.engine_mode.clone(),
            room_invite_configured: self.configured_room_invite.is_some(),
            room_invite_summary: self.room_invite_summary(),
            capture_preferences: self.settings.capture_preferences.clone(),
            playback: self.playback.get_settings(),
            connection_state: self.connection_state.clone(),
            tapped_pids: self
                .current_tap_format
                .as_ref()
                .map(|f| f.tapped_pids.clone())
                .unwrap_or_default(),
            platform: platform_js_name().to_string(),
            hardware_tier: self.hardware_tier.clone(),
            native_ready: resolve_audio_tap_binary(self.resource_dir.as_deref()).is_some(),
            pinned: self.pinned,
            view_mode: self.view_mode.clone(),
            telemetry: self.latest_telemetry.clone(),
        }
    }
}

pub fn platform_js_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

#[derive(Clone)]
pub struct AppState {
    pub app: AppHandle,
    pub core: Arc<Mutex<CoreState>>,
    pub media: MediaBroadcaster,
    pub usage: Arc<Mutex<UsageTracker>>,
    pub process_tap: Arc<tokio::sync::Mutex<ProcessTap>>,
    pub tap_emergency: Arc<ProcessTapEmergencyHandle>,
    pub vocal_separator: Arc<Mutex<AiVocalSeparator>>,
    pub native_video: Arc<NativeWindowCapture>,
    pub window_tracker: Arc<NativeWindowTracker>,
    pub youtube: YoutubeCapture,
    pub rooms: DesktopRooms,
    pub sticky_apply_seq: Arc<AtomicU64>,
    pub is_dev: bool,
}

impl AppState {
    pub fn new(app: AppHandle) -> Self {
        let settings = load_persisted_settings();
        let target_language = settings.target_language.unwrap_or(SupportedLanguage::En);
        let mut playback = PlaybackController::default();
        playback.restore_sound_preference(
            SoundMode::parse(&settings.sound_mode),
            Some(settings.bgm_volume),
            Some(settings.mix_volume),
        );

        let server_credentials = if !settings.server_origin.is_empty() && !settings.server_token.is_empty() {
            validate_server_credentials(&settings.server_origin, &settings.server_token).ok()
        } else {
            None
        };
        let use_server = settings.use_server && server_credentials.is_some();
        let engine_mode = if use_server {
            "server".to_string()
        } else {
            "local".to_string()
        };
        let resource_dir = app.path().resource_dir().ok();

        let core = Arc::new(Mutex::new(CoreState {
            settings,
            target_language,
            server_credentials,
            use_server,
            engine_mode,
            configured_room_invite: None,
            configured_room_languages: Vec::new(),
            active_run_mode: None,
            starting_personal: false,
            running: false,
            paused: false,
            pause_transitioning: false,
            switching_app: false,
            session_seq: 0,
            pause_seq: 0,
            switch_app_seq: 0,
            lang_switch_seq: 0,
            selected_pid: None,
            selected_app_name: None,
            connection_state: "disconnected".to_string(),
            current_tap_format: None,
            latest_telemetry: None,
            playback,
            cinema_original_voice: false,
            pinned: false,
            view_mode: "cinema".to_string(),
            sync_mode_enabled: true,
            compact_bounds: (720.0, 300.0),
            cinema_bounds: None,
            hardware_tier: detect_hardware_tier().to_string(),
            resource_dir,
            app_icon_cache: HashMap::new(),
            youtube_run_id: None,
            youtube_pid: None,
            active_native_capture_pid: None,
            active_native_capture_window_id: None,
            latest_native_content_rect: None,
            latest_browser_geometry: None,
            latest_tracked_windows: None,
            last_tracked_target_key: String::new(),
            last_overlay_bounds: None,
            last_full_visible_bounds: None,
            last_overlay_visible: false,
            last_overlay_interactive: false,
            last_overlay_fullscreen: false,
            last_overlay_layout_json: String::new(),
            desired_overlay_visible: false,
            desired_overlay_bounds: None,
            desired_overlay_interactive: false,
            desired_overlay_fullscreen: false,
            desired_overlay_layout: None,
            last_emitted_overlay_layout_json: String::new(),
            pending_hide_main_for_sticky: false,
            main_window_focused: false,
            sticky_hover_peeking: false,
            sticky_peek_outside_since_ms: 0,
            sticky_top_bar_hovered: false,
            sticky_top_bar_outside_since_ms: 0,
            sticky_intro_until_ms: 0,
            has_shown_overlay_this_run: false,
            last_video_visible_at_ms: 0,
            last_auto_follow_tab_at_ms: 0,
            pipeline: None,
            pipeline_generation: 0,
            raw_pass_batch: RawPassBatch {
                chunks: Vec::new(),
                last_flush_ms: 0,
            },
        }));

        let (vocal_tx, mut vocal_rx) = mpsc::unbounded_channel::<VocalSeparatorEvent>();
        let vocal_separator = Arc::new(Mutex::new(AiVocalSeparator::new(vocal_tx)));

        let (room_tx, mut room_rx) = mpsc::unbounded_channel::<RoomEvent>();
        let core_for_mute = core.clone();
        let rooms = DesktopRooms::new(
            room_tx,
            Arc::new(move || {
                let g = core_for_mute.lock();
                g.active_run_mode.as_deref() == Some("room-host")
                    && g.running
                    && !g.paused
                    && g.sync_mode_enabled
                    && g.playback.should_native_tap_mute()
            }),
        );

        let mut usage_tracker = UsageTracker::new(Some(usage_stats_path()));
        {
            let g = core.lock();
            usage_tracker.set_tts_engine(g.settings.tts_provider, &g.settings.inworld_model);
        }

        let tap_emergency = Arc::new(ProcessTapEmergencyHandle::new());
        let state = Self {
            app: app.clone(),
            core,
            media: MediaBroadcaster::new(),
            usage: Arc::new(Mutex::new(usage_tracker)),
            process_tap: Arc::new(tokio::sync::Mutex::new(ProcessTap::new_with_emergency(
                tap_emergency.clone(),
            ))),
            tap_emergency,
            vocal_separator,
            native_video: Arc::new(NativeWindowCapture::new()),
            window_tracker: Arc::new(NativeWindowTracker::new()),
            youtube: YoutubeCapture::new(YOUTUBE_BRIDGE_PORT),
            rooms,
            sticky_apply_seq: Arc::new(AtomicU64::new(0)),
            is_dev: cfg!(debug_assertions),
        };

        // Background task: Vocal Separator events
        {
            let st = state.clone();
            tauri::async_runtime::spawn(async move {
                let mut last_pct: i32 = -10;
                while let Some(ev) = vocal_rx.recv().await {
                    match ev {
                        VocalSeparatorEvent::DownloadProgress(pct) => {
                            let p = pct as i32;
                            if p < 100 && p - last_pct >= 15 {
                                last_pct = p;
                                st.emit_toast(
                                    "info",
                                    &format!("Downloading AI vocal model (UVR-MDX-NET)… {pct}%"),
                                );
                            }
                        }
                        VocalSeparatorEvent::Ready { provider, load_ms } => {
                            if load_ms > 0 {
                                st.emit_toast(
                                    "info",
                                    &format!(
                                        "AI Vocal Separator ready ({}).",
                                        provider.to_uppercase()
                                    ),
                                );
                            }
                        }
                        VocalSeparatorEvent::Instrumental {
                            pcm_float32,
                            sample_rate,
                            channels,
                            captured_at_ms,
                            ..
                        } => {
                            let gain = {
                                let g = st.core.lock();
                                if !g.running || g.paused || g.switching_app || !g.playback.get_settings().remove_voice_only {
                                    0.0
                                } else {
                                    g.playback.get_bgm_gain()
                                }
                            };
                            if gain > 0.01 {
                                st.media.send_bgm_audio(
                                    sample_rate,
                                    channels as u32,
                                    gain,
                                    captured_at_ms,
                                    &pcm_float32,
                                );
                            }
                        }
                        VocalSeparatorEvent::Overloaded { .. } => {
                            let should_fallback = {
                                let mut g = st.core.lock();
                                if g.running && g.playback.get_settings().remove_voice_only {
                                    g.playback.set_sound_mode(SoundMode::Mute, None);
                                    g.save_settings_now();
                                    true
                                } else {
                                    false
                                }
                            };
                            if should_fallback {
                                st.sync_native_mute_from_playback().await;
                                st.vocal_separator.lock().stop();
                                st.emit_toast(
                                    "warn",
                                    "Switched to Mute mode to keep video smooth (AI BGM exceeded device capacity).",
                                );
                                st.broadcast_state();
                            }
                        }
                        VocalSeparatorEvent::Error(msg) => {
                            let should_fallback = {
                                let mut g = st.core.lock();
                                if g.running && g.playback.get_settings().remove_voice_only {
                                    g.playback.set_sound_mode(SoundMode::Mute, None);
                                    g.save_settings_now();
                                    true
                                } else {
                                    false
                                }
                            };
                            if should_fallback {
                                st.emit_toast("error", &format!("AI Vocal Separator failed: {msg}"));
                                st.sync_native_mute_from_playback().await;
                                st.broadcast_state();
                            }
                        }
                    }
                }
            });
        }

        // Background task: Shared Room events
        {
            let st = state.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(ev) = room_rx.recv().await {
                    match ev {
                        RoomEvent::State(snap) => {
                            let mut stop_needed = false;
                            let mut end_notice = None;
                            {
                                let mut g = st.core.lock();
                                if !snap.languages.is_empty() && g.active_run_mode.as_deref() == Some("room") {
                                    g.configured_room_languages = snap.languages.clone();
                                }
                                if g.is_room_run() && g.running {
                                    let next_conn = if snap.state == "live" && snap.provider == "ready" {
                                        "connected"
                                    } else if snap.state == "ended" {
                                        "disconnected"
                                    } else {
                                        "reconnecting"
                                    };
                                    if g.connection_state != next_conn {
                                        g.connection_state = next_conn.to_string();
                                    }
                                    if snap.state == "ended" {
                                        stop_needed = true;
                                        end_notice = snap.notice.clone();
                                    }
                                }
                            }
                            let _ = st.app.emit("rooms:state", &snap);
                            st.broadcast_state();
                            if stop_needed {
                                st.emit_toast(
                                    "warn",
                                    end_notice.as_deref().unwrap_or("Shared audio room ended."),
                                );
                                st.stop_pipeline(true).await;
                            }
                        }
                        RoomEvent::ResetPlayback => {
                            let active = {
                                let g = st.core.lock();
                                g.is_room_run() && g.running
                            };
                            if active {
                                let _ = st.app.emit("audio:interrupted", ());
                            }
                        }
                        RoomEvent::Audio(audio) => {
                            let (ok, play_voice, lang) = {
                                let g = st.core.lock();
                                (
                                    g.is_room_run() && g.running && !g.paused,
                                    g.playback.get_settings().play_translated_voice,
                                    g.target_language,
                                )
                            };
                            if !ok {
                                continue;
                            }
                            let dir = format!("auto→{}", lang.as_str());
                            if play_voice {
                                st.media.send_translated_audio(
                                    &dir,
                                    None,
                                    audio.phrase_start,
                                    audio.text.as_deref(),
                                    audio.latency_ms,
                                    &audio.pcm24k,
                                );
                            }
                            if audio.phrase_start {
                                if let Some(ref txt) = audio.text {
                                    let _ = st.app.emit_to(
                                        "main",
                                        "translator:subtitle",
                                        serde_json::json!({
                                            "kind": "translated",
                                            "finalText": txt,
                                            "interimText": "",
                                            "text": txt,
                                            "direction": dir,
                                            "isFinal": true,
                                            "latencyMs": audio.latency_ms,
                                        }),
                                    );
                                }
                            }
                        }
                        RoomEvent::SameLangWindow {
                            start_wall_ms,
                            end_wall_ms,
                        } => {
                            let ok = {
                                let g = st.core.lock();
                                g.is_room_run() && g.running && !g.paused
                            };
                            if ok {
                                let _ = st.app.emit_to(
                                    "main",
                                    "audio:rawPassWindow",
                                    serde_json::json!({
                                        "startWallMs": start_wall_ms,
                                        "endWallMs": end_wall_ms,
                                    }),
                                );
                            }
                        }
                        RoomEvent::PublisherPcm { pcm, format } => {
                            let ok = {
                                let g = st.core.lock();
                                g.active_run_mode.as_deref() == Some("room-host")
                                    && g.running
                                    && !g.paused
                                    && g.sync_mode_enabled
                            };
                            if ok {
                                st.push_local_raw_pcm_chunk(&pcm, &format, chrono::Utc::now().timestamp_millis());
                            }
                        }
                    }
                }
            });
        }

        // Background task: Usage broadcast loop (1s while running) + Sticky cursor poll (80ms when sticky)
        {
            let st = state.clone();
            tauri::async_runtime::spawn(async move {
                let mut iv = tokio::time::interval(Duration::from_secs(1));
                loop {
                    iv.tick().await;
                    let running = st.core.lock().running;
                    if running {
                        let snap = st.usage.lock().snapshot();
                        let _ = st.app.emit_to("main", "translator:usage", &snap);
                    }
                }
            });
        }

        // Background task: Sticky overlay cursor polling (80ms when active)
        {
            let st = state.clone();
            tauri::async_runtime::spawn(async move {
                let mut iv = tokio::time::interval(Duration::from_millis(80));
                loop {
                    iv.tick().await;
                    st.poll_sticky_cursor();
                }
            });
        }

        state
    }

    pub fn broadcast_state(&self) {
        let snap = self.core.lock().snapshot();
        set_latency_critical_activity(snap.running && !snap.paused);
        let _ = self.app.emit_to("main", "translator:state", &snap);
    }

    pub fn emit_toast(&self, level: &str, text: &str) {
        let _ = self
            .app
            .emit_to("main", "translator:toast", serde_json::json!({ "level": level, "text": text }));
    }

    pub fn video_limits(&self) -> VideoLimits {
        if self.core.lock().hardware_tier == "light" {
            return VideoLimits {
                fps: 30,
                max_width: 1280,
                max_height: 720,
            };
        }
        VideoLimits {
            fps: 60,
            max_width: 3840,
            max_height: 2160,
        }
    }

    pub fn push_local_raw_pcm_chunk(&self, raw_chunk: &[u8], fmt: &TapFormat, chunk_now_ms: i64) {
        let (bgm_gain, raw_mix_gain, cinema_orig) = {
            let g = self.core.lock();
            (
                g.playback.get_bgm_gain(),
                g.playback.get_raw_mix_gain(),
                g.cinema_original_voice,
            )
        };

        {
            let mut vs = self.vocal_separator.lock();
            let ready = vs.is_ready();
            if fmt.format == "f32le" && !(bgm_gain > 0.0 && ready) {
                vs.record_history(raw_chunk, fmt.sample_rate, fmt.channels, chunk_now_ms as f64);
            }
            if bgm_gain > 0.0 && fmt.format == "f32le" && ready {
                vs.push_pcm(raw_chunk.to_vec(), fmt.sample_rate, fmt.channels, chunk_now_ms as f64);
            }
        }

        let stream_raw = cinema_orig || raw_mix_gain > 0.0;
        if stream_raw {
            let flush_interval_ms = if !cinema_orig && raw_mix_gain > 0.0 {
                20
            } else {
                55
            };
            let flush_buf: Option<Vec<u8>> = {
                let mut g = self.core.lock();
                g.raw_pass_batch.chunks.extend_from_slice(raw_chunk);
                if g.raw_pass_batch.last_flush_ms == 0 {
                    g.raw_pass_batch.last_flush_ms = chunk_now_ms;
                }
                if chunk_now_ms - g.raw_pass_batch.last_flush_ms >= flush_interval_ms
                    || g.raw_pass_batch.chunks.len() >= 32768
                {
                    g.raw_pass_batch.last_flush_ms = chunk_now_ms;
                    Some(std::mem::take(&mut g.raw_pass_batch.chunks))
                } else {
                    None
                }
            };
            if let Some(merged) = flush_buf {
                self.media.send_raw_audio(
                    fmt.sample_rate,
                    fmt.channels as u32,
                    &fmt.format,
                    chunk_now_ms as f64,
                    &merged,
                );
            }
        }
    }

    pub async fn ensure_pipeline(&self) -> ActivePipeline {
        let existing = self.core.lock().pipeline.clone();
        if let Some(p) = existing {
            let (cfg, is_remote) = {
                let g = self.core.lock();
                (g.soniox_endpoint_config(), p.is_remote())
            };
            if is_remote {
                if let ActivePipeline::Remote(ref rp) = p {
                    rp.update_config(
                        Some(cfg.tts_speed),
                        Some(cfg.multi_speaker_voices),
                        Some(cfg.translation_terms),
                    );
                }
            } else if let ActivePipeline::Local(ref lp) = p {
                let _ = lp.update_config(cfg, false).await;
            }
            return p;
        }

        let (event_tx, mut event_rx) = mpsc::unbounded_channel::<PipelineEvent>();
        let (next, is_remote, generation) = {
            let mut g = self.core.lock();
            g.cinema_original_voice = g.playback.should_play_cinema_original_voice(g.sync_mode_enabled);
            let suppress_same_lang = g.playback.should_suppress_same_lang_tts(g.sync_mode_enabled);
            let is_remote = g.use_server && g.server_credentials.is_some();
            let p = if is_remote {
                let creds = g.server_credentials.clone().unwrap();
                ActivePipeline::Remote(RemoteTranslationPipeline::new(
                    creds,
                    g.target_language,
                    RemoteRuntimeControls {
                        tts_enabled: g.playback.get_settings().play_translated_voice,
                        raw_passthrough: suppress_same_lang,
                        tts_speed: g.settings.tts_speed,
                        multi_speaker_voices: g.settings.multi_speaker_voices,
                        speed_override: None,
                        translation_terms: normalize_translation_terms(
                            &g.settings.translation_terms,
                            MAX_TRANSLATION_TERMS,
                        ),
                    },
                    event_tx,
                ))
            } else {
                let lp = SonioxTranslationPipeline::new(
                    g.soniox_endpoint_config(),
                    g.target_language,
                    g.playback.get_settings().play_translated_voice,
                    event_tx,
                );
                lp.set_cinema_raw_passthrough(suppress_same_lang);
                ActivePipeline::Local(lp)
            };
            g.pipeline = Some(p.clone());
            g.pipeline_generation += 1;
            (p, is_remote, g.pipeline_generation)
        };

        let st = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut last_status_notice = None;
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    PipelineEvent::Status(status) => {
                        let notice = if is_remote && status.state != "disconnected" {
                            status.message.filter(|msg| !msg.trim().is_empty())
                        } else {
                            None
                        };
                        {
                            let mut g = st.core.lock();
                            if g.pipeline_generation != generation {
                                continue;
                            }
                            g.connection_state = status.state;
                        }
                        if notice != last_status_notice {
                            if let Some(msg) = &notice {
                                st.emit_toast("warn", msg);
                            }
                            last_status_notice = notice;
                        }
                        st.broadcast_state();
                    }
                    PipelineEvent::Telemetry(telem) => {
                        {
                            let mut g = st.core.lock();
                            if g.pipeline_generation != generation
                                || g.is_room_run()
                                || g.use_server != is_remote
                            {
                                continue;
                            }
                            g.latest_telemetry = Some(telem.clone());
                        }
                        let _ = st.app.emit_to("main", "translator:telemetry", &telem);
                        st.broadcast_state();
                    }
                    PipelineEvent::InputAudio { bytes } => {
                        if !is_remote {
                            st.usage.lock().record_input_audio_bytes(bytes);
                        }
                    }
                    PipelineEvent::Audio(evt) => {
                        if !is_remote {
                            st.usage.lock().record_output_audio_bytes(evt.pcm24k.len());
                        }
                        let play = st.core.lock().playback.get_settings().play_translated_voice;
                        if play {
                            st.media.send_translated_audio(
                                &evt.direction,
                                evt.stream_id.as_deref(),
                                evt.is_first_chunk,
                                evt.text.as_deref(),
                                evt.latency_ms,
                                &evt.pcm24k,
                            );
                        }
                    }
                    PipelineEvent::TtsUsage(usage_evt) => {
                        if !is_remote && usage_evt.provider == TtsProvider::Inworld {
                            st.usage
                                .lock()
                                .record_inworld_chars(usage_evt.chars, &usage_evt.model);
                        }
                    }
                    PipelineEvent::InputTranscript(evt) => {
                        let _ = st.app.emit_to(
                            "main",
                            "translator:subtitle",
                            serde_json::json!({
                                "kind": "source",
                                "finalText": evt.final_text,
                                "interimText": evt.interim_text,
                                "text": evt.text,
                                "direction": evt.direction,
                                "isFinal": evt.is_final,
                                "sourceCapturedAtMs": evt.source_captured_at_ms,
                            }),
                        );
                    }
                    PipelineEvent::OutputTranscript(evt) => {
                        let _ = st.app.emit_to(
                            "main",
                            "translator:subtitle",
                            serde_json::json!({
                                "kind": "translated",
                                "finalText": evt.final_text,
                                "interimText": evt.interim_text,
                                "text": evt.text,
                                "direction": evt.direction,
                                "isFinal": evt.is_final,
                                "sourceCapturedAtMs": evt.source_captured_at_ms,
                                "isSameTargetLang": evt.is_same_target_lang,
                                "latencyMs": evt.latency_ms,
                            }),
                        );
                    }
                    PipelineEvent::SameLangWindow {
                        start_wall_ms,
                        end_wall_ms,
                    } => {
                        let ok = {
                            let g = st.core.lock();
                            g.running && !g.switching_app && g.cinema_original_voice
                        };
                        if ok {
                            let _ = st.app.emit_to(
                                "main",
                                "audio:rawPassWindow",
                                serde_json::json!({
                                    "startWallMs": start_wall_ms,
                                    "endWallMs": end_wall_ms,
                                }),
                            );
                        }
                    }
                    PipelineEvent::Interrupted => {
                        {
                            let mut g = st.core.lock();
                            g.raw_pass_batch.chunks.clear();
                            g.raw_pass_batch.last_flush_ms = 0;
                        }
                        let _ = st.app.emit("audio:interrupted", ());
                    }
                    PipelineEvent::Error(msg) => {
                        if is_remote {
                            st.emit_toast("error", &msg);
                            st.stop_pipeline(true).await;
                        } else {
                            st.emit_toast("error", &format!("Translation error: {msg}"));
                        }
                    }
                }
            }
        });

        next
    }

    pub async fn ensure_ai_vocal_separator_ready(&self) {
        let (already_ready, prog_tx) = {
            let vs = self.vocal_separator.lock();
            (vs.is_ready(), vs.event_sender())
        };
        if already_ready {
            return;
        }
        // Download model WITHOUT holding vocal_separator lock so live audio capture never stalls!
        let model_res = crate::audio::vocal_model::ensure_vocal_model_downloaded(move |pct| {
            let _ = prog_tx.send(VocalSeparatorEvent::DownloadProgress(pct));
        })
        .await;
        let res = match model_res {
            Ok(model_path) => self.vocal_separator.lock().start_with_model_path(model_path),
            Err(e) => Err(e),
        };
        if let Err(msg) = res {
            let should_fallback = {
                let mut g = self.core.lock();
                if g.running && g.playback.get_settings().remove_voice_only {
                    g.playback.set_sound_mode(SoundMode::Mute, None);
                    g.save_settings_now();
                    true
                } else {
                    false
                }
            };
            if should_fallback {
                self.emit_toast("error", &format!("AI Vocal Separator failed: {msg}"));
                self.sync_native_mute_from_playback().await;
                self.broadcast_state();
            }
        }
    }

    pub async fn sync_native_mute_from_playback(&self) {
        let (should_mute, is_room_host, sync_on) = {
            let g = self.core.lock();
            (
                g.playback.should_native_tap_mute(),
                g.active_run_mode.as_deref() == Some("room-host"),
                g.sync_mode_enabled,
            )
        };
        {
            let mut tap = self.process_tap.lock().await;
            if tap.is_capturing() {
                tap.set_original_muted(should_mute);
            }
        }
        if is_room_host && self.rooms.is_hosting() {
            self.rooms.set_capture_muted(sync_on && should_mute);
        }
        self.sync_cinema_original_voice();
    }

    pub fn sync_cinema_original_voice(&self) {
        let mut g = self.core.lock();
        let enabled = g.playback.should_play_cinema_original_voice(g.sync_mode_enabled);
        let suppress_same_lang = g.playback.should_suppress_same_lang_tts(g.sync_mode_enabled);
        let raw_mix_active = g.playback.get_raw_mix_gain() > 0.0;
        let changed = g.cinema_original_voice != enabled;
        g.cinema_original_voice = enabled;
        if let Some(ref p) = g.pipeline {
            p.set_cinema_raw_passthrough(suppress_same_lang);
        }
        if changed || (!enabled && !raw_mix_active) {
            g.raw_pass_batch.chunks.clear();
            g.raw_pass_batch.last_flush_ms = 0;
        }
    }

    pub async fn attach_audio_tap_to_app(&self, pid: u32, _app_name: &str, send_to_stt: bool) -> Result<(), String> {
        let (res_dir, should_mute, continuous) = {
            let g = self.core.lock();
            (
                g.resource_dir.clone(),
                g.playback.should_native_tap_mute(),
                g.playback.get_settings().continuous_stream,
            )
        };

        let (tap_tx, mut tap_rx) = mpsc::unbounded_channel::<TapEvent>();
        let mut tap_format = {
            let mut tap = self.process_tap.lock().await;
            tap.start_capture(res_dir.as_deref(), pid, should_mute, tap_tx)
                .await?
        };

        {
            let mut g = self.core.lock();
            g.current_tap_format = Some(tap_format.clone());
        }

        if let Some(hw_ms) = tap_format.output_hw_latency_ms {
            let _ = self.app.emit(
                "audio:outputRoute",
                serde_json::json!({
                    "outputHwLatencyMs": hw_ms,
                    "outputTransport": tap_format.output_transport.clone().unwrap_or_else(|| "other".to_string()),
                    "outputDeviceName": tap_format.output_device_name.clone().unwrap_or_else(|| "Default Output".to_string()),
                }),
            );
        }

        // Sync mute in case user toggled while starting
        if tap_format.muted != self.core.lock().playback.should_native_tap_mute() {
            self.sync_native_mute_from_playback().await;
        }

        let st = self.clone();
        let my_session = self.core.lock().session_seq;
        let my_pause = self.core.lock().pause_seq;
        let my_switch = self.core.lock().switch_app_seq;

        tauri::async_runtime::spawn(async move {
            let mut resampler = if send_to_stt {
                Some(AudioResampler::new(
                    tap_format.sample_rate,
                    tap_format.channels,
                    tap_format.sample_format(),
                ))
            } else {
                None
            };
            let mut gate = if send_to_stt {
                Some(SilenceGate::new(continuous))
            } else {
                None
            };

            while let Some(ev) = tap_rx.recv().await {
                match ev {
                    TapEvent::Pcm {
                        data,
                        captured_at_ms,
                    } => {
                        let (ok, pipe_opt) = {
                            let g = st.core.lock();
                            (
                                g.running && !g.switching_app && g.session_seq == my_session && g.pause_seq == my_pause,
                                g.pipeline.clone(),
                            )
                        };
                        if !ok {
                            continue;
                        }
                        // Hot path: resample & send speech to Soniox STT FIRST (zero locks/stalls!)
                        if let (Some(ref mut r), Some(ref mut vad), Some(ref p)) =
                            (&mut resampler, &mut gate, &pipe_opt)
                        {
                            for frame640 in r.process(&data) {
                                let res = vad.process_frame(frame640);
                                if res.speech_started || res.utterance_started {
                                    p.mark_speech_onset();
                                }
                                for out_f in res.frames_to_send {
                                    p.send_audio_frame(out_f);
                                }
                            }
                        }
                        st.push_local_raw_pcm_chunk(&data, &tap_format, captured_at_ms);
                    }
                    TapEvent::FormatChanged {
                        sample_rate,
                        channels,
                        format,
                    } => {
                        tap_format.sample_rate = sample_rate;
                        tap_format.channels = channels;
                        tap_format.format = format.as_str().to_string();
                        if let Some(ref mut cur) = st.core.lock().current_tap_format {
                            cur.sample_rate = sample_rate;
                            cur.channels = channels;
                            cur.format = format.as_str().to_string();
                        }
                        if send_to_stt {
                            resampler = Some(AudioResampler::new(sample_rate, channels, format));
                        }
                        st.vocal_separator.lock().clear_history();
                    }
                    TapEvent::MuteChanged { note, .. } => {
                        if let Some(n) = note {
                            st.emit_toast("warn", &n);
                        }
                        st.broadcast_state();
                    }
                    TapEvent::ProcessesUpdated(pids) => {
                        if let Some(ref mut cur) = st.core.lock().current_tap_format {
                            cur.tapped_pids = pids;
                        }
                        st.broadcast_state();
                    }
                    TapEvent::OutputRouteChanged(info) => {
                        let _ = st.app.emit("audio:outputRoute", &info);
                    }
                    TapEvent::Error(msg) => {
                        st.emit_toast("error", &format!("Audio tap error: {msg}"));
                    }
                    TapEvent::Closed(_) => {
                        let unexpected = {
                            let g = st.core.lock();
                            g.running
                                && !g.paused
                                && !g.switching_app
                                && g.session_seq == my_session
                                && g.pause_seq == my_pause
                                && g.switch_app_seq == my_switch
                        };
                        if unexpected {
                            st.emit_toast("warn", "Target audio tap closed unexpectedly.");
                            st.stop_pipeline(true).await;
                        }
                        break;
                    }
                }
            }
        });

        Ok(())
    }

    pub async fn prewarm_for_app(&self, pid: u32, app_name: String) {
        let should_prewarm = {
            let mut g = self.core.lock();
            g.selected_pid = Some(pid);
            g.selected_app_name = Some(app_name);
            g.engine_mode == "local" && g.has_personal_credentials() && !g.running && !self.rooms.is_joined()
        };
        self.broadcast_state();
        if !should_prewarm {
            return;
        }
        let pipe = self.ensure_pipeline().await;
        if let ActivePipeline::Local(lp) = pipe {
            if lp.prewarm().await.is_ok() {
                if self.core.lock().playback.get_settings().remove_voice_only {
                    let st = self.clone();
                    tauri::async_runtime::spawn(async move {
                        st.ensure_ai_vocal_separator_ready().await;
                    });
                }
                self.broadcast_state();
            }
        }
    }

    pub async fn start_pipeline(
        &self,
        pid: u32,
        app_name: String,
        target_language: SupportedLanguage,
    ) -> Result<(), String> {
        {
            let mut g = self.core.lock();
            if g.starting_personal {
                return Ok(());
            }
            g.starting_personal = true;
        }
        let mode = self.core.lock().engine_mode.clone();
        let res = if mode == "room" {
            self.start_room_session(pid, app_name, target_language).await
        } else if mode == "server" && self.rooms.has_owned_room() {
            self.start_host_room_session(pid, app_name, target_language).await
        } else {
            self.start_personal_pipeline(pid, app_name, target_language).await
        };
        self.core.lock().starting_personal = false;
        res
    }

    async fn start_host_room_session(
        &self,
        pid: u32,
        app_name: String,
        lang: SupportedLanguage,
    ) -> Result<(), String> {
        let owned = self
            .rooms
            .get_owned_room()
            .ok_or("Create a room in Settings first.")?;
        if pid == 0 {
            return Err("Select the app you want to share first.".to_string());
        }
        if self.core.lock().running {
            self.stop_pipeline(false).await;
        }
        let (seq, target_lang, want_vocal) = {
            let mut g = self.core.lock();
            g.session_seq += 1;
            g.pause_seq += 1;
            g.paused = false;
            g.switching_app = false;
            g.active_run_mode = Some("room-host".to_string());
            g.selected_pid = Some(pid);
            g.selected_app_name = Some(app_name);
            g.target_language = if owned.languages.contains(&lang) {
                lang
            } else {
                owned.languages[0]
            };
            g.connection_state = "reconnecting".to_string();
            g.running = true;
            (
                g.session_seq,
                g.target_language,
                g.playback.get_settings().remove_voice_only && g.sync_mode_enabled,
            )
        };
        if want_vocal {
            let st = self.clone();
            tauri::async_runtime::spawn(async move {
                st.ensure_ai_vocal_separator_ready().await;
            });
        }
        if let Err(e) = self.rooms.start_hosting(pid, Some(target_lang)).await {
            if self.core.lock().session_seq == seq {
                self.stop_pipeline(true).await;
            } else {
                self.rooms.stop_session();
            }
            return Err(e);
        }
        if self.core.lock().session_seq != seq {
            self.rooms.stop_session();
            return Ok(());
        }
        self.sync_sticky_overlay_tracking();
        self.broadcast_state();
        Ok(())
    }

    async fn start_room_session(
        &self,
        pid: u32,
        app_name: String,
        lang: SupportedLanguage,
    ) -> Result<(), String> {
        let invite = self
            .core
            .lock()
            .configured_room_invite
            .clone()
            .ok_or("Paste a room invite link in Settings first.")?;
        if self.core.lock().running {
            self.stop_pipeline(false).await;
        }
        let (seq, target_lang, want_vocal, sync_on, sel_pid, sel_name) = {
            let mut g = self.core.lock();
            g.session_seq += 1;
            g.pause_seq += 1;
            g.paused = false;
            g.switching_app = false;
            g.active_run_mode = Some("room".to_string());
            g.selected_pid = if pid > 0 { Some(pid) } else { None };
            g.selected_app_name = if pid > 0 { Some(app_name.clone()) } else { None };
            let resolved_lang = if !g.configured_room_languages.is_empty()
                && !g.configured_room_languages.contains(&lang)
            {
                invite.language
            } else {
                lang
            };
            g.target_language = resolved_lang;
            if let Some(ref mut ci) = g.configured_room_invite {
                ci.language = resolved_lang;
            }
            g.connection_state = "reconnecting".to_string();
            (
                g.session_seq,
                resolved_lang,
                g.playback.get_settings().remove_voice_only && g.sync_mode_enabled && pid > 0,
                g.sync_mode_enabled,
                g.selected_pid,
                g.selected_app_name.clone(),
            )
        };
        let mut join_inv = invite;
        join_inv.language = target_lang;
        self.rooms.join(join_inv);
        if want_vocal {
            let st = self.clone();
            tauri::async_runtime::spawn(async move {
                st.ensure_ai_vocal_separator_ready().await;
            });
        }
        if let (Some(p), Some(n)) = (sel_pid, sel_name) {
            if sync_on {
                if let Err(e) = self.attach_audio_tap_to_app(p, &n, false).await {
                    if self.core.lock().session_seq == seq {
                        self.stop_pipeline(true).await;
                    }
                    return Err(e);
                }
                if self.core.lock().session_seq != seq {
                    self.process_tap.lock().await.stop_capture();
                    return Ok(());
                }
            }
        }
        self.core.lock().running = true;
        self.sync_sticky_overlay_tracking();
        self.broadcast_state();
        Ok(())
    }

    async fn start_personal_pipeline(
        &self,
        pid: u32,
        app_name: String,
        target_language: SupportedLanguage,
    ) -> Result<(), String> {
        if !self.core.lock().has_personal_credentials() {
            return Err("Configure your Soniox key or translation server first.".to_string());
        }
        if self.rooms.is_joined() {
            return Err("Leave the shared channel before starting personal translation.".to_string());
        }
        if self.core.lock().running {
            self.stop_pipeline(false).await;
        }
        let seq = {
            let mut g = self.core.lock();
            g.session_seq += 1;
            g.pause_seq += 1;
            g.paused = false;
            g.switching_app = false;
            g.active_run_mode = Some(g.engine_mode.clone());
            g.selected_pid = Some(pid);
            g.selected_app_name = Some(app_name.clone());
            g.target_language = target_language;
            g.session_seq
        };

        let active = self.ensure_pipeline().await;
        if active.target_language() != target_language {
            if let Err(e) = active.set_target_language(target_language).await {
                if self.core.lock().session_seq == seq {
                    self.stop_pipeline(true).await;
                }
                return Err(e);
            }
        }
        if self.core.lock().session_seq != seq {
            return Ok(());
        }
        if let Err(e) = active.start().await {
            if self.core.lock().session_seq == seq {
                self.stop_pipeline(true).await;
            }
            return Err(e);
        }
        if self.core.lock().session_seq != seq {
            active.stop();
            return Ok(());
        }

        if self.core.lock().playback.get_settings().remove_voice_only {
            let st = self.clone();
            tauri::async_runtime::spawn(async move {
                st.ensure_ai_vocal_separator_ready().await;
            });
        }

        if let Err(e) = self.attach_audio_tap_to_app(pid, &app_name, true).await {
            if self.core.lock().session_seq == seq {
                self.stop_pipeline(true).await;
            }
            return Err(e);
        }
        if self.core.lock().session_seq != seq {
            self.process_tap.lock().await.stop_capture();
            return Ok(());
        }

        self.core.lock().running = true;
        self.usage.lock().reset_session();
        self.sync_sticky_overlay_tracking();
        self.broadcast_state();
        Ok(())
    }

    pub async fn teardown_audio_pipeline(&self, close_sockets: bool, stop_vocal_worker: bool) {
        let pipe = {
            let mut g = self.core.lock();
            g.current_tap_format = None;
            g.raw_pass_batch.chunks.clear();
            g.raw_pass_batch.last_flush_ms = 0;
            if close_sockets {
                g.connection_state = "disconnected".to_string();
                g.latest_telemetry = None;
                g.pipeline_generation += 1;
                g.pipeline.take()
            } else {
                None
            }
        };
        self.usage.lock().flush_to_disk();
        let snap = self.usage.lock().snapshot();
        let _ = self.app.emit_to("main", "translator:usage", &snap);

        if let Some(p) = pipe {
            p.stop();
        }
        {
            let mut vs = self.vocal_separator.lock();
            if stop_vocal_worker {
                vs.stop();
            } else {
                vs.reset();
            }
            vs.clear_history();
        }
        self.process_tap.lock().await.stop_capture();
        self.native_video.stop_capture();
        let _ = self.app.emit("audio:interrupted", ());
    }

    pub async fn stop_pipeline(&self, close_sockets: bool) {
        let (was_room, was_sticky) = {
            let mut g = self.core.lock();
            g.session_seq += 1;
            g.pause_seq += 1;
            g.lang_switch_seq += 1;
            g.switch_app_seq += 1;
            let was_room = g.is_room_run();
            let was_sticky = g.view_mode == "sticky";
            g.active_run_mode = None;
            g.running = false;
            g.paused = false;
            g.switching_app = false;
            g.latest_browser_geometry = None;
            g.active_native_capture_pid = None;
            g.active_native_capture_window_id = None;
            g.latest_native_content_rect = None;
            if was_room {
                g.connection_state = "disconnected".to_string();
            }
            (was_room, was_sticky)
        };
        let _ = self.app.emit("video:nativeContentRect", serde_json::Value::Null);
        self.stop_sticky_overlay_tracking(false);
        if was_sticky {
            self.apply_view_mode("cinema");
        }
        self.youtube.stop_tab(None);
        self.youtube.set_accept_frames(false);
        if was_room {
            self.rooms.leave();
        }
        self.teardown_audio_pipeline(close_sockets, close_sockets)
            .await;
        self.broadcast_state();
    }

    pub async fn pause_pipeline(&self) {
        let (is_room, is_sticky) = {
            let mut g = self.core.lock();
            if !g.running || g.paused {
                return;
            }
            g.pause_seq += 1;
            g.switch_app_seq += 1;
            g.switching_app = false;
            g.paused = true;
            let is_room = g.is_room_run();
            if is_room {
                g.connection_state = "disconnected".to_string();
            }
            (is_room, g.view_mode == "sticky")
        };
        self.youtube.set_accept_frames(false);
        if is_room {
            self.rooms.leave();
        }
        self.teardown_audio_pipeline(true, false).await;
        if is_sticky {
            {
                let mut g = self.core.lock();
                g.sticky_hover_peeking = false;
                g.sticky_peek_outside_since_ms = 0;
                g.sticky_intro_until_ms = chrono::Utc::now().timestamp_millis() + 1800;
            }
            self.update_sticky_overlay();
        }
        self.broadcast_state();
    }

    pub async fn resume_pipeline(&self) -> Result<(), String> {
        let (running, paused, run_mode, pid_opt, name_opt, lang, sync_on, seq, p_seq) = {
            let mut g = self.core.lock();
            if !g.running || !g.paused {
                return Ok(());
            }
            g.pause_seq += 1;
            (
                g.running,
                g.paused,
                g.active_run_mode.clone(),
                g.selected_pid,
                g.selected_app_name.clone(),
                g.target_language,
                g.sync_mode_enabled,
                g.session_seq,
                g.pause_seq,
            )
        };
        let _ = (running, paused);

        if run_mode.as_deref() == Some("room-host") {
            let Some(pid) = pid_opt else {
                self.stop_pipeline(true).await;
                return Ok(());
            };
            if !self.rooms.has_owned_room() {
                self.stop_pipeline(true).await;
                return Ok(());
            }
            {
                let mut g = self.core.lock();
                g.connection_state = "reconnecting".to_string();
                g.paused = false;
            }
            if let Err(e) = self.rooms.start_hosting(pid, Some(lang)).await {
                let mut g = self.core.lock();
                if g.session_seq == seq && g.pause_seq == p_seq {
                    g.paused = true;
                }
                drop(g);
                self.rooms.stop_session();
                self.broadcast_state();
                return Err(e);
            }
            self.sync_sticky_overlay_tracking();
            self.broadcast_state();
            return Ok(());
        }

        if run_mode.as_deref() == Some("room") {
            let Some(mut inv) = self.core.lock().configured_room_invite.clone() else {
                self.stop_pipeline(true).await;
                return Ok(());
            };
            inv.language = lang;
            self.core.lock().connection_state = "reconnecting".to_string();
            self.rooms.join(inv);
            if let (Some(pid), Some(name)) = (pid_opt, name_opt) {
                if sync_on {
                    if let Err(e) = self.attach_audio_tap_to_app(pid, &name, false).await {
                        self.rooms.leave();
                        self.broadcast_state();
                        return Err(e);
                    }
                }
            }
            self.core.lock().paused = false;
            self.sync_sticky_overlay_tracking();
            self.broadcast_state();
            return Ok(());
        }

        let (Some(pid), Some(name)) = (pid_opt, name_opt) else {
            self.stop_pipeline(true).await;
            return Ok(());
        };

        let active = self.ensure_pipeline().await;
        if active.target_language() != lang {
            if let Err(e) = active.set_target_language(lang).await {
                self.broadcast_state();
                return Err(e);
            }
        }
        if let Err(e) = active.start().await {
            self.teardown_audio_pipeline(true, false).await;
            self.broadcast_state();
            return Err(e);
        }
        if self.core.lock().playback.get_settings().remove_voice_only {
            let st = self.clone();
            tauri::async_runtime::spawn(async move {
                st.ensure_ai_vocal_separator_ready().await;
            });
        }
        if let Err(e) = self.attach_audio_tap_to_app(pid, &name, true).await {
            self.teardown_audio_pipeline(true, false).await;
            self.broadcast_state();
            return Err(e);
        }
        let aborted = {
            let mut g = self.core.lock();
            if g.session_seq != seq || g.pause_seq != p_seq {
                true
            } else {
                g.paused = false;
                false
            }
        };
        if aborted {
            self.process_tap.lock().await.stop_capture();
            return Ok(());
        }
        self.sync_sticky_overlay_tracking();
        self.broadcast_state();
        Ok(())
    }

    pub async fn switch_active_app(&self, pid: u32, app_name: String) {
        let (running, paused, same_pid) = {
            let g = self.core.lock();
            (g.running, g.paused, g.selected_pid == Some(pid))
        };
        if !running {
            self.prewarm_for_app(pid, app_name).await;
            return;
        }
        if same_pid {
            return;
        }
        if paused {
            {
                let mut g = self.core.lock();
                g.pause_seq += 1;
                g.selected_pid = Some(pid);
                g.selected_app_name = Some(app_name);
                g.latest_browser_geometry = None;
                g.active_native_capture_pid = None;
                g.active_native_capture_window_id = None;
                g.latest_native_content_rect = None;
                g.latest_tracked_windows = None;
            }
            self.youtube.stop_tab(None);
            self.youtube.set_accept_frames(false);
            let _ = self.app.emit("video:nativeContentRect", serde_json::Value::Null);
            self.sync_sticky_overlay_tracking();
            self.broadcast_state();
            return;
        }

        let (seq, start_sess, start_pause, run_mode, lang, sync_on, pipe_opt) = {
            let mut g = self.core.lock();
            g.switch_app_seq += 1;
            g.switching_app = true;
            g.selected_pid = Some(pid);
            g.selected_app_name = Some(app_name.clone());
            g.raw_pass_batch.chunks.clear();
            g.raw_pass_batch.last_flush_ms = 0;
            (
                g.switch_app_seq,
                g.session_seq,
                g.pause_seq,
                g.active_run_mode.clone(),
                g.target_language,
                g.sync_mode_enabled,
                g.pipeline.clone(),
            )
        };
        self.youtube.stop_tab(None);
        self.youtube.set_accept_frames(false);
        {
            let mut vs = self.vocal_separator.lock();
            vs.reset();
            vs.clear_history();
        }
        if let Some(p) = pipe_opt {
            p.reset_speaker_voices();
        }
        let _ = self.app.emit("audio:interrupted", ());
        self.broadcast_state();

        self.process_tap.lock().await.stop_capture();
        let still_valid = || {
            let g = self.core.lock();
            g.running
                && !g.paused
                && g.switch_app_seq == seq
                && g.session_seq == start_sess
                && g.pause_seq == start_pause
        };
        if !still_valid() {
            if self.core.lock().switch_app_seq == seq {
                self.core.lock().switching_app = false;
            }
            return;
        }

        let attach_res = if run_mode.as_deref() == Some("room-host") {
            self.rooms.start_hosting(pid, Some(lang)).await
        } else if run_mode.as_deref() == Some("room") {
            if sync_on {
                self.attach_audio_tap_to_app(pid, &app_name, false).await
            } else {
                Ok(())
            }
        } else {
            self.attach_audio_tap_to_app(pid, &app_name, true).await
        };

        if let Err(e) = attach_res {
            if self.core.lock().switch_app_seq == seq && self.core.lock().session_seq == start_sess {
                self.emit_toast("error", &format!("Failed to switch to {app_name}: {e}"));
                self.stop_pipeline(true).await;
            }
        } else if !still_valid() {
            let stopped_or_paused = {
                let g = self.core.lock();
                !g.running || g.paused
            };
            if stopped_or_paused {
                self.process_tap.lock().await.stop_capture();
            }
        } else {
            {
                let mut g = self.core.lock();
                g.latest_browser_geometry = None;
                g.active_native_capture_pid = None;
                g.active_native_capture_window_id = None;
                g.latest_native_content_rect = None;
                g.latest_tracked_windows = None;
            }
            let _ = self.app.emit("video:nativeContentRect", serde_json::Value::Null);
            self.sync_sticky_overlay_tracking();
            self.broadcast_state();
        }

        if self.core.lock().switch_app_seq == seq {
            self.core.lock().switching_app = false;
        }
    }

    pub fn enrich_browser_tabs(&self, mut tab_state: YoutubeTabState) -> YoutubeTabState {
        let saved_urls = self.core.lock().settings.capture_preferences.browser_tab_urls.clone();
        for bundle_id in [BROWSER_CHROME_BUNDLE_ID, BROWSER_EDGE_BUNDLE_ID] {
            if let Some(b_state) = tab_state.browsers.get_mut(bundle_id) {
                if b_state.extension_connected {
                    if let Some(saved_url) = saved_urls.get(bundle_id) {
                        if let Some((saved_origin, saved_key)) = canonical_tab_key(saved_url) {
                            let matched = b_state
                                .tabs
                                .iter()
                                .find(|t| canonical_tab_key(&t.url).map(|(_, k)| k) == Some(saved_key.clone()))
                                .or_else(|| {
                                    b_state
                                        .tabs
                                        .iter()
                                        .find(|t| canonical_tab_key(&t.url).map(|(o, _)| o) == Some(saved_origin.clone()))
                                });
                            b_state.remembered_tab_id = matched.map(|t| t.id);
                        }
                    }
                }
            }
        }
        tab_state
    }

    pub fn spawn_youtube_event_loop(&self, mut rx: mpsc::UnboundedReceiver<YoutubeBridgeEvent>) {
        let st = self.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(ev) = rx.recv().await {
                match ev {
                    YoutubeBridgeEvent::Frame(frame) => {
                        let run_id_opt = {
                            let g = st.core.lock();
                            if g.running && !g.paused && g.youtube_pid == g.selected_pid {
                                g.youtube_run_id
                            } else {
                                None
                            }
                        };
                        if let Some(run_id) = run_id_opt {
                            let dropped = st.media.send_youtube_video_frame(
                                run_id,
                                frame.timestamp_us,
                                frame.captured_at_ms,
                                frame.is_key_frame,
                                &frame.data,
                            );
                            if dropped {
                                st.youtube.request_keyframe();
                            }
                        }
                    }
                    YoutubeBridgeEvent::Status(status) => {
                        let run_id_opt = {
                            let g = st.core.lock();
                            if g.running && !g.paused && g.youtube_pid == g.selected_pid {
                                g.youtube_run_id
                            } else {
                                None
                            }
                        };
                        if let Some(run_id) = run_id_opt {
                            let _ = st.app.emit(
                                "video:youtubeStatus",
                                serde_json::json!({ "runId": run_id, "status": status }),
                            );
                        }
                    }
                    YoutubeBridgeEvent::Tabs(tab_state) => {
                        let enriched = st.enrich_browser_tabs(tab_state.clone());
                        let _ = st.app.emit_to("main", "video:browserTabs", &enriched);
                        // Auto-follow active audible tab in Sticky mode
                        let follow_tab = {
                            let mut g = st.core.lock();
                            if g.view_mode == "sticky" && g.running && !g.paused {
                                if let Some(b_state) = tab_state.browsers.get(&tab_state.active_browser) {
                                    let current_selected = b_state
                                        .selected_tab_id
                                        .and_then(|sid| b_state.tabs.iter().find(|t| t.id == sid));
                                    if current_selected.is_none_or(|t| !t.active) {
                                        let active_audible = b_state.tabs.iter().find(|t| {
                                            t.active && t.audible && Some(t.id) != b_state.selected_tab_id
                                        });
                                        let now = chrono::Utc::now().timestamp_millis();
                                        if let Some(target) = active_audible {
                                            if now - g.last_auto_follow_tab_at_ms >= 1200 {
                                                g.last_auto_follow_tab_at_ms = now;
                                                Some((target.id, tab_state.active_browser.clone()))
                                            } else {
                                                None
                                            }
                                        } else {
                                            None
                                        }
                                    } else {
                                        None
                                    }
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        };
                        if let Some((tab_id, browser)) = follow_tab {
                            st.youtube.select_tab(tab_id, Some(&browser));
                        }
                    }
                    YoutubeBridgeEvent::Geometry(geom) => {
                        {
                            let mut g = st.core.lock();
                            let prev = g.latest_browser_geometry.clone();
                            g.latest_browser_geometry = geom.clone();
                            if g.view_mode == "sticky" && g.running {
                                if let Some(ref cur) = geom {
                                    if cur.visible && cur.video_rect.is_some() {
                                        let switched = prev
                                            .as_ref()
                                            .is_none_or(|p| !p.visible || p.tab_id != cur.tab_id);
                                        let resized = match (
                                            prev.as_ref().and_then(|p| p.video_rect),
                                            cur.video_rect,
                                        ) {
                                            (Some(pr), Some(cr)) => {
                                                (pr.width - cr.width).abs() > 100.0
                                                    || (pr.height - cr.height).abs() > 100.0
                                            }
                                            _ => false,
                                        };
                                        if switched || resized {
                                            g.sticky_intro_until_ms =
                                                chrono::Utc::now().timestamp_millis() + 2200;
                                        }
                                    }
                                }
                            }
                        }
                        st.update_sticky_overlay();
                    }
                }
            }
        });
    }

    pub fn poll_sticky_cursor(&self) {
        let now = chrono::Utc::now().timestamp_millis();
        let (active, full_bounds, paused, native_sticky, cur_top, cur_peek, peek_px, intro_expired) = {
            let g = self.core.lock();
            if g.view_mode != "sticky" || !g.running || g.last_full_visible_bounds.is_none() {
                let needs_reset =
                    g.sticky_hover_peeking || g.sticky_top_bar_hovered || g.sticky_intro_until_ms > 0;
                if needs_reset {
                    drop(g);
                    let mut g = self.core.lock();
                    g.sticky_hover_peeking = false;
                    g.sticky_peek_outside_since_ms = 0;
                    g.sticky_top_bar_hovered = false;
                    g.sticky_top_bar_outside_since_ms = 0;
                    g.sticky_intro_until_ms = 0;
                    drop(g);
                    self.update_sticky_overlay();
                }
                return;
            }
            let native_sticky = g.is_native_window_sticky_active();
            let peek_px = if native_sticky {
                let win_h = g
                    .latest_tracked_windows
                    .as_ref()
                    .and_then(|list| {
                        list.iter()
                            .find(|w| Some(w.window_id) == g.active_native_capture_window_id)
                    })
                    .map(|w| w.height);
                match win_h {
                    Some(h) => compute_native_bottom_peek_px(
                        h,
                        g.latest_native_content_rect,
                        ZOOM_HOVER_PEEK_BOTTOM_PX,
                    ),
                    None => ZOOM_HOVER_PEEK_BOTTOM_PX,
                }
            } else {
                HOVER_PEEK_BOTTOM_PX
            };
            (
                true,
                g.last_full_visible_bounds,
                g.paused,
                native_sticky,
                g.sticky_top_bar_hovered,
                g.sticky_hover_peeking,
                peek_px,
                g.sticky_intro_until_ms > 0 && now >= g.sticky_intro_until_ms,
            )
        };
        let _ = (active, native_sticky);

        let Some((cx, cy)) = get_cursor_screen_point() else {
            return;
        };

        let in_top = is_cursor_in_top_bar_zone(cx, cy, full_bounds, cur_top);
        let in_bottom = !paused
            && !in_top
            && is_cursor_in_bottom_peek_zone(cx, cy, full_bounds, cur_peek, peek_px);

        let changed = {
            let mut g = self.core.lock();
            let mut c = false;
            if in_top {
                g.sticky_top_bar_outside_since_ms = 0;
                if !g.sticky_top_bar_hovered {
                    g.sticky_top_bar_hovered = true;
                    c = true;
                }
            } else if g.sticky_top_bar_hovered {
                if g.sticky_top_bar_outside_since_ms == 0 {
                    g.sticky_top_bar_outside_since_ms = now;
                } else if now - g.sticky_top_bar_outside_since_ms >= 220 {
                    g.sticky_top_bar_hovered = false;
                    g.sticky_top_bar_outside_since_ms = 0;
                    c = true;
                }
            }

            if in_bottom {
                g.sticky_peek_outside_since_ms = 0;
                if !g.sticky_hover_peeking {
                    g.sticky_hover_peeking = true;
                    c = true;
                }
            } else if g.sticky_hover_peeking {
                if g.sticky_peek_outside_since_ms == 0 {
                    g.sticky_peek_outside_since_ms = now;
                } else if now - g.sticky_peek_outside_since_ms >= 250 {
                    g.sticky_hover_peeking = false;
                    g.sticky_peek_outside_since_ms = 0;
                    c = true;
                }
            }

            if intro_expired {
                g.sticky_intro_until_ms = 0;
                c = true;
            }
            c
        };

        if changed {
            self.update_sticky_overlay();
        }
    }

    pub fn set_main_window_focused(&self, focused: bool) {
        let should_update = {
            let mut g = self.core.lock();
            if g.main_window_focused == focused {
                false
            } else {
                g.main_window_focused = focused;
                g.view_mode == "sticky" && g.running && g.has_shown_overlay_this_run
            }
        };
        if should_update {
            self.update_sticky_overlay();
        }
    }

    pub fn update_sticky_overlay(&self) {
        let now = chrono::Utc::now().timestamp_millis();
        // Fetch monitor bounds BEFORE acquiring `self.core.lock()` — on macOS,
        // `app.available_monitors()` dispatches synchronously to the AppKit main thread,
        // which would AB-BA deadlock against synchronous Tauri commands waiting on `core.lock()`.
        let needs_displays = {
            let g = self.core.lock();
            g.view_mode == "sticky" && g.running
        };
        let displays = if needs_displays {
            get_all_display_metrics(&self.app)
        } else {
            Vec::new()
        };

        let (
            want_visible,
            need_keyframe_on_show,
            apply_seq,
        ) = {
            let mut g = self.core.lock();
            let should_track = g.view_mode == "sticky" && g.running;
            let native_sticky = should_track && g.is_native_window_sticky_active();

            let layout = if !should_track {
                crate::video::sticky_math::StickyOverlayLayout::hidden(false)
            } else if g.has_shown_overlay_this_run && g.main_window_focused {
                // User reopened/focused the main Live Translator window while staying in Sticky mode:
                // temporarily yield the always-on-top overlay so it never floats over the main window
                // or Settings dialog, without exiting Sticky mode.
                crate::video::sticky_math::StickyOverlayLayout::hidden(true)
            } else if native_sticky {
                let tracked_slice = g.latest_tracked_windows.as_deref();
                let matched_win = tracked_slice.and_then(|list| {
                    list.iter()
                        .find(|w| Some(w.window_id) == g.active_native_capture_window_id)
                });
                let disp = matched_win.and_then(|w| {
                    select_display_metrics(
                        &displays,
                        ScreenBox {
                            x: w.x,
                            y: w.y,
                            width: w.width,
                            height: w.height,
                        },
                    )
                });
                compute_native_window_sticky_layout(
                    tracked_slice,
                    g.active_native_capture_window_id,
                    disp,
                    if g.paused { false } else { g.sticky_hover_peeking },
                    g.latest_native_content_rect,
                    ZOOM_HOVER_PEEK_BOTTOM_PX,
                )
            } else {
                // On macOS, wait for NativeWindowTracker's real CoreGraphics z-order & occluders
                // before showing the overlay so we NEVER float on top of other apps blindly!
                if cfg!(target_os = "macos") && g.latest_tracked_windows.is_none() {
                    crate::video::sticky_math::StickyOverlayLayout::hidden(false)
                } else {
                    compute_sticky_overlay_layout(
                        g.latest_browser_geometry.as_ref(),
                        if cfg!(target_os = "macos") {
                            g.latest_tracked_windows.as_deref()
                        } else {
                            None
                        },
                        if g.paused { false } else { g.sticky_hover_peeking },
                        HOVER_PEEK_BOTTOM_PX,
                    )
                }
            };

            if layout.visible {
                g.last_video_visible_at_ms = now;
            }
            let ms_since_video = now - g.last_video_visible_at_ms;
            let fallback_eligible =
                should_track && !layout.visible && !layout.occluded && g.has_shown_overlay_this_run;

            let mut fallback_fs = g
                .latest_browser_geometry
                .as_ref()
                .is_some_and(|b| b.is_fullscreen || b.window_state == "fullscreen");
            if g.latest_browser_geometry.is_none() {
                if let Some(ref list) = g.latest_tracked_windows {
                    if let Some(largest) = list
                        .iter()
                        .max_by(|a, b| (a.width * a.height).total_cmp(&(b.width * b.height)))
                    {
                        let bx = ScreenBox {
                            x: largest.x,
                            y: largest.y,
                            width: largest.width,
                            height: largest.height,
                        };
                        let disp = select_display_metrics(&displays, bx);
                        fallback_fs = detect_native_window_fullscreen(bx, disp).0;
                    }
                }
            }

            let floating_fallback = if fallback_eligible && ms_since_video >= 450 {
                compute_floating_bar_bounds(
                    if cfg!(target_os = "macos") {
                        g.latest_tracked_windows.as_deref()
                    } else {
                        None
                    },
                    g.latest_browser_geometry.as_ref().and_then(|b| b.window_bounds),
                    fallback_fs,
                    if g.latest_browser_geometry.is_some() { 92.0 } else { 40.0 },
                )
            } else {
                None
            };

            let floating_bar_only = floating_fallback.is_some();
            g.last_full_visible_bounds = layout.full_visible_bounds;
            let top_bar_visible = floating_bar_only
                || (layout.visible && (g.sticky_top_bar_hovered || now < g.sticky_intro_until_ms));
            let interactive = floating_bar_only || (layout.visible && g.sticky_top_bar_hovered);

            let content_cropped = native_sticky
                && layout.visible
                && g.latest_native_content_rect.is_some_and(|r| {
                    r.left > 0.01 || r.top > 0.05 || r.right < 0.99 || r.bottom < 0.99
                });

            if layout.visible && !g.has_shown_overlay_this_run {
                g.has_shown_overlay_this_run = true;
                g.pending_hide_main_for_sticky = true;
            }

            let effective_visible = layout.visible || floating_bar_only;
            let effective_bounds = if layout.visible {
                layout.bounds
            } else {
                floating_fallback.map(|(b, _)| b)
            };
            let effective_fullscreen = if layout.visible {
                layout.is_fullscreen
            } else {
                floating_fallback.is_some_and(|(_, fs)| fs)
            };
            let want_visible = should_track && effective_visible && effective_bounds.is_some();
            let prev_desired_visible = g.desired_overlay_visible;
            let need_keyframe_on_show = want_visible && !floating_bar_only && !prev_desired_visible;

            let payload = OverlayLayoutPayload {
                visible: effective_visible,
                occluded: layout.occluded,
                crop: layout.crop,
                hover_peeking: layout.hover_peeking,
                top_bar_visible,
                floating_bar_only,
                is_fullscreen: effective_fullscreen,
                window_attached: native_sticky && layout.visible && !layout.is_fullscreen,
                content_cropped,
            };
            if let Ok(json) = serde_json::to_string(&payload) {
                g.last_overlay_layout_json = json;
            }
            g.desired_overlay_visible = want_visible;
            g.desired_overlay_bounds = if want_visible { effective_bounds } else { None };
            g.desired_overlay_interactive = want_visible && interactive;
            g.desired_overlay_fullscreen = want_visible && effective_fullscreen;
            g.desired_overlay_layout = Some(payload);

            // Bump generation token under `core.lock()` so concurrent callers
            // (window-tracker, YouTube geometry, cursor poll, commands) can never
            // apply a stale `show()` or stale `overlay:layout` after a newer occlusion `hide()`.
            let seq = self.sticky_apply_seq.fetch_add(1, Ordering::AcqRel) + 1;
            (want_visible, need_keyframe_on_show, seq)
        };

        if need_keyframe_on_show {
            // Re-entering visibility after occlusion/hide: gate media channel on an IDR keyframe
            // and request one immediately so Sticky never decodes orphan delta frames.
            self.media.require_video_keyframe();
            self.native_video.request_keyframe();
            self.youtube.request_keyframe();
        }

        // Create the overlay window outside `run_on_main_thread` (Tauri's `CreateWindow` blocks on
        // the main thread) with `visible(false)`; the reconciler below decides whether to show it.
        if want_visible && self.app.get_webview_window(STICKY_WINDOW_LABEL).is_none() {
            let _ = ensure_sticky_window(&self.app);
        }

        self.schedule_sticky_overlay_reconcile(apply_seq, false);
    }

    /// Reconciles the native `sticky-overlay` window and `overlay:layout` IPC event on the
    /// AppKit/UI main thread in strict generation order, dropping superseded bursts.
    fn schedule_sticky_overlay_reconcile(&self, seq: u64, force_hide: bool) {
        let st = self.clone();
        let _ = self.app.run_on_main_thread(move || {
            if st.sticky_apply_seq.load(Ordering::Acquire) != seq {
                return;
            }
            let diff = st.core.lock().take_sticky_reconcile_diff(force_hide);

            if let Some(overlay_win) = st.app.get_webview_window(STICKY_WINDOW_LABEL) {
                if diff.want_visible {
                    if let Some(inter) = diff.interactive_to_apply {
                        let _ = overlay_win.set_ignore_cursor_events(!inter);
                    }
                    if diff.bounds_to_apply.is_some() || diff.level_to_apply.is_some() {
                        apply_sticky_bounds_on_main_thread(
                            &overlay_win,
                            diff.bounds_to_apply,
                            diff.level_to_apply,
                        );
                    }
                    if diff.need_show {
                        let _ = overlay_win.show();
                    }
                    if diff.hide_main {
                        if let Some(main_win) = st.app.get_webview_window("main") {
                            let _ = main_win.hide();
                        }
                    }
                } else if diff.need_hide {
                    let _ = overlay_win.set_ignore_cursor_events(true);
                    let _ = overlay_win.hide();
                }
            }

            if let Some(payload) = diff.layout_to_emit {
                let _ = st
                    .app
                    .emit_to(STICKY_WINDOW_LABEL, "overlay:layout", &payload);
            }
        });
    }

    pub fn sync_sticky_overlay_tracking(&self) {
        let target = {
            let mut g = self.core.lock();
            if g.view_mode == "sticky" && g.running {
                if let Some(pid) = g.selected_pid.filter(|&p| p > 0) {
                    let wid = if g.is_native_window_sticky_active() {
                        g.active_native_capture_window_id
                    } else {
                        None
                    };
                    let key = format!("{}:{:?}", pid, wid);
                    if g.last_tracked_target_key != key {
                        g.last_tracked_target_key = key;
                        g.latest_tracked_windows = None;
                    }
                    g.sticky_intro_until_ms = chrono::Utc::now().timestamp_millis() + 2500;
                    Some((pid, wid))
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some((pid, wid)) = target {
            self.media.set_video_route_sticky(true);
            self.native_video.request_keyframe();
            self.youtube.request_keyframe();
            if cfg!(target_os = "macos") {
                let st = self.clone();
                self.window_tracker.start(
                    pid,
                    wid,
                    std::process::id(),
                    33,
                    Arc::new(move |windows| {
                        st.core.lock().latest_tracked_windows = windows;
                        st.update_sticky_overlay();
                    }),
                );
            }
            self.update_sticky_overlay();
        } else {
            self.stop_sticky_overlay_tracking(false);
        }
    }

    pub fn stop_sticky_overlay_tracking(&self, destroy: bool) {
        self.media.set_video_route_sticky(false);
        if !destroy {
            self.native_video.request_keyframe();
            self.youtube.request_keyframe();
        }
        self.window_tracker.stop();
        let payload = OverlayLayoutPayload {
            visible: false,
            occluded: false,
            crop: FULL_CROP,
            hover_peeking: false,
            top_bar_visible: false,
            floating_bar_only: false,
            is_fullscreen: false,
            window_attached: false,
            content_cropped: false,
        };
        let hidden_json = serde_json::to_string(&payload).unwrap_or_default();
        let apply_seq = {
            let mut g = self.core.lock();
            g.last_tracked_target_key.clear();
            g.latest_tracked_windows = None;
            g.last_full_visible_bounds = None;
            g.desired_overlay_visible = false;
            g.desired_overlay_bounds = None;
            g.desired_overlay_interactive = false;
            g.desired_overlay_fullscreen = false;
            g.desired_overlay_layout = Some(payload);
            g.pending_hide_main_for_sticky = false;
            g.has_shown_overlay_this_run = false;
            g.last_video_visible_at_ms = 0;
            g.sticky_hover_peeking = false;
            g.sticky_peek_outside_since_ms = 0;
            g.sticky_top_bar_hovered = false;
            g.sticky_top_bar_outside_since_ms = 0;
            g.sticky_intro_until_ms = 0;
            if !hidden_json.is_empty() {
                g.last_overlay_layout_json = hidden_json;
            }
            if destroy {
                g.last_overlay_bounds = None;
                g.last_overlay_visible = false;
                g.last_overlay_interactive = false;
                g.last_overlay_fullscreen = false;
                g.last_emitted_overlay_layout_json.clear();
            }
            self.sticky_apply_seq.fetch_add(1, Ordering::AcqRel) + 1
        };
        if destroy {
            self.media.unregister(STICKY_WINDOW_LABEL);
            destroy_sticky_window(&self.app);
        } else {
            self.schedule_sticky_overlay_reconcile(apply_seq, true);
        }
    }

    pub fn apply_view_mode(&self, next_mode: &str) {
        if next_mode == "sticky" && !cfg!(target_os = "macos") {
            return;
        }
        let Some(main_win) = self.app.get_webview_window("main") else {
            return;
        };
        let (prev_mode, pinned, compact_bounds, cinema_bounds, cur_top_left) = {
            let mut g = self.core.lock();
            if g.view_mode == next_mode {
                return;
            }
            let prev = g.view_mode.clone();
            let mut top_left = None;
            if let (Ok(pos), Ok(size), Ok(scale)) = (
                main_win.outer_position(),
                main_win.outer_size(),
                main_win.scale_factor(),
            ) {
                let lx = pos.x as f64 / scale;
                let ly = pos.y as f64 / scale;
                let lw = size.width as f64 / scale;
                let lh = size.height as f64 / scale;
                top_left = Some((lx, ly));
                if prev == "cinema" {
                    g.cinema_bounds = Some((lx, ly, lw, lh));
                } else if prev == "audio" {
                    g.compact_bounds = (lw, lh);
                }
            }
            g.view_mode = next_mode.to_string();
            g.sync_mode_enabled = next_mode != "audio";
            (prev, g.pinned, g.compact_bounds, g.cinema_bounds, top_left)
        };

        self.sync_cinema_original_voice();

        // Sync room local tap if room run
        let st_room = self.clone();
        tauri::async_runtime::spawn(async move {
            let (is_room, running, paused, sync_on, is_host, should_mute, sel_pid, sel_name) = {
                let g = st_room.core.lock();
                (
                    g.is_room_run(),
                    g.running,
                    g.paused,
                    g.sync_mode_enabled,
                    g.active_run_mode.as_deref() == Some("room-host"),
                    g.playback.should_native_tap_mute(),
                    g.selected_pid,
                    g.selected_app_name.clone(),
                )
            };
            if !is_room || !running || paused {
                return;
            }
            if !sync_on {
                st_room.rooms.set_capture_muted(false);
                st_room.process_tap.lock().await.stop_capture();
                st_room.core.lock().current_tap_format = None;
            } else if is_host {
                st_room.rooms.set_capture_muted(should_mute);
            } else if let (Some(pid), Some(name)) = (sel_pid, sel_name) {
                let already = st_room.process_tap.lock().await.is_capturing();
                if !already {
                    let _ = st_room.attach_audio_tap_to_app(pid, &name, false).await;
                }
            }
        });

        let restore_cinema = |win: &tauri::WebviewWindow| {
            let _ = win.set_min_size(Some(LogicalSize::new(680.0, 480.0)));
            if let Some((x, y, w, h)) = cinema_bounds {
                set_window_logical_bounds(
                    win,
                    ScreenBox {
                        x,
                        y,
                        width: w,
                        height: h,
                    },
                );
            } else if let Ok(Some(mon)) = win.current_monitor() {
                let scale = mon.scale_factor();
                let wa = mon.work_area();
                set_window_logical_bounds(
                    win,
                    ScreenBox {
                        x: wa.position.x as f64 / scale,
                        y: wa.position.y as f64 / scale,
                        width: wa.size.width as f64 / scale,
                        height: wa.size.height as f64 / scale,
                    },
                );
            }
        };

        if next_mode == "cinema" {
            self.stop_sticky_overlay_tracking(false);
            let _ = main_win.set_always_on_top(pinned);
            restore_cinema(&main_win);
            let _ = main_win.show();
            let _ = main_win.set_focus();
        } else if next_mode == "audio" {
            self.stop_sticky_overlay_tracking(false);
            let _ = main_win.set_min_size(Some(LogicalSize::new(640.0, 240.0)));
            let _ = main_win.set_always_on_top(pinned);
            if let Some((x, y)) = cur_top_left {
                set_window_logical_bounds(
                    &main_win,
                    ScreenBox {
                        x,
                        y,
                        width: compact_bounds.0,
                        height: compact_bounds.1,
                    },
                );
            } else {
                let _ = main_win.set_size(LogicalSize::new(compact_bounds.0, compact_bounds.1));
            }
            let _ = main_win.show();
            let _ = main_win.set_focus();
        } else {
            if prev_mode == "audio" {
                restore_cinema(&main_win);
            }
            self.core.lock().has_shown_overlay_this_run = false;
            self.sync_sticky_overlay_tracking();
        }

        self.broadcast_state();
    }

    pub fn remember_capture(
        &self,
        app: Option<RememberedApp>,
        chrome_preset: Option<String>,
        zoom_preset: Option<String>,
        browser_tab_url: Option<(String, String)>,
    ) {
        let mut g = self.core.lock();
        let mut changed = false;
        if let Some(a) = app {
            if g.settings.capture_preferences.last_app.as_ref() != Some(&a) {
                g.settings.capture_preferences.last_app = Some(a);
                changed = true;
            }
        }
        if let Some(cp) = chrome_preset {
            if (cp == "window" || cp == "player") && g.settings.capture_preferences.chrome_preset != cp {
                g.settings.capture_preferences.chrome_preset = cp;
                changed = true;
            }
        }
        if let Some(zp) = zoom_preset {
            if (zp == "window" || zp == "shared-screen")
                && g.settings.capture_preferences.zoom_preset != zp
            {
                g.settings.capture_preferences.zoom_preset = zp;
                changed = true;
            }
        }
        if let Some((browser, url)) = browser_tab_url {
            if is_supported_browser_bundle_id(&browser) {
                if let Some(clean) = clean_tab_url(&url) {
                    if g.settings.capture_preferences.browser_tab_urls.get(&browser) != Some(&clean) {
                        g.settings
                            .capture_preferences
                            .browser_tab_urls
                            .insert(browser, clean);
                        changed = true;
                    }
                }
            }
        }
        if changed {
            g.save_settings_now();
        }
    }

    /// Crash-safe fail-safe cleanup: NEVER leave user's captured app muted on exit!
    pub fn emergency_fail_safe_cleanup(&self) {
        set_latency_critical_activity(false);
        self.rooms.leave();
        // Always write STOP + drop stdin unconditionally first (never skipped by async mutex contention)
        self.tap_emergency.emergency_restore_sync();
        if let Ok(mut tap) = self.process_tap.try_lock() {
            tap.emergency_restore_sync();
        }
        self.stop_sticky_overlay_tracking(true);
        self.native_video.emergency_stop_sync();
        self.youtube.stop();
        if let Some(p) = self.core.lock().pipeline.take() {
            p.stop();
        }
        self.vocal_separator.lock().stop();
        self.usage.lock().flush_to_disk();
    }

    pub async fn list_apps_with_cache(&self) -> Result<(Vec<AppInfo>, Option<AppInfo>), String> {
        let res_dir = self.core.lock().resource_dir.clone();
        let fetched_with_icons = self.core.lock().app_icon_cache.is_empty();
        let mut all = list_audio_apps(res_dir.as_deref(), fetched_with_icons).await?;
        let mut loaded_icons = fetched_with_icons;
        let needs_icons = {
            let cache = &self.core.lock().app_icon_cache;
            all.iter()
                .any(|a| !a.bundle_id.is_empty() && !cache.contains_key(&a.bundle_id))
        };
        if needs_icons && !loaded_icons {
            all = list_audio_apps(res_dir.as_deref(), true).await?;
            loaded_icons = true;
        }
        let remembered = {
            let mut g = self.core.lock();
            for app_info in &mut all {
                if !app_info.bundle_id.is_empty() {
                    if loaded_icons {
                        g.app_icon_cache
                            .insert(app_info.bundle_id.clone(), app_info.icon_data_url.clone());
                    } else if let Some(cached) = g.app_icon_cache.get(&app_info.bundle_id) {
                        app_info.icon_data_url = cached.clone();
                    }
                }
            }
            find_remembered_app(&all, g.settings.capture_preferences.last_app.as_ref())
        };
        Ok((all, remembered))
    }

    pub async fn start_native_video(
        &self,
        pid: u32,
        window_id: Option<u32>,
        require_window: bool,
        detect_content_rect: bool,
    ) -> Result<NativeVideoMeta, String> {
        let (seq, p_seq) = {
            let mut g = self.core.lock();
            if !g.running || g.paused {
                return Err("The translation source is no longer active.".to_string());
            }
            g.latest_native_content_rect = None;
            (g.session_seq, g.pause_seq)
        };
        let _ = self.app.emit("video:nativeContentRect", serde_json::Value::Null);

        let limits = self.video_limits();
        let (tx, mut rx) = mpsc::unbounded_channel::<NativeVideoEvent>();
        let meta = self
            .native_video
            .start_capture(
                pid,
                StartNativeVideoOptions {
                    window_id,
                    fps: Some(limits.fps),
                    max_width: Some(limits.max_width),
                    max_height: Some(limits.max_height),
                    require_window,
                    detect_content_rect,
                },
                tx,
            )
            .await?;

        {
            let mut g = self.core.lock();
            if !g.running || g.paused || g.session_seq != seq || g.pause_seq != p_seq {
                drop(g);
                self.native_video.stop_capture();
                return Err("Native video start cancelled.".to_string());
            }
            g.latest_browser_geometry = None;
            g.active_native_capture_pid = Some(pid);
            g.active_native_capture_window_id = if meta.window_id > 0 {
                Some(meta.window_id)
            } else {
                None
            };
        }

        if self.core.lock().view_mode == "sticky" {
            self.sync_sticky_overlay_tracking();
        }

        let st = self.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(ev) = rx.recv().await {
                match ev {
                    NativeVideoEvent::Frame(frame) => {
                        let ok = {
                            let g = st.core.lock();
                            g.running && !g.paused && g.session_seq == seq && g.pause_seq == p_seq
                        };
                        if ok {
                            let dropped = st.media.send_native_video_frame(
                                frame.timestamp_us,
                                frame.captured_at_ms,
                                frame.is_key_frame,
                                &frame.data,
                            );
                            if dropped {
                                st.native_video.request_keyframe();
                            }
                        }
                    }
                    NativeVideoEvent::ContentRect(rect) => {
                        let (ok, changed, sticky) = {
                            let mut g = st.core.lock();
                            let ok = g.running && !g.paused && g.session_seq == seq && g.pause_seq == p_seq;
                            let changed = ok && g.latest_native_content_rect != Some(rect);
                            if changed {
                                g.latest_native_content_rect = Some(rect);
                            }
                            (ok, changed, g.view_mode == "sticky")
                        };
                        if ok && changed {
                            let _ = st.app.emit("video:nativeContentRect", &rect);
                            if sticky {
                                st.update_sticky_overlay();
                            }
                        }
                    }
                    NativeVideoEvent::Error(msg) => {
                        let ok = {
                            let g = st.core.lock();
                            g.session_seq == seq && g.pause_seq == p_seq
                        };
                        if ok {
                            st.emit_toast("error", &format!("Video relay error: {msg}"));
                        }
                    }
                    NativeVideoEvent::Closed(_) => {
                        let (same, notify_wid, sticky_running) = {
                            let mut g = st.core.lock();
                            let same = g.session_seq == seq && g.pause_seq == p_seq;
                            if same {
                                g.active_native_capture_pid = None;
                                g.active_native_capture_window_id = None;
                                g.latest_native_content_rect = None;
                            }
                            let notify_wid = if same && g.running && !g.paused {
                                if require_window && window_id.unwrap_or(0) > 0 {
                                    window_id
                                } else {
                                    Some(0)
                                }
                            } else {
                                None
                            };
                            (
                                same,
                                notify_wid,
                                same && g.view_mode == "sticky" && g.running && !g.paused,
                            )
                        };
                        if same {
                            let _ = st.app.emit("video:nativeContentRect", serde_json::Value::Null);
                            if sticky_running {
                                st.sync_sticky_overlay_tracking();
                            }
                            if let Some(wid) = notify_wid {
                                let _ = st.app.emit("video:windowClosed", wid);
                            }
                        }
                        break;
                    }
                }
            }
        });

        Ok(meta)
    }

    pub async fn ensure_browser_bridge(&self, browser: Option<String>) -> Result<YoutubeTabState, String> {
        let valid_browser = browser
            .as_deref()
            .filter(|b| is_supported_browser_bundle_id(b));
        if !self.youtube.is_listening() {
            let key = read_browser_bridge_key(self.is_dev)?;
            let (tx, rx) = mpsc::unbounded_channel();
            self.spawn_youtube_event_loop(rx);
            self.youtube
                .start(
                    key,
                    self.video_limits(),
                    false,
                    valid_browser.unwrap_or(BROWSER_CHROME_BUNDLE_ID).to_string(),
                    tx,
                )
                .await?;
        } else {
            self.youtube.request_tabs(valid_browser);
        }
        Ok(self.enrich_browser_tabs(self.youtube.get_tab_state(valid_browser)))
    }

    pub async fn start_youtube_video(
        &self,
        pid: u32,
        run_id: i64,
        browser: Option<String>,
        tab_id: Option<i64>,
    ) -> Result<YoutubeTabState, String> {
        {
            let mut g = self.core.lock();
            if !g.running || g.paused || g.selected_pid != Some(pid) {
                return Err("The translation source is no longer active.".to_string());
            }
            g.youtube_run_id = Some(run_id);
            g.youtube_pid = Some(pid);
        }
        let target_browser = browser
            .as_deref()
            .filter(|b| is_supported_browser_bundle_id(b))
            .unwrap_or(BROWSER_CHROME_BUNDLE_ID)
            .to_string();

        if !self.youtube.is_listening() {
            let key = read_browser_bridge_key(self.is_dev)?;
            let (tx, rx) = mpsc::unbounded_channel();
            self.spawn_youtube_event_loop(rx);
            self.youtube
                .start(key, self.video_limits(), true, target_browser.clone(), tx)
                .await?;
        } else {
            self.youtube.set_active_browser(&target_browser);
            self.youtube.set_accept_frames(true);
        }

        if let Some(tid) = tab_id.filter(|&id| id > 0) {
            self.youtube.select_tab(tid, Some(&target_browser));
        }

        {
            let mut g = self.core.lock();
            g.active_native_capture_pid = None;
            g.active_native_capture_window_id = None;
            g.latest_native_content_rect = None;
        }
        let _ = self.app.emit("video:nativeContentRect", serde_json::Value::Null);
        self.sync_sticky_overlay_tracking();
        Ok(self.enrich_browser_tabs(self.youtube.get_tab_state(Some(&target_browser))))
    }

    pub async fn list_zoom_windows(&self, pid: u32) -> ZoomWindowsSnapshot {
        if pid == 0 {
            return ZoomWindowsSnapshot {
                windows: Vec::new(),
                shared_screen_window_id: None,
            };
        }
        let raw = list_app_windows(pid).await;
        let shared = pick_zoom_shared_screen_window(&raw);
        ZoomWindowsSnapshot {
            windows: sort_zoom_windows_for_menu(&raw),
            shared_screen_window_id: shared.map(|w| w.window_id),
        }
    }

    pub async fn toggle_sound_mode_hotkey(&self) {
        let next_mode = match self.core.lock().playback.get_sound_mode() {
            SoundMode::Mute => SoundMode::Mix,
            SoundMode::Mix => SoundMode::Bgm,
            SoundMode::Bgm => SoundMode::Mute,
        };
        let (running, paused) = {
            let mut g = self.core.lock();
            g.playback.set_sound_mode(next_mode, None);
            g.save_settings_now();
            (g.running, g.paused)
        };
        self.sync_native_mute_from_playback().await;
        self.broadcast_state();
        if next_mode == SoundMode::Bgm {
            if !paused {
                self.ensure_ai_vocal_separator_ready().await;
            }
        } else {
            let mut vs = self.vocal_separator.lock();
            if running {
                vs.reset();
            } else {
                vs.stop();
            }
        }
    }

    pub async fn toggle_translation_hotkey(&self) {
        let (running, starting) = {
            let g = self.core.lock();
            (g.running, g.starting_personal)
        };
        if running {
            self.stop_pipeline(true).await;
            return;
        }
        if starting {
            return;
        }
        let Ok((available, remembered)) = self.list_apps_with_cache().await else {
            return;
        };
        let (sel_pid, mode, vmode, lang) = {
            let g = self.core.lock();
            if g.running || g.starting_personal {
                return;
            }
            (
                g.selected_pid,
                g.engine_mode.clone(),
                g.view_mode.clone(),
                g.target_language,
            )
        };
        let source = sel_pid
            .and_then(|p| available.iter().find(|a| a.pid == p).cloned())
            .or(remembered);
        let Some(src) = source else {
            if mode == "room" && vmode == "audio" {
                if let Err(e) = self.start_pipeline(0, "Shared audio".to_string(), lang).await {
                    self.emit_toast("error", &e);
                }
                return;
            }
            self.emit_toast("warn", "Open your audio source or choose another app.");
            return;
        };
        self.remember_capture(
            Some(RememberedApp {
                name: src.name.clone(),
                bundle_id: src.bundle_id.clone(),
            }),
            None,
            None,
            None,
        );
        if let Err(e) = self.start_pipeline(src.pid, src.name, lang).await {
            self.emit_toast("error", &e);
        }
    }

    pub fn get_default_tts_speed(&self) -> f64 {
        let s = self.core.lock().settings.tts_speed;
        if s.is_finite() { s } else { DEFAULT_TTS_SPEED }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_core_state() -> CoreState {
        CoreState {
            settings: PersistedSettings::default(),
            target_language: SupportedLanguage::En,
            server_credentials: None,
            use_server: false,
            engine_mode: "local".to_string(),
            configured_room_invite: None,
            configured_room_languages: Vec::new(),
            active_run_mode: None,
            starting_personal: false,
            running: true,
            paused: false,
            pause_transitioning: false,
            switching_app: false,
            session_seq: 1,
            pause_seq: 1,
            switch_app_seq: 0,
            lang_switch_seq: 0,
            selected_pid: Some(1000),
            selected_app_name: Some("Google Chrome".to_string()),
            connection_state: "connected".to_string(),
            current_tap_format: None,
            latest_telemetry: None,
            playback: PlaybackController::default(),
            cinema_original_voice: false,
            pinned: false,
            view_mode: "sticky".to_string(),
            sync_mode_enabled: true,
            compact_bounds: (720.0, 300.0),
            cinema_bounds: None,
            hardware_tier: "high".to_string(),
            resource_dir: None,
            app_icon_cache: HashMap::new(),
            youtube_run_id: Some(1),
            youtube_pid: Some(1000),
            active_native_capture_pid: None,
            active_native_capture_window_id: None,
            latest_native_content_rect: None,
            latest_browser_geometry: None,
            latest_tracked_windows: None,
            last_tracked_target_key: String::new(),
            last_overlay_bounds: None,
            last_full_visible_bounds: None,
            last_overlay_visible: false,
            last_overlay_interactive: false,
            last_overlay_fullscreen: false,
            last_overlay_layout_json: String::new(),
            desired_overlay_visible: false,
            desired_overlay_bounds: None,
            desired_overlay_interactive: false,
            desired_overlay_fullscreen: false,
            desired_overlay_layout: None,
            last_emitted_overlay_layout_json: String::new(),
            pending_hide_main_for_sticky: false,
            main_window_focused: false,
            sticky_hover_peeking: false,
            sticky_peek_outside_since_ms: 0,
            sticky_top_bar_hovered: false,
            sticky_top_bar_outside_since_ms: 0,
            sticky_intro_until_ms: 0,
            has_shown_overlay_this_run: false,
            last_video_visible_at_ms: 0,
            last_auto_follow_tab_at_ms: 0,
            pipeline: None,
            pipeline_generation: 0,
            raw_pass_batch: RawPassBatch {
                chunks: Vec::new(),
                last_flush_ms: 0,
            },
        }
    }

    fn make_layout(visible: bool, occluded: bool) -> OverlayLayoutPayload {
        OverlayLayoutPayload {
            visible,
            occluded,
            crop: FULL_CROP,
            hover_peeking: false,
            top_bar_visible: false,
            floating_bar_only: false,
            is_fullscreen: false,
            window_attached: false,
            content_cropped: false,
        }
    }

    #[test]
    fn sticky_reconciler_coalesces_bursts_and_never_resurrects_window_after_occlusion() {
        let mut core = test_core_state();
        let seq = AtomicU64::new(0);
        let bounds = ScreenBox {
            x: 160.0,
            y: 120.0,
            width: 1280.0,
            height: 720.0,
        };

        // Step 1: Sticky becomes visible for the first time (marks main window hide pending)
        let vis_payload = make_layout(true, false);
        core.desired_overlay_visible = true;
        core.desired_overlay_bounds = Some(bounds);
        core.desired_overlay_layout = Some(vis_payload.clone());
        core.last_overlay_layout_json = serde_json::to_string(&vis_payload).unwrap();
        core.pending_hide_main_for_sticky = true;
        let seq1 = seq.fetch_add(1, Ordering::AcqRel) + 1;

        // Step 2: Before main thread runs seq1, bounds shift slightly (seq2) -> seq1 is skipped,
        // yet pending_hide_main_for_sticky + need_show + new bounds are ALL preserved for seq2!
        let bounds2 = ScreenBox { x: 164.0, ..bounds };
        core.desired_overlay_bounds = Some(bounds2);
        let seq2 = seq.fetch_add(1, Ordering::AcqRel) + 1;

        assert_ne!(seq.load(Ordering::Acquire), seq1);
        assert_eq!(seq.load(Ordering::Acquire), seq2);
        let d2 = core.take_sticky_reconcile_diff(false);
        assert!(d2.want_visible);
        assert!(d2.need_show);
        assert!(d2.hide_main);
        assert_eq!(d2.bounds_to_apply, Some(bounds2));
        assert_eq!(d2.layout_to_emit.as_ref().map(|p| (p.visible, p.occluded)), Some((true, false)));

        // Step 3: Race! Chrome windows.onFocusChanged sends visible=true (seq3), then 1ms later
        // window_tracker reports Space App Vibing occluding Chrome (seq4).
        let seq3 = seq.fetch_add(1, Ordering::AcqRel) + 1;
        let occ_payload = make_layout(false, true);
        core.desired_overlay_visible = false;
        core.desired_overlay_bounds = None;
        core.desired_overlay_layout = Some(occ_payload.clone());
        core.last_overlay_layout_json = serde_json::to_string(&occ_payload).unwrap();
        let seq4 = seq.fetch_add(1, Ordering::AcqRel) + 1;

        // Superseded seq3 does NOT run; only seq4 runs and MUST hide the window + emit occluded=true
        assert_ne!(seq.load(Ordering::Acquire), seq3);
        assert_eq!(seq.load(Ordering::Acquire), seq4);
        let d4 = core.take_sticky_reconcile_diff(false);
        assert!(!d4.want_visible);
        assert!(!d4.need_show);
        assert!(d4.need_hide);
        assert_eq!(d4.layout_to_emit.as_ref().map(|p| (p.visible, p.occluded)), Some((false, true)));
        assert!(!core.last_overlay_visible);

        // Step 4: Un-occlude -> cleanly transitions back to visible=true with need_show=true
        core.desired_overlay_visible = true;
        core.desired_overlay_bounds = Some(bounds2);
        core.desired_overlay_layout = Some(vis_payload.clone());
        core.last_overlay_layout_json = serde_json::to_string(&vis_payload).unwrap();
        let d5 = core.take_sticky_reconcile_diff(false);
        assert!(d5.want_visible);
        assert!(d5.need_show);
        assert!(!d5.need_hide);
        assert_eq!(d5.layout_to_emit.as_ref().map(|p| (p.visible, p.occluded)), Some((true, false)));
    }
}
