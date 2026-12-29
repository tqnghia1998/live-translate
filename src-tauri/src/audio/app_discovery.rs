use crate::config::RememberedApp;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub pid: u32,
    pub name: String,
    #[serde(default)]
    pub bundle_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    #[serde(default)]
    pub is_producing_audio: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_muted: Option<bool>,
    #[serde(default)]
    pub audio_child_pids: Vec<u32>,
    #[serde(default)]
    pub window_ids: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_data_url: Option<String>,
}

pub fn resolve_native_binary_path(resource_dir: Option<&Path>, binary_name: &str) -> Option<PathBuf> {
    if let Some(res) = resource_dir {
        let candidate = res.join("native").join("bin").join(binary_name);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for base in [cwd.as_path(), cwd.parent().unwrap_or(cwd.as_path())] {
            let candidate = base.join("native").join("bin").join(binary_name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [
                dir.join("native").join("bin").join(binary_name),
                dir.join("../Resources/native/bin").join(binary_name),
                dir.join("../../native/bin").join(binary_name),
            ] {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

pub fn resolve_audio_tap_binary(resource_dir: Option<&Path>) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let name = "coreaudio_tap";
    #[cfg(target_os = "windows")]
    let name = "wasapi_loopback.exe";
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let name = "coreaudio_tap";
    resolve_native_binary_path(resource_dir, name)
}

pub async fn list_audio_apps(
    resource_dir: Option<&Path>,
    include_icons: bool,
) -> Result<Vec<AppInfo>, String> {
    let bin = resolve_audio_tap_binary(resource_dir).ok_or_else(|| {
        "Native audio helper not found. Run `npm run build` to compile it.".to_string()
    })?;
    let mut cmd = Command::new(&bin);
    cmd.arg("--list-apps");
    if !include_icons && cfg!(target_os = "macos") {
        cmd.arg("--no-icons");
    }
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to launch native audio helper: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Native audio helper failed: {}", err.trim()));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: Vec<AppInfo> = serde_json::from_str(stdout.trim())
        .map_err(|e| format!("Invalid app list JSON from native helper: {e}"))?;
    Ok(parsed)
}

pub fn find_remembered_app(apps: &[AppInfo], saved: Option<&RememberedApp>) -> Option<AppInfo> {
    let saved = saved?;
    let matches: Vec<&AppInfo> = apps
        .iter()
        .filter(|app| {
            if !saved.bundle_id.is_empty() {
                app.bundle_id == saved.bundle_id
            } else {
                app.bundle_id.is_empty() && app.name == saved.name
            }
        })
        .collect();
    if matches.len() <= 1 {
        return matches.first().copied().cloned();
    }
    let playing: Vec<&AppInfo> = matches
        .iter()
        .copied()
        .filter(|app| app.is_producing_audio)
        .collect();
    if saved.bundle_id.is_empty() {
        return if playing.len() == 1 {
            Some(playing[0].clone())
        } else {
            None
        };
    }
    playing
        .first()
        .copied()
        .or_else(|| matches.first().copied())
        .cloned()
}
