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

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *const c_void) -> CGPoint;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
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

pub fn get_display_metrics_for_box(app: &AppHandle, target: ScreenBox) -> Option<DisplayMetrics> {
    let monitors = app.available_monitors().ok()?;
    let cx = target.x + target.width / 2.0;
    let cy = target.y + target.height / 2.0;

    let mut chosen = None;
    for mon in &monitors {
        let scale = mon.scale_factor();
        let pos = mon.position();
        let size = mon.size();
        let x = pos.x as f64 / scale;
        let y = pos.y as f64 / scale;
        let w = size.width as f64 / scale;
        let h = size.height as f64 / scale;
        if cx >= x && cx <= x + w && cy >= y && cy <= y + h {
            chosen = Some((mon, x, y, w, h, scale));
            break;
        }
    }
    let (mon, x, y, w, h, scale) = chosen.or_else(|| {
        monitors.first().map(|m| {
            let s = m.scale_factor();
            (
                m,
                m.position().x as f64 / s,
                m.position().y as f64 / s,
                m.size().width as f64 / s,
                m.size().height as f64 / s,
                s,
            )
        })
    })?;

    let wa = mon.work_area();
    let wa_box = ScreenBox {
        x: wa.position.x as f64 / scale,
        y: wa.position.y as f64 / scale,
        width: wa.size.width as f64 / scale,
        height: wa.size.height as f64 / scale,
    };
    Some(DisplayMetrics {
        bounds: ScreenBox {
            x,
            y,
            width: w,
            height: h,
        },
        work_area: wa_box,
    })
}

pub fn ensure_sticky_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(STICKY_WINDOW_LABEL) {
        return Ok(existing);
    }
    let mut builder = WebviewWindowBuilder::new(
        app,
        STICKY_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=sticky".into()),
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
    let _ = win.set_ignore_cursor_events(true);
    Ok(win)
}

pub fn apply_sticky_window_bounds(win: &WebviewWindow, b: ScreenBox) {
    let _ = win.set_position(LogicalPosition::new(b.x, b.y));
    let _ = win.set_size(LogicalSize::new(b.width.max(60.0), b.height.max(36.0)));
}

pub fn destroy_sticky_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(STICKY_WINDOW_LABEL) {
        let _ = win.destroy();
    }
}
