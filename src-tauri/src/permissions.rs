use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionStatus {
    Granted,
    Denied,
    NotDetermined,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionKind {
    SystemAudio,
    ScreenRecording,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsSnapshot {
    pub supported: bool,
    pub system_audio: PermissionStatus,
    pub screen_recording: PermissionStatus,
}

/// Maps macOS `TCCAccessPreflight` return values:
/// `0` = kTCCAccessPreflightGranted, `1` = kTCCAccessPreflightDenied, `2` = kTCCAccessPreflightUnknown.
pub fn map_tcc_preflight_code(code: isize) -> PermissionStatus {
    match code {
        0 => PermissionStatus::Granted,
        1 => PermissionStatus::Denied,
        2 => PermissionStatus::NotDetermined,
        _ => PermissionStatus::Denied,
    }
}

/// Combines CoreGraphics' public `CGPreflightScreenCaptureAccess()` result with an optional
/// `TCCAccessPreflight("kTCCServiceScreenCapture")` code so we can distinguish `Denied` from
/// `NotDetermined` without ever reporting `Granted` when CoreGraphics says no.
pub fn resolve_screen_recording_status(
    cg_preflight_granted: bool,
    tcc_preflight_code: Option<isize>,
) -> PermissionStatus {
    if cg_preflight_granted {
        return PermissionStatus::Granted;
    }
    match tcc_preflight_code {
        Some(2) => PermissionStatus::NotDetermined,
        _ => PermissionStatus::Denied,
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        map_tcc_preflight_code, resolve_screen_recording_status, PermissionKind, PermissionStatus,
        PermissionsSnapshot,
    };
    use block2::RcBlock;
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::Duration;

    const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const RTLD_NOW: c_int = 0x2;
    const TCC_FRAMEWORK_PATH: &CStr =
        c"/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC";
    const PRIVACY_SCREEN_CAPTURE_URL: &str =
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> *mut c_void;
    }

    extern "C" {
        fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    type TccPreflightFn = unsafe extern "C" fn(*const c_void, *const c_void) -> isize;
    type TccRequestFn = unsafe extern "C" fn(*const c_void, *const c_void, *const c_void);

    struct TccSymbols {
        preflight: Option<TccPreflightFn>,
        request: Option<TccRequestFn>,
    }

    // Symbol pointers live for the lifetime of the process once TCC.framework is opened.
    unsafe impl Send for TccSymbols {}
    unsafe impl Sync for TccSymbols {}

    fn tcc_symbols() -> &'static TccSymbols {
        static SYMBOLS: std::sync::OnceLock<TccSymbols> = std::sync::OnceLock::new();
        SYMBOLS.get_or_init(|| unsafe {
            let handle = dlopen(TCC_FRAMEWORK_PATH.as_ptr(), RTLD_NOW);
            if handle.is_null() {
                return TccSymbols {
                    preflight: None,
                    request: None,
                };
            }
            let preflight_ptr = dlsym(handle, c"TCCAccessPreflight".as_ptr());
            let request_ptr = dlsym(handle, c"TCCAccessRequest".as_ptr());
            TccSymbols {
                preflight: if preflight_ptr.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<*mut c_void, TccPreflightFn>(
                        preflight_ptr,
                    ))
                },
                request: if request_ptr.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<*mut c_void, TccRequestFn>(request_ptr))
                },
            }
        })
    }

    fn tcc_preflight(service: &CStr) -> Option<isize> {
        let preflight = tcc_symbols().preflight?;
        unsafe {
            let cf_service = CFStringCreateWithCString(
                std::ptr::null(),
                service.as_ptr(),
                CF_STRING_ENCODING_UTF8,
            );
            if cf_service.is_null() {
                return None;
            }
            let code = preflight(cf_service, std::ptr::null());
            CFRelease(cf_service);
            Some(code)
        }
    }

    fn request_tcc_service(service: &CStr) -> bool {
        let Some(request_fn) = tcc_symbols().request else {
            return false;
        };
        let done = Arc::new((Mutex::new(false), Condvar::new()));
        let done_cb = Arc::clone(&done);
        let block = RcBlock::new(move |_granted: u8| {
            let (lock, cvar) = &*done_cb;
            if let Ok(mut finished) = lock.lock() {
                *finished = true;
                cvar.notify_all();
            }
        });
        unsafe {
            let cf_service = CFStringCreateWithCString(
                std::ptr::null(),
                service.as_ptr(),
                CF_STRING_ENCODING_UTF8,
            );
            if cf_service.is_null() {
                return false;
            }
            let block_ptr = (&*block as *const block2::Block<dyn Fn(u8)>) as *const c_void;
            request_fn(cf_service, std::ptr::null(), block_ptr);
            CFRelease(cf_service);
        }
        // Wait briefly so synchronous denials or fast grants reflect immediately,
        // without hanging the UI if the user takes a while to answer the macOS modal.
        let (lock, cvar) = &*done;
        if let Ok(guard) = lock.lock() {
            let _ = cvar.wait_timeout_while(guard, Duration::from_millis(600), |finished| !*finished);
        }
        true
    }

    pub fn open_permission_settings(_kind: PermissionKind) -> Result<(), String> {
        std::process::Command::new("/usr/bin/open")
            .arg(PRIVACY_SCREEN_CAPTURE_URL)
            .spawn()
            .map_err(|e| format!("Failed to open macOS System Settings: {e}"))?;
        Ok(())
    }

    pub fn get_permissions_snapshot() -> PermissionsSnapshot {
        let cg_granted = unsafe { CGPreflightScreenCaptureAccess() };
        let screen_tcc = tcc_preflight(c"kTCCServiceScreenCapture");
        let audio_tcc = tcc_preflight(c"kTCCServiceAudioCapture");

        PermissionsSnapshot {
            supported: true,
            system_audio: audio_tcc
                .map(map_tcc_preflight_code)
                .unwrap_or(PermissionStatus::Unsupported),
            screen_recording: resolve_screen_recording_status(cg_granted, screen_tcc),
        }
    }

    pub fn request_permission(kind: PermissionKind) -> Result<PermissionsSnapshot, String> {
        let current = get_permissions_snapshot();
        match kind {
            PermissionKind::ScreenRecording => {
                if current.screen_recording == PermissionStatus::Granted {
                    return Ok(current);
                }
                // Always invoke CGRequestScreenCaptureAccess first so macOS registers Live Translator
                // in the Screen & System Audio Recording list (and shows the system alert on first ask).
                let granted_now = unsafe { CGRequestScreenCaptureAccess() };
                if !granted_now && current.screen_recording == PermissionStatus::Denied {
                    // macOS will not re-prompt after a previous denial; jump straight to System Settings.
                    open_permission_settings(kind)?;
                }
            }
            PermissionKind::SystemAudio => {
                if current.system_audio == PermissionStatus::Granted {
                    return Ok(current);
                }
                if current.system_audio == PermissionStatus::NotDetermined {
                    if !request_tcc_service(c"kTCCServiceAudioCapture") {
                        open_permission_settings(kind)?;
                    }
                } else {
                    open_permission_settings(kind)?;
                }
            }
        }
        Ok(get_permissions_snapshot())
    }
}

