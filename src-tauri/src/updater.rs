use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::GlobalShortcutExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

pub const UPDATE_STATE_EVENT: &str = "desktop:update-state";
pub const UPDATE_URL_OVERRIDE_ENV: &str = "LIVE_TRANSLATOR_UPDATE_URL";
const INITIAL_UPDATE_CHECK_DELAY: Duration = Duration::from_secs(10);
const UPDATE_CHECK_INTERVAL: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateState {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

impl Default for DesktopUpdateState {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            version: None,
            body: None,
            progress_percent: None,
            error_message: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

struct DownloadedUpdate {
    update: Update,
    bytes: Vec<u8>,
}

pub struct UpdaterState {
    state: Arc<Mutex<DesktopUpdateState>>,
    in_flight: Arc<AtomicBool>,
    downloaded: Arc<Mutex<Option<DownloadedUpdate>>>,
    shutdown: Arc<AtomicBool>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self::new()
    }
}

impl UpdaterState {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(DesktopUpdateState::default())),
            in_flight: Arc::new(AtomicBool::new(false)),
            downloaded: Arc::new(Mutex::new(None)),
            shutdown: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn signal_shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
    }

    pub fn snapshot(&self) -> DesktopUpdateState {
        self.state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

fn set_update_state(
    app: &AppHandle,
    slot: &Arc<Mutex<DesktopUpdateState>>,
    next: DesktopUpdateState,
) {
    if let Ok(mut guard) = slot.lock() {
        *guard = next.clone();
    }
    let _ = app.emit(UPDATE_STATE_EVENT, &next);
}

fn configured_updater_endpoints(app: &AppHandle) -> Vec<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|cfg| cfg.get("endpoints"))
        .and_then(|eps| eps.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub fn resolve_updater_endpoints(
    current_version: &str,
    configured_endpoints: &[String],
    override_url: Option<&str>,
) -> Vec<Url> {
    if let Some(raw) = override_url {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            if let Ok(parsed) = Url::parse(trimmed) {
                return vec![parsed];
            }
        }
    }

    let is_prerelease = current_version.contains('-');
    configured_endpoints
        .iter()
        .filter_map(|raw| {
            let candidate = if is_prerelease && raw.contains("@latest/") {
                raw.replacen("@latest/", "@beta/", 1)
            } else {
                raw.clone()
            };
            Url::parse(candidate.trim()).ok()
        })
        .collect()
}

fn build_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let version = app.package_info().version.to_string();
    let configured = configured_updater_endpoints(app);
    let override_url = std::env::var(UPDATE_URL_OVERRIDE_ENV).ok();
    let endpoints = resolve_updater_endpoints(&version, &configured, override_url.as_deref());
    if !endpoints.is_empty() {
        app.updater_builder()
            .endpoints(endpoints)
            .map_err(|e| e.to_string())?
            .build()
            .map_err(|e| e.to_string())
    } else {
        app.updater().map_err(|e| e.to_string())
    }
}

fn prepare_for_restart(app: &AppHandle) {
    if let Some(updater) = app.try_state::<UpdaterState>() {
        updater.signal_shutdown();
    }
    let _ = app.global_shortcut().unregister_all();
    if let Some(state) = app.try_state::<AppState>() {
        state.emergency_fail_safe_cleanup();
    }
}

