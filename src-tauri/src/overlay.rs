use crate::video::sticky_math::DisplayMetrics;
use crate::video::window_capture::ScreenBox;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const STICKY_WINDOW_LABEL: &str = "sticky-overlay";

#[cfg(target_os = "macos")]
mod macos_cg {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CGPoint {
        pub x: f64,
        pub y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CGSize {
        pub width: f64,
        pub height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CGRect {
        pub origin: CGPoint,
        pub size: CGSize,
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *const c_void) -> CGPoint;
        fn CGMainDisplayID() -> u32;
        fn CGDisplayBounds(display: u32) -> CGRect;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRetain(cf: *const c_void) -> *const c_void;
        fn CFRelease(cf: *const c_void);
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const std::ffi::c_char,
            encoding: u32,
        ) -> *mut c_void;
    }

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const std::ffi::c_char) -> *mut c_void;
        fn sel_registerName(name: *const std::ffi::c_char) -> *mut c_void;
        fn objc_msgSend();
    }

    // NSWindowCollectionBehavior flags (AppKit)
    const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
    const FULL_SCREEN_AUXILIARY: usize = 1 << 8;

    // CGWindowLevelKey equivalents (Quartz Window Services)
    const FLOATING_WINDOW_LEVEL: isize = 3;
    const SCREEN_SAVER_WINDOW_LEVEL: isize = 1000;

    // NSActivityUserInitiatedAllowingIdleSystemSleep (0x00efffff) | NSActivityLatencyCritical (0xff00000000)
    // Prevents macOS App Nap & background QoS throttling on hidden/backgrounded WebKit audio/video worklets.
    const ACTIVITY_LATENCY_CRITICAL_OPTS: u64 = 0x0000_00ff_00ef_ffff;
    const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    static ACTIVITY_TOKEN: parking_lot::Mutex<Option<usize>> = parking_lot::Mutex::new(None);

    pub fn set_latency_critical_activity(active: bool) {
        let mut slot = ACTIVITY_TOKEN.lock();
        if active {
            if slot.is_some() {
                return;
            }
            unsafe {
                let cls = objc_getClass(c"NSProcessInfo".as_ptr());
                if cls.is_null() {
                    return;
                }
                let sel_pi = sel_registerName(c"processInfo".as_ptr());
                let msg_pi: extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let pi = msg_pi(cls, sel_pi);
                if pi.is_null() {
                    return;
                }
                let reason = CFStringCreateWithCString(
                    std::ptr::null(),
                    c"Live audio and video translation".as_ptr(),
                    CF_STRING_ENCODING_UTF8,
                );
                if reason.is_null() {
                    return;
                }
                let sel_begin = sel_registerName(c"beginActivityWithOptions:reason:".as_ptr());
                let msg_begin: extern "C" fn(*mut c_void, *mut c_void, u64, *mut c_void) -> *mut c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let token = msg_begin(pi, sel_begin, ACTIVITY_LATENCY_CRITICAL_OPTS, reason);
                CFRelease(reason);
                if !token.is_null() {
                    CFRetain(token);
                    *slot = Some(token as usize);
                }
            }
        } else if let Some(raw_token) = slot.take() {
            unsafe {
                let token = raw_token as *mut c_void;
                let cls = objc_getClass(c"NSProcessInfo".as_ptr());
                if !cls.is_null() {
                    let sel_pi = sel_registerName(c"processInfo".as_ptr());
                    let msg_pi: extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                        std::mem::transmute(objc_msgSend as *const ());
                    let pi = msg_pi(cls, sel_pi);
                    if !pi.is_null() {
                        let sel_end = sel_registerName(c"endActivity:".as_ptr());
                        let msg_end: extern "C" fn(*mut c_void, *mut c_void, *mut c_void) =
                            std::mem::transmute(objc_msgSend as *const ());
                        msg_end(pi, sel_end, token);
                    }
                }
                CFRelease(token);
            }
        }
    }

    pub fn cursor_screen_point() -> Option<(f64, f64)> {
        unsafe {
            let evt = CGEventCreate(std::ptr::null());
            if evt.is_null() {
                return None;
            }
            let pt = CGEventGetLocation(evt);
            CFRelease(evt);
            if pt.x.is_finite() && pt.y.is_finite() {
                Some((pt.x, pt.y))
            } else {
                None
            }
        }
    }

    /// Ensures the overlay stays visible over native macOS Fullscreen Spaces
    /// (`CanJoinAllSpaces | FullScreenAuxiliary`), matching Electron's
    /// `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`.
    pub unsafe fn configure_overlay_collection_behavior(ns_window: *mut c_void) {
        if ns_window.is_null() {
            return;
        }
        let sel_get = sel_registerName(c"collectionBehavior".as_ptr());
        let sel_set = sel_registerName(c"setCollectionBehavior:".as_ptr());
        let msg_get: extern "C" fn(*mut c_void, *mut c_void) -> usize =
            std::mem::transmute(objc_msgSend as *const ());
        let msg_set: extern "C" fn(*mut c_void, *mut c_void, usize) =
            std::mem::transmute(objc_msgSend as *const ());
        let current = msg_get(ns_window, sel_get);
        msg_set(
            ns_window,
            sel_set,
            current | CAN_JOIN_ALL_SPACES | FULL_SCREEN_AUXILIARY,
        );
    }

    /// Elevates the overlay to `screen-saver` level above fullscreen players and restores
    /// `floating` level when windowed.
    pub unsafe fn set_overlay_window_level(ns_window: *mut c_void, fullscreen: bool) {
        if ns_window.is_null() {
            return;
        }
        let sel_set = sel_registerName(c"setLevel:".as_ptr());
        let msg_set: extern "C" fn(*mut c_void, *mut c_void, isize) =
            std::mem::transmute(objc_msgSend as *const ());
        let level = if fullscreen {
            SCREEN_SAVER_WINDOW_LEVEL
        } else {
            FLOATING_WINDOW_LEVEL
        };
        msg_set(ns_window, sel_set, level);
    }

    /// Atomically updates an NSWindow's frame (`[nsWindow setFrame:rect display:YES]`) in a single
    /// AppKit transaction, converting CoreGraphics top-left coordinates to AppKit bottom-left coordinates.
    pub unsafe fn set_window_frame_atomic(ns_window: *mut c_void, x: f64, y: f64, w: f64, h: f64) {
        if ns_window.is_null() {
            return;
        }
        let main_bounds = CGDisplayBounds(CGMainDisplayID());
        let appkit_y = main_bounds.size.height - (y + h);
        let rect = CGRect {
            origin: CGPoint { x, y: appkit_y },
            size: CGSize {
                width: w,
                height: h,
            },
        };
        let sel_set = sel_registerName(c"setFrame:display:".as_ptr());
        let msg_set: extern "C" fn(*mut c_void, *mut c_void, CGRect, i8) =
            std::mem::transmute(objc_msgSend as *const ());
        msg_set(ns_window, sel_set, rect, 1);
    }
}

