import { contextBridge, ipcRenderer } from 'electron';
import type { AppInfo } from './audio/appDiscovery';
import type { PlaybackSettings } from './audio/playback';
import type { TranslationDirection, TtsProvider } from './config/constants';
import type { LocalTtsModelStatus } from './soniox/localModelManager';
import type {
  AppleVoiceInfo,
  HandshakeTelemetry,
  SingleDirection,
} from './soniox/types';
import type { UsageSnapshot } from './soniox/usageTracker';

export interface TranslatorStateSnapshot {
  running: boolean;
  prewarmed: boolean;
  selectedPid: number | null;
  selectedAppName: string | null;
  direction: TranslationDirection;
  hasCredentials: boolean;
  providerLabel: string;
  ttsProvider: TtsProvider;
  appleTtsAvailable: boolean;
  appleVoiceInfo: AppleVoiceInfo | null;
  localModelStatus: LocalTtsModelStatus;
  ttsSpeed: number;
  hasApiKey: boolean;
  playback: PlaybackSettings;
  connectionState: string;
  tappedPids: number[];
  platform: string;
  nativeReady: boolean;
  telemetry: HandshakeTelemetry | null;
}

export interface TranslatedAudioPayload {
  pcm24k: Uint8Array;
  direction: SingleDirection;
  latencyMs?: number;
}

export interface DuckingAudioPayload {
  pcmFloat32: Uint8Array;
  sampleRate: number;
  channels: number;
  gain: number;
}

export interface SubtitlePayload {
  kind: 'source' | 'translated';
  finalText: string;
  interimText: string;
  text: string;
  direction: SingleDirection;
  isFinal: boolean;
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
  getState(): Promise<TranslatorStateSnapshot>;
  listApps(): Promise<AppInfo[]>;
  resolveWindowForApp(params: {
    pid: number;
    appName: string;
    windowIds?: number[];
  }): Promise<WindowCaptureSource | null>;
  startNativeVideo(params: { pid: number; windowId?: number }): Promise<NativeVideoMetaPayload>;
  stopNativeVideo(): Promise<void>;
  setSyncMode(enabled: boolean): Promise<void>;
  prewarmForApp(params: { pid: number; appName: string }): Promise<void>;
  startTranslation(params: {
    pid: number;
    appName: string;
    direction: TranslationDirection;
  }): Promise<void>;
  stopTranslation(): Promise<void>;
  setDirection(direction: TranslationDirection): Promise<void>;
  setOriginalMuted(muted: boolean): Promise<PlaybackSettings>;
  setOriginalVolume(volume: number): Promise<PlaybackSettings>;
  setPlayTranslatedVoice(enabled: boolean): Promise<PlaybackSettings>;
  setCredentials(params: {
    apiKey?: string;
    ttsProvider?: TtsProvider;
    ttsSpeed?: number;
  }): Promise<{ hasCredentials: boolean; providerLabel: string }>;
  getLocalTtsStatus(): Promise<LocalTtsModelStatus>;
  downloadLocalTtsModels(): Promise<LocalTtsModelStatus>;
  togglePin(): Promise<{ pinned: boolean }>;
  getUsageSnapshot(): Promise<UsageSnapshot | null>;
  resetUsage(): Promise<UsageSnapshot | null>;
  openBillingPage(): Promise<void>;

  onStateChanged(cb: (state: TranslatorStateSnapshot) => void): () => void;
  onUsageChanged(cb: (usage: UsageSnapshot) => void): () => void;
  onSubtitle(cb: (payload: SubtitlePayload) => void): () => void;
  onTranslatedAudio(cb: (payload: TranslatedAudioPayload) => void): () => void;
  onDuckingAudio(cb: (payload: DuckingAudioPayload) => void): () => void;
  onInterrupted(cb: () => void): () => void;
  onAudioLevel(cb: (rms: number) => void): () => void;
  onTelemetry(cb: (telemetry: HandshakeTelemetry) => void): () => void;
  onSpeechLatency(cb: (evt: { latencyMs: number; provider: TtsProvider }) => void): () => void;
  onLocalTtsProgress(cb: (status: LocalTtsModelStatus) => void): () => void;
  onOutputRoute(
    cb: (info: { outputHwLatencyMs: number; outputTransport: string; outputDeviceName: string }) => void
  ): () => void;
  onNativeVideoFrame(cb: (frame: NativeVideoFramePayload) => void): () => void;
  onToast(cb: (msg: { level: 'info' | 'warn' | 'error'; text: string }) => void): () => void;
}

function subscribe<T>(channel: string, cb: (data: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, data: T) => cb(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: TranslatorAPI = {
  getState: () => ipcRenderer.invoke('translator:getState'),
  listApps: () => ipcRenderer.invoke('apps:list'),
  resolveWindowForApp: (params) => ipcRenderer.invoke('video:resolveWindowForApp', params),
  startNativeVideo: (params) => ipcRenderer.invoke('video:startNative', params),
  stopNativeVideo: () => ipcRenderer.invoke('video:stopNative'),
  setSyncMode: (enabled) => ipcRenderer.invoke('window:setSyncMode', enabled),
  prewarmForApp: (params) => ipcRenderer.invoke('translator:prewarm', params),
  startTranslation: (params) => ipcRenderer.invoke('translator:start', params),
  stopTranslation: () => ipcRenderer.invoke('translator:stop'),
  setDirection: (direction) => ipcRenderer.invoke('translator:setDirection', direction),
  setOriginalMuted: (muted) => ipcRenderer.invoke('audio:setOriginalMuted', muted),
  setOriginalVolume: (volume) => ipcRenderer.invoke('audio:setOriginalVolume', volume),
  setPlayTranslatedVoice: (enabled) => ipcRenderer.invoke('audio:setPlayTranslatedVoice', enabled),
  setCredentials: (params) => ipcRenderer.invoke('config:setCredentials', params),
  getLocalTtsStatus: () => ipcRenderer.invoke('localTts:getStatus'),
  downloadLocalTtsModels: () => ipcRenderer.invoke('localTts:downloadModels'),
  togglePin: () => ipcRenderer.invoke('window:togglePin'),
  getUsageSnapshot: () => ipcRenderer.invoke('usage:getSnapshot'),
  resetUsage: () => ipcRenderer.invoke('usage:resetAll'),
  openBillingPage: () => ipcRenderer.invoke('usage:openBilling'),

  onStateChanged: (cb) => subscribe('translator:state', cb),
  onUsageChanged: (cb) => subscribe('translator:usage', cb),
  onSubtitle: (cb) => subscribe('translator:subtitle', cb),
  onTranslatedAudio: (cb) => subscribe('audio:translated', cb),
  onDuckingAudio: (cb) => subscribe('audio:ducking', cb),
  onInterrupted: (cb) => subscribe('audio:interrupted', () => cb()),
  onAudioLevel: (cb) => subscribe('audio:level', cb),
  onTelemetry: (cb) => subscribe('translator:telemetry', cb),
  onSpeechLatency: (cb) => subscribe('translator:speechLatency', cb),
  onLocalTtsProgress: (cb) => subscribe('localTts:progress', cb),
  onOutputRoute: (cb) => subscribe('audio:outputRoute', cb),
  onNativeVideoFrame: (cb) => subscribe('video:nativeFrame', cb),
  onToast: (cb) => subscribe('translator:toast', cb),
};

contextBridge.exposeInMainWorld('translatorAPI', api);
