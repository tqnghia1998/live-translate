use crate::video::window_capture::{NativeContentRect, ScreenBox, TrackedWindowInfo};
use crate::video::youtube_capture::{BrowserVideoGeometry, Rect2D};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedCrop {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

pub const FULL_CROP: NormalizedCrop = NormalizedCrop {
    left: 0.0,
    top: 0.0,
    right: 0.0,
    bottom: 0.0,
};

pub const HOVER_PEEK_BOTTOM_PX: f64 = 56.0;
pub const ZOOM_HOVER_PEEK_BOTTOM_PX: f64 = 64.0;
pub const WINDOW_TITLEBAR_INSET_PX: f64 = 28.0;
pub const HOVER_PEEK_HYSTERESIS_PX: f64 = 12.0;
pub const TOP_BAR_HOVER_PX: f64 = 54.0;
pub const TOP_BAR_HOVER_NARROW_PX: f64 = 86.0;
pub const NARROW_OVERLAY_WIDTH_PX: f64 = 520.0;
pub const TOP_BAR_HYSTERESIS_PX: f64 = 14.0;
const DEFAULT_CHROME_TOP_INSET_PX: f64 = 88.0;
const MAX_CHROME_TOP_INSET_PX: f64 = 180.0;
const MIN_CHROME_LEFT_INSET_PX: f64 = 20.0;
const MAX_CHROME_LEFT_INSET_PX: f64 = 420.0;

#[derive(Debug, Clone, Copy)]
pub struct DisplayMetrics {
    pub bounds: ScreenBox,
    pub work_area: ScreenBox,
}

#[derive(Debug, Clone)]
pub struct StickyOverlayLayout {
    pub visible: bool,
    pub occluded: bool,
    pub bounds: Option<ScreenBox>,
    pub full_visible_bounds: Option<ScreenBox>,
    pub crop: NormalizedCrop,
    pub is_fullscreen: bool,
    pub hover_peeking: bool,
}

impl StickyOverlayLayout {
    pub fn hidden(occluded: bool) -> Self {
        Self {
            visible: false,
            occluded,
            bounds: None,
            full_visible_bounds: None,
            crop: FULL_CROP,
            is_fullscreen: false,
            hover_peeking: false,
        }
    }
}

fn clamp01(v: f64) -> f64 {
    v.clamp(0.0, 1.0)
}

fn clip_rect_to_box(a: ScreenBox, b: ScreenBox) -> Option<ScreenBox> {
    let x1 = a.x.max(b.x);
    let y1 = a.y.max(b.y);
    let x2 = (a.x + a.width).min(b.x + b.width);
    let y2 = (a.y + a.height).min(b.y + b.height);
    if x2 <= x1 || y2 <= y1 {
        return None;
    }
    Some(ScreenBox {
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
    })
}

pub fn occluded_union_area(target: ScreenBox, occluders: &[ScreenBox]) -> f64 {
    let rects: Vec<ScreenBox> = occluders
        .iter()
        .filter_map(|occ| clip_rect_to_box(target, *occ))
        .collect();
    if rects.is_empty() {
        return 0.0;
    }
    if rects.len() == 1 {
        return rects[0].width * rects[0].height;
    }

    let mut xs: Vec<f64> = Vec::with_capacity(rects.len() * 2);
    for r in &rects {
        xs.push(r.x);
        xs.push(r.x + r.width);
    }
    xs.sort_by(|a, b| a.total_cmp(b));
    xs.dedup_by(|a, b| (*a - *b).abs() < 1e-9);

    let mut total = 0.0;
    for pair in xs.windows(2) {
        let (x1, x2) = (pair[0], pair[1]);
        let dx = x2 - x1;
        if dx <= 0.0 {
            continue;
        }
        let mut ys: Vec<(f64, f64)> = rects
            .iter()
            .filter(|r| r.x <= x1 + 1e-9 && r.x + r.width >= x2 - 1e-9)
            .map(|r| (r.y, r.y + r.height))
            .collect();
        if ys.is_empty() {
            continue;
        }
        ys.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut covered_y = 0.0;
        let mut cur_start = ys[0].0;
        let mut cur_end = ys[0].1;
        for &(s, e) in ys.iter().skip(1) {
            if s <= cur_end {
                if e > cur_end {
                    cur_end = e;
                }
            } else {
                covered_y += cur_end - cur_start;
                cur_start = s;
                cur_end = e;
            }
        }
        covered_y += cur_end - cur_start;
        total += dx * covered_y;
    }
    total
}

fn pick_matching_tracked_window<'a>(
    tracked_windows: &'a [TrackedWindowInfo],
    ext_bounds: Option<Rect2D>,
) -> Option<&'a TrackedWindowInfo> {
    if tracked_windows.is_empty() {
        return None;
    }
    let Some(ext) = ext_bounds else {
        return if tracked_windows.len() == 1 {
            Some(&tracked_windows[0])
        } else {
            None
        };
    };
    let mut best: Option<&TrackedWindowInfo> = None;
    let mut best_dist = f64::INFINITY;
    for w in tracked_windows {
        if (w.width - ext.width).abs() > 64.0
            || (w.height - ext.height).abs() > 64.0
            || (w.x - ext.left).abs() > 450.0
            || (w.y - ext.top).abs() > 450.0
        {
            continue;
        }
        let dist = (w.x - ext.left).abs()
            + (w.y - ext.top).abs()
            + (w.width - ext.width).abs()
            + (w.height - ext.height).abs();
        if dist < best_dist {
            best_dist = dist;
            best = Some(w);
        }
    }
    best
}

