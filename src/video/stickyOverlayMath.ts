import type { NativeContentRect, ScreenBox, TrackedWindowInfo } from './windowCapture';
import type { BrowserVideoGeometry } from './youtubeCapture';

export interface NormalizedCrop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface StickyOverlayLayout {
  visible: boolean;
  occluded: boolean;
  /** Final screen bounds (after bottom hover-peek shrink, if active) */
  bounds: ScreenBox | null;
  /** Full un-peeked video rect on screen (used for bottom hover-peek hit testing) */
  fullVisibleBounds: ScreenBox | null;
  /** Normalized source video crop fractions [0..1] for partial-scroll / peek alignment */
  crop: NormalizedCrop;
  isFullscreen: boolean;
  hoverPeeking: boolean;
}

export const FULL_CROP: NormalizedCrop = { left: 0, top: 0, right: 0, bottom: 0 };
export const HOVER_PEEK_BOTTOM_PX = 56;
export const ZOOM_HOVER_PEEK_BOTTOM_PX = 64;
export const WINDOW_TITLEBAR_INSET_PX = 28;
export const HOVER_PEEK_HYSTERESIS_PX = 12;
export const TOP_BAR_HOVER_PX = 54;
export const TOP_BAR_HOVER_NARROW_PX = 86;
export const NARROW_OVERLAY_WIDTH_PX = 520;
export const TOP_BAR_HYSTERESIS_PX = 14;
const DEFAULT_CHROME_TOP_INSET_PX = 88;
const MAX_CHROME_TOP_INSET_PX = 180;
const MIN_CHROME_LEFT_INSET_PX = 20;
const MAX_CHROME_LEFT_INSET_PX = 420;

