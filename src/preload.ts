import type { AppInfo } from './audio/appDiscovery';
import type { PlaybackSettings, SoundMode } from './audio/playback';
import type {
  InworldTtsModel,
  SupportedLanguage,
  TranslationTerm,
  TtsProviderId,
} from './config/constants';
import type {
  CapturePreferences,
  RememberedApp,
  SupportedBrowserBundleId,
  VideoPreset,
  ZoomPreset,
} from './config/capturePreferences';
import type { HandshakeTelemetry, SingleDirection } from './soniox/types';
import type { UsageSnapshot } from './soniox/usageTracker';
import type { RoomSnapshot } from './share/desktopRooms';
import type { ServerCredentials } from './share/protocol';
import type { AppWindowInfo } from './video/windowCapture';
import type { BrowserTabInfo, BrowserTabState, YoutubeTabState, YoutubeVideoStatus } from './video/youtubeCapture';
export type { AppWindowInfo, BrowserTabInfo, BrowserTabState, SupportedBrowserBundleId, YoutubeTabState, ZoomPreset };

export interface ZoomWindowsSnapshot {
  windows: AppWindowInfo[];
  sharedScreenWindowId: number | null;
}

export type ViewMode = 'cinema' | 'sticky' | 'audio';
export type EngineMode = 'room' | 'server' | 'local';
export type PermissionStatus = 'granted' | 'denied' | 'notDetermined' | 'unsupported';
export type PermissionKind = 'systemAudio' | 'screenRecording';

export interface PermissionsSnapshot {
  supported: boolean;
  systemAudio: PermissionStatus;
  screenRecording: PermissionStatus;
}

export interface RoomInviteSummary {
  origin: string;
  language: SupportedLanguage;
  languages: SupportedLanguage[];
}

export interface OverlayLayoutPayload {
  visible: boolean;
  occluded: boolean;
  crop: { left: number; top: number; right: number; bottom: number };
  hoverPeeking: boolean;
  topBarVisible: boolean;
  floatingBarOnly: boolean;
  isFullscreen: boolean;
  windowAttached?: boolean;
  contentCropped?: boolean;
}

export interface TranslatorStateSnapshot {
  running: boolean;
  paused: boolean;
  prewarmed: boolean;
  selectedPid: number | null;
  selectedAppName: string | null;
  targetLanguage: SupportedLanguage;
  hasCredentials: boolean;
  providerLabel: string;
  ttsSpeed: number;
  multiSpeakerVoices: boolean;
  translationTerms: TranslationTerm[];
  hasApiKey: boolean;
  ttsProvider?: TtsProviderId;
  hasInworldApiKey?: boolean;
  inworldModel?: InworldTtsModel;
  serverOrigin: string;
  useServer: boolean;
  engineMode: EngineMode;
  roomInviteConfigured: boolean;
  roomInviteSummary: RoomInviteSummary | null;
  capturePreferences: CapturePreferences;
  playback: PlaybackSettings;
  connectionState: string;
  tappedPids: number[];
  platform: string;
  hardwareTier: 'standard' | 'light';
  nativeReady: boolean;
  pinned: boolean;
  viewMode?: ViewMode;
  telemetry: HandshakeTelemetry | null;
}

export interface TranslatedAudioPayload {
  pcm24k: Uint8Array;
  direction: SingleDirection;
  streamId?: string;
  isFirstChunk?: boolean;
  text?: string;
  latencyMs?: number;
}

export interface BgmAudioPayload {
  pcmFloat32: Uint8Array;
  sampleRate: number;
  channels: number;
  gain: number;
  capturedAtMs?: number;
}

export interface RawPassthroughAudioPayload {
  pcmBytes: Uint8Array;
  sampleRate: number;
  channels: number;
  format: 'f32le' | 's16le';
  endWallMs: number;
}

export interface RawPassWindowPayload {
  startWallMs: number;
  endWallMs: number;
}

export interface SubtitlePayload {
  kind: 'source' | 'translated';
  finalText: string;
  interimText: string;
  text: string;
  direction: SingleDirection;
  isFinal: boolean;
  sourceCapturedAtMs?: number;
  isSameTargetLang?: boolean;
  latencyMs?: number;
}

export interface NativeVideoMetaPayload {
  width: number;
  height: number;
  fps: number;
  windowId: number;
  windowTitle: string;
  showsCursor: boolean;
}

export interface NativeVideoFramePayload {
  data: Uint8Array;
  timestampUs: number;
  isKeyFrame: boolean;
  capturedAtMs: number;
}

