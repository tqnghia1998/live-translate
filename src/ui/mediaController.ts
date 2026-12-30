import type { AppInfo } from '../audio/appDiscovery';
import type { RememberedApp, VideoPreset } from '../config/capturePreferences';
import {
  type SupportedLanguage,
  type TranslationTerm,
} from '../config/constants';
import type { UsageSnapshot } from '../soniox/usageTracker';
import type { RoomSnapshot } from '../share/desktopRooms';
import type {
  BgmAudioPayload,
  BrowserTabState,
  NativeContentRectPayload,
  NativeVideoFramePayload,
  OverlayLayoutPayload,
  RawPassthroughAudioPayload,
  RawPassWindowPayload,
  SubtitlePayload,
  SupportedBrowserBundleId,
  TranslatedAudioPayload,
  TranslatorAPI,
  TranslatorStateSnapshot,
  ViewMode,
  WindowCaptureSource,
  YoutubeTabState,
  ZoomPreset,
  ZoomWindowsSnapshot,
} from '../preload';
import {
  formatAudioSyncOffset,
  isValidTranslationLatencyMs,
  LiveLipSyncMath,
  MAX_VIDEO_QUEUE_DELAY_MS,
  SyncSeverityDwellTracker,
  type LipSyncBreakdown,
} from './lipSyncMath';
import { WebAudioPlaybackEngine } from './audioEngine';
import { isTauriRuntime, sendStickyDelay, type StickyFrameStats } from './tauriBridge';
import { drawCroppedVideoFrame } from './videoCrop';

const BACKLOG_BOOST_ON_QUEUE_MS = 750;
const BACKLOG_BOOST_HOLD_MS = 300;
const BACKLOG_BOOST_OFF_QUEUE_MS = 350;
const BACKLOG_BOOST_COOLDOWN_MS = 2000;
const TRANSLATED_VOLUME_STORAGE_KEY = 'lt.translatedVolumePct';
export const DEFAULT_TRANSLATED_VOLUME_PCT = 65;

export function translatedVolumePctToGain(pct: number): number {
  const clamped = Math.max(10, Math.min(100, Math.round(pct)));
  // Natural audio taper: 65% -> ~0.56 (-5 dB, matching Zoom/YouTube speech); 100% -> 1.0
  return Math.pow(clamped / 100, 1.35);
}

export const LANG_DISPLAY_NAMES: Record<SupportedLanguage, string> = {
  en: 'English',
  zh: 'Chinese',
  id: 'Indonesian',
  vi: 'Vietnamese',
};

export const CHROME_BUNDLE_ID = 'com.google.Chrome' as const;
export const EDGE_BUNDLE_ID = 'com.microsoft.edgemac' as const;
export const ZOOM_BUNDLE_ID = 'us.zoom.xos' as const;
export const SUPPORTED_BROWSERS: readonly SupportedBrowserBundleId[] = [
  CHROME_BUNDLE_ID,
  EDGE_BUNDLE_ID,
];

export interface SyncStatus {
  visible: boolean;
  severity: 'neutral' | 'synced' | 'lag';
  syncLabel: string;
  delayLabel: string;
  fpsLabel: string;
  syncTooltip: string;
  delayTooltip: string;
  fpsTooltip: string;
}

const EMPTY_SYNC_STATUS: SyncStatus = {
  visible: false,
  severity: 'neutral',
  syncLabel: '',
  delayLabel: '',
  fpsLabel: '',
  syncTooltip: '',
  delayTooltip: '',
  fpsTooltip: '',
};

export interface ToastMessage {
  id: number;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface UISnapshot {
  state: TranslatorStateSnapshot | null;
  apps: AppInfo[];
  selectedApp: AppInfo | null;
  rememberedApp: RememberedApp | null;
  selectedSourceSubtitle: string | null;
  videoPreset: VideoPreset;
  zoomPreset: ZoomPreset;
  selectedZoomWindowId: number | null;
  zoomWindowsSnapshot: ZoomWindowsSnapshot;
  zoomWindowsPid: number | null;
  browserTabsState: YoutubeTabState;
  preferredBrowserTabByBundle: Partial<Record<SupportedBrowserBundleId, number>>;
  startStopPending: 'starting' | 'stopping' | null;
  pausePending: 'pausing' | 'resuming' | null;
  cinemaOpen: boolean;
  viewMode: ViewMode;
  overlayLayout: OverlayLayoutPayload;
  captionsEnabled: boolean;
  hasRenderedFirstFrame: boolean;
  stageMode: 'idle' | 'status' | 'buffering' | 'live';
  stageMessage: string;
  bufferPct: number;
  showYoutubeRetry: boolean;
  sourceCaption: string;
  sourceCaptionFaded: boolean;
  translatedCaption: string;
  translatedCaptionFaded: boolean;
  syncStatus: SyncStatus;
  usage: UsageSnapshot | null;
  roomState: RoomSnapshot | null;
  preferredBgmVolumePct: number;
  translatedVolumePct: number;
  audioSyncOffsetMs: number;
  toast: ToastMessage | null;
  needsCredentialsPrompt: { target: 'settings' | 'server' | 'room'; seq: number } | null;
}

interface QueuedEncodedPacket {
  chunk: EncodedVideoChunk;
  capturedAtMs: number;
  isKeyFrame: boolean;
}

class EncodedDelayQueue {
  private queue: QueuedEncodedPacket[] = [];
  private delayMs = 1550;
  private readonly maxBufferMs = 7000;

  getDelayMs(): number {
    return this.delayMs;
  }
  setDelayMs(ms: number): void {
    this.delayMs = Math.max(0, Math.min(MAX_VIDEO_QUEUE_DELAY_MS, ms));
  }
  clear(): void {
    this.queue = [];
  }
  push(chunk: EncodedVideoChunk, capturedAtMs: number): void {
    this.queue.push({ chunk, capturedAtMs, isKeyFrame: chunk.type === 'key' });
    while (this.queue.length > 2 && capturedAtMs - this.queue[0].capturedAtMs > this.maxBufferMs) {
      const nextKey = this.queue.findIndex((item, idx) => idx > 0 && item.isKeyFrame);
      if (nextKey > 0) this.queue.splice(0, nextKey);
      else this.queue.shift();
    }
  }
  popDue(nowMs: number, maxPop = 4): QueuedEncodedPacket[] {
    if (this.queue.length === 0) return [];
    const oldestAge = nowMs - this.queue[0].capturedAtMs;
    if (oldestAge > this.delayMs + 350) {
      let bestKeyIdx = -1;
      for (let i = 1; i < this.queue.length; i++) {
        const age = nowMs - this.queue[i].capturedAtMs;
        if (this.queue[i].isKeyFrame && age >= this.delayMs - 100) bestKeyIdx = i;
      }
      if (bestKeyIdx > 0) this.queue.splice(0, bestKeyIdx);
    }
    const due: QueuedEncodedPacket[] = [];
    while (
      due.length < maxPop &&
      this.queue.length > 0 &&
      nowMs - this.queue[0].capturedAtMs >= this.delayMs
    ) {
      const item = this.queue.shift();
      if (item) due.push(item);
    }
    return due;
  }
  bufferedSpanMs(nowMs: number): number {
    if (this.queue.length === 0) return 0;
    return Math.max(0, Math.round(nowMs - this.queue[0].capturedAtMs));
  }
}

interface SubtitleCueTrack {
  seq: number;
  finalBuf: string;
  sentenceDone: boolean;
  fadeTimer: number | null;
  clearTimer: number | null;
  pendingTimers: Set<number>;
}

interface SpokenSubtitleCue {
  streamId: string;
  text: string;
  startAtPerf: number;
  endAtPerf: number;
}

interface DecodedVideoItem {
  frame: VideoFrame;
  capPerf: number;
  poppedDelayMs: number;
  presentAtPerf: number;
}

const DECODE_LEAD_MS = 35;
const MAX_DECODED_QUEUE = 6;
const SENTENCE_END_TAIL_RE = /[.!?。！？]["'”’»）)]*$/;

function createCueTrack(): SubtitleCueTrack {
  return {
    seq: 0,
    finalBuf: '',
    sentenceDone: false,
    fadeTimer: null,
    clearTimer: null,
    pendingTimers: new Set<number>(),
  };
}

function emptyBrowserTabState(browser: SupportedBrowserBundleId): BrowserTabState {
  return {
    browser,
    extensionConnected: false,
    tabs: [],
    selectedTabId: null,
    rememberedTabId: null,
  };
}

function emptyYoutubeTabState(): YoutubeTabState {
  return {
    activeBrowser: CHROME_BUNDLE_ID,
    browsers: {
      [CHROME_BUNDLE_ID]: emptyBrowserTabState(CHROME_BUNDLE_ID),
      [EDGE_BUNDLE_ID]: emptyBrowserTabState(EDGE_BUNDLE_ID),
    },
    extensionConnected: false,
    tabs: [],
    selectedTabId: null,
  };
}

function evictOldestMapEntries<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function formatSpokenClause(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function splitCompletedSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？])|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function computeCueLimit(text: string, latinMaxChars: number): number {
  const cjkCount = (text.match(/[\u3040-\u30ff\u3400-\u9fff]/g) || []).length;
  return cjkCount > text.length * 0.3 ? Math.round(latinMaxChars * 0.48) : latinMaxChars;
}

function trimAtCleanBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = text.slice(text.length - maxChars);
  const clauseMatch = tail.match(/^[^,，、;；]{1,24}[,，、;；]\s*(.+)$/);
  if (clauseMatch && clauseMatch[1].length >= Math.round(maxChars * 0.45)) {
    return clauseMatch[1].trim();
  }
  const firstSpace = tail.indexOf(' ');
  if (firstSpace > 0 && firstSpace < Math.round(maxChars * 0.35)) {
    return tail.slice(firstSpace + 1).trim();
  }
  return tail.trim();
}

function formatActiveCue(text: string, latinMaxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const sentences = splitCompletedSentences(clean);
  const current = sentences.length > 0 ? sentences[sentences.length - 1] : clean;
  const maxChars = computeCueLimit(current, latinMaxChars);
  if (current.length <= maxChars) return current;
  return trimAtCleanBoundary(current, maxChars);
}

function extractAvcCodecFromAnnexB(data: Uint8Array): string | null {
  for (let i = 0; i + 7 < data.length; i++) {
    let naluOffset = -1;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      naluOffset = i + 4;
    } else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      naluOffset = i + 3;
    }
    if (naluOffset !== -1 && naluOffset + 3 < data.length) {
      const nalType = data[naluOffset] & 0x1f;
      if (nalType === 7) {
        const profile = data[naluOffset + 1].toString(16).padStart(2, '0').toUpperCase();
        const constraints = data[naluOffset + 2].toString(16).padStart(2, '0').toUpperCase();
        const level = data[naluOffset + 3].toString(16).padStart(2, '0').toUpperCase();
        return `avc1.${profile}${constraints}${level}`;
      }
    }
  }
  return null;
}

export function browserShortName(bundleId: SupportedBrowserBundleId): string {
  return bundleId === EDGE_BUNDLE_ID ? 'Edge' : 'Chrome';
}

export function browserExtensionsUrl(bundleId: SupportedBrowserBundleId): string {
  return bundleId === EDGE_BUNDLE_ID ? 'edge://extensions' : 'chrome://extensions';
}

export class MediaController {
  private readonly api: TranslatorAPI;
  private readonly audioEngine = new WebAudioPlaybackEngine();
  private readonly lipSyncMath = new LiveLipSyncMath();
  private readonly delayQueue = new EncodedDelayQueue();

  private readonly listeners = new Set<() => void>();
  private readonly unsubscribers: Array<() => void> = [];

  // Direct DOM refs for 60Hz zero-rerender rendering
  private videoCanvas: HTMLCanvasElement | null = null;
  private videoCtx: CanvasRenderingContext2D | null = null;
  private lastRenderedFrame: VideoFrame | null = null;

  // State fields
  private state: TranslatorStateSnapshot | null = null;
  private apps: AppInfo[] = [];
  private selectedApp: AppInfo | null = null;
  private rememberedApp: RememberedApp | null = null;
  private chromePreset: VideoPreset = 'window';
  private videoPreset: VideoPreset = 'window';
  private zoomPreset: ZoomPreset = 'window';
  private selectedZoomWindowId: number | null = null;
  private zoomWindowsSnapshot: ZoomWindowsSnapshot = { windows: [], sharedScreenWindowId: null };
  private zoomWindowsPid: number | null = null;
  private zoomWindowsSeq = 0;
  private browserTabsState: YoutubeTabState = emptyYoutubeTabState();
  private readonly preferredBrowserTabByBundle = new Map<SupportedBrowserBundleId, number>();
  private readonly rememberedTabUrlByBundle = new Map<SupportedBrowserBundleId, string>();
  private pendingBrowserTarget: { browser: SupportedBrowserBundleId; tabId: number } | null = null;

  private startStopPending: 'starting' | 'stopping' | null = null;
  private pausePending: 'pausing' | 'resuming' | null = null;
  private cinemaOpen = true;
  private viewMode: ViewMode = 'cinema';
  private overlayLayout: OverlayLayoutPayload = {
    visible: false,
    occluded: false,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    hoverPeeking: false,
    topBarVisible: false,
    floatingBarOnly: false,
    isFullscreen: false,
  };
  private nativeContentRect: NativeContentRectPayload | null = null;
  private captionsEnabled = true;
  private preferredBgmVolumePct = 100;
  private translatedVolumePct = DEFAULT_TRANSLATED_VOLUME_PCT;
  private pickerOpen = false;
  private pickerActiveApp: AppInfo | null = null;
  private pickerRefreshTimer: number | null = null;
  private idleAppPollTimer: number | null = null;

  // Stage & subtitles state
  private stageMode: 'idle' | 'status' | 'buffering' | 'live' = 'idle';
  private stageMessage = 'Pick an app to start.';
  private bufferPct = 0;
  private lastEmittedBufferPct = -1;
  private youtubeRetry = false;
  private sourceCaption = '';
  private sourceCaptionFaded = false;
  private translatedCaption = '';
  private translatedCaptionFaded = false;
  private syncStatus: SyncStatus = EMPTY_SYNC_STATUS;
  private usage: UsageSnapshot | null = null;
  private roomState: RoomSnapshot | null = null;
  private toast: ToastMessage | null = null;
  private toastSeq = 0;
  private toastTimer: number | null = null;
  private toastPaused = false;
  private viewModeSwitchSeq = 0;
  private credentialsPromptSeq = 0;
  private needsCredentialsPrompt: { target: 'settings' | 'server' | 'room'; seq: number } | null =
    null;