pub fn is_cursor_in_bottom_peek_zone(
    cursor_x: f64,
    cursor_y: f64,
    full_visible_bounds: Option<ScreenBox>,
    currently_peeking: bool,
    peek_px: f64,
) -> bool {
    let Some(b) = full_visible_bounds else {
        return false;
    };
    if peek_px <= 0.0 || b.height <= peek_px + 80.0 {
        return false;
    }
    let pad = if currently_peeking {
        HOVER_PEEK_HYSTERESIS_PX
    } else {
        0.0
    };
    cursor_x >= b.x - pad
        && cursor_x <= b.x + b.width + pad
        && cursor_y >= b.y + b.height - peek_px - pad
        && cursor_y <= b.y + b.height + pad
}

pub fn is_cursor_in_top_bar_zone(
    cursor_x: f64,
    cursor_y: f64,
    full_visible_bounds: Option<ScreenBox>,
    currently_hovered: bool,
) -> bool {
    let Some(b) = full_visible_bounds else {
        return false;
    };
    if b.height < 90.0 {
        return false;
    }
    let base_top = if b.width < NARROW_OVERLAY_WIDTH_PX {
        TOP_BAR_HOVER_NARROW_PX
    } else {
        TOP_BAR_HOVER_PX
    };
    let pad_y = if currently_hovered {
        TOP_BAR_HYSTERESIS_PX
    } else {
        0.0
    };
    let max_y = (b.y + b.height - 24.0).min(b.y + base_top + pad_y);
    cursor_x >= b.x && cursor_x <= b.x + b.width && cursor_y >= b.y && cursor_y <= max_y
}

