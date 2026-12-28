import { contextBridge, ipcRenderer } from 'electron';
import type { AppInfo } from './audio/appDiscovery';
import type { PlaybackSettings } from './audio/playback';
import type {
  ActiveVoiceProvider,
  SupportedLanguage,
  TranslationMode,
  TranslationTerm,
  TtsProvider,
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
import type { RoomAudio, RoomSnapshot } from './share/desktopRooms';
import type { ServerCredentials, Speaking } from './share/protocol';
import type { AppWindowInfo } from './video/windowCapture';
import type { BrowserTabInfo, BrowserTabState, YoutubeTabState, YoutubeVideoStatus } from './video/youtubeCapture';
export type { AppWindowInfo, BrowserTabInfo, BrowserTabState, SupportedBrowserBundleId, YoutubeTabState, ZoomPreset };

export interface ZoomWindowsSnapshot {
  windows: AppWindowInfo[];
  sharedScreenWindowId: number | null;
}

export type ViewMode = 'cinema' | 'sticky' | 'audio';

export interface OverlayLayoutPayload {
  visible: boolean;
  occluded: boolean;
  crop: { left: number; top: number; right: number; bottom: number };
  hoverPeeking: boolean;
  topBarVisible: boolean;
  floatingBarOnly: boolean;
  isFullscreen: boolean;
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
  translationMode: TranslationMode;
  ttsProvider: TtsProvider;
  activeTtsProvider?: ActiveVoiceProvider;
  hasCartesiaKey: boolean;
  hasElevenLabsKey: boolean;
  elevenLabsBaseUrl: string;
  elevenLabsModel: string;
  elevenLabsVoiceId: string;
  hasGeminiKey: boolean;
  geminiBaseUrl: string;
  geminiModel: string;
  geminiVoice: string;
  ttsSpeed: number;
  multiSpeakerVoices: boolean;
  translationTerms: TranslationTerm[];
  hasApiKey: boolean;
  serverOrigin: string;
  useServer: boolean;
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

export interface WindowCaptureSource {
  id: string;
  name: string;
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

export interface TranslatorAPI {
  setTranslationServer(params: ServerCredentials & { enabled: boolean }): Promise<void>;
  rooms: {
    getState(): Promise<RoomSnapshot>;
    create(languages: SupportedLanguage[]): Promise<void>;
    join(invite: string): Promise<void>;
    select(language: SupportedLanguage): Promise<void>;
    leave(): Promise<void>;
    copy(role: 'listen' | 'publish'): Promise<void>;
    volunteer(params: { pid: number; speaking: Speaking; consent: boolean }): Promise<void>;
    withdraw(): Promise<void>;
    command(action: 'handoff' | 'end'): Promise<void>;
    onState(cb: (state: RoomSnapshot) => void): () => void;
    onAudio(cb: (event: RoomAudio) => void): () => void;
    onReset(cb: () => void): () => void;
  };
  getState(): Promise<TranslatorStateSnapshot>;
  listApps(): Promise<{ apps: AppInfo[]; remembered: AppInfo | null }>;
  rememberCapture(update: {
    app?: RememberedApp;
    chromePreset?: VideoPreset;
    zoomPreset?: ZoomPreset;
    browserTabUrl?: { browser: SupportedBrowserBundleId; url: string };
  }): Promise<void>;
  resolveWindowForApp(params: {
    pid: number;
    appName: string;
    windowIds?: number[];
  }): Promise<WindowCaptureSource | null>;
  listZoomWindows(pid: number): Promise<ZoomWindowsSnapshot>;
  startNativeVideo(params: {
    pid: number;
    windowId?: number;
    requireWindow?: boolean;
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
  setSyncMode(enabled: boolean): Promise<void>;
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
  setSoundMode(mode: 'mute' | 'bgm', bgmVolume?: number): Promise<PlaybackSettings>;
  setOriginalMuted(muted: boolean): Promise<PlaybackSettings>;
  setRemoveVoiceOnly(enabled: boolean): Promise<PlaybackSettings>;
  setOriginalVolume(volume: number): Promise<PlaybackSettings>;
  setPlayTranslatedVoice(enabled: boolean): Promise<PlaybackSettings>;
  setMultiSpeakerVoices(enabled: boolean): Promise<boolean>;
  setBacklogSpeedBoost(boost: boolean): void;
  setCredentials(params: {
    translationMode?: TranslationMode;
    apiKey?: string;
    ttsProvider?: TtsProvider;
    cartesiaApiKey?: string;
    elevenLabsApiKey?: string;
    elevenLabsBaseUrl?: string;
    elevenLabsModel?: string;
    elevenLabsVoiceId?: string;
    geminiApiKey?: string;
    geminiBaseUrl?: string;
    geminiModel?: string;
    geminiVoice?: string;
    ttsSpeed?: number;
    translationTerms?: TranslationTerm[];
  }): Promise<{ hasCredentials: boolean; providerLabel: string }>;
  togglePin(): Promise<{ pinned: boolean }>;
  getUsageSnapshot(): Promise<UsageSnapshot | null>;
  resetUsage(): Promise<UsageSnapshot | null>;
  openBillingPage(): Promise<void>;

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
  onLockedWindowClosed(cb: (windowId: number) => void): () => void;
  onYoutubeFrame(cb: (event: { runId: number; frame: NativeVideoFramePayload }) => void): () => void;
  onYoutubeStatus(cb: (event: { runId: number; status: YoutubeVideoStatus }) => void): () => void;
  onBrowserTabs(cb: (state: YoutubeTabState) => void): () => void;
  onOverlayLayout(cb: (layout: OverlayLayoutPayload) => void): () => void;
  onToast(cb: (msg: { level: 'info' | 'warn' | 'error'; text: string }) => void): () => void;
}

function subscribe<T>(channel: string, cb: (data: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, data: T) => cb(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: TranslatorAPI = {
  setTranslationServer: (params) => ipcRenderer.invoke('config:setTranslationServer', params),
  rooms: {
    getState: () => ipcRenderer.invoke('rooms:getState'),
    create: (languages) => ipcRenderer.invoke('rooms:create', languages),
    join: (invite) => ipcRenderer.invoke('rooms:join', invite),
    select: (language) => ipcRenderer.invoke('rooms:select', language),
    leave: () => ipcRenderer.invoke('rooms:leave'),
    copy: (role) => ipcRenderer.invoke('rooms:copy', role),
    volunteer: (params) => ipcRenderer.invoke('rooms:volunteer', params),
    withdraw: () => ipcRenderer.invoke('rooms:withdraw'),
    command: (action) => ipcRenderer.invoke('rooms:command', action),
    onState: (cb) => subscribe('rooms:state', cb),
    onAudio: (cb) => subscribe('rooms:audio', cb),
    onReset: (cb) => subscribe('rooms:reset', cb),
  },
  getState: () => ipcRenderer.invoke('translator:getState'),
  listApps: () => ipcRenderer.invoke('apps:list'),
  rememberCapture: (update) => ipcRenderer.invoke('config:rememberCapture', update),
  resolveWindowForApp: (params) => ipcRenderer.invoke('video:resolveWindowForApp', params),
  listZoomWindows: (pid) => ipcRenderer.invoke('video:listZoomWindows', pid),
  startNativeVideo: (params) => ipcRenderer.invoke('video:startNative', params),
  stopNativeVideo: () => ipcRenderer.invoke('video:stopNative'),
  ensureBrowserBridge: (params) => ipcRenderer.invoke('video:ensureBrowserBridge', params),
  startYoutubeVideo: (params) => ipcRenderer.invoke('video:startYoutube', params),
  selectBrowserTab: (params) => ipcRenderer.invoke('video:selectBrowserTab', params),
  refreshBrowserTabs: (params) => ipcRenderer.invoke('video:refreshBrowserTabs', params),
  stopYoutubeVideo: (params) => ipcRenderer.invoke('video:stopYoutube', params),
  setSyncMode: (enabled) => ipcRenderer.invoke('window:setSyncMode', enabled),
  setViewMode: (mode) => ipcRenderer.invoke('window:setViewMode', mode),
  prewarmForApp: (params) => ipcRenderer.invoke('translator:prewarm', params),
  switchApp: (params) => ipcRenderer.invoke('translator:switchApp', params),
  startTranslation: (params) => ipcRenderer.invoke('translator:start', params),
  stopTranslation: () => ipcRenderer.invoke('translator:stop'),
  setPaused: (paused) => ipcRenderer.invoke('translator:setPaused', paused),
  setTargetLanguage: (targetLanguage) =>
    ipcRenderer.invoke('translator:setTargetLanguage', targetLanguage),
  setSoundMode: (mode, bgmVolume) => ipcRenderer.invoke('audio:setSoundMode', mode, bgmVolume),
  setOriginalMuted: (muted) => ipcRenderer.invoke('audio:setOriginalMuted', muted),
  setRemoveVoiceOnly: (enabled) => ipcRenderer.invoke('audio:setRemoveVoiceOnly', enabled),
  setOriginalVolume: (volume) => ipcRenderer.invoke('audio:setOriginalVolume', volume),
  setPlayTranslatedVoice: (enabled) => ipcRenderer.invoke('audio:setPlayTranslatedVoice', enabled),
  setMultiSpeakerVoices: (enabled) => ipcRenderer.invoke('audio:setMultiSpeakerVoices', enabled),
  setBacklogSpeedBoost: (boost) => ipcRenderer.send('audio:setBacklogSpeedBoost', boost),
  setCredentials: (params) => ipcRenderer.invoke('config:setCredentials', params),
  togglePin: () => ipcRenderer.invoke('window:togglePin'),
  getUsageSnapshot: () => ipcRenderer.invoke('usage:getSnapshot'),
  resetUsage: () => ipcRenderer.invoke('usage:resetAll'),
  openBillingPage: () => ipcRenderer.invoke('usage:openBilling'),

  onStateChanged: (cb) => subscribe('translator:state', cb),
  onUsageChanged: (cb) => subscribe('translator:usage', cb),
  onSubtitle: (cb) => subscribe('translator:subtitle', cb),
  onTranslatedAudio: (cb) => subscribe('audio:translated', cb),
  onBgmAudio: (cb) => subscribe('audio:bgm', cb),
  onRawAudio: (cb) => subscribe('audio:rawPcm', cb),
  onRawPassWindow: (cb) => subscribe('audio:rawPassWindow', cb),
  onInterrupted: (cb) => subscribe('audio:interrupted', () => cb()),
  onTelemetry: (cb) => subscribe('translator:telemetry', cb),
  onOutputRoute: (cb) => subscribe('audio:outputRoute', cb),
  onNativeVideoFrame: (cb) => subscribe('video:nativeFrame', cb),
  onLockedWindowClosed: (cb) => subscribe('video:windowClosed', cb),
  onYoutubeFrame: (cb) => subscribe('video:youtubeFrame', cb),
  onYoutubeStatus: (cb) => subscribe('video:youtubeStatus', cb),
  onBrowserTabs: (cb) => subscribe('video:browserTabs', cb),
  onOverlayLayout: (cb) => subscribe('overlay:layout', cb),
  onToast: (cb) => subscribe('translator:toast', cb),
};

contextBridge.exposeInMainWorld('translatorAPI', api);