  // Video & subtitle runtime state
  private appRefreshSeq = 0;
  private appSelectionSeq = 0;
  private initSeq = 0;
  private lastRunningState = false;
  private lastPausedState = false;
  private currentVideoSourceId: string | null = null;
  private nativeVideoActive = false;
  private lockedNativeWindowId: number | null = null;
  private wholeWindowId: number | undefined;
  private zoomPollTimer: number | undefined;
  private youtubeRun: number | null = null;
  private youtubeGateAudio = false;
  private decoderNeedsKeyFrame = true;
  private lastNativeCodec = 'avc1.64002A';
  private webCodecsActiveCodec: 'h264' | 'vp8' = 'vp8';
  private webCodecsH264CodecString = 'avc1.640032';
  private configuringWebCodecs = false;
  private activeVideoStream: MediaStream | null = null;
  private activeVideoReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private videoEncoder: VideoEncoder | null = null;
  private videoDecoder: VideoDecoder | null = null;
  private readonly decodedFrameQueue: DecodedVideoItem[] = [];
  private renderRafId: number | null = null;
  private captureRunId = 0;
  private nativePtsOffsetMs: number | null = null;
  private lastNativePtsMs = -1;
  private lastSmoothCapPerf = 0;
  private encodedWidth = 0;
  private encodedHeight = 0;
  private frameCounter = 0;
  private renderedFrames = 0;
  private fpsWindowStart = performance.now();
  private lastTickMs = performance.now();
  private lastStatusUiUpdateMs = 0;
  private lastStickyStatusUiUpdateMs = 0;
  private lastSentStickyDelayMs = -1;
  private readonly syncSeverityTracker = new SyncSeverityDwellTracker();
  private currentFps = 0;
  private hasRenderedFirstFrame = false;
  private readonly encodeStartTimes = new Map<number, number>();
  private readonly decodeStartTimes = new Map<number, number>();
  private readonly frameCapturePerfTimes = new Map<
    number,
    { capPerf: number; poppedDelayMs: number }
  >();

  private backlogBoostActive = false;
  private backlogHighSincePerf = 0;
  private lastBacklogTogglePerf = 0;

  private readonly sourceCue = createCueTrack();
  private readonly translatedCue = createCueTrack();
  private readonly spokenCuesById = new Map<string, SpokenSubtitleCue>();
  private spokenCueQueue: SpokenSubtitleCue[] = [];
  private activeSpokenCue: SpokenSubtitleCue | null = null;
  private lastScheduledSpokenEndPerf = 0;
  private spokenCueTimer: number | null = null;
  private workletPrimed = false;

  private cachedSnapshot: UISnapshot;

  constructor(api: TranslatorAPI) {
    this.api = api;
    this.translatedVolumePct = this.loadSavedTranslatedVolumePct();
    this.audioEngine.setTranslatedVolume(translatedVolumePctToGain(this.translatedVolumePct));
    this.cachedSnapshot = this.buildSnapshot();
    this.setupAudioEngineCallback();
    this.setupIpcSubscriptions();
    window.addEventListener('beforeunload', this.handleBeforeUnload);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): UISnapshot => {
    return this.cachedSnapshot;
  };

  private emitChange(): void {
    this.cachedSnapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private buildSnapshot(): UISnapshot {
    const preferredTabs: Partial<Record<SupportedBrowserBundleId, number>> = {};
    for (const [k, v] of this.preferredBrowserTabByBundle) {
      preferredTabs[k] = v;
    }
    return {
      state: this.state,
      apps: this.apps,
      selectedApp: this.selectedApp,
      rememberedApp: this.rememberedApp,
      selectedSourceSubtitle: this.computeSelectedSourceSubtitle(),
      videoPreset: this.videoPreset,
      zoomPreset: this.zoomPreset,
      selectedZoomWindowId: this.selectedZoomWindowId,
      zoomWindowsSnapshot: this.zoomWindowsSnapshot,
      zoomWindowsPid: this.zoomWindowsPid,
      browserTabsState: this.browserTabsState,
      preferredBrowserTabByBundle: preferredTabs,
      startStopPending: this.startStopPending,
      pausePending: this.pausePending,
      cinemaOpen: this.cinemaOpen,
      viewMode: this.viewMode,
      overlayLayout: this.overlayLayout,
      captionsEnabled: this.captionsEnabled,
      hasRenderedFirstFrame: this.hasRenderedFirstFrame,
      stageMode: this.stageMode,
      stageMessage: this.stageMessage,
      bufferPct: this.bufferPct,
      showYoutubeRetry:
        this.cinemaOpen &&
        this.appSupportsPresets(this.selectedApp) &&
        this.videoPreset === 'player' &&
        this.youtubeRetry,
      sourceCaption: this.sourceCaption,
      sourceCaptionFaded: this.sourceCaptionFaded,
      translatedCaption: this.translatedCaption,
      translatedCaptionFaded: this.translatedCaptionFaded,
      syncStatus: this.syncStatus,
      usage: this.usage,
      roomState: this.roomState,
      preferredBgmVolumePct: this.preferredBgmVolumePct,
      translatedVolumePct: this.translatedVolumePct,
      audioSyncOffsetMs: this.lipSyncMath.getAudioSyncOffsetMs(),
      toast: this.toast,
      needsCredentialsPrompt: this.needsCredentialsPrompt,
    };
  }

  private computeSelectedSourceSubtitle(): string | null {
    if (!this.selectedApp) return null;
    const bundle = this.browserBundleForApp(this.selectedApp);
    if (bundle && this.videoPreset === 'player') {
      const bState = this.getBrowserTabState(bundle);
      const activeTabId =
        bState.selectedTabId ?? this.preferredBrowserTabByBundle.get(bundle) ?? null;
      const activeTab =
        activeTabId !== null ? bState.tabs.find((t) => t.id === activeTabId) : undefined;
      if (activeTab) {
        return activeTab.title.trim() || activeTab.url;
      }
      return `${browserShortName(bundle)} Tab`;
    }
    if (this.isZoomApp(this.selectedApp)) {
      if (this.selectedZoomWindowId !== null) {
        const win = this.zoomWindowsSnapshot.windows.find(
          (w) => w.windowId === this.selectedZoomWindowId
        );
        return win?.title.trim() || 'Window';
      }
      if (this.zoomPreset === 'shared-screen') {
        return 'Shared Screen';
      }
    }
    return null;
  }

  attachCanvas(canvas: HTMLCanvasElement | null): void {
    this.videoCanvas = canvas;
    this.videoCtx = canvas ? canvas.getContext('2d', { alpha: false, desynchronized: true }) : null;
    if (canvas && this.videoCtx && this.lastRenderedFrame) {
      this.drawFrameToCanvas(this.lastRenderedFrame);
    }
  }

  getVideoDelayMs(): number {
    return this.delayQueue.getDelayMs();
  }

  private drawFrameToCanvas(frame: VideoFrame): void {
    if (!this.videoCanvas || !this.videoCtx) return;
    const contentCrop =
      this.viewMode === 'cinema' &&
      this.nativeVideoActive &&
      this.nativeContentRect &&
      this.nativeContentRect.right - this.nativeContentRect.left >= 0.1 &&
      this.nativeContentRect.bottom - this.nativeContentRect.top >= 0.1
        ? {
            left: this.nativeContentRect.left,
            top: this.nativeContentRect.top,
            right: 1 - this.nativeContentRect.right,
            bottom: 1 - this.nativeContentRect.bottom,
          }
        : null;
    const crop =
      this.viewMode === 'sticky'
        ? this.overlayLayout.crop
        : (contentCrop ?? { left: 0, top: 0, right: 0, bottom: 0 });
    drawCroppedVideoFrame(this.videoCanvas, this.videoCtx, frame, crop);
  }

  private clearLastRenderedFrame(): void {
    if (this.lastRenderedFrame) {
      try {
        this.lastRenderedFrame.close();
      } catch {
        // Ignore already-closed frame
      }
      this.lastRenderedFrame = null;
    }
  }

  // MARK: - Helpers

  browserBundleForApp(app: AppInfo | null): SupportedBrowserBundleId | null {
    if (this.state?.platform !== 'darwin' || !app?.bundleId) return null;
    if (app.bundleId === CHROME_BUNDLE_ID || app.bundleId === EDGE_BUNDLE_ID) return app.bundleId;
    return null;
  }

  appSupportsPresets(app: AppInfo | null): boolean {
    return this.browserBundleForApp(app) !== null;
  }

  isZoomApp(app: AppInfo | null): boolean {
    return this.state?.platform === 'darwin' && app?.bundleId === ZOOM_BUNDLE_ID;
  }

  appSupportsSticky(app: AppInfo | null): boolean {
    return this.browserBundleForApp(app) !== null || this.isZoomApp(app);
  }

  appHasSubmenu(app: AppInfo | null): boolean {
    return this.appSupportsPresets(app) || this.isZoomApp(app);
  }

  getBrowserTabState(bundleId: SupportedBrowserBundleId): BrowserTabState {
    return this.browserTabsState.browsers?.[bundleId] ?? emptyBrowserTabState(bundleId);
  }

  private formatUiError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim() || 'Something went wrong.';
  }

