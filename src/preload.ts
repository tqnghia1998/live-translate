import { contextBridge, ipcRenderer } from 'electron';
import type { AppInfo } from './audio/appDiscovery';
import type { PlaybackSettings } from './audio/playback';
import type { SupportedLanguage, TtsProvider } from './config/constants';
import type { HandshakeTelemetry, SingleDirection } from './soniox/types';
import type { UsageSnapshot } from './soniox/usageTracker';

export interface TranslatorStateSnapshot {
  running: boolean;
  prewarmed: boolean;
  selectedPid: number | null;
  selectedAppName: string | null;
  targetLanguage: SupportedLanguage;
  hasCredentials: boolean;
  providerLabel: string;
  ttsProvider: TtsProvider;
  hasCartesiaKey: boolean;
  ttsSpeed: number;
  multiSpeakerVoices: boolean;
  hasApiKey: boolean;
  playback: PlaybackSettings;
  connectionState: string;
  tappedPids: number[];
  platform: string;
  hardwareTier: 'standard' | 'light';
  nativeReady: boolean;
  pinned: boolean;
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
  switchApp(params: { pid: number; appName: string }): Promise<void>;
  startTranslation(params: {
    pid: number;
    appName: string;
    targetLanguage: SupportedLanguage;
  }): Promise<void>;
  stopTranslation(): Promise<void>;
  setTargetLanguage(targetLanguage: SupportedLanguage): Promise<SupportedLanguage>;
  setSoundMode(mode: 'mute' | 'bgm', bgmVolume?: number): Promise<PlaybackSettings>;
  setOriginalMuted(muted: boolean): Promise<PlaybackSettings>;
  setRemoveVoiceOnly(enabled: boolean): Promise<PlaybackSettings>;
  setOriginalVolume(volume: number): Promise<PlaybackSettings>;
  setPlayTranslatedVoice(enabled: boolean): Promise<PlaybackSettings>;
  setMultiSpeakerVoices(enabled: boolean): Promise<boolean>;
  setBacklogSpeedBoost(boost: boolean): void;
  setCredentials(params: {
    apiKey?: string;
    ttsProvider?: TtsProvider;
    cartesiaApiKey?: string;
    ttsSpeed?: number;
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
  onAudioLevel(cb: (rms: number) => void): () => void;
  onTelemetry(cb: (telemetry: HandshakeTelemetry) => void): () => void;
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
  switchApp: (params) => ipcRenderer.invoke('translator:switchApp', params),
  startTranslation: (params) => ipcRenderer.invoke('translator:start', params),
  stopTranslation: () => ipcRenderer.invoke('translator:stop'),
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
  onAudioLevel: (cb) => subscribe('audio:level', cb),
  onTelemetry: (cb) => subscribe('translator:telemetry', cb),
  onOutputRoute: (cb) => subscribe('audio:outputRoute', cb),
  onNativeVideoFrame: (cb) => subscribe('video:nativeFrame', cb),
  onToast: (cb) => subscribe('translator:toast', cb),
};

contextBridge.exposeInMainWorld('translatorAPI', api);