export interface DisplayMetrics {
  bounds: ScreenBox;
  workArea: ScreenBox;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function clipRectToBox(a: ScreenBox, b: ScreenBox): ScreenBox | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/**
 * Exact union area of axis-aligned rectangles clipped to `target` via X-sweep line
 * so overlapping occluders are never double-counted.
 */
function occludedUnionArea(target: ScreenBox, occluders: readonly ScreenBox[]): number {
  const rects: ScreenBox[] = [];
  for (const occ of occluders) {
    const clipped = clipRectToBox(target, occ);
    if (clipped) rects.push(clipped);
  }
  if (rects.length === 0) return 0;
  if (rects.length === 1) return rects[0].width * rects[0].height;

  const xs = Array.from(new Set(rects.flatMap((r) => [r.x, r.x + r.width]))).sort((a, b) => a - b);
  let total = 0;
  for (let i = 0; i < xs.length - 1; i++) {
    const x1 = xs[i];
    const x2 = xs[i + 1];
    const dx = x2 - x1;
    if (dx <= 0) continue;
    const ys: Array<[number, number]> = [];
    for (const r of rects) {
      if (r.x <= x1 && r.x + r.width >= x2) {
        ys.push([r.y, r.y + r.height]);
      }
    }
    if (ys.length === 0) continue;
    ys.sort((a, b) => a[0] - b[0]);
    let coveredY = 0;
    let curStart = ys[0][0];
    let curEnd = ys[0][1];
    for (let j = 1; j < ys.length; j++) {
      if (ys[j][0] <= curEnd) {
        if (ys[j][1] > curEnd) curEnd = ys[j][1];
      } else {
        coveredY += curEnd - curStart;
        curStart = ys[j][0];
        curEnd = ys[j][1];
      }
    }
    coveredY += curEnd - curStart;
    total += dx * coveredY;
  }
  return total;
}

function pickMatchingTrackedWindow(
  trackedWindows: readonly TrackedWindowInfo[],
  extBounds: { left: number; top: number; width: number; height: number } | null,
): TrackedWindowInfo | null {
  if (trackedWindows.length === 0) return null;
  if (!extBounds) {
    return trackedWindows.length === 1 ? trackedWindows[0] : null;
  }
  let best: TrackedWindowInfo | null = null;
  let bestDist = Infinity;
  for (const w of trackedWindows) {
    // Reject windows with mismatched dimensions or far-away positions so switching macOS Spaces
    // or minimizing the YouTube window never hijacks a different Chrome window.
    if (
      Math.abs(w.width - extBounds.width) > 64 ||
      Math.abs(w.height - extBounds.height) > 64 ||
      Math.abs(w.x - extBounds.left) > 450 ||
      Math.abs(w.y - extBounds.top) > 450
    ) {
      continue;
    }
    const dist =
      Math.abs(w.x - extBounds.left) +
      Math.abs(w.y - extBounds.top) +
      Math.abs(w.width - extBounds.width) +
      Math.abs(w.height - extBounds.height);
    if (dist < bestDist) {
      bestDist = dist;
      best = w;
    }
  }
  return best;
}

/**
 * Pure cursor hit-test against the bottom strip of `fullVisibleBounds` for YouTube control-bar peek.
 */
export function isCursorInBottomPeekZone(
  cursor: { x: number; y: number },
  fullVisibleBounds: ScreenBox | null,
  currentlyPeeking: boolean,
  peekPx = HOVER_PEEK_BOTTOM_PX,
): boolean {
  if (peekPx <= 0 || !fullVisibleBounds || fullVisibleBounds.height <= peekPx + 80) return false;
  const pad = currentlyPeeking ? HOVER_PEEK_HYSTERESIS_PX : 0;
  const minX = fullVisibleBounds.x - pad;
  const maxX = fullVisibleBounds.x + fullVisibleBounds.width + pad;
  const minY = fullVisibleBounds.y + fullVisibleBounds.height - peekPx - pad;
  const maxY = fullVisibleBounds.y + fullVisibleBounds.height + pad;
  return cursor.x >= minX && cursor.x <= maxX && cursor.y >= minY && cursor.y <= maxY;
}

/**
 * Pure cursor hit-test against the top strip of `fullVisibleBounds` for the in-video floating control bar.
 * Automatically expands vertically for narrow portrait videos (e.g. YouTube Shorts < 470px wide) where
 * the HUD bar wraps cleanly onto two compact rows.
 */
export function isCursorInTopBarZone(
  cursor: { x: number; y: number },
  fullVisibleBounds: ScreenBox | null,
  currentlyHovered: boolean,
  topBarPx?: number,
): boolean {
  if (!fullVisibleBounds || fullVisibleBounds.height < 90) return false;
  const baseTopPx =
    topBarPx ??
    (fullVisibleBounds.width < NARROW_OVERLAY_WIDTH_PX ? TOP_BAR_HOVER_NARROW_PX : TOP_BAR_HOVER_PX);
  const padY = currentlyHovered ? TOP_BAR_HYSTERESIS_PX : 0;
  const minX = fullVisibleBounds.x;
  const maxX = fullVisibleBounds.x + fullVisibleBounds.width;
  const minY = fullVisibleBounds.y;
  const maxY = Math.min(
    fullVisibleBounds.y + fullVisibleBounds.height - 24,
    fullVisibleBounds.y + baseTopPx + padY,
  );
  return cursor.x >= minX && cursor.x <= maxX && cursor.y >= minY && cursor.y <= maxY;
}

/**
 * Computes a sleek centered floating HUD pill anchored inside the frontmost visible browser window
 * when Sticky mode is running (`mainWindow` hidden) but no `<video>` rect is currently visible
 * (e.g. user opened a YouTube Short in another tab, scrolled into comments, or switched tabs).
 * Returns `null` if the browser window is hidden/on another Space or covered by another app.
 */
export function computeFloatingBarBounds(
  trackedWindows: readonly TrackedWindowInfo[] | null,
  preferredBounds: { left: number; top: number; width: number; height: number } | null = null,
  isFullscreen = false,
  topInsetPx = 92,
): { bounds: ScreenBox; isFullscreen: boolean } | null {
  if (!trackedWindows || trackedWindows.length === 0) return null;
  let target: TrackedWindowInfo | null = pickMatchingTrackedWindow(trackedWindows, preferredBounds);
  if (!target) {
    let bestArea = 0;
    for (const w of trackedWindows) {
      if (w.width < 320 || w.height < 180) continue;
      const area = w.width * w.height;
      if (area > bestArea) {
        bestArea = area;
        target = w;
      }
    }
  }
  if (!target || target.width < 320 || target.height < 180) return null;

  const pillW = Math.round(Math.min(580, Math.max(300, target.width - 40)));
  const pillH = pillW < NARROW_OVERLAY_WIDTH_PX ? 76 : 44;
  const x = Math.round(target.x + (target.width - pillW) / 2);
  const topOffset = isFullscreen
    ? 14
    : Math.min(topInsetPx, Math.max(12, target.height - pillH - 12));
  const y = Math.round(target.y + topOffset);
  const bounds: ScreenBox = { x, y, width: pillW, height: pillH };

  const pillArea = bounds.width * bounds.height;
  if (pillArea > 0 && target.occluders.length > 0) {
    const covered = occludedUnionArea(bounds, target.occluders);
    if (covered / pillArea >= 0.1) return null;
  }

  return { bounds, isFullscreen };
}

/**
 * Detects whether a tracked macOS window is in native fullscreen on `display`,
 * distinguishing non-notch fullscreen, notched MacBook fullscreen, and maximized windowed apps.
 */
export function detectNativeWindowFullscreen(
  win: ScreenBox,
  display: DisplayMetrics | null,
): { isFullscreen: boolean; hideTitlebar: boolean } {
  if (!display) return { isFullscreen: false, hideTitlebar: false };
  const { bounds: d, workArea: wa } = display;
  const spansWidth = Math.abs(win.x - d.x) <= 2 && Math.abs(win.width - d.width) <= 2;
  const reachesBottom = Math.abs(win.y + win.height - (d.y + d.height)) <= 2;
  const reachesTop = Math.abs(win.y - d.y) <= 2;
  const coversDock = win.height > wa.height + 2;
  const hasNotchInset = wa.y - d.y >= 30;
  const matchesNotchFullscreen =
    hasNotchInset && spansWidth && reachesBottom && win.y <= wa.y + 2;

  if ((spansWidth && reachesBottom && reachesTop) || matchesNotchFullscreen) {
    return { isFullscreen: true, hideTitlebar: reachesTop || coversDock };
  }
  return { isFullscreen: false, hideTitlebar: false };
}

/**
 * Computes how many pixels of Zoom's bottom toolbar zone (`peekPx`) are actually overlapped
 * by the overlay. Returns 0 when the detected content rect already sits cleanly above the
 * bottom meeting controls so moving the cursor near the bottom of the shared screen doesn't
 * needlessly crop the video.
 */
export function computeNativeBottomPeekPx(
  winHeight: number,
  contentRect: NativeContentRect | null | undefined,
  peekPx = ZOOM_HOVER_PEEK_BOTTOM_PX,
): number {
  if (winHeight <= 0 || peekPx <= 0) return 0;
  const bottomNorm = contentRect ? clamp01(contentRect.bottom) : 1;
  const gapBelowPx = Math.max(0, (1 - bottomNorm) * winHeight);
  const overlap = Math.round(peekPx - gapBelowPx);
  return overlap > 4 ? overlap : 0;
}

/**
 * Computes exact OS screen bounds, proportional canvas crop ratios, and occlusion visibility
 * for attaching the Stick-to-Video overlay directly onto a native macOS app window (e.g. Zoom).
 * When `contentRect` is provided (detected shared screen + speaker panel), crops both the
 * overlay window and canvas to that exact stage region so Zoom's top tab bar, docked right
 * Chat/Participants sidebar, and bottom controls remain live, clickable, and un-delayed.
 */
export function computeNativeWindowStickyLayout(params: {
  trackedWindows: readonly TrackedWindowInfo[] | null;
  targetWindowId: number | null;
  display: DisplayMetrics | null;
  hoverPeeking: boolean;
  contentRect?: NativeContentRect | null;
  peekBottomPx?: number;
  titlebarInsetPx?: number;
}): StickyOverlayLayout {
  const { trackedWindows, targetWindowId, display, hoverPeeking, contentRect } = params;
  const peekPx = params.peekBottomPx ?? ZOOM_HOVER_PEEK_BOTTOM_PX;
  const titlebarPx = params.titlebarInsetPx ?? WINDOW_TITLEBAR_INSET_PX;
  const hidden = (occluded = false): StickyOverlayLayout => ({
    visible: false,
    occluded,
    bounds: null,
    fullVisibleBounds: null,
    crop: FULL_CROP,
    isFullscreen: false,
    hoverPeeking: false,
  });

  if (!trackedWindows || trackedWindows.length === 0 || !targetWindowId || targetWindowId <= 0) {
    return hidden(false);
  }

  const win = trackedWindows.find((w) => w.windowId === targetWindowId);
  if (!win || win.width < 160 || win.height < 120) {
    return hidden(false);
  }

  const { isFullscreen, hideTitlebar } = detectNativeWindowFullscreen(win, display);
  const topInset = hideTitlebar ? 0 : titlebarPx;

  const hasValidContentRect =
    Boolean(contentRect) &&
    contentRect!.right - contentRect!.left >= 0.1 &&
    contentRect!.bottom - contentRect!.top >= 0.1;

  const rectLeft = hasValidContentRect ? clamp01(contentRect!.left) : 0;
  const rectRight = hasValidContentRect ? clamp01(contentRect!.right) : 1;
  const rectTop = hasValidContentRect ? clamp01(contentRect!.top) : 0;
  const rectBottom = hasValidContentRect ? clamp01(contentRect!.bottom) : 1;

  const effectiveTopPx = Math.max(rectTop * win.height, topInset);
  const effectiveBottomPx = rectBottom * win.height;
  const visX = win.x + rectLeft * win.width;
  const visY = win.y + effectiveTopPx;
  const visW = (rectRight - rectLeft) * win.width;
  const visH = effectiveBottomPx - effectiveTopPx;
  if (visW < 160 || visH < 90) {
    return hidden(false);
  }

  const fullVisibleBounds: ScreenBox = {
    x: Math.round(visX),
    y: Math.round(visY),
    width: Math.round(visW),
    height: Math.round(visH),
  };

  // Z-order occlusion check using exact union area: hide if other windows cover >= 10% of content rect
  const contentArea = fullVisibleBounds.width * fullVisibleBounds.height;
  if (contentArea > 0 && win.occluders.length > 0) {
    const covered = occludedUnionArea(fullVisibleBounds, win.occluders);
    if (covered / contentArea >= 0.1) {
      return hidden(true);
    }
  }

  const neededPeekPx = computeNativeBottomPeekPx(
    win.height,
    hasValidContentRect ? contentRect : null,
    peekPx,
  );
  const applyPeek = hoverPeeking && neededPeekPx > 0 && visH > neededPeekPx + 80;
  const finalH = applyPeek ? visH - neededPeekPx : visH;
  const bounds: ScreenBox = {
    x: Math.round(visX),
    y: Math.round(visY),
    width: Math.round(visW),
    height: Math.round(finalH),
  };

  const crop: NormalizedCrop = {
    left: clamp01((visX - win.x) / win.width),
    top: clamp01((visY - win.y) / win.height),
    right: clamp01((win.x + win.width - (visX + visW)) / win.width),
    bottom: clamp01((win.y + win.height - (visY + finalH)) / win.height),
  };

  if (crop.left + crop.right >= 0.9 || crop.top + crop.bottom >= 0.9) {
    return hidden(false);
  }

  return {
    visible: true,
    occluded: false,
    bounds,
    fullVisibleBounds,
    crop,
    isFullscreen,
    hoverPeeking: applyPeek,
  };
}

/**
 * Computes the exact OS screen bounds, canvas crop ratios, and visibility of the frameless
 * Stick-to-Video overlay by combining Chrome/Edge DOM geometry with macOS CoreGraphics bounds & z-order.
 */
export function computeStickyOverlayLayout(params: {
  browserGeometry: BrowserVideoGeometry | null;
  trackedWindows: readonly TrackedWindowInfo[] | null;
  hoverPeeking: boolean;
  peekBottomPx?: number;
}): StickyOverlayLayout {
  const { browserGeometry, trackedWindows, hoverPeeking } = params;
  const peekPx = params.peekBottomPx ?? HOVER_PEEK_BOTTOM_PX;
  const hidden = (occluded = false): StickyOverlayLayout => ({
    visible: false,
    occluded,
    bounds: null,
    fullVisibleBounds: null,
    crop: FULL_CROP,
    isFullscreen: false,
    hoverPeeking: false,
  });

  if (
    !browserGeometry ||
    !browserGeometry.visible ||
    !browserGeometry.tabActive ||
    browserGeometry.windowState === 'minimized' ||
    !browserGeometry.videoRect ||
    !browserGeometry.clipRect ||
    !browserGeometry.viewport
  ) {
    return hidden(false);
  }

  const extBounds = browserGeometry.windowBounds;
  let winBox: ScreenBox | null = null;
  let occluders: ScreenBox[] = [];

  if (trackedWindows !== null) {
    const matched = pickMatchingTrackedWindow(trackedWindows, extBounds);
    if (!matched) {
      return hidden(false);
    }
    winBox = { x: matched.x, y: matched.y, width: matched.width, height: matched.height };
    occluders = matched.occluders;
  } else if (extBounds) {
    winBox = {
      x: extBounds.left,
      y: extBounds.top,
      width: extBounds.width,
      height: extBounds.height,
    };
  }

  if (!winBox || winBox.width < 160 || winBox.height < 90) {
    return hidden(false);
  }

  const zoom = browserGeometry.zoomFactor > 0 ? browserGeometry.zoomFactor : 1;
  const isFullscreen =
    browserGeometry.isFullscreen || browserGeometry.windowState === 'fullscreen';
  const contentW = browserGeometry.viewport.width * zoom;
  const contentH = browserGeometry.viewport.height * zoom;
  const rawTopDelta = winBox.height - contentH;
  const rawLeftDelta = winBox.width - contentW;

  // Normal macOS Chrome tab+address+bookmarks bar is <= 180px; larger deltas indicate bottom-docked DevTools.
  const chromeTopInset =
    rawTopDelta <= 0
      ? 0
      : rawTopDelta <= MAX_CHROME_TOP_INSET_PX
        ? rawTopDelta
        : isFullscreen
          ? 0
          : DEFAULT_CHROME_TOP_INSET_PX;

  // Account for Chrome/Edge Vertical Tabs left sidebar (typically 48–340px); ignore tiny deltas (scrollbars <= 20px)
  const chromeLeftInset =
    isFullscreen || rawLeftDelta <= MIN_CHROME_LEFT_INSET_PX
      ? 0
      : rawLeftDelta <= MAX_CHROME_LEFT_INSET_PX
        ? rawLeftDelta
        : 0;

  const { videoRect, clipRect } = browserGeometry;
  const fullX = winBox.x + chromeLeftInset + videoRect.left * zoom;
  const fullY = winBox.y + chromeTopInset + videoRect.top * zoom;
  const fullW = videoRect.width * zoom;
  const fullH = videoRect.height * zoom;

  if (fullW < 120 || fullH < 70) {
    return hidden(false);
  }

  const visX = winBox.x + chromeLeftInset + clipRect.left * zoom;
  const visY = winBox.y + chromeTopInset + clipRect.top * zoom;
  const visW = clipRect.width * zoom;
  const visH = clipRect.height * zoom;

  if (visW < 120 || visH < 70) {
    return hidden(false);
  }

  const fullVisibleBounds: ScreenBox = {
    x: Math.round(visX),
    y: Math.round(visY),
    width: Math.round(visW),
    height: Math.round(visH),
  };

  // Z-order occlusion check using exact union area: hide if other app windows cover >= 10% of video rect
  const videoArea = fullVisibleBounds.width * fullVisibleBounds.height;
  if (videoArea > 0 && occluders.length > 0) {
    const covered = occludedUnionArea(fullVisibleBounds, occluders);
    if (covered / videoArea >= 0.1) {
      return hidden(true);
    }
  }

  const applyPeek = hoverPeeking && visH > peekPx + 80;
  const finalH = applyPeek ? visH - peekPx : visH;
  const bounds: ScreenBox = {
    x: Math.round(visX),
    y: Math.round(visY),
    width: Math.round(visW),
    height: Math.round(finalH),
  };

  const crop: NormalizedCrop = {
    left: clamp01((visX - fullX) / fullW),
    top: clamp01((visY - fullY) / fullH),
    right: clamp01((fullX + fullW - (visX + visW)) / fullW),
    bottom: clamp01((fullY + fullH - (visY + finalH)) / fullH),
  };

  if (crop.left + crop.right >= 0.9 || crop.top + crop.bottom >= 0.9) {
    return hidden(false);
  }

  return {
    visible: true,
    occluded: false,
    bounds,
    fullVisibleBounds,
    crop,
    isFullscreen,
    hoverPeeking: applyPeek,
  };
}
