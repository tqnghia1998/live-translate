import type { AppWindowInfo } from './windowCapture';

const EXPLICIT_SHARE_PATTERN =
  /\b(?:screen\s*share|shared\s*screen|viewing\b.+\bscreen|sharing\b.+\bscreen)\b|'s\s+screen\b|共享屏幕|屏幕共享|画面共有|화면\s*공유|chia\s*sẻ\s*màn\s*hình/i;

const MEETING_WINDOW_PATTERN = /^zoom\s+(?:meeting|webinar)\b/i;

const LOBBY_OR_UTILITY_PATTERN =
  /^(?:zoom\s+workplace|zoom|settings|preferences|chat|meeting\s+chat|participants(?:\s*\(\d+\))?|polls?|q&a|breakout\s+rooms?|waiting\s+room|audio\s+settings|video\s+settings|invite.*|zoom\s+(?:clips|notes|mail|calendar))$/i;

function windowArea(win: AppWindowInfo): number {
  return Math.max(0, win.width) * Math.max(0, win.height);
}

export function isExplicitZoomShareTitle(title: string): boolean {
  return EXPLICIT_SHARE_PATTERN.test(title.trim());
}

export function isZoomLobbyOrUtilityTitle(title: string): boolean {
  const trimmed = title.trim();
  return trimmed.length > 0 && LOBBY_OR_UTILITY_PATTERN.test(trimmed);
}

export function isZoomMeetingTitle(title: string): boolean {
  return MEETING_WINDOW_PATTERN.test(title.trim());
}

/**
 * Selects the best macOS Zoom window representing a shared screen without silently widening
 * to the Zoom Workplace lobby or utility panels (Chat, Participants, Settings).
 *
 * Priority:
 * 1. Explicit shared-screen window title (e.g. "Viewing Alice's screen", "Screen Share").
 * 2. Active Zoom Meeting / Webinar windows (in dual-monitor mode where Zoom creates two
 *    "Zoom Meeting" windows, the larger one is the shared-content stage).
 * 3. Returns null when only lobby/utility windows exist so Live Translator waits cleanly.
 */
export function pickZoomSharedScreenWindow(windows: readonly AppWindowInfo[]): AppWindowInfo | null {
  const eligible = windows.filter((w) => w.width >= 240 && w.height >= 160);
  if (eligible.length === 0) return null;

  const explicitShares = eligible
    .filter((w) => isExplicitZoomShareTitle(w.title))
    .sort((a, b) => windowArea(b) - windowArea(a));
  if (explicitShares.length > 0) return explicitShares[0];

  const meetingWindows = eligible
    .filter((w) => isZoomMeetingTitle(w.title))
    .sort((a, b) => windowArea(b) - windowArea(a));
  if (meetingWindows.length > 0) return meetingWindows[0];

  // If macOS Screen Recording titles are unavailable (empty titles) and multiple large Zoom
  // windows exist, avoid guessing while only a single lobby window is open.
  const untitledLarge = eligible
    .filter((w) => !w.title.trim() && w.width >= 480 && w.height >= 300)
    .sort((a, b) => windowArea(b) - windowArea(a));
  if (untitledLarge.length >= 2) return untitledLarge[0];

  return null;
}

export function sortZoomWindowsForMenu(windows: readonly AppWindowInfo[]): AppWindowInfo[] {
  const eligible = windows.filter(
    (w) => w.width >= 240 && w.height >= 160 && !isZoomLobbyOrUtilityTitle(w.title)
  );
  const titled = eligible.filter((w) => w.title.trim().length > 0);
  const untitledLarge = eligible.filter(
    (w) => !w.title.trim() && w.width >= 480 && w.height >= 300
  );
  // Ignore a lone untitled window (typically the Zoom Workplace lobby when macOS titles are
  // unavailable), while keeping multiple large untitled windows so dual-monitor/share stages
  // remain selectable.
  const menuWindows =
    titled.length > 0
      ? [...titled, ...untitledLarge]
      : untitledLarge.length >= 2
        ? untitledLarge
        : [];

  const rank = (w: AppWindowInfo): number => {
    if (isExplicitZoomShareTitle(w.title)) return 0;
    if (isZoomMeetingTitle(w.title)) return 1;
    return 2;
  };
  return menuWindows.sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return windowArea(b) - windowArea(a);
  });
}