pub fn compute_floating_bar_bounds(
    tracked_windows: Option<&[TrackedWindowInfo]>,
    preferred_bounds: Option<Rect2D>,
    is_fullscreen: bool,
    top_inset_px: f64,
) -> Option<(ScreenBox, bool)> {
    let list = tracked_windows?;
    if list.is_empty() {
        return None;
    }
    let mut target = pick_matching_tracked_window(list, preferred_bounds);
    if target.is_none() {
        let mut best_area = 0.0;
        for w in list {
            if w.width < 320.0 || w.height < 180.0 {
                continue;
            }
            let area = w.width * w.height;
            if area > best_area {
                best_area = area;
                target = Some(w);
            }
        }
    }
    let target = target?;
    if target.width < 320.0 || target.height < 180.0 {
        return None;
    }

    let pill_w = (target.width - 40.0).clamp(300.0, 580.0).round();
    let pill_h = if pill_w < NARROW_OVERLAY_WIDTH_PX {
        76.0
    } else {
        44.0
    };
    let x = (target.x + (target.width - pill_w) / 2.0).round();
    let top_offset = if is_fullscreen {
        14.0
    } else {
        top_inset_px.min((target.height - pill_h - 12.0).max(12.0))
    };
    let y = (target.y + top_offset).round();
    let bounds = ScreenBox {
        x,
        y,
        width: pill_w,
        height: pill_h,
    };

    let area = bounds.width * bounds.height;
    if area > 0.0 && !target.occluders.is_empty() {
        let covered = occluded_union_area(bounds, &target.occluders);
        if covered / area >= 0.1 {
            return None;
        }
    }

    Some((bounds, is_fullscreen))
}

pub fn detect_native_window_fullscreen(
    win: ScreenBox,
    display: Option<DisplayMetrics>,
) -> (bool, bool) {
    let Some(disp) = display else {
        return (false, false);
    };
    let d = disp.bounds;
    let wa = disp.work_area;
    let spans_width = (win.x - d.x).abs() <= 2.0 && (win.width - d.width).abs() <= 2.0;
    let reaches_bottom = ((win.y + win.height) - (d.y + d.height)).abs() <= 2.0;
    let reaches_top = (win.y - d.y).abs() <= 2.0;
    let covers_dock = win.height > wa.height + 2.0;
    let has_notch_inset = wa.y - d.y >= 30.0;
    let matches_notch = has_notch_inset && spans_width && reaches_bottom && win.y <= wa.y + 2.0;

    if (spans_width && reaches_bottom && reaches_top) || matches_notch {
        (true, reaches_top || covers_dock)
    } else {
        (false, false)
    }
}

pub fn compute_native_bottom_peek_px(
    win_height: f64,
    content_rect: Option<NativeContentRect>,
    peek_px: f64,
) -> f64 {
    if win_height <= 0.0 || peek_px <= 0.0 {
        return 0.0;
    }
    let bottom_norm = content_rect.map(|r| clamp01(r.bottom)).unwrap_or(1.0);
    let gap_below = ((1.0 - bottom_norm) * win_height).max(0.0);
    let overlap = (peek_px - gap_below).round();
    if overlap > 4.0 {
        overlap
    } else {
        0.0
    }
}