pub async fn run_update_check_flow(app: AppHandle) -> UpdateCheckResult {
    let Some(state) = app.try_state::<UpdaterState>() else {
        return UpdateCheckResult {
            available: false,
            version: None,
            body: None,
        };
    };

    if state
        .in_flight
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        let current = state.snapshot();
        return UpdateCheckResult {
            available: matches!(
                current.status.as_str(),
                "available" | "downloading" | "downloaded"
            ),
            version: current.version,
            body: current.body,
        };
    }

    let state_slot = state.state.clone();
    let in_flight = state.in_flight.clone();
    let downloaded_slot = state.downloaded.clone();

    set_update_state(
        &app,
        &state_slot,
        DesktopUpdateState {
            status: "checking".to_string(),
            ..Default::default()
        },
    );

    let updater = match build_updater(&app) {
        Ok(u) => u,
        Err(err) => {
            eprintln!("[updater] unavailable: {err}");
            set_update_state(
                &app,
                &state_slot,
                DesktopUpdateState {
                    status: "error".to_string(),
                    error_message: Some(err),
                    ..Default::default()
                },
            );
            in_flight.store(false, Ordering::SeqCst);
            return UpdateCheckResult {
                available: false,
                version: None,
                body: None,
            };
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let version = update.version.clone();
            let body = update.body.clone();
            eprintln!("[updater] update available: v{version}");
            set_update_state(
                &app,
                &state_slot,
                DesktopUpdateState {
                    status: "available".to_string(),
                    version: Some(version.clone()),
                    body: body.clone(),
                    progress_percent: Some(0),
                    error_message: None,
                },
            );

            // Auto-download in the background and stream progress to the UI.
            let app_dl = app.clone();
            let version_dl = version.clone();
            let body_dl = body.clone();
            tauri::async_runtime::spawn(async move {
                let mut downloaded_bytes: u64 = 0;
                let mut last_pct: u8 = 0;
                set_update_state(
                    &app_dl,
                    &state_slot,
                    DesktopUpdateState {
                        status: "downloading".to_string(),
                        version: Some(version_dl.clone()),
                        body: body_dl.clone(),
                        progress_percent: Some(0),
                        error_message: None,
                    },
                );

                let app_prog = app_dl.clone();
                let slot_prog = state_slot.clone();
                let ver_prog = version_dl.clone();
                let body_prog = body_dl.clone();
                let dl_result = update
                    .download(
                        move |chunk_len, content_len| {
                            downloaded_bytes = downloaded_bytes.saturating_add(chunk_len as u64);
                            if let Some(total) = content_len.filter(|&t| t > 0) {
                                let pct = ((downloaded_bytes.saturating_mul(100)) / total)
                                    .min(100) as u8;
                                if pct != last_pct {
                                    last_pct = pct;
                                    set_update_state(
                                        &app_prog,
                                        &slot_prog,
                                        DesktopUpdateState {
                                            status: "downloading".to_string(),
                                            version: Some(ver_prog.clone()),
                                            body: body_prog.clone(),
                                            progress_percent: Some(pct),
                                            error_message: None,
                                        },
                                    );
                                }
                            }
                        },
                        || {},
                    )
                    .await;

                match dl_result {
                    Ok(bytes) => {
                        if let Ok(mut dl_guard) = downloaded_slot.lock() {
                            *dl_guard = Some(DownloadedUpdate { update, bytes });
                        }
                        set_update_state(
                            &app_dl,
                            &state_slot,
                            DesktopUpdateState {
                                status: "downloaded".to_string(),
                                version: Some(version_dl),
                                body: body_dl,
                                progress_percent: Some(100),
                                error_message: None,
                            },
                        );
                    }
                    Err(err) => {
                        eprintln!("[updater] download failed: {err}");
                        set_update_state(
                            &app_dl,
                            &state_slot,
                            DesktopUpdateState {
                                status: "error".to_string(),
                                version: Some(version_dl),
                                body: body_dl,
                                progress_percent: None,
                                error_message: Some(err.to_string()),
                            },
                        );
                    }
                }
                in_flight.store(false, Ordering::SeqCst);
            });

            UpdateCheckResult {
                available: true,
                version: Some(version),
                body,
            }
        }
        Ok(None) => {
            set_update_state(
                &app,
                &state_slot,
                DesktopUpdateState {
                    status: "not-available".to_string(),
                    ..Default::default()
                },
            );
            in_flight.store(false, Ordering::SeqCst);
            UpdateCheckResult {
                available: false,
                version: None,
                body: None,
            }
        }
        Err(err) => {
            eprintln!("[updater] check failed: {err}");
            set_update_state(
                &app,
                &state_slot,
                DesktopUpdateState {
                    status: "error".to_string(),
                    error_message: Some(err.to_string()),
                    ..Default::default()
                },
            );
            in_flight.store(false, Ordering::SeqCst);
            UpdateCheckResult {
                available: false,
                version: None,
                body: None,
            }
        }
    }
}

pub fn spawn_periodic_update_checks(app: AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let Some(state) = app.try_state::<UpdaterState>() else {
        return;
    };
    let shutdown = state.shutdown.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(INITIAL_UPDATE_CHECK_DELAY).await;
        if shutdown.load(Ordering::SeqCst) {
            return;
        }
        let _ = run_update_check_flow(app.clone()).await;

        let mut interval = tokio::time::interval(UPDATE_CHECK_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        loop {
            interval.tick().await;
            if shutdown.load(Ordering::SeqCst) {
                break;
            }
            let _ = run_update_check_flow(app.clone()).await;
        }
    });
}

#[tauri::command]
pub fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub fn get_update_state(state: State<'_, UpdaterState>) -> DesktopUpdateState {
    state.snapshot()
}