  private scheduleToastDismiss(delayMs: number): void {
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = null;
      this.toastPaused = false;
      this.toast = null;
      this.emitChange();
    }, delayMs);
  }

  showToast(level: 'info' | 'warn' | 'error', text: string): void {
    const cleaned = text.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim();
    if (!cleaned) return;
    this.toast = { id: ++this.toastSeq, level, text: cleaned };
    this.toastPaused = false;
    this.emitChange();
    const durationMs = level === 'error' ? 6500 : level === 'warn' ? 4500 : 3200;
    this.scheduleToastDismiss(durationMs);
  }

  pauseToastAutoDismiss(): void {
    if (!this.toast) return;
    this.toastPaused = true;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
  }

  resumeToastAutoDismiss(): void {
    if (!this.toast || !this.toastPaused) return;
    this.toastPaused = false;
    this.scheduleToastDismiss(1800);
  }

  dismissToast(): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastPaused = false;
    if (this.toast) {
      this.toast = null;
      this.emitChange();
    }
  }

  clearCredentialsPrompt(): void {
    if (this.needsCredentialsPrompt) {
      this.needsCredentialsPrompt = null;
      this.emitChange();
    }
  }

  // MARK: - Lifecycle

  async init(): Promise<void> {
    const seq = ++this.initSeq;
    if (this.unsubscribers.length === 0) {
      this.setupIpcSubscriptions();
      window.addEventListener('beforeunload', this.handleBeforeUnload);
    }
    this.updateDelayTarget(this.lipSyncMath.getBreakdown().targetQueueDelayMs);
    const snapshot = await this.api.getState();
    if (seq !== this.initSeq) return;
    this.rememberedApp = snapshot.capturePreferences?.lastApp ?? null;
    this.chromePreset = snapshot.capturePreferences?.chromePreset ?? 'window';
    this.zoomPreset = snapshot.capturePreferences?.zoomPreset ?? 'window';
    const savedTabs = snapshot.capturePreferences?.browserTabUrls;
    if (savedTabs) {
      for (const bundle of SUPPORTED_BROWSERS) {
        const url = savedTabs[bundle];
        if (url) this.rememberedTabUrlByBundle.set(bundle, url);
      }
    }
    this.applyStateSnapshot(snapshot);
    this.usage = await this.api.getUsageSnapshot();
    if (seq !== this.initSeq) return;
    this.roomState = await this.api.rooms.getState();
    if (seq !== this.initSeq) return;
    this.syncExpectedTtsProvider();
    this.emitChange();

    await this.refreshApps();
    if (seq !== this.initSeq) return;
    await this.stopVideoCapture(true);
    if (seq !== this.initSeq) return;

    if (this.idleAppPollTimer !== null) {
      window.clearInterval(this.idleAppPollTimer);
    }
    this.idleAppPollTimer = window.setInterval(() => {
      if (!this.state?.running && !this.pickerOpen && !this.selectedApp) {
        void this.refreshApps();
      }
    }, 2500);
  }

  private handleBeforeUnload = (): void => {
    this.clearMovieSubtitles();
    if (this.idleAppPollTimer !== null) {
      window.clearInterval(this.idleAppPollTimer);
      this.idleAppPollTimer = null;
    }
    if (this.pickerRefreshTimer !== null) {
      window.clearInterval(this.pickerRefreshTimer);
      this.pickerRefreshTimer = null;
    }
    void this.stopVideoCapture();
  };

  dispose(): void {
    this.initSeq++;
    window.removeEventListener('beforeunload', this.handleBeforeUnload);
    this.handleBeforeUnload();
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
  }

  // MARK: - Picker & App Selection

  setPickerOpen(open: boolean): void {
    if (this.pickerOpen === open) return;
    this.pickerOpen = open;
    if (open) {
      this.pickerActiveApp =
        this.selectedApp && this.appHasSubmenu(this.selectedApp) ? this.selectedApp : null;
      if (this.pickerActiveApp && this.isZoomApp(this.pickerActiveApp)) {
        this.refreshZoomWindowsForApp(this.pickerActiveApp);
      }
      if (
        (this.pickerActiveApp && this.appSupportsPresets(this.pickerActiveApp)) ||
        this.apps.some((a) => this.appSupportsPresets(a))
      ) {
        this.ensureSubmenuTabsFresh();
      }
      void this.refreshApps();
      if (this.pickerRefreshTimer !== null) window.clearInterval(this.pickerRefreshTimer);
      this.pickerRefreshTimer = window.setInterval(() => {
        void this.refreshApps();
        if (this.pickerActiveApp && this.isZoomApp(this.pickerActiveApp)) {
          this.refreshZoomWindowsForApp(this.pickerActiveApp);
        }
      }, 1500);
    } else {
      this.pickerActiveApp = null;
      if (this.pickerRefreshTimer !== null) {
        window.clearInterval(this.pickerRefreshTimer);
        this.pickerRefreshTimer = null;
      }
      this.syncBrowserBridgeAvailability();
    }
  }

  inspectSubmenuApp(app: AppInfo | null): void {
    const prevPid = this.pickerActiveApp?.pid ?? null;
    this.pickerActiveApp = app;
    if (!app || prevPid === app.pid) return;
    if (this.isZoomApp(app)) {
      this.refreshZoomWindowsForApp(app);
    } else if (this.appSupportsPresets(app)) {
      this.ensureSubmenuTabsFresh(this.browserBundleForApp(app) ?? undefined);
    }
  }

  refreshZoomWindowsForApp(zoomApp: AppInfo): void {
    const seq = ++this.zoomWindowsSeq;
    this.zoomWindowsPid = zoomApp.pid;
    void this.api
      .listZoomWindows(zoomApp.pid)
      .then((snap) => {
        if (seq !== this.zoomWindowsSeq || this.zoomWindowsPid !== zoomApp.pid) return;
        this.zoomWindowsSnapshot = snap;
        if (
          this.selectedZoomWindowId !== null &&
          !snap.windows.some((w) => w.windowId === this.selectedZoomWindowId)
        ) {
          this.selectedZoomWindowId = null;
        }
        this.emitChange();
      })
      .catch(() => {});
  }

  ensureSubmenuTabsFresh(browser?: SupportedBrowserBundleId): void {
    const target =
      browser ??
      this.browserBundleForApp(this.pickerActiveApp) ??
      this.browserBundleForApp(this.selectedApp) ??
      undefined;
    const targetConnected = target
      ? this.getBrowserTabState(target).extensionConnected
      : this.browserTabsState.extensionConnected;
    if (targetConnected) {
      void this.api
        .refreshBrowserTabs(target ? { browser: target } : undefined)
        .then((s) => this.applyBrowserTabsState(s))
        .catch(() => {});
    } else {
      void this.api
        .ensureBrowserBridge(target ? { browser: target } : undefined)
        .then((s) => this.applyBrowserTabsState(s))
        .catch(() => {});
    }
  }

  async refreshApps(): Promise<boolean> {
    const seq = ++this.appRefreshSeq;
    const selection = this.appSelectionSeq;
    try {
      const snapshot = await this.api.listApps();
      if (seq !== this.appRefreshSeq) return false;
      this.apps = snapshot.apps;
      if (selection !== this.appSelectionSeq) {
        this.emitChange();
        return true;
      }
      if (this.selectedApp) {
        const current = this.selectedApp;
        const updated = this.apps.find(
          (a) =>
            a.pid === current.pid &&
            a.bundleId === current.bundleId &&
            (a.bundleId || a.name === current.name)
        );
        if (updated) {
          void this.selectApp(updated, false);
        } else if (!this.state?.running) {
          this.clearSelectedApp();
        }
      }
      if (!this.selectedApp) {
        const source = this.rememberedApp
          ? snapshot.remembered
          : this.apps.find((a) => a.isProducingAudio) ?? null;
        if (source) void this.selectApp(source, false);
        else this.clearSelectedApp();
      }
      this.emitChange();
      return true;
    } catch (err) {
      this.showToast('error', `Could not list apps: ${this.formatUiError(err)}`);
      return false;
    }
  }

  private clearSelectedApp(): void {
    this.selectedApp = null;
    this.selectedZoomWindowId = null;
    this.syncBrowserBridgeAvailability();
    if (!this.state?.running) {
      this.stageMode = 'idle';
      this.stageMessage = this.rememberedApp
        ? `Waiting for ${this.rememberedApp.name}.`
        : 'Pick an app to start.';
    }
    this.emitChange();
  }

  private rememberAudioSource(app: AppInfo): void {
    const { name, bundleId } = app;
    if (this.rememberedApp?.name === name && this.rememberedApp.bundleId === bundleId) return;
    this.rememberedApp = { name, bundleId };
    void this.api
      .rememberCapture({ app: this.rememberedApp })
      .catch(() => this.showToast('warn', 'Could not remember the audio app.'));
  }

  private rememberBrowserTabUrl(
    bundle: SupportedBrowserBundleId,
    tabId: number,
    tabsOverride?: readonly { id: number; url: string }[]
  ): void {
    const tabs = tabsOverride ?? this.getBrowserTabState(bundle).tabs;
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab?.url) return;
    if (this.rememberedTabUrlByBundle.get(bundle) === tab.url) return;
    this.rememberedTabUrlByBundle.set(bundle, tab.url);
    void this.api.rememberCapture({ browserTabUrl: { browser: bundle, url: tab.url } }).catch(() => {});
  }

  async selectApp(app: AppInfo, userInitiated: boolean): Promise<void> {
    if (userInitiated) {
      this.appSelectionSeq++;
      this.rememberAudioSource(app);
    }
    const changed = this.selectedApp?.pid !== app.pid;
    this.selectedApp = app;

    if (!changed) {
      this.emitChange();
      return;
    }

    // Reset any manual source-skew offset when switching to a different app
    this.lipSyncMath.setAudioSyncOffsetMs(0);

    this.videoPreset = this.appSupportsPresets(app)
      ? this.viewMode === 'sticky'
        ? 'player'
        : this.chromePreset
      : 'window';
    if (!this.isZoomApp(app) || this.zoomWindowsPid !== app.pid) {
      this.selectedZoomWindowId = null;
    }
    this.syncBrowserBridgeAvailability();

    if (this.viewMode === 'sticky' && !this.appSupportsSticky(app)) {
      await this.setViewMode('cinema');
    }

    if (this.state?.running) {
      this.clearMovieSubtitles();
      this.audioEngine.flushAll();
      this.clearBacklogSpeedBoost();
      this.lipSyncMath.resetForNewRun();
      this.syncSeverityTracker.reset();
      this.emitChange();

      const tapPromise = this.api.switchApp({ pid: app.pid, appName: app.name });
      const videoPromise =
        this.cinemaOpen && !this.state.paused ? this.syncVideoToApp(app) : Promise.resolve();
      try {
        await Promise.all([tapPromise, videoPromise]);
        this.showToast('info', `Switched to ${app.name}`);
      } catch (err) {
        this.showToast('error', `Switch failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    this.stageMode = 'idle';
    this.stageMessage = `Ready to translate ${app.name}.`;
    this.emitChange();
    void this.api.prewarmForApp({ pid: app.pid, appName: app.name }).catch(() => {});
  }

  async chooseBrowserSource(
    browserApp: AppInfo,
    preset: VideoPreset,
    tabId?: number
  ): Promise<void> {
    const bundle = this.browserBundleForApp(browserApp);
    if (!bundle) return;
    const prevPreset = this.videoPreset;
    const switchingApp = this.selectedApp?.pid !== browserApp.pid;
    this.videoPreset = this.chromePreset = preset;
    if (preset === 'player' && typeof tabId === 'number' && tabId > 0) {
      this.preferredBrowserTabByBundle.set(bundle, tabId);
      this.rememberBrowserTabUrl(bundle, tabId);
    }
    void this.api
      .rememberCapture({ chromePreset: preset })
      .catch(() => this.showToast('warn', 'Could not remember the video source.'));

    if (preset === 'window' && this.viewMode === 'sticky') {
      await this.setViewMode('cinema');
    }

    if (switchingApp) {
      await this.selectApp(browserApp, true);
      return;
    }

    this.rememberAudioSource(browserApp);
    this.emitChange();

    if (!this.state?.running || this.state?.paused) {
      this.syncBrowserBridgeAvailability();
      return;
    }
    if (!this.cinemaOpen) return;
    if (preset === 'window') {
      if (prevPreset !== 'window') {
        await this.startNativeMacCursorFreeCapture(browserApp, true, this.wholeWindowId);
      }
    } else if (prevPreset !== 'player' || this.youtubeRun === null) {
      await this.startYoutubeCapture(browserApp);
    } else if (typeof tabId === 'number' && tabId > 0) {
      await this.selectBrowserTabAndStream(bundle, tabId);
    }
  }

  async chooseZoomSource(
    zoomApp: AppInfo,
    preset: ZoomPreset,
    explicitWindowId: number | null = null
  ): Promise<void> {
    const switchingApp = this.selectedApp?.pid !== zoomApp.pid;
    this.zoomPreset = preset;
    this.selectedZoomWindowId = explicitWindowId;
    if (explicitWindowId !== null) {
      this.zoomWindowsPid = zoomApp.pid;
    }
    void this.api
      .rememberCapture({ zoomPreset: preset })
      .catch(() => this.showToast('warn', 'Could not remember the Zoom video source.'));

    if (switchingApp) {
      await this.selectApp(zoomApp, true);
      return;
    }

    this.rememberAudioSource(zoomApp);
    this.emitChange();
    if (!this.state?.running || this.state?.paused || !this.cinemaOpen) return;
    if (explicitWindowId !== null) {
      await this.startNativeMacCursorFreeCapture(zoomApp, true, explicitWindowId, true);
    } else if (preset === 'shared-screen') {
      await this.waitForZoomSharedScreen(zoomApp, true);
    } else {
      await this.startNativeMacCursorFreeCapture(zoomApp, true, this.wholeWindowId, false);
    }
  }

  // MARK: - Core Actions

  async toggleStartStop(): Promise<'need-source' | 'need-credentials' | 'ok'> {
    if (!this.state || this.startStopPending !== null) return 'ok';
    if (this.state.running) {
      this.startStopPending = 'stopping';
      this.emitChange();
      try {
        await this.api.stopTranslation();
      } catch (err) {
        this.showToast('error', this.formatUiError(err));
      } finally {
        this.startStopPending = null;
        this.emitChange();
      }
      return 'ok';
    }

    const mode = this.state.engineMode ?? (this.state.useServer ? 'server' : 'local');

    if (!this.state.hasCredentials) {
      if (mode === 'room') {
        this.needsCredentialsPrompt = { target: 'room', seq: ++this.credentialsPromptSeq };
        this.emitChange();
        this.showToast('warn', 'Paste a room invite link in Settings first.');
        return 'need-credentials';
      }
      if (mode === 'server') {
        this.needsCredentialsPrompt = { target: 'server', seq: ++this.credentialsPromptSeq };
        this.emitChange();
        return 'need-credentials';
      }
      this.needsCredentialsPrompt = { target: 'settings', seq: ++this.credentialsPromptSeq };
      this.emitChange();
      this.showToast('warn', 'Enter SONIOX_API_KEY in Settings or .env first.');
      return 'need-credentials';
    }

    if (this.selectedApp) this.rememberAudioSource(this.selectedApp);
    if (!(await this.refreshApps())) return 'ok';
    if (!this.state || this.state.running || this.startStopPending) return 'ok';

    const roomAudioOnlyWithoutApp = mode === 'room' && !this.cinemaOpen && !this.selectedApp;
    if (!this.selectedApp && !roomAudioOnlyWithoutApp) {
      this.showToast(
        'warn',
        mode === 'room'
          ? 'Choose Zoom (or an app) for lip-sync, or switch to Audio Only.'
          : this.rememberedApp
            ? `Open ${this.rememberedApp.name} or choose another app.`
            : 'Select an app first.'
      );
      return 'need-source';
    }

    const targetApp = this.selectedApp;
    if (targetApp) this.rememberAudioSource(targetApp);
    this.clearMovieSubtitles();
    this.startStopPending = 'starting';
    this.emitChange();

    try {
      await this.api.startTranslation({
        pid: targetApp?.pid ?? 0,
        appName: targetApp?.name ?? 'Shared audio',
        targetLanguage: this.state.targetLanguage,
      });
    } catch (err) {
      this.clearMovieSubtitles();
      this.showToast('error', this.formatUiError(err));
    } finally {
      this.startStopPending = null;
      this.emitChange();
    }
    return 'ok';
  }

  async togglePause(): Promise<void> {
    if (!this.state?.running || this.startStopPending !== null || this.pausePending !== null) {
      return;
    }
    const nextPaused = !this.state.paused;
    this.pausePending = nextPaused ? 'pausing' : 'resuming';
    this.emitChange();
    try {
      await this.api.setPaused(nextPaused);
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    } finally {
      this.pausePending = null;
      this.emitChange();
    }
  }

  async setTargetLanguage(nextLang: SupportedLanguage): Promise<void> {
    try {
      const applied = await this.api.setTargetLanguage(nextLang);
      if (this.state?.running) {
        this.clearMovieSubtitles();
        this.audioEngine.flushTranslated();
        this.clearBacklogSpeedBoost();
        this.showToast('info', `Language: ${LANG_DISPLAY_NAMES[applied]}`);
      }
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    }
  }

  async setSoundMode(mode: 'mute' | 'bgm'): Promise<void> {
    try {
      await this.api.setSoundMode(mode, this.preferredBgmVolumePct / 100);
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    }
  }

  private loadSavedTranslatedVolumePct(): number {
    try {
      const raw = window.localStorage?.getItem(TRANSLATED_VOLUME_STORAGE_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 100) {
          return Math.round(parsed);
        }
      }
    } catch {
      // Ignore storage access errors
    }
    return DEFAULT_TRANSLATED_VOLUME_PCT;
  }

  setTranslatedVolumePct(pct: number): void {
    const clamped = Math.max(10, Math.min(100, Math.round(pct)));
    this.translatedVolumePct = clamped;
    this.audioEngine.setTranslatedVolume(translatedVolumePctToGain(clamped));
    try {
      window.localStorage?.setItem(TRANSLATED_VOLUME_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore storage access errors
    }
    this.emitChange();
  }

  setBgmVolumePct(pct: number): void {
    const clamped = Math.max(10, Math.min(100, Math.round(pct)));
    this.preferredBgmVolumePct = clamped;
    this.emitChange();
    if (this.state?.playback.removeVoiceOnly) {
      void this.api.setOriginalVolume(clamped / 100).catch((err) => {
        this.showToast('error', this.formatUiError(err));
      });
    }
  }

  setAudioSyncOffsetMs(ms: number): void {
    this.lipSyncMath.setAudioSyncOffsetMs(ms);
    this.syncSeverityTracker.reset();
    const b = this.lipSyncMath.getBreakdown(this.delayQueue.getDelayMs());
    if (this.cinemaOpen) {
      if (!this.hasRenderedFirstFrame) {
        this.updateDelayTarget(b.targetQueueDelayMs);
      } else {
        this.audioEngine.setBackgroundDelayMs(this.computeBackgroundDelayMs(b));
      }
    }
    this.updateSyncStatusTooltip();
    this.emitChange();
  }

  adjustAudioSyncOffsetMs(deltaMs: number): void {
    this.setAudioSyncOffsetMs(this.lipSyncMath.getAudioSyncOffsetMs() + deltaMs);
  }

  resetAudioSyncOffset(): void {
    this.setAudioSyncOffsetMs(0);
  }

  setCaptionsEnabled(enabled: boolean): void {
    this.captionsEnabled = enabled;
    this.emitChange();
  }

  async toggleCinemaMode(open: boolean): Promise<void> {
    await this.setViewMode(open ? 'cinema' : 'audio');
  }

  async setViewMode(mode: ViewMode): Promise<void> {
    if (mode === 'sticky') {
      if (this.state?.platform !== 'darwin') {
        this.showToast('info', 'Stick to Video is currently available on macOS.');
        return;
      }
      if (!this.appSupportsSticky(this.selectedApp)) {
        this.showToast(
          'info',
          'Select a Chrome, Edge, or Zoom source first to use Stick to Video.',
        );
        return;
      }
    }

    const switchSeq = ++this.viewModeSwitchSeq;
    const prevMode = this.viewMode;
    const prevCinema = this.cinemaOpen;
    const prevPreset = this.videoPreset;
    this.viewMode = mode;
    this.cinemaOpen = mode !== 'audio';

    // Ephemerally switch Chrome/Edge to player preset in Stick mode without overwriting Cinema's saved preset
    let switchedToPlayerPreset = false;
    if (mode === 'sticky' && this.selectedApp && this.browserBundleForApp(this.selectedApp)) {
      if (this.videoPreset !== 'player') {
        this.videoPreset = 'player';
        switchedToPlayerPreset = true;
      }
    } else if (mode === 'cinema' && this.selectedApp && this.browserBundleForApp(this.selectedApp)) {
      if (this.videoPreset !== this.chromePreset) {
        this.videoPreset = this.chromePreset;
        switchedToPlayerPreset = true;
      }
    }

    this.emitChange();
    try {
      if (typeof this.api.setViewMode === 'function') {
        await this.api.setViewMode(mode);
      } else {
        await this.api.setSyncMode(this.cinemaOpen);
      }
    } catch (err) {
      if (switchSeq === this.viewModeSwitchSeq) {
        this.viewMode = prevMode;
        this.cinemaOpen = prevCinema;
        this.videoPreset = prevPreset;
        this.emitChange();
      }
      this.showToast('error', this.formatUiError(err));
      return;
    }

    if (switchSeq !== this.viewModeSwitchSeq) return;

    try {
      if (this.cinemaOpen && (!prevCinema || switchedToPlayerPreset)) {
        const b = this.lipSyncMath.getBreakdown();
        this.updateDelayTarget(b.targetQueueDelayMs);
        this.audioEngine.setBackgroundDelayMs(this.computeBackgroundDelayMs(b));
        if (this.state?.running && !this.state?.paused && this.selectedApp) {
          await this.syncVideoToApp(this.selectedApp, true);
        } else if (!this.state?.paused) {
          await this.stopVideoCapture(true);
          this.syncBrowserBridgeAvailability();
        } else {
          this.syncBrowserBridgeAvailability();
        }
      } else if (!this.cinemaOpen && prevCinema) {
        this.audioEngine.clearCinemaOriginalVoice();
        this.audioEngine.setBackgroundDelayMs(25);
        await this.stopVideoCapture(false);
        this.syncBrowserBridgeAvailability();
        this.updateSyncStatusTooltip();
      } else if (prevMode !== mode && this.cinemaOpen) {
        this.syncBrowserBridgeAvailability();
        if (prevMode === 'sticky' && mode === 'cinema') {
          this.resumeCinemaDecoderAfterSticky();
        } else if (mode === 'sticky' && isTauriRuntime()) {
          this.lastSentStickyDelayMs = -1;
          sendStickyDelay(this.delayQueue.getDelayMs());
        }
        if (this.lastRenderedFrame) this.drawFrameToCanvas(this.lastRenderedFrame);
      }
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    }
  }

  async setPlayTranslatedVoice(enabled: boolean): Promise<void> {
    try {
      await this.api.setPlayTranslatedVoice(enabled);
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    }
  }

  async setMultiSpeakerVoices(enabled: boolean): Promise<void> {
    try {
      const applied = await this.api.setMultiSpeakerVoices(enabled);
      if (this.state?.running) {
        this.showToast(
          'info',
          applied ? 'Multi-speaker voices on.' : 'Single voice on.'
        );
      }
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    }
  }

  async togglePin(): Promise<void> {
    try {
      await this.api.togglePin();
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    }
  }

  async saveCredentials(params: {
    apiKey?: string;
    ttsProvider?: 'soniox' | 'inworld';
    inworldApiKey?: string;
    inworldModel?: 'inworld-tts-2-flash' | 'inworld-tts-2';
    ttsSpeed?: number;
    translationTerms?: TranslationTerm[];
    forServer?: boolean;
  }): Promise<boolean> {
    const key = params.apiKey?.trim() || '';
    const inworldKey = params.inworldApiKey?.trim() || '';
    const isServerMode = params.forServer ?? Boolean(this.state?.useServer);
    const nextTtsProvider = params.ttsProvider ?? this.state?.ttsProvider ?? 'soniox';
    const ttsSpeed = params.ttsSpeed !== undefined && Number.isFinite(params.ttsSpeed)
      ? params.ttsSpeed : undefined;

    if (!isServerMode && !key && !this.state?.hasApiKey) {
      this.showToast('warn', 'Enter your Soniox API key first.');
      return false;
    }
    if (!isServerMode && nextTtsProvider === 'inworld' && !inworldKey && !this.state?.hasInworldApiKey) {
      this.showToast('warn', 'Enter your Inworld API key first.');
      return false;
    }

    try {
      const res = await this.api.setCredentials({
        apiKey: key || undefined,
        ...(params.ttsProvider !== undefined ? { ttsProvider: params.ttsProvider } : {}),
        ...(inworldKey ? { inworldApiKey: inworldKey } : {}),
        ...(params.inworldModel !== undefined ? { inworldModel: params.inworldModel } : {}),
        ...(ttsSpeed !== undefined ? { ttsSpeed } : {}),
        ...(params.translationTerms !== undefined
          ? { translationTerms: params.translationTerms }
          : {}),
      });
      if (ttsSpeed !== undefined) {
        this.backlogBoostActive = false;
        this.backlogHighSincePerf = 0;
      }
      if (res.warning) {
        this.showToast('warn', res.warning);
      } else {
        this.showToast('info', `Saved (${res.providerLabel})`);
      }
      return true;
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
      return false;
    }
  }

  async refreshUsage(): Promise<void> {
    try {
      this.usage = await this.api.getUsageSnapshot();
      this.emitChange();
    } catch {
      // Keep last known usage snapshot if IPC read fails transiently
    }
  }

  async resetUsage(): Promise<void> {
    try {
      this.usage = await this.api.resetUsage();
      this.emitChange();
      this.showToast('info', 'Usage reset.');
    } catch (err) {
      this.showToast('error', this.formatUiError(err));
    }
  }

  openBillingPage(): void {
    void this.api.openBillingPage();
  }

  retryYoutubeCapture(): void {
    if (this.selectedApp && this.videoPreset === 'player' && this.youtubeRetry) {
      void this.startYoutubeCapture(this.selectedApp);
    }
  }

  // MARK: - Rooms Actions

  async setTranslationServer(params: {
    origin: string;
    token: string;
    enabled: boolean;
  }): Promise<void> {
    await this.api.setTranslationServer(params);
  }

  async setRoomInvite(params: { invite?: string; enabled: boolean }): Promise<void> {
    await this.api.setRoomInvite(params);
  }

  async createRoom(language: SupportedLanguage): Promise<void> {
    this.roomState = await this.api.rooms.create(language);
    this.syncExpectedTtsProvider();
    if (this.roomState?.notice) {
      this.showToast('warn', this.roomState.notice);
    }
    this.emitChange();
  }

  async copyRoomLink(): Promise<void> {
    await this.api.rooms.copyLink();
    this.showToast('info', 'Room invite link copied.');
  }

  async copyText(text: string): Promise<boolean> {
    if (!text) return false;
    if (this.api.copyText) {
      try {
        await this.api.copyText(text);
        return true;
      } catch {
        // Fall through to browser clipboard APIs.
      }
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to textarea fallback.
    }
    if (typeof document !== 'undefined') {
      const el = document.createElement('textarea');
      el.value = text;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      el.style.pointerEvents = 'none';
      document.body.appendChild(el);
      try {
        el.select();
        return document.execCommand('copy');
      } catch {
        return false;
      } finally {
        el.remove();
      }
    }
    return false;
  }

  async endRoom(): Promise<void> {
    await this.api.rooms.end();
  }

  // MARK: - State & IPC Handlers

  private setupAudioEngineCallback(): void {
    this.audioEngine.setQueueDepthCallback((info) => {
      const { queueMs, hwOutMs, prePushWaitMs, synthLatencyMs, trimmedMs, primed } = info;
      if (typeof primed === 'boolean') {
        this.workletPrimed = primed;
      }
      this.lipSyncMath.recordAudioPlayoutQueue(queueMs, hwOutMs, prePushWaitMs, synthLatencyMs);

      if (this.state?.running && !this.state.paused) {
        const nowPerf = performance.now();
        if (!this.backlogBoostActive) {
          if (queueMs >= BACKLOG_BOOST_ON_QUEUE_MS) {
            if (this.backlogHighSincePerf === 0) this.backlogHighSincePerf = nowPerf;
            if (
              nowPerf - this.backlogHighSincePerf >= BACKLOG_BOOST_HOLD_MS &&
              nowPerf - this.lastBacklogTogglePerf >= BACKLOG_BOOST_COOLDOWN_MS
            ) {
              this.backlogBoostActive = true;
              this.lastBacklogTogglePerf = nowPerf;
              this.api.setBacklogSpeedBoost(true);
            }
          } else {
            this.backlogHighSincePerf = 0;
          }
        } else {
          this.backlogHighSincePerf = 0;
          if (
            queueMs <= BACKLOG_BOOST_OFF_QUEUE_MS &&
            nowPerf - this.lastBacklogTogglePerf >= BACKLOG_BOOST_COOLDOWN_MS
          ) {
            this.backlogBoostActive = false;
            this.lastBacklogTogglePerf = nowPerf;
            this.api.setBacklogSpeedBoost(false);
          }
        }
      }

      if (typeof trimmedMs === 'number' && trimmedMs > 0) {
        const nowPerf = performance.now();
        this.lastScheduledSpokenEndPerf = Math.max(
          nowPerf,
          this.lastScheduledSpokenEndPerf - trimmedMs
        );
        if (this.activeSpokenCue) {
          this.activeSpokenCue.endAtPerf = Math.max(
            nowPerf,
            this.activeSpokenCue.endAtPerf - trimmedMs
          );
        }
        for (const cue of this.spokenCueQueue) {
          cue.startAtPerf -= trimmedMs;
          cue.endAtPerf -= trimmedMs;
        }
        this.tickSpokenSubtitleScheduler();
      }

      if (queueMs === 0 && !this.workletPrimed) {
        const nowEnd = performance.now() + hwOutMs;
        if (this.spokenCueQueue.length === 0) {
          this.lastScheduledSpokenEndPerf = Math.min(this.lastScheduledSpokenEndPerf, nowEnd);
          if (this.activeSpokenCue && this.activeSpokenCue.endAtPerf > nowEnd) {
            this.activeSpokenCue.endAtPerf = nowEnd;
            this.tickSpokenSubtitleScheduler();
          }
        } else if (this.spokenCueQueue[0].startAtPerf > nowEnd + 250) {
          const shift = this.spokenCueQueue[0].startAtPerf - nowEnd;
          for (const cue of this.spokenCueQueue) {
            cue.startAtPerf -= shift;
            cue.endAtPerf -= shift;
          }
          this.lastScheduledSpokenEndPerf = Math.max(nowEnd, this.lastScheduledSpokenEndPerf - shift);
          this.tickSpokenSubtitleScheduler();
        }
      }

      if (this.state?.running && !this.state.paused && (this.hasRenderedFirstFrame || !this.cinemaOpen)) {
        const nowPerf = performance.now();
        if (nowPerf - this.lastStatusUiUpdateMs >= 350) {
          this.lastStatusUiUpdateMs = nowPerf;
          this.updateSyncStatusTooltip();
        }
      }
    });
  }

  private setupIpcSubscriptions(): void {
    this.unsubscribers.push(
      this.api.onStateChanged((snapshot) => this.applyStateSnapshot(snapshot)),
      this.api.onUsageChanged((usage) => {
        this.usage = usage;
        this.emitChange();
      }),
      this.api.onSubtitle((payload) => this.handleSubtitle(payload)),
      this.api.onTranslatedAudio((payload) => this.handleTranslatedAudio(payload)),
      this.api.onOutputRoute((info) => {
        this.lipSyncMath.recordOutputRoute(info);
        this.updateSyncStatusTooltip();
      }),
      this.api.onBgmAudio((payload: BgmAudioPayload) => {
        if (
          this.state?.running &&
          !this.state.paused &&
          this.state.playback.removeVoiceOnly &&
          !this.state.playback.originalMuted
        ) {
          this.audioEngine.playBgmPcmFloat32(payload);
        }
      }),
      this.api.onRawAudio((payload: RawPassthroughAudioPayload) => {
        if (this.state?.running && !this.state.paused && this.shouldPlayCinemaOriginalVoice()) {
          this.audioEngine.playRawPcmForPassthrough(payload);
        }
      }),
      this.api.onRawPassWindow((payload: RawPassWindowPayload) => {
        if (this.state?.running && !this.state.paused && this.shouldPlayCinemaOriginalVoice()) {
          this.audioEngine.addRawPassWindow(payload);
        }
      }),
      this.api.onInterrupted(() => {
        this.audioEngine.flushTranslated();
        this.clearBacklogSpeedBoost();
        this.resetSpokenSubtitles();
        this.resetCueTrack('translated');
      }),
      this.api.onToast((toast) => this.showToast(toast.level, toast.text)),
      this.api.onBrowserTabs((tabState) => this.applyBrowserTabsState(tabState)),
      ...(typeof this.api.onOverlayLayout === 'function'
        ? [
            this.api.onOverlayLayout((layout) => {
              this.overlayLayout = layout;
              if (this.viewMode === 'sticky' && this.lastRenderedFrame) {
                this.drawFrameToCanvas(this.lastRenderedFrame);
              }
              this.emitChange();
            }),
          ]
        : []),
      this.api.onLockedWindowClosed((windowId) => this.handleLockedWindowClosed(windowId)),
      this.api.onYoutubeStatus((ev) => this.handleYoutubeStatus(ev)),
      this.api.onYoutubeFrame((ev) => this.handleYoutubeFrame(ev)),
      this.api.onNativeVideoFrame((frame) => {
        if (this.youtubeRun === null) this.enqueueAnnexBFrame(frame);
      }),
      ...(typeof this.api.onNativeContentRect === 'function'
        ? [
            this.api.onNativeContentRect((rect) => {
              this.nativeContentRect = rect;
              if (this.viewMode === 'cinema' && this.lastRenderedFrame) {
                this.drawFrameToCanvas(this.lastRenderedFrame);
              }
            }),
          ]
        : []),
      this.api.rooms.onState((snap) => {
        this.roomState = snap;
        this.syncExpectedTtsProvider();
        this.emitChange();
      })
    );
  }

  private syncExpectedTtsProvider(): void {
    const snapshot = this.state;
    const mode = snapshot?.engineMode ?? (snapshot?.useServer ? 'server' : 'local');
    const ownsOrHostsRoom = this.roomState?.hasOwnedRoom || this.roomState?.hosting;
    // Only personal server sessions report their TTS provider in telemetry.
    const usesInworld = mode === 'local'
      ? snapshot?.ttsProvider === 'inworld'
      : mode === 'server' && !ownsOrHostsRoom && snapshot?.telemetry?.regionLabel.includes('+inworld-tts-');
    this.lipSyncMath?.setExpectedTtsProvider?.(usesInworld ? 'inworld' : 'soniox');
  }

  private applyStateSnapshot(snapshot: TranslatorStateSnapshot): void {
    const prevPlayVoice = this.state?.playback.playTranslatedVoice;
    const prevBgm = this.state?.playback.removeVoiceOnly;
    this.state = snapshot;
    this.syncExpectedTtsProvider();

    if (snapshot.viewMode && snapshot.viewMode !== this.viewMode) {
      const prevMode = this.viewMode;
      const prevCinema = this.cinemaOpen;
      if (snapshot.viewMode === 'sticky' && !this.appSupportsSticky(this.selectedApp)) {
        // Hotkey pressed on a non-sticky app -> revert cleanly to previous mode (cinema or audio)
        const revertMode: ViewMode = this.viewMode === 'audio' ? 'audio' : 'cinema';
        this.showToast('info', 'Select a Chrome, Edge, or Zoom source first to use Stick to Video.');
        void this.api.setViewMode?.(revertMode);
      } else {
        this.viewMode = snapshot.viewMode;
        this.cinemaOpen = snapshot.viewMode !== 'audio';
        let presetChanged = false;
        if (this.viewMode === 'sticky' && this.selectedApp && this.browserBundleForApp(this.selectedApp)) {
          if (this.videoPreset !== 'player') {
            this.videoPreset = 'player';
            presetChanged = true;
          }
        } else if (this.viewMode === 'cinema' && this.selectedApp && this.browserBundleForApp(this.selectedApp)) {
          if (this.videoPreset !== this.chromePreset) {
            this.videoPreset = this.chromePreset;
            presetChanged = true;
          }
        }
        if (this.cinemaOpen && (!prevCinema || presetChanged)) {
          this.primeCinemaAudioDelay();
          if (snapshot.running && !snapshot.paused && this.selectedApp) {
            void this.syncVideoToApp(this.selectedApp, true);
          }
        } else if (!this.cinemaOpen && prevCinema) {
          this.audioEngine.clearCinemaOriginalVoice();
          this.audioEngine.setBackgroundDelayMs(25);
          void this.stopVideoCapture(false);
        } else if (prevMode === 'sticky' && this.viewMode === 'cinema') {
          this.resumeCinemaDecoderAfterSticky();
        } else if (this.viewMode === 'sticky' && isTauriRuntime()) {
          this.lastSentStickyDelayMs = -1;
          sendStickyDelay(this.delayQueue.getDelayMs());
        }
      }
    }

    document.body.classList.toggle('platform-darwin', snapshot.platform === 'darwin');
    document.body.classList.toggle('platform-win32', snapshot.platform === 'win32');

    if (snapshot.playback.removeVoiceOnly) {
      this.preferredBgmVolumePct = Math.max(
        10,
        Math.min(100, Math.round(snapshot.playback.originalVolume * 100))
      );
    }

    if (prevPlayVoice === false && snapshot.playback.playTranslatedVoice) {
      for (const id of this.translatedCue.pendingTimers) {
        window.clearTimeout(id);
      }
      this.translatedCue.pendingTimers.clear();
    } else if (prevPlayVoice !== false && snapshot.playback.playTranslatedVoice === false) {
      this.audioEngine.clearCinemaOriginalVoice();
    }

    if (
      snapshot.running &&
      !this.lastRunningState &&
      snapshot.selectedPid &&
      this.selectedApp?.pid !== snapshot.selectedPid
    ) {
      const recovered: AppInfo = this.apps.find((a) => a.pid === snapshot.selectedPid) ?? {
        pid: snapshot.selectedPid,
        name: snapshot.selectedAppName || 'App',
        bundleId:
          this.rememberedApp?.name === snapshot.selectedAppName
            ? this.rememberedApp?.bundleId ?? ''
            : '',
        audioChildPids: [],
        windowIds: [],
        isProducingAudio: true,
      };
      this.selectedApp = recovered;
    }

    const bgGain =
      snapshot.playback.removeVoiceOnly && !snapshot.playback.originalMuted
        ? snapshot.playback.originalVolume
        : 0;
    if (prevBgm && bgGain === 0) {
      this.audioEngine.flushBgmOnly();
    }
    this.audioEngine.setBackgroundGain(bgGain);

    const wasRunning = this.lastRunningState;
    const wasPaused = this.lastPausedState;
    this.lastRunningState = snapshot.running;
    this.lastPausedState = Boolean(snapshot.paused);

    if (!snapshot.running) {
      this.resetActivePlaybackState();
      if (wasRunning || this.isVideoRelayActive()) {
        void this.stopVideoCapture(true);
      }
    } else if (snapshot.paused && !wasPaused) {
      this.resetActivePlaybackState();
      // Keep the browser tab connected so Stick to Video keeps tracking window/video geometry
      void this.stopVideoCapture(false, true);
      this.stageMode = 'status';
      this.stageMessage = 'Translation paused.';
    } else if (!snapshot.paused && wasPaused) {
      this.lipSyncMath.resetForNewRun(true);
      this.syncSeverityTracker?.reset();
      if (this.cinemaOpen) {
        this.primeCinemaAudioDelay();
      }
      this.audioEngine.warmUp();
      if (this.cinemaOpen && this.selectedApp) {
        void this.syncVideoToApp(this.selectedApp, true, true);
      } else if (!this.cinemaOpen) {
        this.updateSyncStatusTooltip();
      }
    } else if (!wasRunning && !snapshot.paused && this.cinemaOpen && this.selectedApp) {
      this.lipSyncMath.resetForNewRun(true);
      this.syncSeverityTracker?.reset();
      this.primeCinemaAudioDelay();
      this.audioEngine.warmUp();
      void this.syncVideoToApp(this.selectedApp, false, true);
    } else if (!wasRunning && !snapshot.paused && !this.cinemaOpen) {
      this.audioEngine.setBackgroundDelayMs(25);
      this.audioEngine.warmUp();
      this.updateSyncStatusTooltip();
    }

    this.emitChange();
  }

  private computeBackgroundDelayMs(b: LipSyncBreakdown): number {
    // b.liveVisualDelayMs includes `-b.audioSyncOffsetMs` to compensate for source A/V skew;
    // add `+b.audioSyncOffsetMs` back so BGM & same-language original voice align with TTS & lips.
    return Math.max(
      25,
      b.liveVisualDelayMs +
        b.audioSyncOffsetMs -
        25 -
        this.audioEngine.getBgmHardwareOutputLatencyMs()
    );
  }

  private primeCinemaAudioDelay(): void {
    const b = this.lipSyncMath.getBreakdown();
    this.updateDelayTarget(b.targetQueueDelayMs);
    this.audioEngine.setBackgroundDelayMs(this.computeBackgroundDelayMs(b));
  }

  private clearBacklogSpeedBoost(): void {
    const wasActive = this.backlogBoostActive;
    this.backlogBoostActive = false;
    this.backlogHighSincePerf = 0;
    this.lastBacklogTogglePerf = 0;
    if (wasActive) {
      this.api.setBacklogSpeedBoost(false);
    }
  }

  private resetActivePlaybackState(): void {
    this.clearBacklogSpeedBoost();
    this.audioEngine.flushAll();
    this.clearMovieSubtitles();
    this.syncStatus = EMPTY_SYNC_STATUS;
  }

  // MARK: - Subtitles & Spoken Queue

  private resetCueTrack(kind: 'source' | 'translated'): void {
    const track = kind === 'source' ? this.sourceCue : this.translatedCue;
    track.seq++;
    for (const id of track.pendingTimers) window.clearTimeout(id);
    track.pendingTimers.clear();
    if (track.fadeTimer !== null) {
      window.clearTimeout(track.fadeTimer);
      track.fadeTimer = null;
    }
    if (track.clearTimer !== null) {
      window.clearTimeout(track.clearTimer);
      track.clearTimer = null;
    }
    track.finalBuf = '';
    track.sentenceDone = false;
    if (kind === 'source') {
      this.sourceCaption = '';
      this.sourceCaptionFaded = false;
    } else {
      this.translatedCaption = '';
      this.translatedCaptionFaded = false;
    }
    this.emitChange();
  }

  private resetSpokenSubtitles(): void {
    if (this.spokenCueTimer !== null) {
      window.clearTimeout(this.spokenCueTimer);
      this.spokenCueTimer = null;
    }
    this.spokenCuesById.clear();
    this.spokenCueQueue = [];
    this.activeSpokenCue = null;
    this.lastScheduledSpokenEndPerf = 0;
    this.workletPrimed = false;
  }

  private clearMovieSubtitles(): void {
    this.resetSpokenSubtitles();
    this.resetCueTrack('source');
    this.resetCueTrack('translated');
  }

  private scheduleCueAutoHide(kind: 'source' | 'translated', holdMs: number): void {
    const track = kind === 'source' ? this.sourceCue : this.translatedCue;
    const mySeq = track.seq;
    if (track.fadeTimer !== null) {
      window.clearTimeout(track.fadeTimer);
      track.fadeTimer = null;
    }
    if (track.clearTimer !== null) {
      window.clearTimeout(track.clearTimer);
      track.clearTimer = null;
    }
    track.fadeTimer = window.setTimeout(() => {
      track.fadeTimer = null;
      if (track.seq !== mySeq) return;
      if (kind === 'source') this.sourceCaptionFaded = true;
      else this.translatedCaptionFaded = true;
      this.emitChange();
      track.clearTimer = window.setTimeout(() => {
        track.clearTimer = null;
        if (track.seq !== mySeq) return;
        track.finalBuf = '';
        track.sentenceDone = false;
        if (kind === 'source') {
          this.sourceCaption = '';
          this.sourceCaptionFaded = false;
        } else {
          this.translatedCaption = '';
          this.translatedCaptionFaded = false;
        }
        this.emitChange();
      }, 360);
    }, holdMs);
  }

  private pushCinemaSubtitle(
    kind: 'source' | 'translated',
    text: string,
    sourceCapturedAtMs?: number
  ): void {
    const track = kind === 'source' ? this.sourceCue : this.translatedCue;
    const holdMs = kind === 'source' ? 3600 : 3800;
    const mySeq = ++track.seq;

    const apply = () => {
      if (mySeq !== track.seq) return;
      if (kind === 'source') {
        this.sourceCaption = text;
        this.sourceCaptionFaded = false;
      } else {
        this.translatedCaption = text;
        this.translatedCaptionFaded = false;
      }
      this.emitChange();
      if (text) {
        this.scheduleCueAutoHide(kind, holdMs);
      }
    };

    if (this.cinemaOpen && this.hasRenderedFirstFrame) {
      const b = this.lipSyncMath.getBreakdown(this.delayQueue.getDelayMs());
      const delayMs =
        typeof sourceCapturedAtMs === 'number'
          ? Math.max(
              0,
              Math.min(
                MAX_VIDEO_QUEUE_DELAY_MS,
                Math.round(
                  sourceCapturedAtMs + b.liveVisualDelayMs + b.audioSyncOffsetMs - Date.now() - 80
                )
              )
            )
          : Math.max(0, Math.min(2500, Math.round(b.liveVisualDelayMs + b.audioSyncOffsetMs - b.translationMs)));
      if (delayMs > 25) {
        const id = window.setTimeout(() => {
          track.pendingTimers.delete(id);
          if (this.state?.running) apply();
        }, delayMs);
        track.pendingTimers.add(id);
        return;
      }
    }
    apply();
  }

  private tickSpokenSubtitleScheduler(): void {
    if (this.spokenCueTimer !== null) {
      window.clearTimeout(this.spokenCueTimer);
      this.spokenCueTimer = null;
    }
    if (!this.state?.running) {
      this.resetSpokenSubtitles();
      return;
    }

    const now = performance.now();
    const LEAD_MS = 80;
    const TAIL_HOLD_MS = 2200;
    const MIN_CUE_VISIBLE_MS = 1800;

    while (this.spokenCueQueue.length > 0 && this.spokenCueQueue[0].startAtPerf - LEAD_MS <= now + 15) {
      const next = this.spokenCueQueue.shift()!;
      if (this.activeSpokenCue && this.activeSpokenCue.streamId !== next.streamId) {
        this.spokenCuesById.delete(this.activeSpokenCue.streamId);
      }
      this.activeSpokenCue = next;
      this.translatedCue.seq++;
      if (this.translatedCue.fadeTimer !== null) {
        window.clearTimeout(this.translatedCue.fadeTimer);
        this.translatedCue.fadeTimer = null;
      }
      if (this.translatedCue.clearTimer !== null) {
        window.clearTimeout(this.translatedCue.clearTimer);
        this.translatedCue.clearTimer = null;
      }
      this.translatedCaption = next.text;
      this.translatedCaptionFaded = false;
      this.emitChange();
    }

    let nextWakeMs: number | null = null;

    if (this.activeSpokenCue) {
      const hideAt = Math.max(
        this.activeSpokenCue.endAtPerf + TAIL_HOLD_MS,
        this.activeSpokenCue.startAtPerf + MIN_CUE_VISIBLE_MS
      );
      if (hideAt <= now + 15) {
        this.spokenCuesById.delete(this.activeSpokenCue.streamId);
        this.activeSpokenCue = null;
        this.scheduleCueAutoHide('translated', 0);
      } else {
        nextWakeMs = Math.max(20, Math.round(hideAt - now));
      }
    }

    if (this.spokenCueQueue.length > 0) {
      const nextShowMs = Math.max(
        15,
        Math.round(this.spokenCueQueue[0].startAtPerf - LEAD_MS - now)
      );
      nextWakeMs = nextWakeMs === null ? nextShowMs : Math.min(nextWakeMs, nextShowMs);
    }

    if (nextWakeMs !== null) {
      this.spokenCueTimer = window.setTimeout(() => this.tickSpokenSubtitleScheduler(), nextWakeMs);
    }
  }

  private scheduleSpokenSubtitleForAudio(
    payload: TranslatedAudioPayload,
    alignPadMs?: number
  ): void {
    if (!payload.streamId) return;
    const now = performance.now();
    const chunkDurMs = (payload.pcm24k.byteLength / 48000) * 1000;
    const b = this.lipSyncMath.getBreakdown(this.delayQueue.getDelayMs());
    const queueAheadMs = (this.workletPrimed ? b.liveQueueMs : Math.max(b.liveQueueMs, 80)) + b.hwOutMs;

    if (payload.isFirstChunk && payload.text) {
      const padMs =
        typeof alignPadMs === 'number' && alignPadMs > 0 && b.liveQueueMs < 120 ? alignPadMs : 0;
      const baseStart = Math.max(now + queueAheadMs, this.lastScheduledSpokenEndPerf);
      const startAtPerf = baseStart + padMs;
      const formatted = formatSpokenClause(payload.text);
      if (!formatted) return;

      const cue: SpokenSubtitleCue = {
        streamId: payload.streamId,
        text: formatted,
        startAtPerf,
        endAtPerf: startAtPerf + chunkDurMs,
      };
      this.spokenCuesById.set(payload.streamId, cue);
      this.spokenCueQueue.push(cue);
      this.lastScheduledSpokenEndPerf = cue.endAtPerf;
      this.tickSpokenSubtitleScheduler();
      return;
    }

    const existing = this.spokenCuesById.get(payload.streamId);
    if (existing) {
      existing.endAtPerf += chunkDurMs;
      this.lastScheduledSpokenEndPerf = Math.max(
        this.lastScheduledSpokenEndPerf,
        existing.endAtPerf
      );
      this.tickSpokenSubtitleScheduler();
    }
  }

  private shouldPlayCinemaOriginalVoice(): boolean {
    const playback = this.state?.playback;
    if (!this.cinemaOpen || !playback) return false;
    const nativeMuted = Boolean(playback.originalMuted || playback.removeVoiceOnly);
    return nativeMuted && playback.playTranslatedVoice !== false;
  }

  private handleSubtitle(payload: SubtitlePayload): void {
    if (!this.state?.running || this.state.paused) return;
    if (payload.latencyMs !== undefined) {
      this.lipSyncMath.recordTranslationLatency(payload.latencyMs);
      this.updateSyncStatusTooltip();
    }

    const isSource = payload.kind === 'source';
    const allowCinemaSameLangSub =
      this.shouldPlayCinemaOriginalVoice() && payload.isSameTargetLang === true;
    if (
      !isSource &&
      this.state?.playback.playTranslatedVoice !== false &&
      !allowCinemaSameLangSub
    ) {
      return;
    }

    const track = isSource ? this.sourceCue : this.translatedCue;
    const maxChars = isSource ? 64 : 84;
    const incomingFinal = payload.finalText || '';
    const incomingInterim = payload.interimText || '';

    if (
      track.sentenceDone &&
      (incomingFinal.trim().length > 0 || incomingInterim.trim().length > 0)
    ) {
      track.finalBuf = '';
      track.sentenceDone = false;
    }

    if (incomingFinal.length > 0) {
      const combined = (track.finalBuf + incomingFinal).replace(/\s+/g, ' ');
      const sentences = splitCompletedSentences(combined);
      if (sentences.length > 1) {
        track.finalBuf = sentences[sentences.length - 1];
      } else {
        track.finalBuf = combined;
      }
      const effectiveMax = computeCueLimit(track.finalBuf, maxChars);
      if (track.finalBuf.trim().length > effectiveMax) {
        track.finalBuf = trimAtCleanBoundary(track.finalBuf.trim(), Math.round(effectiveMax * 0.72));
      }
      track.sentenceDone = SENTENCE_END_TAIL_RE.test(track.finalBuf.trim());
    }

    const displayRaw = (track.finalBuf + incomingInterim).replace(/\s+/g, ' ').trim();
    const cueText = formatActiveCue(displayRaw, maxChars);
    this.pushCinemaSubtitle(payload.kind, cueText, payload.sourceCapturedAtMs);
  }

  private handleTranslatedAudio(payload: TranslatedAudioPayload): void {
    if (!this.state?.running || this.state.paused) return;
    let alignPadMs: number | undefined;
    if (payload.latencyMs !== undefined) {
      this.lipSyncMath.recordTranslationLatency(payload.latencyMs);
      const b = this.lipSyncMath.getBreakdown(this.delayQueue.getDelayMs());
      if (this.cinemaOpen && isValidTranslationLatencyMs(payload.latencyMs) && b.liveQueueMs < 120) {
        const targetVisMs =
          (this.hasRenderedFirstFrame
            ? b.liveVisualDelayMs
            : this.delayQueue.getDelayMs() + 30) + b.audioSyncOffsetMs;
        const estPhraseAudMs = 25 + payload.latencyMs + Math.max(80, b.liveQueueMs) + b.hwOutMs;
        const earlyByMs = targetVisMs - estPhraseAudMs;
        if (earlyByMs > 30) {
          alignPadMs = Math.min(550, Math.round(earlyByMs));
        }
      }
      this.updateSyncStatusTooltip();
    }
    this.scheduleSpokenSubtitleForAudio(payload, alignPadMs);
    this.audioEngine.playTranslatedPcm24k(payload.pcm24k, payload.latencyMs, alignPadMs);
  }

  // MARK: - Browser Bridge & Video Engine

  private syncBrowserBridgeAvailability(): void {
    const selectedBundle = this.browserBundleForApp(this.selectedApp);
    const wantsBridge =
      (this.cinemaOpen && selectedBundle !== null && this.videoPreset === 'player') ||
      (this.pickerOpen &&
        (this.pickerActiveApp !== null || this.apps.some((a) => this.appSupportsPresets(a))));
    if (wantsBridge) {
      const target =
        this.browserBundleForApp(this.pickerActiveApp) ?? selectedBundle ?? undefined;
      void this.api
        .ensureBrowserBridge(target ? { browser: target } : undefined)
        .then((s) => this.applyBrowserTabsState(s))
        .catch(() => {});
    } else if (this.youtubeRun === null) {
      this.browserTabsState = emptyYoutubeTabState();
      this.emitChange();
      void this.api.stopYoutubeVideo({ keepBridge: false }).catch(() => {});
    }
  }

  private resolveAutoBrowserTabId(
    bundle: SupportedBrowserBundleId,
    tabState: YoutubeTabState
  ): number | null {
    const bState = tabState.browsers?.[bundle];
    if (!bState?.extensionConnected) return null;
    const preferred = this.preferredBrowserTabByBundle.get(bundle);
    if (preferred !== undefined && bState.tabs.some((t) => t.id === preferred)) {
      return preferred;
    }
    if (bState.selectedTabId !== null && bState.tabs.some((t) => t.id === bState.selectedTabId)) {
      return bState.selectedTabId;
    }
    if (
      typeof bState.rememberedTabId === 'number' &&
      bState.tabs.some((t) => t.id === bState.rememberedTabId)
    ) {
      return bState.rememberedTabId;
    }
    const audible = bState.tabs.filter((t) => t.audible);
    if (audible.length === 1) return audible[0].id;
    return null;
  }

  private applyBrowserTabsState(next: YoutubeTabState): void {
    const activeBundle = this.browserBundleForApp(this.selectedApp);
    const wasConnected = activeBundle
      ? this.getBrowserTabState(activeBundle).extensionConnected
      : false;
    this.browserTabsState = next;
    for (const bundle of SUPPORTED_BROWSERS) {
      const bState = next.browsers?.[bundle];
      if (!bState) continue;
      if (bState.selectedTabId !== null) {
        const waitingForOtherTab =
          this.pendingBrowserTarget?.browser === bundle &&
          this.pendingBrowserTarget.tabId !== bState.selectedTabId;
        if (!waitingForOtherTab) {
          this.preferredBrowserTabByBundle.set(bundle, bState.selectedTabId);
          this.rememberBrowserTabUrl(bundle, bState.selectedTabId, bState.tabs);
          if (
            this.pendingBrowserTarget?.browser === bundle &&
            this.pendingBrowserTarget.tabId === bState.selectedTabId
          ) {
            this.pendingBrowserTarget = null;
          }
        }
      } else {
        const preferred = this.preferredBrowserTabByBundle.get(bundle);
        if (preferred !== undefined && !bState.tabs.some((t) => t.id === preferred)) {
          this.preferredBrowserTabByBundle.delete(bundle);
        }
        if (
          !this.preferredBrowserTabByBundle.has(bundle) &&
          typeof bState.rememberedTabId === 'number' &&
          bState.tabs.some((t) => t.id === bState.rememberedTabId)
        ) {
          this.preferredBrowserTabByBundle.set(bundle, bState.rememberedTabId);
        }
        if (
          this.pendingBrowserTarget?.browser === bundle &&
          !bState.tabs.some((t) => t.id === this.pendingBrowserTarget?.tabId)
        ) {
          this.pendingBrowserTarget = null;
        }
      }
    }
    this.emitChange();

    if (
      activeBundle &&
      this.state?.running &&
      this.youtubeRun !== null &&
      !this.nativeVideoActive &&
      this.pendingBrowserTarget === null
    ) {
      const bState = this.getBrowserTabState(activeBundle);
      if (bState.extensionConnected && bState.selectedTabId === null) {
        const autoTabId = this.resolveAutoBrowserTabId(activeBundle, next);
        if (autoTabId !== null) {
          void this.selectBrowserTabAndStream(activeBundle, autoTabId);
        } else if (!wasConnected && bState.tabs.length > 0) {
          const shortName = browserShortName(activeBundle);
          this.showVideoStatus(
            `Select a ${shortName} tab from the Source menu, or click Live Translator in ${shortName}.`
          );
        }
      }
    }
  }

  private async selectBrowserTabAndStream(
    bundle: SupportedBrowserBundleId,
    tabId: number
  ): Promise<void> {
    this.preferredBrowserTabByBundle.set(bundle, tabId);
    this.rememberBrowserTabUrl(bundle, tabId);
    this.emitChange();
    if (
      !this.state?.running ||
      this.youtubeRun === null ||
      this.browserBundleForApp(this.selectedApp) !== bundle
    ) {
      return;
    }
    this.pendingBrowserTarget = { browser: bundle, tabId };
    this.nativeVideoActive = false;
    this.clearVideoFrames();
    const shortName = browserShortName(bundle);
    this.showVideoStatus(`Connecting to selected ${shortName} tab…`);
    const sent = await this.api.selectBrowserTab({ browser: bundle, tabId }).catch(() => false);
    if (!sent && this.state?.running && this.youtubeRun !== null) {
      this.pendingBrowserTarget = null;
      this.showVideoStatus(`Click Live Translator in the ${shortName} toolbar to connect.`);
    }
  }

  private showVideoStatus(message: string): void {
    this.stageMode = 'status';
    this.stageMessage = message;
    this.bufferPct = 0;
    this.lastEmittedBufferPct = -1;
    this.emitChange();
  }

  private isVideoRelayActive(): boolean {
    return (
      this.nativeVideoActive || this.activeVideoStream !== null || this.renderRafId !== null
    );
  }

  private isTauriStickyActive(): boolean {
    return this.viewMode === 'sticky' && isTauriRuntime();
  }

  private resumeCinemaDecoderAfterSticky(): void {
    this.lastSentStickyDelayMs = -1;
    if (!this.nativeVideoActive || !this.state?.running || this.state.paused) return;
    this.delayQueue.clear();
    this.nativePtsOffsetMs = null;
    this.lastNativePtsMs = -1;
    this.lastSmoothCapPerf = 0;
    this.decoderNeedsKeyFrame = true;
    this.decodeStartTimes.clear();
    this.frameCapturePerfTimes.clear();
    while (this.decodedFrameQueue.length > 0) {
      try {
        this.decodedFrameQueue.shift()?.frame.close();
      } catch {
        // Ignore
      }
    }
    if (this.videoDecoder) {
      try {
        if (this.videoDecoder.state !== 'closed') this.videoDecoder.close();
      } catch {
        // Ignore
      }
    }
    this.videoDecoder = this.createSharedVideoDecoder();
    if (this.renderRafId === null) {
      this.startRenderLoop(this.captureRunId);
    }
  }

  handleStickyFrameStats(stats: StickyFrameStats): void {
    if (!this.state?.running || this.state.paused || !this.isTauriStickyActive()) return;
    if (!this.nativeVideoActive && this.youtubeRun !== null) {
      this.nativeVideoActive = true;
    }
    if (stats.transitMs > 0) {
      this.lipSyncMath.recordVideoTransitMs(stats.transitMs);
    }
    if (stats.decodeMs > 0) {
      this.lipSyncMath.recordDecodeMs(stats.decodeMs);
    }
    this.lipSyncMath.recordVisualDelayMs(stats.visualDelayMs, stats.poppedDelayMs, true);
    if (stats.fps > 0) {
      this.currentFps = stats.fps;
    }

    const isFirst = !this.hasRenderedFirstFrame;
    if (isFirst) {
      this.hasRenderedFirstFrame = true;
      this.stageMode = 'live';
      this.audioEngine.setVideoBufferingGate(false);
    }

    const dtMs = Math.min(200, Math.max(1, stats.dtMs));
    const nextDelay = this.lipSyncMath.stepAutoDelay(
      this.delayQueue.getDelayMs(),
      dtMs,
      isFirst,
      true
    );
    if (Math.abs(nextDelay - this.delayQueue.getDelayMs()) >= 1) {
      this.updateDelayTarget(nextDelay);
    }

    const nowPerf = performance.now();
    if (isFirst || nowPerf - this.lastStickyStatusUiUpdateMs >= 350) {
      this.lastStickyStatusUiUpdateMs = nowPerf;
      this.lastStatusUiUpdateMs = nowPerf;
      this.updateSyncStatusTooltip();
    }
  }

  private updateDelayTarget(ms: number): void {
    const clamped = Math.max(0, Math.min(MAX_VIDEO_QUEUE_DELAY_MS, Math.round(ms)));
    this.delayQueue.setDelayMs(clamped);
    if (this.isTauriStickyActive()) {
      if (this.lastSentStickyDelayMs < 0 || Math.abs(clamped - this.lastSentStickyDelayMs) >= 4) {
        this.lastSentStickyDelayMs = clamped;
        sendStickyDelay(clamped);
      }
    }
    if (this.cinemaOpen && !this.hasRenderedFirstFrame) {
      const b = this.lipSyncMath.getBreakdown(clamped);
      this.audioEngine.setBackgroundDelayMs(this.computeBackgroundDelayMs(b));
    }
  }

  private updateSyncStatusTooltip(): void {
    if (!this.state?.running) {
      this.syncSeverityTracker.reset();
      if (this.syncStatus.visible) {
        this.syncStatus = EMPTY_SYNC_STATUS;
        this.emitChange();
      }
      return;
    }

    const b = this.lipSyncMath.getBreakdown(this.delayQueue.getDelayMs());
    const delayShortSec = (b.liveAudioDelayMs / 1000).toFixed(1);
    const hwTag = b.outputDeviceLabel ? ` · ${b.outputDeviceLabel}` : '';
    const backlogTag = b.liveQueueMs > 700 ? ' · catching up' : '';
    const delayTooltip = `${delayShortSec}s behind live${hwTag}${backlogTag}`;

    if (this.cinemaOpen && this.hasRenderedFirstFrame) {
      const absDelta = Math.abs(b.avDeltaMs);
      const severity = this.syncSeverityTracker.update(absDelta, performance.now());

      const syncLabel = severity === 'lag' ? 'Off sync' : 'Synced';
      const delayLabel = `${delayShortSec}s`;
      const fpsLabel = this.currentFps > 0 ? `${this.currentFps} fps` : '';
      const offsetDesc =
        absDelta <= 20
          ? 'Lip-sync locked'
          : b.avDeltaMs > 0
            ? `Audio ${b.avDeltaMs}ms behind`
            : `Audio ${absDelta}ms ahead`;
      const manualOffsetTag =
        b.audioSyncOffsetMs !== 0 ? ` · Offset ${formatAudioSyncOffset(b.audioSyncOffsetMs)}` : '';
      const syncTooltip = `${offsetDesc}${manualOffsetTag}`;
      const fpsTooltip = `Video · ${this.currentFps} fps`;

      this.syncStatus = {
        visible: true,
        severity,
        syncLabel,
        delayLabel,
        fpsLabel,
        syncTooltip,
        delayTooltip,
        fpsTooltip,
      };
      this.audioEngine.setBackgroundDelayMs(this.computeBackgroundDelayMs(b));
      this.emitChange();
    } else if (!this.cinemaOpen) {
      this.syncStatus = {
        visible: true,
        severity: 'neutral',
        syncLabel: '',
        delayLabel: `${delayShortSec}s`,
        fpsLabel: '',
        syncTooltip: '',
        delayTooltip,
        fpsTooltip: '',
      };
      this.emitChange();
    }
  }

  private async stopVideoCapture(showIdleMessage = false, keepBrowserTab = false): Promise<void> {
    this.captureRunId++;
    window.clearTimeout(this.zoomPollTimer);
    this.zoomPollTimer = undefined;
    this.lockedNativeWindowId = null;
    const wasYoutube = this.youtubeRun !== null;
    const wasNativeActive = this.nativeVideoActive && !wasYoutube;
    this.youtubeRun = null;
    this.youtubeGateAudio = false;
    this.youtubeRetry = false;
    this.pendingBrowserTarget = null;
    this.nativeVideoActive = false;
    this.nativeContentRect = null;
    this.currentVideoSourceId = null;
    this.clearLastRenderedFrame();
    const activeBundle = this.browserBundleForApp(this.selectedApp);
    const keepBridge = this.cinemaOpen && activeBundle !== null && this.videoPreset === 'player';
    const stop =
      wasYoutube && !keepBrowserTab
        ? this.api.stopYoutubeVideo({ keepBridge, browser: activeBundle ?? undefined })
        : wasNativeActive
          ? this.api.stopNativeVideo()
          : undefined;
    const reader = this.activeVideoReader;
    this.activeVideoReader = null;
    const readerStop = reader?.cancel().catch(() => {});
    if (this.activeVideoStream) {
      for (const track of this.activeVideoStream.getTracks()) track.stop();
      this.activeVideoStream = null;
    }
    if (this.videoEncoder) {
      try {
        if (this.videoEncoder.state !== 'closed') this.videoEncoder.close();
      } catch {
        // Ignore
      }
      this.videoEncoder = null;
    }
    this.clearVideoFrames();

    if (showIdleMessage) {
      this.stageMode = 'idle';
      this.stageMessage = this.selectedApp
        ? `Ready to translate ${this.selectedApp.name}.`
        : this.rememberedApp
          ? `Waiting for ${this.rememberedApp.name} to open.`
          : 'Choose an app to translate.';
      this.emitChange();
    }
    await Promise.all([stop?.catch(() => {}), readerStop]);
  }

  private clearVideoFrames(): void {
    this.decoderNeedsKeyFrame = true;
    this.audioEngine.setVideoBufferingGate(false);
    this.clearLastRenderedFrame();
    if (this.renderRafId !== null) {
      cancelAnimationFrame(this.renderRafId);
      this.renderRafId = null;
    }
    if (this.videoDecoder) {
      try {
        if (this.videoDecoder.state !== 'closed') this.videoDecoder.close();
      } catch {
        // Ignore
      }
      this.videoDecoder = null;
    }
    while (this.decodedFrameQueue.length > 0) {
      try {
        this.decodedFrameQueue.shift()?.frame.close();
      } catch {
        // Ignore
      }
    }
    this.delayQueue.clear();
    this.encodeStartTimes.clear();
    this.decodeStartTimes.clear();
    this.frameCapturePerfTimes.clear();
    this.nativePtsOffsetMs = null;
    this.lastNativePtsMs = -1;
    this.lastSmoothCapPerf = 0;
    this.encodedWidth = 0;
    this.encodedHeight = 0;
    this.frameCounter = 0;
    this.hasRenderedFirstFrame = false;
    this.lastSentStickyDelayMs = -1;
    this.lastStickyStatusUiUpdateMs = 0;
    if (!this.state?.running || this.cinemaOpen) {
      this.syncStatus = EMPTY_SYNC_STATUS;
    }
    if (this.videoCtx && this.videoCanvas && this.videoCanvas.width > 0 && this.videoCanvas.height > 0) {
      this.videoCtx.clearRect(0, 0, this.videoCanvas.width, this.videoCanvas.height);
    }
    this.emitChange();
  }

  private reconfigureVideoDecoder(forceRecreate = false): void {
    this.decoderNeedsKeyFrame = true;
    this.decodeStartTimes.clear();
    this.frameCapturePerfTimes.clear();
    while (this.decodedFrameQueue.length > 0) {
      try {
        this.decodedFrameQueue.shift()?.frame.close();
      } catch {
        // Ignore
      }
    }

    if (forceRecreate || !this.videoDecoder || this.videoDecoder.state === 'closed') {
      if (this.videoDecoder) {
        try {
          if (this.videoDecoder.state !== 'closed') this.videoDecoder.close();
        } catch {
          // Ignore
        }
      }
      this.videoDecoder = this.createSharedVideoDecoder();
    } else {
      try {
        this.videoDecoder.reset();
      } catch {
        try {
          this.videoDecoder.close();
        } catch {
          // Ignore
        }
        this.videoDecoder = this.createSharedVideoDecoder();
      }
    }

    if (this.nativeVideoActive) {
      const codec = this.lastNativeCodec || 'avc1.42C032';
      this.videoDecoder.configure({
        codec,
        hardwareAcceleration: 'prefer-software',
        optimizeForLatency: true,
        avc: { format: 'annexb' },
      } as VideoDecoderConfig);
    } else if (this.webCodecsActiveCodec === 'h264') {
      this.videoDecoder.configure({
        codec: this.webCodecsH264CodecString,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
        avc: { format: 'annexb' },
      } as VideoDecoderConfig);
    } else if (this.encodedWidth > 0 && this.encodedHeight > 0) {
      this.videoDecoder.configure({
        codec: 'vp8',
        codedWidth: this.encodedWidth,
        codedHeight: this.encodedHeight,
        hardwareAcceleration: 'no-preference',
        optimizeForLatency: true,
      });
    }
  }

  private startRenderLoop(runId: number): void {
    this.fpsWindowStart = performance.now();
    this.lastTickMs = this.fpsWindowStart;
    this.renderedFrames = 0;

    const tick = () => {
      if (runId !== this.captureRunId) return;
      const now = performance.now();
      const rawDtMs = now - this.lastTickMs;
      this.lastTickMs = now;
      const dtMs = Math.min(100, Math.max(1, rawDtMs));

      // In Tauri Sticky mode, the native `sticky-overlay` window owns H.264 decoding and drives
      // lip-sync timing via `handleStickyFrameStats()` so macOS hidden-WKWebView rAF throttling
      // on `main` can never corrupt `visualBiasMsEma` or stall auto-delay slewing.
      if (this.isTauriStickyActive()) {
        this.renderRafId = requestAnimationFrame(tick);
        return;
      }

      const canRenderCanvas = Boolean(this.videoCtx && this.videoCanvas);
      if (this.decodedFrameQueue.length > 0 && canRenderCanvas) {
        let dueItem: DecodedVideoItem | null = null;
        while (this.decodedFrameQueue.length > 0 && this.decodedFrameQueue[0].presentAtPerf <= now + 4) {
          if (dueItem) {
            try {
              dueItem.frame.close();
            } catch {
              // Ignore
            }
          }
          dueItem = this.decodedFrameQueue.shift()!;
        }

        if (dueItem) {
          const frameToDraw = dueItem.frame;
          this.drawFrameToCanvas(frameToDraw);
          this.clearLastRenderedFrame();
          this.lastRenderedFrame = frameToDraw;
          // Skip recording a single catch-up frame after an rAF pause (>250ms, e.g. window hide/focus)
          // so stale frames never pollute `visualBiasMsEma`.
          if (rawDtMs <= 250) {
            this.lipSyncMath.recordVisualDelayMs(
              now - dueItem.capPerf + 30,
              dueItem.poppedDelayMs,
              true
            );
          }
          if (!this.hasRenderedFirstFrame) {
            this.hasRenderedFirstFrame = true;
            this.stageMode = 'live';
            this.audioEngine.setVideoBufferingGate(false);
            this.updateSyncStatusTooltip();
          }
          this.renderedFrames++;
        }
      }

      const nextDelay = this.lipSyncMath.stepAutoDelay(
        this.delayQueue.getDelayMs(),
        dtMs,
        !this.hasRenderedFirstFrame,
        true
      );
      if (Math.abs(nextDelay - this.delayQueue.getDelayMs()) >= 1) {
        this.updateDelayTarget(nextDelay);
      }

      if (!this.hasRenderedFirstFrame) {
        const span = this.delayQueue.bufferedSpanMs(now);
        const target = Math.max(1, this.delayQueue.getDelayMs());
        const pct = Math.min(100, Math.round((span / target) * 100));
        if (Math.abs(pct - this.lastEmittedBufferPct) >= 2 || pct === 100) {
          this.lastEmittedBufferPct = pct;
          this.bufferPct = pct;
          this.stageMode = 'buffering';
          this.stageMessage = `Syncing ${(this.delayQueue.getDelayMs() / 1000).toFixed(2)}s lip-sync delay…`;
          this.emitChange();
        }
      }

      if (
        this.videoDecoder &&
        this.videoDecoder.state === 'closed' &&
        (this.nativeVideoActive || this.activeVideoStream)
      ) {
        this.reconfigureVideoDecoder(true);
      }

      if (this.videoDecoder && this.videoDecoder.state === 'configured') {
        if (this.videoDecoder.decodeQueueSize >= 12) {
          if (this.videoDecoder.decodeQueueSize >= 24) {
            this.reconfigureVideoDecoder(false);
          }
        } else {
          const freeSlots = Math.max(
            0,
            MAX_DECODED_QUEUE - this.decodedFrameQueue.length - this.videoDecoder.decodeQueueSize
          );
          const popBudget = Math.min(4, freeSlots);
          const due =
            popBudget > 0 ? this.delayQueue.popDue(now + DECODE_LEAD_MS, popBudget) : [];
          const currentTargetDelay = this.delayQueue.getDelayMs();
          for (const item of due) {
            if (this.decoderNeedsKeyFrame) {
              if (!item.isKeyFrame) continue;
              this.decoderNeedsKeyFrame = false;
            }
            try {
              this.decodeStartTimes.set(item.chunk.timestamp, now);
              this.frameCapturePerfTimes.set(item.chunk.timestamp, {
                capPerf: item.capturedAtMs,
                poppedDelayMs: currentTargetDelay,
              });
              evictOldestMapEntries(this.decodeStartTimes, 480);
              evictOldestMapEntries(this.frameCapturePerfTimes, 480);
              this.videoDecoder.decode(item.chunk);
            } catch {
              this.reconfigureVideoDecoder(true);
              break;
            }
          }
        }
      }

      if (now - this.fpsWindowStart >= 1000) {
        this.currentFps = Math.round((this.renderedFrames * 1000) / (now - this.fpsWindowStart));
        this.renderedFrames = 0;
        this.fpsWindowStart = now;
        this.lastStatusUiUpdateMs = now;
        this.updateSyncStatusTooltip();
      } else if (this.hasRenderedFirstFrame && now - this.lastStatusUiUpdateMs >= 400) {
        this.lastStatusUiUpdateMs = now;
        this.updateSyncStatusTooltip();
      }

      this.renderRafId = requestAnimationFrame(tick);
    };
    this.renderRafId = requestAnimationFrame(tick);
  }

  private createSharedVideoDecoder(): VideoDecoder {
    return new VideoDecoder({
      output: (decodedFrame: VideoFrame) => {
        const nowPerf = performance.now();
        const decodeStart = this.decodeStartTimes.get(decodedFrame.timestamp);
        if (decodeStart !== undefined) {
          this.decodeStartTimes.delete(decodedFrame.timestamp);
          this.lipSyncMath.recordDecodeMs(nowPerf - decodeStart);
        }
        const capInfo = this.frameCapturePerfTimes.get(decodedFrame.timestamp);
        let capPerf = nowPerf;
        let poppedDelayMs = this.delayQueue.getDelayMs();
        if (capInfo !== undefined) {
          this.frameCapturePerfTimes.delete(decodedFrame.timestamp);
          capPerf = capInfo.capPerf;
          poppedDelayMs = capInfo.poppedDelayMs;
        }
        const presentAtPerf = capInfo !== undefined ? capPerf + poppedDelayMs : nowPerf;
        this.decodedFrameQueue.push({
          frame: decodedFrame,
          capPerf,
          poppedDelayMs,
          presentAtPerf,
        });
        while (this.decodedFrameQueue.length > MAX_DECODED_QUEUE) {
          try {
            this.decodedFrameQueue.shift()?.frame.close();
          } catch {
            // Ignore
          }
        }
      },
      error: (err) => {
        console.error('[Sync] VideoDecoder error (self-healing on next keyframe):', err);
        this.decoderNeedsKeyFrame = true;
        if (this.state?.running && (this.nativeVideoActive || this.activeVideoStream)) {
          queueMicrotask(() => {
            if (this.state?.running && (this.nativeVideoActive || this.activeVideoStream)) {
              this.reconfigureVideoDecoder(true);
            }
          });
        }
      },
    });
  }

  private async startNativeMacCursorFreeCapture(
    app: AppInfo,
    preserveLipSync = false,
    windowId?: number,
    requireWindow = false,
    gateAudio = !preserveLipSync
  ): Promise<void> {
    const stopped = this.stopVideoCapture(false);
    const runId = this.captureRunId;
    await stopped;
    if (runId !== this.captureRunId || !this.cinemaOpen || !this.state?.running || this.state?.paused) return;
    if (!preserveLipSync) {
      this.lipSyncMath.resetForNewRun();
      this.syncSeverityTracker.reset();
    }
    if (gateAudio) {
      this.audioEngine.setVideoBufferingGate(true);
    }
    this.updateDelayTarget(this.lipSyncMath.getBreakdown().targetQueueDelayMs);

    this.stageMode = 'buffering';
    this.bufferPct = 0;
    this.lastEmittedBufferPct = 0;
    this.stageMessage = `Syncing ${(this.delayQueue.getDelayMs() / 1000).toFixed(2)}s lip-sync delay…`;
    this.emitChange();

    this.nativeVideoActive = true;
    this.decoderNeedsKeyFrame = true;
    this.videoDecoder = this.createSharedVideoDecoder();
    this.lockedNativeWindowId =
      requireWindow && typeof windowId === 'number' && windowId > 0 ? windowId : null;

    try {
      const meta = await this.api.startNativeVideo({
        pid: app.pid,
        windowId: windowId ?? app.windowIds?.[0],
        requireWindow,
        detectContentRect: this.isZoomApp(app),
      });
      if (runId !== this.captureRunId) return;
      if (!this.state?.running || this.state.paused) {
        this.nativeVideoActive = false;
        this.lockedNativeWindowId = null;
        this.audioEngine.setVideoBufferingGate(false);
        await this.api.stopNativeVideo();
        return;
      }

      this.encodedWidth = meta.width;
      this.encodedHeight = meta.height;
      if (!requireWindow) this.wholeWindowId = meta.windowId;

      this.startRenderLoop(runId);
    } catch (err) {
      if (runId === this.captureRunId) {
        if (this.videoDecoder && this.videoDecoder.state !== 'closed') this.videoDecoder.close();
        this.videoDecoder = null;
        this.delayQueue.clear();
        this.nativeVideoActive = false;
        this.lockedNativeWindowId = null;
        this.audioEngine.setVideoBufferingGate(false);
        if (
          requireWindow &&
          this.isZoomApp(app) &&
          this.zoomPreset === 'shared-screen' &&
          this.selectedZoomWindowId === null
        ) {
          void this.waitForZoomSharedScreen(app, true);
          return;
        }
        this.showVideoStatus(
          `Video capture failed: ${err instanceof Error ? err.message : String(err)}.`
        );
      }
    }
  }

  private async waitForZoomSharedScreen(
    app: AppInfo,
    preserveLipSync = false,
    gateAudio = !preserveLipSync
  ): Promise<void> {
    const stopped = this.stopVideoCapture(false);
    const runId = this.captureRunId;
    this.showVideoStatus('Waiting for Zoom shared screen… Translation is still running.');
    await stopped;
    const probe = async () => {
      if (runId !== this.captureRunId || !this.cinemaOpen || !this.state?.running || this.state?.paused) return;
      const snap = await this.api
        .listZoomWindows(app.pid)
        .catch(() => ({ windows: [], sharedScreenWindowId: null }));
      if (runId !== this.captureRunId || !this.cinemaOpen || !this.state?.running || this.state?.paused) return;
      this.zoomWindowsPid = app.pid;
      this.zoomWindowsSnapshot = snap;
      this.emitChange();
      if (snap.sharedScreenWindowId === null) {
        this.zoomPollTimer = window.setTimeout(() => void probe(), 1500);
      } else {
        await this.startNativeMacCursorFreeCapture(
          app,
          preserveLipSync,
          snap.sharedScreenWindowId,
          true,
          gateAudio
        );
      }
    };
    await probe();
  }

  private handleLockedWindowClosed(windowId: number): void {
    if (
      this.lockedNativeWindowId !== windowId ||
      !this.selectedApp ||
      !this.isZoomApp(this.selectedApp)
    ) {
      return;
    }
    this.lockedNativeWindowId = null;
    this.nativeVideoActive = false;
    this.clearVideoFrames();
    if (this.selectedZoomWindowId === windowId) {
      this.selectedZoomWindowId = null;
      this.showVideoStatus('Selected Zoom window closed. Choose another source in the Source menu.');
      return;
    }
    if (this.zoomPreset === 'shared-screen') {
      void this.waitForZoomSharedScreen(this.selectedApp, true);
    }
  }

  private async startYoutubeCapture(app: AppInfo, gateAudio = false): Promise<void> {
    const bundle = this.browserBundleForApp(app);
    if (!bundle) {
      await this.startNativeMacCursorFreeCapture(app, true, this.wholeWindowId, false, gateAudio);
      return;
    }
    const shortName = browserShortName(bundle);
    const stopped = this.stopVideoCapture();
    const runId = this.captureRunId;
    this.showVideoStatus(
      this.getBrowserTabState(bundle).extensionConnected
        ? `Select a ${shortName} tab from the Source menu, or click Live Translator in ${shortName}.`
        : `Click Live Translator in ${shortName}, or select a tab from the Source menu once connected.`
    );
    await stopped;
    if (runId !== this.captureRunId || !this.cinemaOpen || !this.state?.running || this.state?.paused) return;
    this.youtubeRun = runId;
    this.youtubeGateAudio = gateAudio;
    try {
      const initialTabId = this.resolveAutoBrowserTabId(bundle, this.browserTabsState);
      if (initialTabId !== null) this.pendingBrowserTarget = { browser: bundle, tabId: initialTabId };
      const tabState = await this.api.startYoutubeVideo({
        pid: app.pid,
        runId,
        browser: bundle,
        tabId: initialTabId ?? undefined,
      });
      if (this.youtubeRun !== runId) return;
      if (initialTabId !== null && tabState.browsers?.[bundle]?.extensionConnected) {
        if (this.youtubeGateAudio) {
          this.audioEngine.setVideoBufferingGate(true);
        }
        this.showVideoStatus(`Connecting to selected ${shortName} tab…`);
      } else {
        this.pendingBrowserTarget = null;
      }
      this.applyBrowserTabsState(tabState);
    } catch {
      if (this.youtubeRun !== runId) return;
      this.youtubeRun = null;
      this.youtubeGateAudio = false;
      this.audioEngine.setVideoBufferingGate(false);
      this.youtubeRetry = true;
      this.pendingBrowserTarget = null;
      this.showVideoStatus(`Could not start the local ${shortName} video connection.`);
    }
    this.emitChange();
  }

  private handleYoutubeStatus({
    runId,
    status,
  }: {
    runId: number;
    status: 'connected' | 'waiting' | 'unsupported' | 'ended' | 'failed';
  }): void {
    if (runId !== this.youtubeRun) return;
    this.nativeVideoActive = false;
    this.youtubeGateAudio = false;
    this.clearVideoFrames();
    if (status === 'failed') {
      this.youtubeRun = null;
      this.youtubeRetry = true;
    }
    const bundle = this.browserBundleForApp(this.selectedApp);
    const shortName = bundle ? browserShortName(bundle) : 'Browser';
    const connected = bundle ? this.getBrowserTabState(bundle).extensionConnected : false;
    const messages = {
      connected: `Waiting for video frames from ${shortName}…`,
      waiting: 'Video player is unavailable. Translation is still running.',
      unsupported: `${shortName} could not capture this video. Try Whole Window.`,
      ended: connected
        ? `Select a ${shortName} tab from the Source menu, or click Live Translator in ${shortName}.`
        : `${shortName} video disconnected. Click Live Translator in ${shortName} to reconnect.`,
      failed: `The local ${shortName} video connection stopped.`,
    };
    this.showVideoStatus(messages[status]);
  }

  private handleYoutubeFrame({
    runId,
    frame,
  }: {
    runId: number;
    frame: NativeVideoFramePayload;
  }): void {
    if (runId !== this.youtubeRun || !this.state?.running) return;
    if (!this.nativeVideoActive) {
      if (!frame.isKeyFrame) return;
      this.nativeVideoActive = true;
      this.videoDecoder = this.createSharedVideoDecoder();
      if (this.youtubeGateAudio) {
        this.youtubeGateAudio = false;
        this.audioEngine.setVideoBufferingGate(true);
      }
      this.updateDelayTarget(this.lipSyncMath.getBreakdown().targetQueueDelayMs);
      this.stageMode = 'buffering';
      this.bufferPct = 0;
      this.lastEmittedBufferPct = 0;
      this.emitChange();
      this.startRenderLoop(this.captureRunId);
    }
    this.enqueueAnnexBFrame(frame);
  }

  private enqueueAnnexBFrame(frame: NativeVideoFramePayload): void {
    if (!this.nativeVideoActive || !this.state?.running) return;
    if (this.isTauriStickyActive()) return;
    if (frame.isKeyFrame && this.videoDecoder) {
      const codec = extractAvcCodecFromAnnexB(frame.data);
      if (this.videoDecoder.state === 'unconfigured') {
        const resolvedCodec = codec ?? 'avc1.42C032';
        this.lastNativeCodec = resolvedCodec;
        this.videoDecoder.configure({
          codec: resolvedCodec,
          hardwareAcceleration: 'prefer-software',
          optimizeForLatency: true,
          avc: { format: 'annexb' },
        } as VideoDecoderConfig);
      } else if (codec && codec !== this.lastNativeCodec) {
        this.lastNativeCodec = codec;
      }
    } else if (this.videoDecoder && this.videoDecoder.state === 'unconfigured') {
      return;
    }
    const chunk = new EncodedVideoChunk({
      type: frame.isKeyFrame ? 'key' : 'delta',
      timestamp: frame.timestampUs,
      data: frame.data,
    });
    const arrivalNow = performance.now();
    const transitMs =
      typeof frame.capturedAtMs === 'number' && frame.capturedAtMs > 0
        ? Math.max(0, Math.min(600, Date.now() - frame.capturedAtMs))
        : 0;
    if (transitMs > 0) {
      this.lipSyncMath.recordVideoTransitMs(transitMs);
    }
    const rawCapPerf = arrivalNow - transitMs;
    const ptsMs = frame.timestampUs / 1000;
    let smoothCapPerf = rawCapPerf;
    if (Number.isFinite(ptsMs) && ptsMs > 0) {
      const measuredOffset = rawCapPerf - ptsMs;
      if (
        this.nativePtsOffsetMs === null ||
        this.lastNativePtsMs < 0 ||
        ptsMs < this.lastNativePtsMs ||
        ptsMs - this.lastNativePtsMs > 500 ||
        Math.abs(measuredOffset - this.nativePtsOffsetMs) > 250
      ) {
        this.nativePtsOffsetMs = measuredOffset;
      } else {
        this.nativePtsOffsetMs = this.nativePtsOffsetMs * 0.98 + measuredOffset * 0.02;
      }
      this.lastNativePtsMs = ptsMs;
      smoothCapPerf = ptsMs + this.nativePtsOffsetMs;
    }
    if (this.lastSmoothCapPerf > 0 && smoothCapPerf <= this.lastSmoothCapPerf) {
      smoothCapPerf = this.lastSmoothCapPerf + 1;
    }
    this.lastSmoothCapPerf = smoothCapPerf;
    this.delayQueue.push(chunk, smoothCapPerf);
  }

  private async configureVideoCodecs(width: number, height: number): Promise<void> {
    const w = Math.max(160, width & ~1);
    const h = Math.max(90, height & ~1);
    if (
      (w === this.encodedWidth && h === this.encodedHeight && this.videoEncoder && this.videoDecoder) ||
      this.configuringWebCodecs
    ) {
      return;
    }

    this.configuringWebCodecs = true;
    try {
      this.encodedWidth = w;
      this.encodedHeight = h;
      while (this.decodedFrameQueue.length > 0) {
        try {
          this.decodedFrameQueue.shift()?.frame.close();
        } catch {
          // Ignore
        }
      }
      this.delayQueue.clear();
      this.encodeStartTimes.clear();
      this.decodeStartTimes.clear();
      this.frameCapturePerfTimes.clear();
      this.frameCounter = 0;

      if (this.videoEncoder && this.videoEncoder.state !== 'closed') this.videoEncoder.close();
      if (this.videoDecoder && this.videoDecoder.state !== 'closed') this.videoDecoder.close();

      const isLightTier = this.state?.hardwareTier === 'light';
      const targetFps = isLightTier ? 30 : 60;
      const h264Bitrate = isLightTier ? 4_000_000 : 8_000_000;

      let chosenH264: string | null = null;
      for (const candidate of ['avc1.640032', 'avc1.42E02A']) {
        try {
          const encSupport = await VideoEncoder.isConfigSupported({
            codec: candidate,
            width: w,
            height: h,
            bitrate: h264Bitrate,
            framerate: targetFps,
            hardwareAcceleration: 'prefer-hardware',
            latencyMode: 'realtime',
            avc: { format: 'annexb' },
          } as VideoEncoderConfig);
          const decSupport = await VideoDecoder.isConfigSupported({
            codec: candidate,
            hardwareAcceleration: 'prefer-hardware',
            optimizeForLatency: true,
            avc: { format: 'annexb' },
          } as VideoDecoderConfig);
          if (encSupport.supported && decSupport.supported) {
            chosenH264 = candidate;
            break;
          }
        } catch {
          // Try next candidate
        }
      }

      this.videoDecoder = this.createSharedVideoDecoder();
      this.videoEncoder = new VideoEncoder({
        output: (chunk: EncodedVideoChunk) => {
          const now = performance.now();
          const encStart = this.encodeStartTimes.get(chunk.timestamp);
          if (encStart !== undefined) this.encodeStartTimes.delete(chunk.timestamp);
          this.delayQueue.push(chunk, encStart ?? now);
        },
        error: (err) => {
          console.error('[Sync] VideoEncoder error (will reconfigure on next frame):', err);
          this.encodedWidth = 0;
          this.encodedHeight = 0;
        },
      });

      if (chosenH264) {
        this.webCodecsActiveCodec = 'h264';
        this.webCodecsH264CodecString = chosenH264;
        this.videoDecoder.configure({
          codec: chosenH264,
          hardwareAcceleration: 'prefer-hardware',
          optimizeForLatency: true,
          avc: { format: 'annexb' },
        } as VideoDecoderConfig);
        this.videoEncoder.configure({
          codec: chosenH264,
          width: w,
          height: h,
          bitrate: h264Bitrate,
          framerate: targetFps,
          hardwareAcceleration: 'prefer-hardware',
          latencyMode: 'realtime',
          avc: { format: 'annexb' },
        } as VideoEncoderConfig);
      } else {
        this.webCodecsActiveCodec = 'vp8';
        this.videoDecoder.configure({
          codec: 'vp8',
          codedWidth: w,
          codedHeight: h,
          hardwareAcceleration: 'no-preference',
          optimizeForLatency: true,
        });
        this.videoEncoder.configure({
          codec: 'vp8',
          width: w,
          height: h,
          bitrate: 4_000_000,
          framerate: 30,
          hardwareAcceleration: 'no-preference',
          latencyMode: 'realtime',
        });
      }
    } finally {
      this.configuringWebCodecs = false;
    }
  }

  private async startVideoCaptureForWindow(
    sourceId: string,
    preserveLipSync = false,
    gateAudio = !preserveLipSync
  ): Promise<void> {
    const stopped = this.stopVideoCapture(false);
    const runId = this.captureRunId;
    await stopped;
    if (runId !== this.captureRunId || !this.cinemaOpen || !this.state?.running || this.state?.paused) return;
    if (!sourceId) return;
    if (!preserveLipSync) {
      this.lipSyncMath.resetForNewRun();
      this.syncSeverityTracker.reset();
    }
    if (gateAudio) {
      this.audioEngine.setVideoBufferingGate(true);
    }
    this.updateDelayTarget(this.lipSyncMath.getBreakdown().targetQueueDelayMs);

    this.stageMode = 'buffering';
    this.bufferPct = 0;
    this.lastEmittedBufferPct = 0;
    this.stageMessage = `Syncing ${(this.delayQueue.getDelayMs() / 1000).toFixed(2)}s lip-sync delay…`;
    this.emitChange();

    try {
      const isLightTier = this.state?.hardwareTier === 'light';
      const constraints = {
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            maxWidth: isLightTier ? 1280 : 3840,
            maxHeight: isLightTier ? 720 : 2160,
            maxFrameRate: isLightTier ? 30 : 60,
          },
        },
      } as unknown as MediaStreamConstraints;

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (runId !== this.captureRunId || !this.state?.running || this.state?.paused) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      this.activeVideoStream = stream;
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) throw new Error('No video track returned.');
      if (!window.MediaStreamTrackProcessor || typeof VideoEncoder === 'undefined') {
        throw new Error('WebCodecs / MediaStreamTrackProcessor unavailable.');
      }

      const processor = new window.MediaStreamTrackProcessor({ track: videoTrack });
      const reader = processor.readable.getReader();
      this.activeVideoReader = reader;

      this.startRenderLoop(runId);

      void (async () => {
        try {
          while (runId === this.captureRunId) {
            const { value: frame, done } = await reader.read();
            if (done || !frame) break;
            if (runId !== this.captureRunId) {
              frame.close();
              break;
            }
            await this.configureVideoCodecs(
              frame.displayWidth || frame.codedWidth,
              frame.displayHeight || frame.codedHeight
            );
            if (
              this.videoEncoder &&
              this.videoEncoder.state === 'configured' &&
              this.videoEncoder.encodeQueueSize < 8
            ) {
              if (this.webCodecsActiveCodec === 'vp8' && !isLightTier && this.frameCounter % 2 === 1) {
                this.frameCounter++;
                frame.close();
                continue;
              }
              this.encodeStartTimes.set(frame.timestamp, performance.now());
              evictOldestMapEntries(this.encodeStartTimes, 240);
              const keyInterval = isLightTier || this.webCodecsActiveCodec === 'vp8' ? 90 : 120;
              const keyFrame = this.frameCounter % keyInterval === 0;
              this.frameCounter++;
              this.videoEncoder.encode(frame, { keyFrame });
            }
            frame.close();
          }
        } catch (err) {
          if (runId === this.captureRunId) console.error('[Sync] Capture pump error:', err);
        }
      })();
    } catch (err) {
      if (runId === this.captureRunId) {
        this.audioEngine.setVideoBufferingGate(false);
        this.showVideoStatus(
          `Capture failed: ${err instanceof Error ? err.message : String(err)}.`
        );
      }
    }
  }

  private async syncVideoToApp(
    app: AppInfo | null,
    preserveLipSync = false,
    gateAudio = !preserveLipSync
  ): Promise<void> {
    if (!this.cinemaOpen || !this.state?.running || this.state?.paused) return;
    if (!preserveLipSync) {
      this.videoPreset = this.appSupportsPresets(app)
        ? this.viewMode === 'sticky'
          ? 'player'
          : this.chromePreset
        : 'window';
      this.wholeWindowId = undefined;
    }
    this.emitChange();
    if (!app) {
      await this.stopVideoCapture(true);
      return;
    }

    if (this.state.platform === 'darwin') {
      if (this.videoPreset === 'player') {
        await this.startYoutubeCapture(app, gateAudio);
      } else if (this.isZoomApp(app) && this.selectedZoomWindowId !== null) {
        await this.startNativeMacCursorFreeCapture(
          app,
          preserveLipSync,
          this.selectedZoomWindowId,
          true,
          gateAudio
        );
      } else if (this.isZoomApp(app) && this.zoomPreset === 'shared-screen') {
        await this.waitForZoomSharedScreen(app, preserveLipSync, gateAudio);
      } else {
        await this.startNativeMacCursorFreeCapture(
          app,
          preserveLipSync,
          this.wholeWindowId,
          false,
          gateAudio
        );
      }
      return;
    }

    const resolved: WindowCaptureSource | null = await this.api.resolveWindowForApp({
      pid: app.pid,
      appName: app.name,
      windowIds: app.windowIds,
    });

    if (!resolved) {
      this.currentVideoSourceId = null;
      await this.stopVideoCapture(false);
      this.showVideoStatus(`No visible window found for ${app.name}.`);
      return;
    }

    if (resolved.id === this.currentVideoSourceId && this.activeVideoStream) {
      return;
    }
    this.currentVideoSourceId = resolved.id;
    await this.startVideoCaptureForWindow(resolved.id, preserveLipSync, gateAudio);
  }
}
