use crate::video::window_capture::AppWindowInfo;
use regex::Regex;
use std::sync::OnceLock;

fn explicit_share_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:screen\s*share|shared\s*screen|viewing\b.+\bscreen|sharing\b.+\bscreen)\b|'s\s+screen\b|共享屏幕|屏幕共享|画面共有|화면\s*공유|chia\s*sẻ\s*màn\s*hình",
        )
        .unwrap()
    })
}

fn meeting_window_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^zoom\s+(?:meeting|webinar)\b").unwrap())
}

fn lobby_or_utility_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:zoom\s+workplace|zoom|settings|preferences|chat|meeting\s+chat|participants(?:\s*\(\d+\))?|polls?|q&a|breakout\s+rooms?|waiting\s+room|audio\s+settings|video\s+settings|invite.*|zoom\s+(?:clips|notes|mail|calendar))$",
        )
        .unwrap()
    })
}

fn window_area(win: &AppWindowInfo) -> f64 {
    win.width.max(0.0) * win.height.max(0.0)
}

pub fn is_explicit_zoom_share_title(title: &str) -> bool {
    explicit_share_re().is_match(title.trim())
}

pub fn is_zoom_lobby_or_utility_title(title: &str) -> bool {
    let trimmed = title.trim();
    !trimmed.is_empty() && lobby_or_utility_re().is_match(trimmed)
}

pub fn is_zoom_meeting_title(title: &str) -> bool {
    meeting_window_re().is_match(title.trim())
}

pub fn pick_zoom_shared_screen_window(windows: &[AppWindowInfo]) -> Option<AppWindowInfo> {
    let eligible: Vec<&AppWindowInfo> = windows
        .iter()
        .filter(|w| w.width >= 240.0 && w.height >= 160.0)
        .collect();
    if eligible.is_empty() {
        return None;
    }

    let mut explicit_shares: Vec<&AppWindowInfo> = eligible
        .iter()
        .copied()
        .filter(|w| is_explicit_zoom_share_title(&w.title))
        .collect();
    explicit_shares.sort_by(|a, b| window_area(b).total_cmp(&window_area(a)));
    if let Some(first) = explicit_shares.first() {
        return Some((*first).clone());
    }

    let mut meeting_windows: Vec<&AppWindowInfo> = eligible
        .iter()
        .copied()
        .filter(|w| is_zoom_meeting_title(&w.title))
        .collect();
    meeting_windows.sort_by(|a, b| window_area(b).total_cmp(&window_area(a)));
    if let Some(first) = meeting_windows.first() {
        return Some((*first).clone());
    }

    let mut untitled_large: Vec<&AppWindowInfo> = eligible
        .iter()
        .copied()
        .filter(|w| w.title.trim().is_empty() && w.width >= 480.0 && w.height >= 300.0)
        .collect();
    untitled_large.sort_by(|a, b| window_area(b).total_cmp(&window_area(a)));
    if untitled_large.len() >= 2 {
        return Some(untitled_large[0].clone());
    }

    None
}

pub fn sort_zoom_windows_for_menu(windows: &[AppWindowInfo]) -> Vec<AppWindowInfo> {
    let eligible: Vec<AppWindowInfo> = windows
        .iter()
        .filter(|w| w.width >= 240.0 && w.height >= 160.0 && !is_zoom_lobby_or_utility_title(&w.title))
        .cloned()
        .collect();

    let titled: Vec<AppWindowInfo> = eligible
        .iter()
        .filter(|w| !w.title.trim().is_empty())
        .cloned()
        .collect();
    let untitled_large: Vec<AppWindowInfo> = eligible
        .iter()
        .filter(|w| w.title.trim().is_empty() && w.width >= 480.0 && w.height >= 300.0)
        .cloned()
        .collect();

    let mut menu_windows = if !titled.is_empty() {
        let mut combined = titled;
        combined.extend(untitled_large);
        combined
    } else if untitled_large.len() >= 2 {
        untitled_large
    } else {
        Vec::new()
    };

    let rank = |w: &AppWindowInfo| -> u8 {
        if is_explicit_zoom_share_title(&w.title) {
            0
        } else if is_zoom_meeting_title(&w.title) {
            1
        } else {
            2
        }
    };

    menu_windows.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| window_area(b).total_cmp(&window_area(a)))
    });
    menu_windows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(id: u32, title: &str, w: f64, h: f64) -> AppWindowInfo {
        AppWindowInfo {
            window_id: id,
            title: title.to_string(),
            width: w,
            height: h,
            x: 0.0,
            y: 0.0,
        }
    }

    #[test]
    fn prefers_explicit_share_over_meeting_and_ignores_lobby() {
        let windows = vec![
            win(1, "Zoom Workplace", 1200.0, 800.0),
            win(2, "Zoom Meeting", 1400.0, 900.0),
            win(3, "Viewing Alice's screen", 1280.0, 720.0),
            win(4, "Chat", 400.0, 600.0),
        ];
        assert_eq!(pick_zoom_shared_screen_window(&windows).unwrap().window_id, 3);
        let menu = sort_zoom_windows_for_menu(&windows);
        assert_eq!(menu.iter().map(|w| w.window_id).collect::<Vec<_>>(), vec![3, 2]);
    }
}