pub fn compute_native_window_sticky_layout(
    tracked_windows: Option<&[TrackedWindowInfo]>,
    target_window_id: Option<u32>,
    display: Option<DisplayMetrics>,
    hover_peeking: bool,
    content_rect: Option<NativeContentRect>,
    peek_px: f64,
) -> StickyOverlayLayout {
    let (Some(list), Some(wid)) = (tracked_windows, target_window_id) else {
        return StickyOverlayLayout::hidden(false);
    };
    if wid == 0 {
        return StickyOverlayLayout::hidden(false);
    }
    let Some(win) = list.iter().find(|w| w.window_id == wid) else {
        return StickyOverlayLayout::hidden(false);
    };
    if win.width < 160.0 || win.height < 120.0 {
        return StickyOverlayLayout::hidden(false);
    }

    let win_box = ScreenBox {
        x: win.x,
        y: win.y,
        width: win.width,
        height: win.height,
    };
    let (is_fullscreen, hide_titlebar) = detect_native_window_fullscreen(win_box, display);
    let top_inset = if hide_titlebar {
        0.0
    } else {
        WINDOW_TITLEBAR_INSET_PX
    };

    let valid_cr = content_rect.filter(|r| r.right - r.left >= 0.1 && r.bottom - r.top >= 0.1);
    let rect_left = valid_cr.map(|r| clamp01(r.left)).unwrap_or(0.0);
    let rect_right = valid_cr.map(|r| clamp01(r.right)).unwrap_or(1.0);
    let rect_top = valid_cr.map(|r| clamp01(r.top)).unwrap_or(0.0);
    let rect_bottom = valid_cr.map(|r| clamp01(r.bottom)).unwrap_or(1.0);

    let effective_top = (rect_top * win.height).max(top_inset);
    let effective_bottom = rect_bottom * win.height;
    let vis_x = win.x + rect_left * win.width;
    let vis_y = win.y + effective_top;
    let vis_w = (rect_right - rect_left) * win.width;
    let vis_h = effective_bottom - effective_top;
    if vis_w < 160.0 || vis_h < 90.0 {
        return StickyOverlayLayout::hidden(false);
    }

    let full_visible_bounds = ScreenBox {
        x: vis_x.round(),
        y: vis_y.round(),
        width: vis_w.round(),
        height: vis_h.round(),
    };

    let area = full_visible_bounds.width * full_visible_bounds.height;
    if area > 0.0 && !win.occluders.is_empty() {
        let covered = occluded_union_area(full_visible_bounds, &win.occluders);
        if covered / area >= 0.1 {
            return StickyOverlayLayout::hidden(true);
        }
    }

    let needed_peek = compute_native_bottom_peek_px(win.height, valid_cr, peek_px);
    let apply_peek = hover_peeking && needed_peek > 0.0 && vis_h > needed_peek + 80.0;
    let final_h = if apply_peek { vis_h - needed_peek } else { vis_h };
    let bounds = ScreenBox {
        x: vis_x.round(),
        y: vis_y.round(),
        width: vis_w.round(),
        height: final_h.round(),
    };

    let crop = NormalizedCrop {
        left: clamp01((vis_x - win.x) / win.width),
        top: clamp01((vis_y - win.y) / win.height),
        right: clamp01((win.x + win.width - (vis_x + vis_w)) / win.width),
        bottom: clamp01((win.y + win.height - (vis_y + final_h)) / win.height),
    };
    if crop.left + crop.right >= 0.9 || crop.top + crop.bottom >= 0.9 {
        return StickyOverlayLayout::hidden(false);
    }

    StickyOverlayLayout {
        visible: true,
        occluded: false,
        bounds: Some(bounds),
        full_visible_bounds: Some(full_visible_bounds),
        crop,
        is_fullscreen,
        hover_peeking: apply_peek,
    }
}