#[cfg(not(target_os = "macos"))]
mod fallback {
    use super::{PermissionKind, PermissionStatus, PermissionsSnapshot};

    pub fn get_permissions_snapshot() -> PermissionsSnapshot {
        PermissionsSnapshot {
            supported: false,
            system_audio: PermissionStatus::Unsupported,
            screen_recording: PermissionStatus::Unsupported,
        }
    }

    pub fn request_permission(_kind: PermissionKind) -> Result<PermissionsSnapshot, String> {
        Ok(get_permissions_snapshot())
    }

    pub fn open_permission_settings(_kind: PermissionKind) -> Result<(), String> {
        Ok(())
    }
}

pub fn get_permissions_snapshot() -> PermissionsSnapshot {
    #[cfg(target_os = "macos")]
    {
        macos::get_permissions_snapshot()
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback::get_permissions_snapshot()
    }
}

pub fn request_permission(kind: PermissionKind) -> Result<PermissionsSnapshot, String> {
    #[cfg(target_os = "macos")]
    {
        macos::request_permission(kind)
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback::request_permission(kind)
    }
}

pub fn open_permission_settings(kind: PermissionKind) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos::open_permission_settings(kind)
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback::open_permission_settings(kind)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_tcc_preflight_codes_accurately() {
        assert_eq!(map_tcc_preflight_code(0), PermissionStatus::Granted);
        assert_eq!(map_tcc_preflight_code(1), PermissionStatus::Denied);
        assert_eq!(map_tcc_preflight_code(2), PermissionStatus::NotDetermined);
        assert_eq!(map_tcc_preflight_code(-1), PermissionStatus::Denied);
        assert_eq!(map_tcc_preflight_code(99), PermissionStatus::Denied);
    }

    #[test]
    fn resolves_screen_recording_status_from_cg_and_tcc() {
        assert_eq!(
            resolve_screen_recording_status(true, Some(1)),
            PermissionStatus::Granted
        );
        assert_eq!(
            resolve_screen_recording_status(false, Some(2)),
            PermissionStatus::NotDetermined
        );
        assert_eq!(
            resolve_screen_recording_status(false, Some(1)),
            PermissionStatus::Denied
        );
        assert_eq!(
            resolve_screen_recording_status(false, Some(0)),
            PermissionStatus::Denied
        );
        assert_eq!(
            resolve_screen_recording_status(false, None),
            PermissionStatus::Denied
        );
    }

    #[test]
    fn serializes_permissions_snapshot_in_camel_case() {
        let snap = PermissionsSnapshot {
            supported: true,
            system_audio: PermissionStatus::Granted,
            screen_recording: PermissionStatus::NotDetermined,
        };
        let json = serde_json::to_value(&snap).expect("serialize permissions");
        assert_eq!(json["supported"], true);
        assert_eq!(json["systemAudio"], "granted");
        assert_eq!(json["screenRecording"], "notDetermined");
    }

    #[test]
    fn get_permissions_snapshot_runs_without_panicking() {
        let snap = get_permissions_snapshot();
        #[cfg(target_os = "macos")]
        assert!(snap.supported);
        #[cfg(not(target_os = "macos"))]
        assert!(!snap.supported);
    }
}
