import { describe, expect, it } from 'vitest';
import type { AppInfo } from '../src/audio/appDiscovery';
import {
  BROWSER_PRESET_BUNDLE_IDS,
  findRememberedApp,
  findRememberedBrowserTab,
  readCapturePreferences,
  readRememberedTabUrl,
} from '../src/config/capturePreferences';

function app(pid: number, name: string, bundleId: string, isProducingAudio = false): AppInfo {
  return { pid, name, bundleId, isProducingAudio, audioChildPids: [], windowIds: [] };
}

function tab(id: number, url: string, opts: { audible?: boolean; active?: boolean } = {}) {
  return { id, url, audible: Boolean(opts.audible), active: Boolean(opts.active) };
}

describe('remembered capture source', () => {
  it('restores the app by bundle rather than stale PID or display name, even when quiet', () => {
    const preference = readCapturePreferences({
      lastApp: { pid: 123, name: 'Chrome', bundleId: 'com.google.Chrome' }, chromePreset: 'player',
    });
    const relaunched = app(456, 'Google Chrome', 'com.google.Chrome');
    const unrelated = app(123, 'Chrome', 'other.bundle', true);
    expect(findRememberedApp([unrelated, relaunched], preference.lastApp)).toBe(relaunched);
    expect(findRememberedApp([unrelated], preference.lastApp)).toBeNull();
    expect(preference).toEqual({
      lastApp: { name: 'Chrome', bundleId: 'com.google.Chrome' },
      chromePreset: 'player',
      zoomPreset: 'window',
      browserTabUrls: {},
    });
  });

  it('migrates legacy youtube preset to player, falls back removed pip to window, and persists zoomPreset', () => {
    expect(readCapturePreferences({ chromePreset: 'youtube' }).chromePreset).toBe('player');
    expect(readCapturePreferences({ chromePreset: 'pip' }).chromePreset).toBe('window');
    expect(readCapturePreferences({ zoomPreset: 'shared-screen' }).zoomPreset).toBe('shared-screen');
    expect(readCapturePreferences({ zoomPreset: 'invalid' }).zoomPreset).toBe('window');
  });

  it('does not arbitrarily match multiple same-name processes without bundle IDs', () => {
    const first = app(1, 'Chrome', '', true);
    const second = app(2, 'Chrome', '', true);
    const saved = { name: 'Chrome', bundleId: '' };
    expect(findRememberedApp([first, second], saved)).toBeNull();
    expect(findRememberedApp([first, { ...second, isProducingAudio: false }], saved)).toBe(first);
  });

  it('defaults to a whole window when older or invalid settings are loaded', () => {
    expect(readCapturePreferences(undefined)).toEqual({
      lastApp: null,
      chromePreset: 'window',
      zoomPreset: 'window',
      browserTabUrls: {},
    });
    expect(readCapturePreferences({ lastApp: { name: 'Chrome' }, chromePreset: 'bad' })).toEqual({
      lastApp: null,
      chromePreset: 'window',
      zoomPreset: 'window',
      browserTabUrls: {},
    });
  });

  it('persists sanitized per-browser tab URLs and rejects invalid or non-http(s) URLs', () => {
    const preference = readCapturePreferences({
      browserTabUrls: {
        [BROWSER_PRESET_BUNDLE_IDS.chrome]: 'https://user:secret@www.youtube.com/watch?v=abc123&t=42',
        [BROWSER_PRESET_BUNDLE_IDS.edge]: 'https://vimeo.com/987654',
        'org.mozilla.firefox': 'https://example.com/ignored',
      },
    });
    expect(preference.browserTabUrls).toEqual({
      [BROWSER_PRESET_BUNDLE_IDS.chrome]: 'https://www.youtube.com/watch?v=abc123&t=42',
      [BROWSER_PRESET_BUNDLE_IDS.edge]: 'https://vimeo.com/987654',
    });
    expect(readRememberedTabUrl('chrome://extensions')).toBeNull();
    expect(readRememberedTabUrl('file:///tmp/video.mp4')).toBeNull();
    expect(readRememberedTabUrl(`https://example.com/${'a'.repeat(520)}`)).toBeNull();
  });

  it('matches remembered browser tabs by exact URL, canonical video/path, then unambiguous origin', () => {
    const exactTarget = tab(10, 'https://www.youtube.com/watch?v=abc123&t=12', { active: true });
    const audibleDuplicate = tab(11, 'https://www.youtube.com/watch?v=abc123&t=12', { audible: true });
    expect(
      findRememberedBrowserTab([exactTarget, audibleDuplicate], 'https://www.youtube.com/watch?v=abc123&t=12'),
    ).toBe(audibleDuplicate);

    // Canonical YouTube ?v= match ignores changed timestamp/share params
    const resumedYt = tab(20, 'https://www.youtube.com/watch?v=abc123&t=99&si=xyz');
    const otherYt = tab(21, 'https://www.youtube.com/watch?v=other999', { audible: true });
    expect(
      findRememberedBrowserTab([otherYt, resumedYt], 'https://www.youtube.com/watch?v=abc123&t=5'),
    ).toBe(resumedYt);

    // Unambiguous same-origin fallback (single tab or single audible tab on that origin)
    const singleSameOrigin = tab(30, 'https://meet.example.com/room-new');
    expect(
      findRememberedBrowserTab([otherYt, singleSameOrigin], 'https://meet.example.com/room-old'),
    ).toBe(singleSameOrigin);

    const silentOriginA = tab(31, 'https://meet.example.com/room-a');
    const silentOriginB = tab(32, 'https://meet.example.com/room-b');
    expect(
      findRememberedBrowserTab([silentOriginA, silentOriginB], 'https://meet.example.com/room-old'),
    ).toBeNull();

    const audibleOriginB = tab(32, 'https://meet.example.com/room-b', { audible: true });
    expect(
      findRememberedBrowserTab([silentOriginA, audibleOriginB], 'https://meet.example.com/room-old'),
    ).toBe(audibleOriginB);
  });
});