pub fn compute_sticky_overlay_layout(
    browser_geometry: Option<&BrowserVideoGeometry>,
    tracked_windows: Option<&[TrackedWindowInfo]>,
    hover_peeking: bool,
    peek_px: f64,
) -> StickyOverlayLayout {
    let Some(geom) = browser_geometry else {
        return StickyOverlayLayout::hidden(false);
    };
    if !geom.visible || !geom.tab_active || geom.window_state == "minimized" {
        return StickyOverlayLayout::hidden(false);
    }
    let (Some(video_rect), Some(clip_rect), Some(viewport)) =
        (geom.video_rect, geom.clip_rect, geom.viewport)
    else {
        return StickyOverlayLayout::hidden(false);
    };

    let (win_box, occluders): (ScreenBox, &[ScreenBox]) = if let Some(list) = tracked_windows {
        let Some(matched) = pick_matching_tracked_window(list, geom.window_bounds) else {
            return StickyOverlayLayout::hidden(false);
        };
        (
            ScreenBox {
                x: matched.x,
                y: matched.y,
                width: matched.width,
                height: matched.height,
            },
            &matched.occluders,
        )
    } else if let Some(ext) = geom.window_bounds {
        (
            ScreenBox {
                x: ext.left,
                y: ext.top,
                width: ext.width,
                height: ext.height,
            },
            &[],
        )
    } else {
        return StickyOverlayLayout::hidden(false);
    };

    if win_box.width < 160.0 || win_box.height < 90.0 {
        return StickyOverlayLayout::hidden(false);
    }

    let zoom = if geom.zoom_factor > 0.0 {
        geom.zoom_factor
    } else {
        1.0
    };
    let is_fullscreen = geom.is_fullscreen || geom.window_state == "fullscreen";
    let content_w = viewport.width * zoom;
    let content_h = viewport.height * zoom;
    let raw_top_delta = win_box.height - content_h;
    let raw_left_delta = win_box.width - content_w;

    let chrome_top_inset = if raw_top_delta <= 0.0 {
        0.0
    } else if raw_top_delta <= MAX_CHROME_TOP_INSET_PX {
        raw_top_delta
    } else if is_fullscreen {
        0.0
    } else {
        DEFAULT_CHROME_TOP_INSET_PX
    };

    let chrome_left_inset = if is_fullscreen || raw_left_delta <= MIN_CHROME_LEFT_INSET_PX {
        0.0
    } else if raw_left_delta <= MAX_CHROME_LEFT_INSET_PX {
        raw_left_delta
    } else {
        0.0
    };

    let full_x = win_box.x + chrome_left_inset + video_rect.left * zoom;
    let full_y = win_box.y + chrome_top_inset + video_rect.top * zoom;
    let full_w = video_rect.width * zoom;
    let full_h = video_rect.height * zoom;
    if full_w < 120.0 || full_h < 70.0 {
        return StickyOverlayLayout::hidden(false);
    }

    let vis_x = win_box.x + chrome_left_inset + clip_rect.left * zoom;
    let vis_y = win_box.y + chrome_top_inset + clip_rect.top * zoom;
    let vis_w = clip_rect.width * zoom;
    let vis_h = clip_rect.height * zoom;
    if vis_w < 120.0 || vis_h < 70.0 {
        return StickyOverlayLayout::hidden(false);
    }

    let full_visible_bounds = ScreenBox {
        x: vis_x.round(),
        y: vis_y.round(),
        width: vis_w.round(),
        height: vis_h.round(),
    };

    let area = full_visible_bounds.width * full_visible_bounds.height;
    if area > 0.0 && !occluders.is_empty() {
        let covered = occluded_union_area(full_visible_bounds, occluders);
        if covered / area >= 0.1 {
            return StickyOverlayLayout::hidden(true);
        }
    }

    let apply_peek = hover_peeking && vis_h > peek_px + 80.0;
    let final_h = if apply_peek { vis_h - peek_px } else { vis_h };
    let bounds = ScreenBox {
        x: vis_x.round(),
        y: vis_y.round(),
        width: vis_w.round(),
        height: final_h.round(),
    };

    let crop = NormalizedCrop {
        left: clamp01((vis_x - full_x) / full_w),
        top: clamp01((vis_y - full_y) / full_h),
        right: clamp01((full_x + full_w - (vis_x + vis_w)) / full_w),
        bottom: clamp01((full_y + full_h - (vis_y + final_h)) / full_h),
    };
    if crop.left + crop.right >= 0.9 || crop.top + crop.bottom >= 0.9 {
        return StickyOverlayLayout::hidden(false);
    }

    StickyOverlayLayout {
        visible: true,
        occluded: false,
        bounds: Some(bounds),
        full_visible_bounds: Some(full_visible_bounds),
        crop,
        is_fullscreen,
        hover_peeking: apply_peek,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mac_display() -> DisplayMetrics {
        DisplayMetrics {
            bounds: ScreenBox {
                x: 0.0,
                y: 0.0,
                width: 2056.0,
                height: 1329.0,
            },
            work_area: ScreenBox {
                x: 0.0,
                y: 39.0,
                width: 2056.0,
                height: 1204.0,
            },
        }
    }

    #[test]
    fn computes_exact_union_area_without_double_counting() {
        let target = ScreenBox { x: 0.0, y: 0.0, width: 100.0, height: 100.0 };
        let occs = vec![
            ScreenBox { x: 0.0, y: 0.0, width: 60.0, height: 60.0 },
            ScreenBox { x: 40.0, y: 0.0, width: 60.0, height: 60.0 },
        ];
        // Union is 100 x 60 = 6000 (not 7200)
        assert!((occluded_union_area(target, &occs) - 6000.0).abs() < 1e-6);
    }

    #[test]
    fn native_zoom_window_crops_to_content_rect_and_anchors_exact_top_left() {
        let tracked = vec![TrackedWindowInfo {
            window_id: 25303,
            x: 0.0,
            y: 39.0,
            width: 2056.0,
            height: 1203.0,
            occluders: vec![],
        }];
        let content_rect = NativeContentRect {
            left: 0.0,
            top: 0.2444,
            right: 0.8222,
            bottom: 0.8093,
        };
        let layout = compute_native_window_sticky_layout(
            Some(&tracked),
            Some(25303),
            Some(mac_display()),
            false,
            Some(content_rect),
            ZOOM_HOVER_PEEK_BOTTOM_PX,
        );
        assert!(layout.visible);
        assert!(!layout.is_fullscreen);
        let b = layout.bounds.unwrap();
        // Top must be window.y + content_rect.top * window.height (39 + 294 = 333), NEVER 0
        assert_eq!(b.x, 0.0);
        assert_eq!(b.y, 333.0);
        assert_eq!(b.width, 1690.0);
        assert_eq!(b.height, 680.0);
        assert!((layout.crop.left - 0.0).abs() < 1e-3);
        assert!((layout.crop.top - 0.2444).abs() < 1e-3);
        assert!((layout.crop.right - 0.1778).abs() < 1e-3);
        assert!((layout.crop.bottom - 0.1907).abs() < 1e-3);
    }

    #[test]
    fn native_zoom_fullscreen_hides_titlebar_inset_and_hover_peek_keeps_top_fixed() {
        let tracked = vec![TrackedWindowInfo {
            window_id: 99,
            x: 0.0,
            y: 39.0, // macOS notch fullscreen starts at work_area.y
            width: 2056.0,
            height: 1290.0,
            occluders: vec![],
        }];
        let full_stage = NativeContentRect {
            left: 0.0,
            top: 0.0,
            right: 0.82,
            bottom: 1.0,
        };
        let normal = compute_native_window_sticky_layout(
            Some(&tracked),
            Some(99),
            Some(mac_display()),
            false,
            Some(full_stage),
            ZOOM_HOVER_PEEK_BOTTOM_PX,
        );
        assert!(normal.visible);
        assert!(normal.is_fullscreen);
        let nb = normal.bounds.unwrap();
        assert_eq!(nb.y, 39.0);
        assert_eq!(nb.height, 1290.0);

        let peeking = compute_native_window_sticky_layout(
            Some(&tracked),
            Some(99),
            Some(mac_display()),
            true,
            Some(full_stage),
            ZOOM_HOVER_PEEK_BOTTOM_PX,
        );
        assert!(peeking.visible);
        assert!(peeking.hover_peeking);
        let pb = peeking.bounds.unwrap();
        // Top edge stays pinned while bottom shrinks by ZOOM_HOVER_PEEK_BOTTOM_PX
        assert_eq!(pb.y, nb.y);
        assert_eq!(pb.height, nb.height - ZOOM_HOVER_PEEK_BOTTOM_PX);
        assert!(peeking.crop.bottom > normal.crop.bottom);
    }

    #[test]
    fn native_zoom_hides_when_occluded_by_another_window() {
        let tracked = vec![TrackedWindowInfo {
            window_id: 7,
            x: 100.0,
            y: 100.0,
            width: 1000.0,
            height: 600.0,
            occluders: vec![ScreenBox {
                x: 100.0,
                y: 100.0,
                width: 400.0,
                height: 300.0,
            }],
        }];
        let layout = compute_native_window_sticky_layout(
            Some(&tracked),
            Some(7),
            Some(mac_display()),
            false,
            None,
            ZOOM_HOVER_PEEK_BOTTOM_PX,
        );
        assert!(!layout.visible);
        assert!(layout.occluded);
    }
}
