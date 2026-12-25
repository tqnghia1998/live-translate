import type { AppInfo } from '../audio/appDiscovery';

export type VideoPreset = 'window' | 'player';
export type ZoomPreset = 'window' | 'shared-screen';
export type RememberedApp = Pick<AppInfo, 'name' | 'bundleId'>;

export const BROWSER_PRESET_BUNDLE_IDS = {
  chrome: 'com.google.Chrome',
  edge: 'com.microsoft.edgemac',
} as const;

export const ZOOM_BUNDLE_ID = 'us.zoom.xos' as const;

export type SupportedBrowserBundleId =
  (typeof BROWSER_PRESET_BUNDLE_IDS)[keyof typeof BROWSER_PRESET_BUNDLE_IDS];

export type RememberedBrowserTabs = Partial<Record<SupportedBrowserBundleId, string>>;

export function isSupportedBrowserBundleId(bundleId: string): bundleId is SupportedBrowserBundleId {
  return bundleId === BROWSER_PRESET_BUNDLE_IDS.chrome || bundleId === BROWSER_PRESET_BUNDLE_IDS.edge;
}

export interface CapturePreferences {
  lastApp: RememberedApp | null;
  chromePreset: VideoPreset;
  zoomPreset: ZoomPreset;
  browserTabUrls: RememberedBrowserTabs;
}

export function isVideoPreset(value: unknown): value is VideoPreset {
  return value === 'window' || value === 'player';
}

export function isZoomPreset(value: unknown): value is ZoomPreset {
  return value === 'window' || value === 'shared-screen';
}

export function readRememberedTabUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    const cleaned = parsed.toString();
    return cleaned.length <= 512 ? cleaned : null;
  } catch {
    return null;
  }
}

export function readRememberedApp(value: unknown): RememberedApp | null {
  if (!value || typeof value !== 'object') return null;
  const { name, bundleId } = value as Partial<RememberedApp>;
  if (typeof name !== 'string' || !name.trim() || name.length > 256 ||
      typeof bundleId !== 'string' || bundleId.length > 256) return null;
  return { name, bundleId };
}

export function readRememberedBrowserTabs(value: unknown): RememberedBrowserTabs {
  if (!value || typeof value !== 'object') return {};
  const raw = value as Record<string, unknown>;
  const result: RememberedBrowserTabs = {};
  for (const bundleId of Object.values(BROWSER_PRESET_BUNDLE_IDS)) {
    const url = readRememberedTabUrl(raw[bundleId]);
    if (url) result[bundleId] = url;
  }
  return result;
}

export function readCapturePreferences(value: unknown): CapturePreferences {
  const saved = value && typeof value === 'object'
    ? value as { lastApp?: unknown; chromePreset?: unknown; zoomPreset?: unknown; browserTabUrls?: unknown }
    : {};
  const preset: VideoPreset = saved.chromePreset === 'youtube' || saved.chromePreset === 'player'
    ? 'player'
    : 'window';
  const zoomPreset: ZoomPreset = isZoomPreset(saved.zoomPreset) ? saved.zoomPreset : 'window';
  return {
    lastApp: readRememberedApp(saved.lastApp),
    chromePreset: preset,
    zoomPreset,
    browserTabUrls: readRememberedBrowserTabs(saved.browserTabUrls),
  };
}

function canonicalTabKey(rawUrl: string): { origin: string; key: string } | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const isYoutubeWatch = (u.hostname === 'www.youtube.com' || u.hostname === 'm.youtube.com') &&
      u.pathname === '/watch';
    const videoId = isYoutubeWatch ? u.searchParams.get('v') : null;
    const key = videoId ? `${u.origin}${u.pathname}?v=${videoId}` : `${u.origin}${u.pathname}`;
    return { origin: u.origin, key };
  } catch {
    return null;
  }
}

function pickBestTabMatch<T extends { audible: boolean; active: boolean }>(matches: readonly T[]): T | null {
  if (matches.length === 0) return null;
  return matches.find((t) => t.audible) ?? matches.find((t) => t.active) ?? matches[0];
}

export function findRememberedBrowserTab<
  T extends { id: number; url: string; audible: boolean; active: boolean },
>(tabs: readonly T[], savedUrl: string | undefined): T | null {
  if (!savedUrl || tabs.length === 0) return null;

  const exact = tabs.filter((t) => t.url === savedUrl);
  if (exact.length > 0) return pickBestTabMatch(exact);

  const savedCanon = canonicalTabKey(savedUrl);
  if (!savedCanon) return null;

  const canonicalMatches = tabs.filter((t) => canonicalTabKey(t.url)?.key === savedCanon.key);
  if (canonicalMatches.length > 0) return pickBestTabMatch(canonicalMatches);

  // Fall back to same-origin only when unambiguous (single tab or single audible tab on that site).
  const sameOrigin = tabs.filter((t) => canonicalTabKey(t.url)?.origin === savedCanon.origin);
  if (sameOrigin.length === 1) return sameOrigin[0];
  const audibleSameOrigin = sameOrigin.filter((t) => t.audible);
  if (audibleSameOrigin.length === 1) return audibleSameOrigin[0];
  return null;
}

export function findRememberedApp<T extends AppInfo>(apps: readonly T[], saved: RememberedApp | null): T | null {
  if (!saved) return null;
  const matches = apps.filter((app) => saved.bundleId
    ? app.bundleId === saved.bundleId
    : !app.bundleId && app.name === saved.name);
  if (matches.length <= 1) return matches[0] ?? null;
  const playing = matches.filter((app) => app.isProducingAudio);
  // A name alone cannot distinguish two unrelated Windows processes.
  if (!saved.bundleId) return playing.length === 1 ? playing[0] : null;
  return playing[0] ?? matches[0];
}
