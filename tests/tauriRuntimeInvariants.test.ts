import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'target' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

describe('Tauri v2 & WKWebView runtime invariants', () => {
  it('never calls set_position immediately before set_size in Rust (macOS AppKit bottom-left anchor bug)', () => {
    const rustFiles = walkFiles(path.join(ROOT, 'src-tauri/src'), ['.rs']);
    const violations: string[] = [];
    for (const file of rustFiles) {
      const src = fs.readFileSync(file, 'utf8');
      // Detect `.set_position(...)` followed within a few lines by `.set_size(...)`
      if (/\.set_position\([\s\S]{0,220}?\.set_size\(/m.test(src)) {
        violations.push(path.relative(ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it('never uses 9-argument drawImage on VideoFrame in src/ui (macOS WKWebView ignores source crop rect)', () => {
    const uiFiles = walkFiles(path.join(ROOT, 'src/ui'), ['.ts', '.tsx']);
    const violations: string[] = [];
    for (const file of uiFiles) {
      const src = fs.readFileSync(file, 'utf8');
      // Any `drawImage(a, b, c, d, e, f, g, h, i)` (8 commas = 9 arguments) in UI code
      const matches = src.match(/drawImage\([^)]*\)/g) ?? [];
      for (const call of matches) {
        const commaCount = (call.match(/,/g) ?? []).length;
        if (commaCount >= 8) {
          violations.push(`${path.relative(ROOT, file)}: ${call}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps StickyOverlayWindow subscribed directly to overlay:layout and resets queued frames when hidden', () => {
    const stickySrc = fs.readFileSync(
      path.join(ROOT, 'src/ui/components/StickyOverlayWindow.tsx'),
      'utf8'
    );
    expect(stickySrc).toContain('onStickyOverlayLayout');
    expect(stickySrc).toContain('drawCroppedVideoFrame');
    expect(stickySrc).toContain('resetPipelineBuffers(true)');
  });

  it('keeps sticky overlay non-focusable and FullScreenAuxiliary-aware on macOS', () => {
    const overlaySrc = fs.readFileSync(path.join(ROOT, 'src-tauri/src/overlay.rs'), 'utf8');
    expect(overlaySrc).toContain('set_focusable(false)');
    expect(overlaySrc).toContain('FULL_SCREEN_AUXILIARY');
    expect(overlaySrc).toContain('SCREEN_SAVER_WINDOW_LEVEL');
  });

  it('gates sticky video routing on explicit sticky_video_active rather than channel presence', () => {
    const channelSrc = fs.readFileSync(
      path.join(ROOT, 'src-tauri/src/media_channel.rs'),
      'utf8'
    );
    expect(channelSrc).toContain('sticky_video_active');
    expect(channelSrc).toContain('pub fn set_video_route_sticky');
  });

  it('marks the empty flex drag area in TopBar with data-tauri-drag-region', () => {
    const topBarSrc = fs.readFileSync(
      path.join(ROOT, 'src/ui/components/TopBar.tsx'),
      'utf8'
    );
    expect(topBarSrc).toMatch(/className="app-topbar-left"[^>]*data-tauri-drag-region/);
  });

  it('streams high-frequency media over loopback binary WebSocket and guards against macOS App Nap', () => {
    const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src/ui/tauriBridge.ts'), 'utf8');
    expect(bridgeSrc).toContain('get_media_ws_endpoint');
    expect(bridgeSrc).toContain('connectLoopbackBinaryStream');

    const overlaySrc = fs.readFileSync(path.join(ROOT, 'src-tauri/src/overlay.rs'), 'utf8');
    expect(overlaySrc).toContain('set_latency_critical_activity');
    expect(overlaySrc).toContain('beginActivityWithOptions:reason:');

    const stateSrc = fs.readFileSync(path.join(ROOT, 'src-tauri/src/state.rs'), 'utf8');
    expect(stateSrc).toContain('set_latency_critical_activity(snap.running && !snap.paused)');
  });

  it('keeps bgm AudioContext lazy in warmUp and distinguishes Bluetooth HFP vs A2DP latency', () => {
    const audioEngineSrc = fs.readFileSync(path.join(ROOT, 'src/ui/audioEngine.ts'), 'utf8');
    const warmUpMatch = audioEngineSrc.match(/warmUp\(\):\s*void\s*\{[\s\S]*?\}/);
    expect(warmUpMatch).not.toBeNull();
    expect(warmUpMatch![0]).not.toContain('ensureBgWorklet');

    const tapSwift = fs.readFileSync(
      path.join(ROOT, 'native/macos/coreaudio_tap.swift'),
      'utf8'
    );
    expect(tapSwift).toContain('sr <= 24000 ? 65 : 185');
    expect(tapSwift).toContain('kAudioHardwarePropertyTapList');
  });

  it('avoids transparent-WKWebView backdrop-filter blur stalls and supports instant KEYFRAME on Sticky switch', () => {
    const overlayStyleSrc = fs.readFileSync(
      path.join(ROOT, 'src/ui/components/StickyOverlay.tsx'),
      'utf8'
    );
    expect(overlayStyleSrc).not.toContain('backdrop-filter');

    const capSwift = fs.readFileSync(
      path.join(ROOT, 'native/macos/window_capture.swift'),
      'utf8'
    );
    expect(capSwift).toContain('"KEYFRAME"');
  });

  it('serializes Sticky window visibility/bounds updates with a generation token and gates un-occlude on IDR keyframes', () => {
    const stateSrc = fs.readFileSync(path.join(ROOT, 'src-tauri/src/state.rs'), 'utf8');
    expect(stateSrc).toContain('sticky_apply_seq');
    expect(stateSrc).toContain('schedule_sticky_overlay_reconcile');
    expect(stateSrc).toContain('apply_sticky_bounds_on_main_thread');
    expect(stateSrc).toContain('require_video_keyframe');

    const stickySrc = fs.readFileSync(
      path.join(ROOT, 'src/ui/components/StickyOverlayWindow.tsx'),
      'utf8'
    );
    expect(stickySrc).toContain('onHiddenOrOccludedRef');
    expect(stickySrc).toContain('trimGopBufferOverflow');

    const cropSrc = fs.readFileSync(path.join(ROOT, 'src/ui/videoCrop.ts'), 'utf8');
    expect(cropSrc).toContain('vec4(texture(u_tex, v_uv).rgb, 1.0)');
    expect(cropSrc).toContain('preserveDrawingBuffer: true');

    // Never paint a black canvas before Frame #1 is drawn in Sticky mode
    expect(stickySrc).toContain('const canvasLive = hasDrawnFrame && !paused && !barOnly && layoutVisible;');

    // Opening/reopening the main window while in Sticky mode must NEVER auto-switch to Cinema
    const libSrc = fs.readFileSync(path.join(ROOT, 'src-tauri/src/lib.rs'), 'utf8');
    const reopenMatch = libSrc.match(/RunEvent::Reopen[\s\S]*?=>\s*\{[\s\S]*?\}/);
    expect(reopenMatch).not.toBeNull();
    expect(reopenMatch![0]).not.toContain('apply_view_mode("cinema")');
    expect(libSrc).toContain('set_main_window_focused');
  });
});