export interface NativeContentRectPayload {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TranslatorAPI {
  setTranslationServer(params: ServerCredentials & { enabled: boolean }): Promise<void>;
  setRoomInvite(params: { invite?: string; enabled: boolean }): Promise<RoomInviteSummary | null>;
  rooms: {
    getState(): Promise<RoomSnapshot>;
    create(language: SupportedLanguage): Promise<RoomSnapshot>;
    copyLink(): Promise<void>;
    end(): Promise<void>;
    onState(cb: (state: RoomSnapshot) => void): () => void;
  };
  getState(): Promise<TranslatorStateSnapshot>;
  listApps(): Promise<{ apps: AppInfo[]; remembered: AppInfo | null }>;
  rememberCapture(update: {
    app?: RememberedApp;
    chromePreset?: VideoPreset;
    zoomPreset?: ZoomPreset;
    browserTabUrl?: { browser: SupportedBrowserBundleId; url: string };
  }): Promise<void>;
  listZoomWindows(pid: number): Promise<ZoomWindowsSnapshot>;
  startNativeVideo(params: {
    pid: number;
    windowId?: number;
    requireWindow?: boolean;
    detectContentRect?: boolean;
  }): Promise<NativeVideoMetaPayload>;
  stopNativeVideo(): Promise<void>;
  ensureBrowserBridge(params?: { browser?: SupportedBrowserBundleId }): Promise<YoutubeTabState>;
  startYoutubeVideo(params: {
    pid: number;
    runId: number;
    browser?: SupportedBrowserBundleId;
    tabId?: number;
  }): Promise<YoutubeTabState>;
  selectBrowserTab(params: { browser?: SupportedBrowserBundleId; tabId: number }): Promise<boolean>;
  refreshBrowserTabs(params?: { browser?: SupportedBrowserBundleId }): Promise<YoutubeTabState>;
  stopYoutubeVideo(params?: { keepBridge?: boolean; browser?: SupportedBrowserBundleId }): Promise<void>;
  setViewMode(mode: ViewMode): Promise<ViewMode>;
  prewarmForApp(params: { pid: number; appName: string }): Promise<void>;
  switchApp(params: { pid: number; appName: string }): Promise<void>;
  startTranslation(params: {
    pid: number;
    appName: string;
    targetLanguage: SupportedLanguage;
  }): Promise<void>;
  stopTranslation(): Promise<void>;
  setPaused(paused: boolean): Promise<boolean>;
  setTargetLanguage(targetLanguage: SupportedLanguage): Promise<SupportedLanguage>;
  setSoundMode(mode: SoundMode, bgmVolume?: number): Promise<PlaybackSettings>;
  setOriginalVolume(volume: number): Promise<PlaybackSettings>;
  setPlayTranslatedVoice(enabled: boolean): Promise<PlaybackSettings>;
  setMultiSpeakerVoices(enabled: boolean): Promise<boolean>;
  setBacklogSpeedBoost(boost: boolean): void;
  setCredentials(params: {
    apiKey?: string;
    ttsProvider?: TtsProviderId;
    inworldApiKey?: string;
    inworldModel?: InworldTtsModel;
    ttsSpeed?: number;
    translationTerms?: TranslationTerm[];
  }): Promise<{ hasCredentials: boolean; providerLabel: string; warning?: string }>;
  togglePin(): Promise<{ pinned: boolean }>;
  copyText?(text: string): Promise<void>;
  getUsageSnapshot(): Promise<UsageSnapshot | null>;
  resetUsage(): Promise<UsageSnapshot | null>;
  openBillingPage(): Promise<void>;
  getPermissions?(): Promise<PermissionsSnapshot>;
  requestPermission?(kind: PermissionKind): Promise<PermissionsSnapshot>;
  openPermissionSettings?(kind: PermissionKind): Promise<void>;

  onStateChanged(cb: (state: TranslatorStateSnapshot) => void): () => void;
  onUsageChanged(cb: (usage: UsageSnapshot) => void): () => void;
  onSubtitle(cb: (payload: SubtitlePayload) => void): () => void;
  onTranslatedAudio(cb: (payload: TranslatedAudioPayload) => void): () => void;
  onBgmAudio(cb: (payload: BgmAudioPayload) => void): () => void;
  onRawAudio(cb: (payload: RawPassthroughAudioPayload) => void): () => void;
  onRawPassWindow(cb: (payload: RawPassWindowPayload) => void): () => void;
  onInterrupted(cb: () => void): () => void;
  onTelemetry(cb: (telemetry: HandshakeTelemetry) => void): () => void;
  onOutputRoute(
    cb: (info: { outputHwLatencyMs: number; outputTransport: string; outputDeviceName: string }) => void
  ): () => void;
  onNativeVideoFrame(cb: (frame: NativeVideoFramePayload) => void): () => void;
  onNativeContentRect(cb: (rect: NativeContentRectPayload | null) => void): () => void;
  onLockedWindowClosed(cb: (windowId: number) => void): () => void;
  onYoutubeFrame(cb: (event: { runId: number; frame: NativeVideoFramePayload }) => void): () => void;
  onYoutubeStatus(cb: (event: { runId: number; status: YoutubeVideoStatus }) => void): () => void;
  onBrowserTabs(cb: (state: YoutubeTabState) => void): () => void;
  onOverlayLayout(cb: (layout: OverlayLayoutPayload) => void): () => void;
  onToast(cb: (msg: { level: 'info' | 'warn' | 'error'; text: string }) => void): () => void;
}