#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> UpdateCheckResult {
    run_update_check_flow(app).await
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<(), String> {
    let cached = state
        .downloaded
        .lock()
        .ok()
        .and_then(|mut g| g.take());

    if let Some(downloaded) = cached {
        downloaded
            .update
            .install(downloaded.bytes)
            .map_err(|e| e.to_string())?;
        prepare_for_restart(&app);
        app.restart();
    }

    if state.in_flight.load(Ordering::SeqCst) {
        return Err("An update check or download is already in progress.".to_string());
    }

    let updater = build_updater(&app)?;
    if let Some(update) = updater.check().await.map_err(|e| e.to_string())? {
        let version = update.version.clone();
        let body = update.body.clone();
        let slot = state.state.clone();
        set_update_state(
            &app,
            &slot,
            DesktopUpdateState {
                status: "downloading".to_string(),
                version: Some(version.clone()),
                body: body.clone(),
                progress_percent: Some(0),
                error_message: None,
            },
        );
        let mut downloaded_bytes: u64 = 0;
        let mut last_pct: u8 = 0;
        let app_prog = app.clone();
        let slot_prog = slot.clone();
        let ver_prog = version.clone();
        let body_prog = body.clone();
        update
            .download_and_install(
                move |chunk_len, content_len| {
                    downloaded_bytes = downloaded_bytes.saturating_add(chunk_len as u64);
                    if let Some(total) = content_len.filter(|&t| t > 0) {
                        let pct = ((downloaded_bytes.saturating_mul(100)) / total).min(100) as u8;
                        if pct != last_pct {
                            last_pct = pct;
                            set_update_state(
                                &app_prog,
                                &slot_prog,
                                DesktopUpdateState {
                                    status: "downloading".to_string(),
                                    version: Some(ver_prog.clone()),
                                    body: body_prog.clone(),
                                    progress_percent: Some(pct),
                                    error_message: None,
                                },
                            );
                        }
                    }
                },
                || {},
            )
            .await
            .map_err(|e| e.to_string())?;
        set_update_state(
            &app,
            &slot,
            DesktopUpdateState {
                status: "downloaded".to_string(),
                version: Some(version),
                body,
                progress_percent: Some(100),
                error_message: None,
            },
        );
        prepare_for_restart(&app);
        app.restart();
    }
    Ok(())
}

#[tauri::command]
pub fn relaunch_app(app: AppHandle) {
    prepare_for_restart(&app);
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_url_takes_precedence_over_configured_endpoints() {
        let configured = vec![
            "https://github.com/example/live-translate/releases/latest/download/updater.json"
                .to_string(),
        ];
        let urls = resolve_updater_endpoints(
            "1.1.3",
            &configured,
            Some("http://127.0.0.1:4123/updater.json"),
        );
        assert_eq!(urls.len(), 1);
        assert_eq!(urls[0].as_str(), "http://127.0.0.1:4123/updater.json");
    }

    #[test]
    fn stable_version_keeps_configured_endpoint() {
        let configured = vec![
            "https://cdn.example.com/@org/live-translator@latest/updater.json".to_string(),
        ];
        let urls = resolve_updater_endpoints("1.2.0", &configured, None);
        assert_eq!(urls.len(), 1);
        assert_eq!(
            urls[0].as_str(),
            "https://cdn.example.com/@org/live-translator@latest/updater.json"
        );
    }

    #[test]
    fn prerelease_version_switches_npm_latest_tag_to_beta() {
        let configured = vec![
            "https://cdn.example.com/@org/live-translator@latest/updater.json".to_string(),
        ];
        let urls = resolve_updater_endpoints("1.2.0-beta.1", &configured, None);
        assert_eq!(urls.len(), 1);
        assert_eq!(
            urls[0].as_str(),
            "https://cdn.example.com/@org/live-translator@beta/updater.json"
        );
    }

    #[test]
    fn github_releases_endpoint_preserved_across_versions() {
        let configured = vec![
            "https://github.com/example/live-translate/releases/latest/download/updater.json"
                .to_string(),
        ];
        for ver in ["1.1.3", "1.2.0-rc.1"] {
            let urls = resolve_updater_endpoints(ver, &configured, None);
            assert_eq!(urls.len(), 1);
            assert_eq!(urls[0].as_str(), configured[0]);
        }
    }

    #[test]
    fn default_update_state_serializes_cleanly_to_camel_case() {
        let json = serde_json::to_value(DesktopUpdateState::default()).unwrap();
        assert_eq!(json, serde_json::json!({ "status": "idle" }));

        let downloading = DesktopUpdateState {
            status: "downloading".to_string(),
            version: Some("1.2.0".to_string()),
            body: Some("Bug fixes".to_string()),
            progress_percent: Some(42),
            error_message: None,
        };
        let dl_json = serde_json::to_value(downloading).unwrap();
        assert_eq!(
            dl_json,
            serde_json::json!({
                "status": "downloading",
                "version": "1.2.0",
                "body": "Bug fixes",
                "progressPercent": 42
            })
        );
    }
}