pub fn get_cursor_screen_point() -> Option<(f64, f64)> {
    #[cfg(target_os = "macos")]
    {
        macos_cg::cursor_screen_point()
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Prevents macOS App Nap & background QoS throttling while live audio/video translation is active
/// (critical in Sticky mode when `main` is hidden and for smooth Bluetooth AirPods AudioWorklets).
pub fn set_latency_critical_activity(active: bool) {
    #[cfg(target_os = "macos")]
    {
        macos_cg::set_latency_critical_activity(active);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = active;
    }
}

pub fn select_display_metrics(
    displays: &[DisplayMetrics],
    target: ScreenBox,
) -> Option<DisplayMetrics> {
    if displays.is_empty() {
        return None;
    }
    let cx = target.x + target.width / 2.0;
    let cy = target.y + target.height / 2.0;
    for &disp in displays {
        let b = disp.bounds;
        if cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height {
            return Some(disp);
        }
    }
    Some(displays[0])
}

pub fn get_all_display_metrics(app: &AppHandle) -> Vec<DisplayMetrics> {
    let Ok(monitors) = app.available_monitors() else {
        return Vec::new();
    };
    monitors
        .iter()
        .map(|mon| {
            let scale = mon.scale_factor();
            let pos = mon.position();
            let size = mon.size();
            let wa = mon.work_area();
            DisplayMetrics {
                bounds: ScreenBox {
                    x: pos.x as f64 / scale,
                    y: pos.y as f64 / scale,
                    width: size.width as f64 / scale,
                    height: size.height as f64 / scale,
                },
                work_area: ScreenBox {
                    x: wa.position.x as f64 / scale,
                    y: wa.position.y as f64 / scale,
                    width: wa.size.width as f64 / scale,
                    height: wa.size.height as f64 / scale,
                },
            }
        })
        .collect()
}

pub fn get_display_metrics_for_box(app: &AppHandle, target: ScreenBox) -> Option<DisplayMetrics> {
    let displays = get_all_display_metrics(app);
    select_display_metrics(&displays, target)
}

/// Atomically applies logical size and top-left position on the main thread.
///
/// Always resizes BEFORE positioning: on macOS AppKit, `setContentSize:` anchors the
/// bottom-left frame origin and shifts the top edge vertically by `-(new_h - old_h)`.
/// Resizing first ensures `setFrameTopLeftPoint:` places the exact top-left `(b.x, b.y)`
/// of the resized window in a single main-thread turn without drift or flicker.
pub fn set_window_logical_bounds(win: &WebviewWindow, b: ScreenBox) {
    let w = b.width.max(60.0);
    let h = b.height.max(36.0);
    let win_clone = win.clone();
    let _ = win.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        {
            if let Ok(ns_win) = win_clone.ns_window() {
                unsafe {
                    macos_cg::set_window_frame_atomic(ns_win, b.x, b.y, w, h);
                }
                return;
            }
        }
        let _ = win_clone.set_size(LogicalSize::new(w, h));
        let _ = win_clone.set_position(LogicalPosition::new(b.x, b.y));
    });
}

