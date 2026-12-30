use crate::audio::app_discovery::AppInfo;
use crate::audio::playback::{PlaybackSettings, SoundMode};
use crate::config::{
    clamp_tts_speed, is_supported_browser_bundle_id, normalize_inworld_model,
    normalize_translation_terms, RememberedApp, SupportedLanguage, TranslationTerm, TtsProvider,
    MAX_TRANSLATION_TERMS,
};
use crate::overlay::STICKY_WINDOW_LABEL;
use crate::share::desktop_rooms::RoomSnapshot;
use crate::share::protocol::{parse_server_base_url, read_invite, validate_server_credentials};
use crate::state::{ActivePipeline, AppState, RoomInviteSummary, TranslatorStateSnapshot, ZoomWindowsSnapshot};
use crate::usage::UsageSnapshot;
use crate::video::window_capture::NativeVideoMeta;
use crate::video::youtube_capture::YoutubeTabState;
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Emitter, Manager, State, Window};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

static PIPELINE_SETTINGS_UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppsListResult {
    pub apps: Vec<AppInfo>,
    pub remembered: Option<AppInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialsResult {
    pub has_credentials: bool,
    pub provider_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinResult {
    pub pinned: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetTranslationServerParams {
    pub origin: Option<String>,
    pub token: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetRoomInviteParams {
    pub invite: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabUrlUpdate {
    pub browser: String,
    pub url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RememberCaptureParams {
    pub app: Option<RememberedApp>,
    pub chrome_preset: Option<String>,
    pub zoom_preset: Option<String>,
    pub browser_tab_url: Option<BrowserTabUrlUpdate>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartNativeVideoParams {
    pub pid: u32,
    pub window_id: Option<u32>,
    pub require_window: Option<bool>,
    pub detect_content_rect: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartYoutubeVideoParams {
    pub pid: u32,
    pub run_id: i64,
    pub browser: Option<String>,
    pub tab_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserOnlyParams {
    pub browser: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectBrowserTabParams {
    pub browser: Option<String>,
    pub tab_id: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopYoutubeParams {
    pub keep_bridge: Option<bool>,
    pub browser: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppTargetParams {
    pub pid: u32,
    pub app_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartTranslationParams {
    pub pid: u32,
    pub app_name: String,
    pub target_language: SupportedLanguage,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCredentialsParams {
    pub api_key: Option<String>,
    pub tts_provider: Option<TtsProvider>,
    pub inworld_api_key: Option<String>,
    pub inworld_model: Option<String>,
    pub tts_speed: Option<f64>,
    pub translation_terms: Option<Vec<TranslationTerm>>,
}

#[tauri::command]
pub async fn get_media_ws_endpoint(
    state: State<'_, AppState>,
) -> Result<crate::media_channel::MediaWsEndpoint, String> {
    state.media.ensure_ws_server().await
}

#[tauri::command]
pub fn attach_media_channel(
    window: Window,
    state: State<'_, AppState>,
    channel: Channel<InvokeResponseBody>,
) {
    state.media.register_audio(window.label().to_string(), channel);
}

#[tauri::command]
pub fn attach_video_channel(
    window: Window,
    state: State<'_, AppState>,
    channel: Channel<InvokeResponseBody>,
) {
    state.media.register_video(window.label().to_string(), channel);
}

#[tauri::command]
pub fn sticky_sync_state(state: State<'_, AppState>, payload: serde_json::Value) {
    let _ = state
        .app
        .emit_to(STICKY_WINDOW_LABEL, "sticky:state", payload);
}

#[tauri::command]
pub fn sticky_sync_delay(state: State<'_, AppState>, delay_ms: f64) {
    let _ = state
        .app
        .emit_to(STICKY_WINDOW_LABEL, "sticky:delay", delay_ms);
}

#[tauri::command]
pub fn sticky_action(state: State<'_, AppState>, payload: serde_json::Value) {
    if payload.get("type").and_then(|v| v.as_str()) == Some("ready") {
        let latest_layout = {
            let g = state.core.lock();
            if !g.last_overlay_layout_json.is_empty() {
                serde_json::from_str::<serde_json::Value>(&g.last_overlay_layout_json).ok()
            } else {
                None
            }
        };
        if let Some(layout) = latest_layout {
            let _ = state.app.emit_to(STICKY_WINDOW_LABEL, "overlay:layout", layout);
        }
    }
    let _ = state.app.emit_to("main", "sticky:action", payload);
}

#[tauri::command]
pub fn get_state(state: State<'_, AppState>) -> TranslatorStateSnapshot {
    state.core.lock().snapshot()
}

#[tauri::command]
pub async fn list_apps(state: State<'_, AppState>) -> Result<AppsListResult, String> {
    let (apps, remembered) = state.list_apps_with_cache().await?;
    Ok(AppsListResult { apps, remembered })
}

#[tauri::command]
pub fn remember_capture(state: State<'_, AppState>, update: RememberCaptureParams) {
    state.remember_capture(
        update.app,
        update.chrome_preset,
        update.zoom_preset,
        update.browser_tab_url.map(|b| (b.browser, b.url)),
    );
}

#[tauri::command]
pub async fn set_translation_server(
    state: State<'_, AppState>,
    params: SetTranslationServerParams,
) -> Result<(), String> {
    {
        let g = state.core.lock();
        if g.running || g.starting_personal {
            return Err("Stop translation before changing providers.".to_string());
        }
    }
    if !params.enabled && state.rooms.has_owned_room() {
        return Err("End your active room before switching connection mode.".to_string());
    }
    let origin = params.origin.unwrap_or_default().trim().to_string();
    let token = params.token.unwrap_or_default().trim().to_string();
    let existing = state.core.lock().server_credentials.clone();
    let next = if !origin.is_empty() || !token.is_empty() {
        let normalized = parse_server_base_url(&origin)?;
        let tok = if !token.is_empty() {
            token
        } else if existing.as_ref().map(|e| e.origin.as_str()) == Some(normalized.as_str()) {
            existing.as_ref().unwrap().token.clone()
        } else {
            String::new()
        };
        Some(validate_server_credentials(&normalized, &tok)?)
    } else if !params.enabled {
        None
    } else {
        existing
    };
    if params.enabled && next.is_none() {
        return Err("Enter the translation server address and access token.".to_string());
    }
    state.stop_pipeline(true).await;
    let prewarm_target = {
        let mut g = state.core.lock();
        g.server_credentials = next;
        g.latest_telemetry = None;
        g.use_server = params.enabled;
        g.engine_mode = if params.enabled {
            "server".to_string()
        } else {
            "local".to_string()
        };
        g.save_settings_now();
        if !params.enabled && !g.running && g.has_personal_credentials() {
            g.selected_pid
                .zip(g.selected_app_name.clone())
        } else {
            None
        }
    };
    state.broadcast_state();
    if let Some((pid, name)) = prewarm_target {
        let st = state.inner().clone();
        tauri::async_runtime::spawn(async move {
            st.prewarm_for_app(pid, name).await;
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn set_room_invite(
    state: State<'_, AppState>,
    params: SetRoomInviteParams,
) -> Result<Option<RoomInviteSummary>, String> {
    {
        let g = state.core.lock();
        if g.running || g.starting_personal {
            return Err("Stop translation before changing connection mode.".to_string());
        }
    }
    if params.enabled && state.rooms.has_owned_room() {
        return Err("End your active room before switching to Shared Audio.".to_string());
    }
    let raw_invite = params.invite.unwrap_or_default().trim().to_string();
    if !raw_invite.is_empty() {
        let parsed = read_invite(&raw_invite)?;
        let mut g = state.core.lock();
        g.target_language = parsed.language;
        g.configured_room_languages = vec![parsed.language];
        g.configured_room_invite = Some(parsed);
    } else if params.enabled && state.core.lock().configured_room_invite.is_none() {
        return Err("Paste a valid room invite link.".to_string());
    }

    if params.enabled {
        state.stop_pipeline(true).await;
        {
            let mut g = state.core.lock();
            g.latest_telemetry = None;
            g.engine_mode = "room".to_string();
            g.use_server = false;
            g.save_settings_now();
        }
        state.broadcast_state();
    } else {
        let changed = {
            let mut g = state.core.lock();
            if g.engine_mode == "room" {
                g.latest_telemetry = None;
                g.engine_mode = if g.server_credentials.is_some() && g.use_server {
                    "server".to_string()
                } else {
                    "local".to_string()
                };
                true
            } else {
                false
            }
        };
        if changed {
            state.broadcast_state();
        }
    }
    Ok(state.core.lock().room_invite_summary())
}

#[tauri::command]
pub fn rooms_get_state(state: State<'_, AppState>) -> RoomSnapshot {
    state.rooms.snapshot()
}

#[tauri::command]
pub async fn rooms_create(
    state: State<'_, AppState>,
    language: SupportedLanguage,
) -> Result<RoomSnapshot, String> {
    let (creds, terms) = {
        let g = state.core.lock();
        if g.running || g.starting_personal {
            return Err("Stop translation before creating a room.".to_string());
        }
        let creds = g
            .server_credentials
            .clone()
            .ok_or("Configure translation server access first.")?;
        let terms = normalize_translation_terms(&g.settings.translation_terms, MAX_TRANSLATION_TERMS);
        (creds, terms)
    };
    state.rooms.create(creds, vec![language], terms).await?;
    {
        let mut g = state.core.lock();
        g.target_language = language;
        g.latest_telemetry = None;
        g.use_server = true;
        g.engine_mode = "server".to_string();
        g.save_settings_now();
    }
    state.broadcast_state();
    Ok(state.rooms.snapshot())
}

#[tauri::command]
pub fn rooms_copy_link(state: State<'_, AppState>) -> Result<(), String> {
    let link = state.rooms.link()?;
    state
        .app
        .clipboard()
        .write_text(link)
        .map_err(|e| format!("Failed to copy room link: {e}"))
}

#[tauri::command]
pub fn copy_text(state: State<'_, AppState>, text: String) -> Result<(), String> {
    state
        .app
        .clipboard()
        .write_text(text)
        .map_err(|e| format!("Failed to copy text: {e}"))
}

#[tauri::command]
pub async fn rooms_end(state: State<'_, AppState>) -> Result<(), String> {
    let hosting_running = {
        let g = state.core.lock();
        g.active_run_mode.as_deref() == Some("room-host") && g.running
    };
    if hosting_running {
        state.stop_pipeline(true).await;
    }
    state.rooms.end_owned_room().await;
    state.broadcast_state();
    Ok(())
}

#[tauri::command]
pub fn resolve_window_for_app() -> Option<serde_json::Value> {
    // On macOS, native ScreenCaptureKit (`start_native_video`) handles all app windows directly.
    // On non-macOS, return None cleanly so MediaController falls back without crashing.
    None
}

#[tauri::command]
pub async fn list_zoom_windows(
    state: State<'_, AppState>,
    pid: u32,
) -> Result<ZoomWindowsSnapshot, String> {
    Ok(state.list_zoom_windows(pid).await)
}

#[tauri::command]
pub async fn start_native_video(
    state: State<'_, AppState>,
    params: StartNativeVideoParams,
) -> Result<NativeVideoMeta, String> {
    state
        .start_native_video(
            params.pid,
            params.window_id,
            params.require_window.unwrap_or(false),
            params.detect_content_rect.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub fn stop_native_video(state: State<'_, AppState>) {
    state.native_video.stop_capture();
    let should_sync = {
        let mut g = state.core.lock();
        if !g.paused {
            g.active_native_capture_pid = None;
            g.active_native_capture_window_id = None;
            g.latest_native_content_rect = None;
            g.view_mode == "sticky" && g.running
        } else {
            false
        }
    };
    let _ = state.app.emit("video:nativeContentRect", serde_json::Value::Null);
    if should_sync {
        state.sync_sticky_overlay_tracking();
    }
}

#[tauri::command]
pub async fn ensure_browser_bridge(
    state: State<'_, AppState>,
    params: Option<BrowserOnlyParams>,
) -> Result<YoutubeTabState, String> {
    state
        .ensure_browser_bridge(params.and_then(|p| p.browser))
        .await
}

#[tauri::command]
pub async fn start_youtube_video(
    state: State<'_, AppState>,
    params: StartYoutubeVideoParams,
) -> Result<YoutubeTabState, String> {
    state
        .start_youtube_video(params.pid, params.run_id, params.browser, params.tab_id)
        .await
}

#[tauri::command]
pub fn select_browser_tab(state: State<'_, AppState>, params: SelectBrowserTabParams) -> bool {
    if !state.core.lock().running || params.tab_id <= 0 {
        return false;
    }
    let valid_browser = params
        .browser
        .as_deref()
        .filter(|b| is_supported_browser_bundle_id(b));
    state.youtube.select_tab(params.tab_id, valid_browser)
}

#[tauri::command]
pub fn refresh_browser_tabs(
    state: State<'_, AppState>,
    params: Option<BrowserOnlyParams>,
) -> YoutubeTabState {
    let b = params.and_then(|p| p.browser);
    let valid_browser = b.as_deref().filter(|s| is_supported_browser_bundle_id(s));
    state.youtube.request_tabs(valid_browser);
    state.enrich_browser_tabs(state.youtube.get_tab_state(valid_browser))
}

#[tauri::command]
pub fn stop_youtube_video(state: State<'_, AppState>, params: Option<StopYoutubeParams>) {
    let keep = params.as_ref().and_then(|p| p.keep_bridge).unwrap_or(false);
    let browser = params.as_ref().and_then(|p| p.browser.as_deref());
    let valid_browser = browser.filter(|s| is_supported_browser_bundle_id(s));
    if keep {
        state.youtube.stop_tab(valid_browser);
        state.youtube.set_accept_frames(false);
    } else {
        state.youtube.stop();
    }
}

#[tauri::command]
pub fn set_sync_mode(state: State<'_, AppState>, enabled: bool) {
    if enabled && state.core.lock().view_mode == "sticky" {
        return;
    }
    state.apply_view_mode(if enabled { "cinema" } else { "audio" });
}

#[tauri::command]
pub fn set_view_mode(state: State<'_, AppState>, mode: String) -> String {
    if mode == "cinema" || mode == "sticky" || mode == "audio" {
        state.apply_view_mode(&mode);
    }
    state.core.lock().view_mode.clone()
}

#[tauri::command]
pub async fn prewarm_for_app(
    state: State<'_, AppState>,
    params: AppTargetParams,
) -> Result<(), String> {
    state.prewarm_for_app(params.pid, params.app_name).await;
    Ok(())
}

#[tauri::command]
pub async fn switch_app(
    state: State<'_, AppState>,
    params: AppTargetParams,
) -> Result<(), String> {
    state.switch_active_app(params.pid, params.app_name).await;
    Ok(())
}

#[tauri::command]
pub async fn start_translation(
    state: State<'_, AppState>,
    params: StartTranslationParams,
) -> Result<(), String> {
    state
        .start_pipeline(params.pid, params.app_name, params.target_language)
        .await
}

#[tauri::command]
pub async fn stop_translation(state: State<'_, AppState>) -> Result<(), String> {
    state.stop_pipeline(true).await;
    Ok(())
}

#[tauri::command]
pub async fn set_paused(state: State<'_, AppState>, paused: bool) -> Result<bool, String> {
    {
        let mut g = state.core.lock();
        if !g.running {
            return Ok(false);
        }
        if g.pause_transitioning {
            return Ok(g.paused);
        }
        g.pause_transitioning = true;
    }
    let res = if paused {
        state.pause_pipeline().await;
        Ok(())
    } else {
        state.resume_pipeline().await
    };
    let final_paused = {
        let mut g = state.core.lock();
        g.pause_transitioning = false;
        g.paused
    };
    res?;
    Ok(final_paused)
}

#[tauri::command]
pub async fn set_target_language(
    state: State<'_, AppState>,
    target_language: SupportedLanguage,
) -> Result<SupportedLanguage, String> {
    let (prev_lang, seq, start_sess, pipe_opt, early_ret) = {
        let mut g = state.core.lock();
        if g.target_language == target_language {
            return Ok(g.target_language);
        }
        let prev = g.target_language;
        g.lang_switch_seq += 1;
        let seq = g.lang_switch_seq;
        let start_sess = g.session_seq;

        if g.engine_mode == "server" && state.rooms.has_owned_room() {
            if let Some(ol) = state.rooms.snapshot().owned_language {
                if ol != target_language {
                    return Ok(g.target_language);
                }
            }
        }
        if g.engine_mode == "room" && g.configured_room_invite.is_some() {
            if !g.configured_room_languages.is_empty()
                && !g.configured_room_languages.contains(&target_language)
            {
                return Ok(g.target_language);
            }
            g.target_language = target_language;
            if let Some(ref mut ci) = g.configured_room_invite {
                ci.language = target_language;
            }
            let do_select =
                g.running && g.active_run_mode.as_deref() == Some("room") && !g.paused;
            drop(g);
            if do_select {
                let _ = state.rooms.select(target_language);
            }
            state.broadcast_state();
            return Ok(target_language);
        }

        g.target_language = target_language;
        g.save_settings_now();
        (prev, seq, start_sess, g.pipeline.clone(), false)
    };
    let _ = early_ret;
    state.broadcast_state();
    if let Some(p) = pipe_opt {
        if let Err(e) = p.set_target_language(target_language).await {
            let mut g = state.core.lock();
            if g.lang_switch_seq == seq && g.session_seq == start_sess && g.running {
                g.target_language = prev_lang;
                g.save_settings_now();
                drop(g);
                state.emit_toast("error", &format!("Language switch failed: {e}"));
            }
        }
    }
    state.broadcast_state();
    Ok(state.core.lock().target_language)
}

#[tauri::command]
pub async fn set_sound_mode(
    state: State<'_, AppState>,
    mode: String,
    bgm_volume: Option<f64>,
) -> Result<PlaybackSettings, String> {
    let (settings, running, paused) = {
        let mut g = state.core.lock();
        let s = g.playback.set_sound_mode(SoundMode::parse(&mode), bgm_volume);
        g.save_settings_now();
        (s, g.running, g.paused)
    };
    state.sync_native_mute_from_playback().await;
    state.broadcast_state();
    if settings.remove_voice_only {
        if !paused {
            let st = state.inner().clone();
            tauri::async_runtime::spawn(async move {
                st.ensure_ai_vocal_separator_ready().await;
            });
        }
    } else if running {
        state.vocal_separator.lock().reset();
    } else {
        state.vocal_separator.lock().stop();
    }
    Ok(settings)
}

#[tauri::command]
pub async fn set_original_muted(
    state: State<'_, AppState>,
    muted: bool,
) -> Result<PlaybackSettings, String> {
    let (settings, running) = {
        let mut g = state.core.lock();
        let s = g.playback.set_original_muted(muted);
        g.save_settings_now();
        (s, g.running)
    };
    if !settings.remove_voice_only {
        let mut vs = state.vocal_separator.lock();
        if running {
            vs.reset();
        } else {
            vs.stop();
        }
    }
    state.sync_native_mute_from_playback().await;
    state.broadcast_state();
    Ok(settings)
}

#[tauri::command]
pub async fn set_remove_voice_only(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<PlaybackSettings, String> {
    let (settings, running, paused) = {
        let mut g = state.core.lock();
        let s = g.playback.set_remove_voice_only(enabled);
        g.save_settings_now();
        (s, g.running, g.paused)
    };
    state.sync_native_mute_from_playback().await;
    state.broadcast_state();
    if enabled {
        if !paused {
            let st = state.inner().clone();
            tauri::async_runtime::spawn(async move {
                st.ensure_ai_vocal_separator_ready().await;
            });
        }
    } else if running {
        state.vocal_separator.lock().reset();
    } else {
        state.vocal_separator.lock().stop();
    }
    Ok(settings)
}

#[tauri::command]
pub async fn set_original_volume(
    state: State<'_, AppState>,
    volume: f64,
) -> Result<PlaybackSettings, String> {
    let settings = {
        let mut g = state.core.lock();
        let s = g.playback.set_original_volume(volume);
        g.save_settings_now();
        s
    };
    state.sync_native_mute_from_playback().await;
    state.broadcast_state();
    Ok(settings)
}

#[tauri::command]
pub fn set_play_translated_voice(state: State<'_, AppState>, enabled: bool) -> PlaybackSettings {
    let (settings, pipe_opt) = {
        let mut g = state.core.lock();
        let s = g.playback.set_play_translated_voice(enabled);
        (s, g.pipeline.clone())
    };
    if let Some(p) = pipe_opt {
        p.set_tts_enabled(enabled);
    }
    state.sync_cinema_original_voice();
    if !enabled {
        let _ = state.app.emit("audio:interrupted", ());
    }
    state.broadcast_state();
    settings
}

#[tauri::command]
pub fn set_backlog_speed_boost(state: State<'_, AppState>, boost: bool) {
    let (running, pipe_opt, base_speed) = {
        let g = state.core.lock();
        (g.running, g.pipeline.clone(), g.settings.tts_speed)
    };
    if !running {
        return;
    }
    if let Some(p) = pipe_opt {
        if boost {
            p.set_runtime_speed_override(Some(clamp_tts_speed(base_speed.max(1.3))));
        } else {
            p.set_runtime_speed_override(None);
        }
    }
}

#[tauri::command]
pub async fn set_multi_speaker_voices(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<bool, String> {
    let _update = PIPELINE_SETTINGS_UPDATE.lock().await;
    let (pipe_opt, cfg) = {
        let mut g = state.core.lock();
        g.settings.multi_speaker_voices = enabled;
        g.save_settings_now();
        (g.pipeline.clone(), g.soniox_endpoint_config())
    };
    if let Some(p) = pipe_opt {
        match p {
            ActivePipeline::Local(lp) => {
                if let Err(e) = lp.update_config(cfg, false).await {
                    state.emit_toast("error", &format!("Multi-speaker update failed: {e}"));
                }
            }
            ActivePipeline::Remote(rp) => {
                let _ = rp.update_config(None, Some(enabled), None);
            }
        }
    }
    state.broadcast_state();
    Ok(enabled)
}

#[tauri::command]
pub async fn set_credentials(
    state: State<'_, AppState>,
    params: SetCredentialsParams,
) -> Result<CredentialsResult, String> {
    let _update = PIPELINE_SETTINGS_UPDATE.lock().await;
    let (pipe_opt, mut cfg) = {
        let g = state.core.lock();
        (g.pipeline.clone(), g.soniox_endpoint_config())
    };
    let api_key = params.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty());
    let inworld_key = params.inworld_api_key.as_deref().map(str::trim).filter(|k| !k.is_empty());
    let inworld_model = params.inworld_model.as_deref().filter(|m| !m.trim().is_empty());
    let tts_speed = params.tts_speed.filter(|sp| sp.is_finite()).map(clamp_tts_speed);
    let translation_terms = params.translation_terms
        .map(|terms| normalize_translation_terms(&terms, MAX_TRANSLATION_TERMS));
    if let Some(key) = api_key {
        cfg.api_key = key.to_string();
    }
    if let Some(provider) = params.tts_provider {
        cfg.tts_provider = provider;
    }
    if let Some(key) = inworld_key {
        cfg.inworld_api_key = key.to_string();
    }
    if let Some(model) = inworld_model {
        cfg.inworld_model = normalize_inworld_model(model);
    }
    if let Some(speed) = tts_speed {
        cfg.tts_speed = speed;
    }
    if let Some(terms) = &translation_terms {
        cfg.translation_terms = terms.clone();
    }

    // Persist the requested settings only after the live pipeline accepts them.
    let warning = match &pipe_opt {
        Some(ActivePipeline::Local(lp)) => {
            lp.update_config(cfg.clone(), tts_speed.is_some())
                .await
                .map_err(|e| format!("Failed to apply settings: {e}"))?;
            None
        }
        Some(ActivePipeline::Remote(rp)) => rp.update_config(
            tts_speed,
            Some(cfg.multi_speaker_voices),
            translation_terms.clone(),
        ),
        None => None,
    };

    let (prewarm_target, res, usage_engine) = {
        let mut g = state.core.lock();
        let key_changed = g.settings.api_key.trim() != cfg.api_key.trim()
            || translation_terms
                .as_ref()
                .is_some_and(|terms| *terms != g.settings.translation_terms)
            || g.settings.tts_provider != cfg.tts_provider
            || g.settings.inworld_api_key.trim() != cfg.inworld_api_key.trim()
            || normalize_inworld_model(&g.settings.inworld_model) != cfg.inworld_model;
        g.settings.api_key = cfg.api_key;
        if let Some(terms) = translation_terms {
            g.settings.translation_terms = terms;
        }
        g.settings.tts_provider = cfg.tts_provider;
        g.settings.inworld_api_key = cfg.inworld_api_key;
        g.settings.inworld_model = cfg.inworld_model;
        if let Some(speed) = tts_speed {
            g.settings.tts_speed = speed;
        }
        g.save_settings_now();

        let prewarm_target = if g.pipeline.is_none()
            && !g.running
            && g.engine_mode == "local"
            && key_changed
            && g.has_personal_credentials()
        {
            g.selected_pid.zip(g.selected_app_name.clone())
        } else {
            None
        };

        let res = CredentialsResult {
            has_credentials: g.has_personal_credentials(),
            provider_label: g.provider_label(),
            warning,
        };
        let usage_engine = (g.settings.tts_provider, g.settings.inworld_model.clone());
        (prewarm_target, res, usage_engine)
    };

    state
        .usage
        .lock()
        .set_tts_engine(usage_engine.0, &usage_engine.1);

    if let Some((pid, name)) = prewarm_target {
        let st = state.inner().clone();
        tauri::async_runtime::spawn(async move {
            st.prewarm_for_app(pid, name).await;
        });
    }

    state.broadcast_state();
    Ok(res)
}

#[tauri::command]
pub fn toggle_pin(state: State<'_, AppState>) -> PinResult {
    let pinned = {
        let mut g = state.core.lock();
        g.pinned = !g.pinned;
        g.pinned
    };
    if let Some(win) = state.app.get_webview_window("main") {
        let _ = win.set_always_on_top(pinned);
    }
    state.broadcast_state();
    PinResult { pinned }
}

#[tauri::command]
pub fn get_usage_snapshot(state: State<'_, AppState>) -> UsageSnapshot {
    state.usage.lock().snapshot()
}

#[tauri::command]
pub fn reset_usage(state: State<'_, AppState>) -> UsageSnapshot {
    state.usage.lock().reset_all();
    let snap = state.usage.lock().snapshot();
    let _ = state.app.emit("translator:usage", &snap);
    snap
}

#[tauri::command]
pub fn open_billing_page(state: State<'_, AppState>) -> Result<(), String> {
    state
        .app
        .opener()
        .open_url("https://console.soniox.com", None::<&str>)
        .map_err(|e| format!("Failed to open billing page: {e}"))
}
