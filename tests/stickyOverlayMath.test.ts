import { describe, expect, it } from 'vitest';
import {
  computeFloatingBarBounds,
  computeStickyOverlayLayout,
  HOVER_PEEK_BOTTOM_PX,
  isCursorInBottomPeekZone,
  isCursorInTopBarZone,
} from '../src/video/stickyOverlayMath';
import type { TrackedWindowInfo } from '../src/video/windowCapture';
import type { BrowserVideoGeometry } from '../src/video/youtubeCapture';

function makeGeometry(overrides: Partial<BrowserVideoGeometry> = {}): BrowserVideoGeometry {
  return {
    browser: 'com.google.Chrome',
    tabId: 12,
    visible: true,
    tabActive: true,
    windowState: 'normal',
    windowBounds: { left: 100, top: 60, width: 1280, height: 860 },
    zoomFactor: 1,
    videoRect: { left: 24, top: 56, width: 854, height: 480 },
    clipRect: { left: 24, top: 56, width: 854, height: 480 },
    viewport: { width: 1280, height: 772 }, // 88px Chrome toolbar/tab strip
    isFullscreen: false,
    ...overrides,
  };
}

describe('computeStickyOverlayLayout', () => {
  it('maps browser CSS video rect + Chrome toolbar inset + macOS CoreGraphics bounds accurately', () => {
    const tracked: TrackedWindowInfo[] = [
      { windowId: 77, x: 120, y: 80, width: 1280, height: 860, occluders: [] },
    ];
    const layout = computeStickyOverlayLayout({
      browserGeometry: makeGeometry(),
      trackedWindows: tracked,
      hoverPeeking: false,
    });
    expect(layout.visible).toBe(true);
    expect(layout.occluded).toBe(false);
    // Uses live tracked window (120, 80) + 88px Chrome top inset + (24, 56) video rect
    expect(layout.bounds).toEqual({ x: 144, y: 224, width: 854, height: 480 });
    expect(layout.crop).toEqual({ left: 0, top: 0, right: 0, bottom: 0 });
  });

  it('scales coordinates by Chrome zoom factor', () => {
    const geom = makeGeometry({
      zoomFactor: 1.25,
      viewport: { width: 1024, height: 618 }, // 618 * 1.25 = 772.5 -> 87.5px top inset
      videoRect: { left: 20, top: 40, width: 640, height: 360 },
      clipRect: { left: 20, top: 40, width: 640, height: 360 },
    });
    const layout = computeStickyOverlayLayout({
      browserGeometry: geom,
      trackedWindows: null,
      hoverPeeking: false,
    });
    expect(layout.visible).toBe(true);
    expect(layout.bounds).toEqual({
      x: Math.round(100 + 20 * 1.25),
      y: Math.round(60 + (860 - 618 * 1.25) + 40 * 1.25),
      width: Math.round(640 * 1.25),
      height: Math.round(360 * 1.25),
    });
  });

  it('crops top slice cleanly when user scrolls partially past the video without squishing', () => {
    const geom = makeGeometry({
      videoRect: { left: 24, top: -120, width: 854, height: 480 },
      clipRect: { left: 24, top: 0, width: 854, height: 360 },
    });
    const layout = computeStickyOverlayLayout({
      browserGeometry: geom,
      trackedWindows: null,
      hoverPeeking: false,
    });
    expect(layout.visible).toBe(true);
    expect(layout.bounds).toEqual({ x: 124, y: 148, width: 854, height: 360 });
    expect(layout.crop.top).toBeCloseTo(120 / 480, 5);
    expect(layout.crop.bottom).toBeCloseTo(0, 5);
  });

  it('shrinks bottom by 56px and adjusts bottom crop proportionally during hover peek', () => {
    const layout = computeStickyOverlayLayout({
      browserGeometry: makeGeometry(),
      trackedWindows: null,
      hoverPeeking: true,
    });
    expect(layout.visible).toBe(true);
    expect(layout.hoverPeeking).toBe(true);
    expect(layout.bounds).toEqual({
      x: 124,
      y: 204,
      width: 854,
      height: 480 - HOVER_PEEK_BOTTOM_PX,
    });
    expect(layout.fullVisibleBounds).toEqual({ x: 124, y: 204, width: 854, height: 480 });
    expect(layout.crop.top).toBe(0);
    expect(layout.crop.bottom).toBeCloseTo(HOVER_PEEK_BOTTOM_PX / 480, 5);
  });

  it('hides overlay immediately when another app window covers >= 10% of the video rect', () => {
    const tracked: TrackedWindowInfo[] = [
      {
        windowId: 77,
        x: 100,
        y: 60,
        width: 1280,
        height: 860,
        // Overlaps only Chrome sidebar, NOT the video rect -> stays visible
        occluders: [{ x: 1050, y: 100, width: 220, height: 600 }],
      },
    ];
    expect(
      computeStickyOverlayLayout({
        browserGeometry: makeGeometry(),
        trackedWindows: tracked,
        hoverPeeking: false,
      }).visible,
    ).toBe(true);

    // Now Slack/Finder covers a chunk of the video rect -> occluded & hidden
    tracked[0].occluders = [{ x: 200, y: 200, width: 500, height: 300 }];
    const occluded = computeStickyOverlayLayout({
      browserGeometry: makeGeometry(),
      trackedWindows: tracked,
      hoverPeeking: false,
    });
    expect(occluded.visible).toBe(false);
    expect(occluded.occluded).toBe(true);
  });

  it('hides overlay when tab is inactive, browser is minimized, or no tracked window is on screen', () => {
    expect(
      computeStickyOverlayLayout({
        browserGeometry: makeGeometry({ tabActive: false }),
        trackedWindows: null,
        hoverPeeking: false,
      }).visible,
    ).toBe(false);

    expect(
      computeStickyOverlayLayout({
        browserGeometry: makeGeometry({ windowState: 'minimized' }),
        trackedWindows: null,
        hoverPeeking: false,
      }).visible,
    ).toBe(false);

    expect(
      computeStickyOverlayLayout({
        browserGeometry: makeGeometry(),
        trackedWindows: [],
        hoverPeeking: false,
      }).visible,
    ).toBe(false);
  });

  it('hit-tests the bottom 56px hover peek zone with hysteresis', () => {
    const box = { x: 100, y: 200, width: 800, height: 450 };
    // Inside bottom 56px strip (y in [594, 650])
    expect(isCursorInBottomPeekZone({ x: 400, y: 620 }, box, false)).toBe(true);
    // Above strip (y = 588) -> false when not peeking, true within 12px hysteresis when peeking
    expect(isCursorInBottomPeekZone({ x: 400, y: 588 }, box, false)).toBe(false);
    expect(isCursorInBottomPeekZone({ x: 400, y: 588 }, box, true)).toBe(true);
    // Far above strip -> false even when peeking
    expect(isCursorInBottomPeekZone({ x: 400, y: 400 }, box, true)).toBe(false);
    // Too short to peek safely -> false
    expect(isCursorInBottomPeekZone({ x: 400, y: 290 }, { x: 100, y: 200, width: 300, height: 120 }, false)).toBe(false);
  });

  it('uses exact union area so overlapping small occluders are not double-counted', () => {
    // Video rect is (124, 204, 854x480) = 409,920 px^2; 10% threshold = 40,992 px^2.
    // Two identical overlapping 180x180 occluders have union area = 32,400 (< 10%), though summed = 64,800 (> 10%).
    const tracked: TrackedWindowInfo[] = [
      {
        windowId: 77,
        x: 100,
        y: 60,
        width: 1280,
        height: 860,
        occluders: [
          { x: 150, y: 220, width: 180, height: 180 },
          { x: 150, y: 220, width: 180, height: 180 },
        ],
      },
    ];
    expect(
      computeStickyOverlayLayout({
        browserGeometry: makeGeometry(),
        trackedWindows: tracked,
        hoverPeeking: false,
      }).visible,
    ).toBe(true);
  });

  it('rejects mismatched tracked Chrome windows (e.g., different Space or secondary window)', () => {
    const otherSpaceWin: TrackedWindowInfo[] = [
      { windowId: 99, x: 900, y: 500, width: 600, height: 500, occluders: [] },
    ];
    expect(
      computeStickyOverlayLayout({
        browserGeometry: makeGeometry(),
        trackedWindows: otherSpaceWin,
        hoverPeeking: false,
      }).visible,
    ).toBe(false);
  });

  it('falls back to standard top chrome inset when bottom-docked DevTools shrinks viewport height', () => {
    const geom = makeGeometry({
      viewport: { width: 1280, height: 420 }, // 440px delta -> bottom DevTools open!
    });
    const layout = computeStickyOverlayLayout({
      browserGeometry: geom,
      trackedWindows: null,
      hoverPeeking: false,
    });
    expect(layout.visible).toBe(true);
    // Uses 88px fallback top inset instead of shifting down by 440px
    expect(layout.bounds?.y).toBe(60 + 88 + 56);
  });

  it('offsets X accurately when Chrome/Edge Vertical Tabs left sidebar is open', () => {
    const geom = makeGeometry({
      windowBounds: { left: 0, top: 38, width: 1512, height: 944 },
      viewport: { width: 1300, height: 856 }, // 212px Vertical Tabs sidebar on left, 88px top toolbar
      videoRect: { left: 24, top: 56, width: 854, height: 480 },
      clipRect: { left: 24, top: 56, width: 854, height: 480 },
    });
    const layout = computeStickyOverlayLayout({
      browserGeometry: geom,
      trackedWindows: null,
      hoverPeeking: false,
    });
    expect(layout.visible).toBe(true);
    expect(layout.bounds).toEqual({
      x: 0 + 212 + 24,
      y: 38 + 88 + 56,
      width: 854,
      height: 480,
    });
  });

  it('hit-tests the top hover zone for the in-video control bar with hysteresis', () => {
    const box = { x: 200, y: 150, width: 854, height: 480 };
    expect(isCursorInTopBarZone({ x: 400, y: 170 }, box, false)).toBe(true);
    expect(isCursorInTopBarZone({ x: 400, y: 210 }, box, false)).toBe(false);
    expect(isCursorInTopBarZone({ x: 400, y: 210 }, box, true)).toBe(true);
    expect(isCursorInTopBarZone({ x: 400, y: 350 }, box, true)).toBe(false);
  });

  it('expands the top hover zone vertically for narrow portrait videos like YouTube Shorts', () => {
    const shortBox = { x: 420, y: 140, width: 360, height: 640 };
    // Row 2 of the wrapped compact toolbar (~72px from top) stays interactive on narrow Shorts
    expect(isCursorInTopBarZone({ x: 560, y: 212 }, shortBox, false)).toBe(true);
    expect(isCursorInTopBarZone({ x: 560, y: 240 }, shortBox, false)).toBe(false);
    expect(isCursorInTopBarZone({ x: 560, y: 235 }, shortBox, true)).toBe(true);
  });

  it('computes a centered fallback floating pill on the browser window and hides it when occluded', () => {
    const tracked: TrackedWindowInfo[] = [
      { windowId: 77, x: 100, y: 60, width: 1280, height: 860, occluders: [] },
    ];
    const pill = computeFloatingBarBounds(tracked, null);
    expect(pill).not.toBeNull();
    expect(pill?.bounds).toEqual({ x: 450, y: 152, width: 580, height: 44 });

    // Narrow browser window -> 2-row pill height (76px)
    const narrowTracked: TrackedWindowInfo[] = [
      { windowId: 78, x: 50, y: 60, width: 420, height: 700, occluders: [] },
    ];
    const narrowPill = computeFloatingBarBounds(narrowTracked, null);
    expect(narrowPill?.bounds).toEqual({ x: 70, y: 152, width: 380, height: 76 });

    // Fullscreen browser window -> preserves isFullscreen=true and anchors near top edge
    const fsPill = computeFloatingBarBounds(tracked, null, true);
    expect(fsPill).toEqual({
      bounds: { x: 450, y: 74, width: 580, height: 44 },
      isFullscreen: true,
    });

    // Occluded by another app covering the top-center of Chrome -> hidden
    tracked[0].occluders = [{ x: 400, y: 120, width: 500, height: 200 }];
    expect(computeFloatingBarBounds(tracked, null)).toBeNull();

    // No tracked window on screen -> hidden
    expect(computeFloatingBarBounds([], null)).toBeNull();
  });
});
