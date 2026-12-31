pub mod audio;
pub mod commands;
pub mod config;
pub mod media_channel;
pub mod overlay;
pub mod permissions;
pub mod share;
pub mod soniox;
pub mod state;
pub mod tts;
pub mod updater;
pub mod usage;
pub mod video;

use crate::state::AppState;
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

fn load_workspace_dotenv() {
    let _ = dotenvy::dotenv();
    if let Ok(cwd) = std::env::current_dir() {
        let parent_env = cwd.join("../.env");
        if parent_env.is_file() {
            let _ = dotenvy::from_path(parent_env);
        }
    }
}

fn register_global_shortcuts(app: &tauri::AppHandle) {
    let mod_key = if cfg!(target_os = "macos") {
        Modifiers::SUPER | Modifiers::SHIFT
    } else {
        Modifiers::CONTROL | Modifiers::SHIFT
    };

    let sc_toggle = Shortcut::new(Some(mod_key), Code::KeyT);
    let sc_mute = Shortcut::new(Some(mod_key), Code::KeyM);
    let sc_overlay = Shortcut::new(Some(mod_key), Code::KeyO);

    let gs = app.global_shortcut();
    let _ = gs.on_shortcut(sc_toggle, |app_handle, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            let st = app_handle.state::<AppState>().inner().clone();
            tauri::async_runtime::spawn(async move {
                st.toggle_translation_hotkey().await;
            });
        }
    });
    let _ = gs.on_shortcut(sc_mute, |app_handle, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            let st = app_handle.state::<AppState>().inner().clone();
            tauri::async_runtime::spawn(async move {
                st.toggle_sound_mode_hotkey().await;
            });
        }
    });
    if cfg!(target_os = "macos") {
        let _ = gs.on_shortcut(sc_overlay, |app_handle, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                let st = app_handle.state::<AppState>().inner().clone();
                let next = if st.core.lock().view_mode == "sticky" {
                    "cinema"
                } else {
                    "sticky"
                };
                st.apply_view_mode(next);
            }
        });
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    load_workspace_dotenv();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let state = AppState::new(app.handle().clone());
            app.manage(state);
            app.manage(updater::UpdaterState::new());

            if let Some(main_win) = app.get_webview_window("main") {
                if let Ok(Some(mon)) = main_win.current_monitor() {
                    let scale = mon.scale_factor();
                    let wa = mon.work_area();
                    overlay::set_window_logical_bounds(
                        &main_win,
                        video::window_capture::ScreenBox {
                            x: wa.position.x as f64 / scale,
                            y: wa.position.y as f64 / scale,
                            width: wa.size.width as f64 / scale,
                            height: wa.size.height as f64 / scale,
                        },
                    );
                }
                let handle = app.handle().clone();
                main_win.on_window_event(move |ev| {
                    if let WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed = ev {
                        handle.state::<AppState>().emergency_fail_safe_cleanup();
                    }
                });
            }

            register_global_shortcuts(app.handle());

            // Start the local browser extension bridge immediately at app launch so
            // Chrome/Edge extensions stay connected before the user opens the source picker.
            {
                let st = app.state::<AppState>().inner().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = st.ensure_browser_bridge(None).await;
                });
            }

            // Schedule startup + 30-minute periodic update checks in packaged builds.
            updater::spawn_periodic_update_checks(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_media_ws_endpoint,
            commands::attach_media_channel,
            commands::attach_video_channel,
            commands::sticky_sync_state,
            commands::sticky_sync_delay,
            commands::sticky_action,
            commands::get_state,
            commands::list_apps,
            commands::remember_capture,
            commands::set_translation_server,
            commands::set_room_invite,
            commands::rooms_get_state,
            commands::rooms_create,
            commands::rooms_copy_link,
            commands::copy_text,
            commands::rooms_end,
            commands::list_zoom_windows,
            commands::start_native_video,
            commands::stop_native_video,
            commands::ensure_browser_bridge,
            commands::start_youtube_video,
            commands::select_browser_tab,
            commands::refresh_browser_tabs,
            commands::stop_youtube_video,
            commands::set_view_mode,
            commands::prewarm_for_app,
            commands::switch_app,
            commands::start_translation,
            commands::stop_translation,
            commands::set_paused,
            commands::set_target_language,
            commands::set_sound_mode,
            commands::set_original_volume,
            commands::set_play_translated_voice,
            commands::set_backlog_speed_boost,
            commands::set_multi_speaker_voices,
            commands::set_credentials,
            commands::toggle_pin,
            commands::get_usage_snapshot,
            commands::reset_usage,
            commands::open_billing_page,
            commands::get_permissions,
            commands::request_permission,
            commands::open_permission_settings,
            updater::get_app_version,
            updater::get_update_state,
            updater::check_for_updates,
            updater::download_and_install_update,
            updater::relaunch_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Live Translator");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            if let Some(updater_state) = app_handle.try_state::<updater::UpdaterState>() {
                updater_state.signal_shutdown();
            }
            let _ = app_handle.global_shortcut().unregister_all();
            app_handle.state::<AppState>().emergency_fail_safe_cleanup();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            let st = app_handle.state::<AppState>();
            let was_sticky = st.core.lock().view_mode == "sticky";
            if let Some(main_win) = app_handle.get_webview_window("main") {
                if was_sticky && !main_win.is_visible().unwrap_or(false) {
                    st.apply_view_mode("cinema");
                } else {
                    let _ = main_win.show();
                    let _ = main_win.set_focus();
                }
            }
        }
        _ => {}
    });
}