pub fn ensure_sticky_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(STICKY_WINDOW_LABEL) {
        return Ok(existing);
    }
    let mut builder = WebviewWindowBuilder::new(
        app,
        STICKY_WINDOW_LABEL,
        WebviewUrl::App("sticky.html".into()),
    )
    .title("Live Translator Overlay")
    .inner_size(320.0, 180.0)
    .decorations(false)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .visible(false)
    .focused(false)
    .background_color(tauri::window::Color(0, 0, 0, 0));

    #[cfg(target_os = "macos")]
    {
        builder = builder.transparent(true).visible_on_all_workspaces(true);
    }

    let win = builder
        .build()
        .map_err(|e| format!("Failed to create sticky overlay window: {e}"))?;
    // Prevent `show()` (`makeKeyAndOrderFront:`) from stealing keyboard focus from Zoom/Chrome
    let _ = win.set_focusable(false);
    let _ = win.set_ignore_cursor_events(true);

    #[cfg(target_os = "macos")]
    {
        let win_clone = win.clone();
        let _ = win.run_on_main_thread(move || {
            if let Ok(ns_win) = win_clone.ns_window() {
                unsafe {
                    macos_cg::configure_overlay_collection_behavior(ns_win);
                    macos_cg::set_overlay_window_level(ns_win, false);
                }
            }
        });
    }

    Ok(win)
}

/// Applies macOS window level and logical frame directly on the UI/AppKit main thread.
/// Caller must already be executing inside `run_on_main_thread` so level, frame, and show/hide
/// execute in one ordered main-thread turn without async reordering races.
pub fn apply_sticky_bounds_on_main_thread(
    win: &WebviewWindow,
    bounds: Option<ScreenBox>,
    fullscreen_level: Option<bool>,
) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_win) = win.ns_window() {
            unsafe {
                if let Some(fs) = fullscreen_level {
                    macos_cg::set_overlay_window_level(ns_win, fs);
                }
                if let Some(b) = bounds {
                    let w = b.width.max(60.0);
                    let h = b.height.max(36.0);
                    macos_cg::set_window_frame_atomic(ns_win, b.x, b.y, w, h);
                }
            }
            return;
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = fullscreen_level;
    if let Some(b) = bounds {
        let w = b.width.max(60.0);
        let h = b.height.max(36.0);
        let _ = win.set_size(LogicalSize::new(w, h));
        let _ = win.set_position(LogicalPosition::new(b.x, b.y));
    }
}

pub fn destroy_sticky_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(STICKY_WINDOW_LABEL) {
        let _ = win.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disp(x: f64, y: f64, w: f64, h: f64) -> DisplayMetrics {
        let bounds = ScreenBox { x, y, width: w, height: h };
        DisplayMetrics {
            bounds,
            work_area: ScreenBox {
                x,
                y: y + 39.0,
                width: w,
                height: h - 125.0,
            },
        }
    }

    #[test]
    fn selects_matching_display_across_negative_and_positive_monitors() {
        let displays = vec![
            disp(0.0, 0.0, 2056.0, 1329.0),
            disp(2056.0, 362.0, 2048.0, 1152.0),
            disp(-1920.0, 249.0, 1920.0, 1080.0),
        ];

        let left_win = ScreenBox { x: -1800.0, y: 300.0, width: 1200.0, height: 800.0 };
        let picked_left = select_display_metrics(&displays, left_win).unwrap();
        assert_eq!(picked_left.bounds.x, -1920.0);

        let right_win = ScreenBox { x: 2200.0, y: 400.0, width: 1400.0, height: 900.0 };
        let picked_right = select_display_metrics(&displays, right_win).unwrap();
        assert_eq!(picked_right.bounds.x, 2056.0);

        let offscreen = ScreenBox { x: 9999.0, y: 9999.0, width: 400.0, height: 300.0 };
        let fallback = select_display_metrics(&displays, offscreen).unwrap();
        assert_eq!(fallback.bounds.x, 0.0);
    }
}
