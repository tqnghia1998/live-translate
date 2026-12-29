import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
  shell,
} from 'electron';
import dotenv from 'dotenv';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNativeBinaryAvailable } from './audio/appDiscovery';
import { PlaybackController, readBgmVolume, readSoundMode } from './audio/playback';
import { ProcessAudioTap, ProcessTap, TapFormat } from './audio/processTap';
import { AudioResampler } from './audio/resampler';
import { SilenceGate } from './audio/vad';
import { AiVocalSeparator, SeparatedInstrumentalEvent } from './audio/vocalSeparator';
import {
  AUDIO_CONFIG,
  clampTtsSpeed,
  DEFAULT_TARGET_LANGUAGE,
  isSupportedLanguage,
  isValidSonioxApiKey,
  normalizeLanguageCode,
  normalizeTranslationTerms,
  resolveSonioxEndpointEnv,
  SONIOX_CONFIG,
  SUPPORTED_LANGUAGES,
  SupportedLanguage,
  TranslationTerm,
} from './config/constants';
import {
  BROWSER_PRESET_BUNDLE_IDS,
  findRememberedApp,
  findRememberedBrowserTab,
  isSupportedBrowserBundleId,
  isVideoPreset,
  isZoomPreset,
  readCapturePreferences,
  readRememberedApp,
  readRememberedTabUrl,
  type SupportedBrowserBundleId,
} from './config/capturePreferences';
import { SonioxTranslationPipeline } from './soniox/pipeline';
import {
  HandshakeTelemetry,
  PoolStatusEvent,
  SingleDirection,
  SonioxEndpointConfig,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslationPipelineLike,
} from './soniox/types';
import { UsageSnapshot, UsageTracker } from './soniox/usageTracker';
import { DesktopRooms, readInvite } from './share/desktopRooms';
import {
  parseServerBaseUrl,
  TOKEN_PATTERN,
  type RoomInvite,
  type ServerCredentials,
} from './share/protocol';
import { RemoteTranslationPipeline } from './share/remotePipeline';
import {
  listAppWindows,
  type NativeContentRect,
  NativeVideoFrame,
  NativeWindowCapture,
  NativeWindowTracker,
  type ScreenBox,
  type TrackedWindowInfo,
} from './video/windowCapture';
import {
  computeFloatingBarBounds,
  computeNativeBottomPeekPx,
  computeNativeWindowStickyLayout,
  computeStickyOverlayLayout,
  detectNativeWindowFullscreen,
  FULL_CROP,
  HOVER_PEEK_BOTTOM_PX,
  isCursorInBottomPeekZone,
  isCursorInTopBarZone,
  ZOOM_HOVER_PEEK_BOTTOM_PX,
  type NormalizedCrop,
} from './video/stickyOverlayMath';
import { pickZoomSharedScreenWindow, sortZoomWindowsForMenu } from './video/zoomWindows';
import { YoutubeCapture, type BrowserVideoGeometry } from './video/youtubeCapture';

type ViewMode = 'cinema' | 'sticky' | 'audio';
type EngineMode = 'room' | 'server' | 'local';

// Load .env from workspace root
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let usageTracker: UsageTracker | null = null;
let usageBroadcastTimer: NodeJS.Timeout | null = null;
let isPinned = false;
let viewMode: ViewMode = 'cinema';
let syncModeEnabled = true;
let compactBounds: { width: number; height: number } = { width: 720, height: 300 };
let cinemaBounds: { x?: number; y?: number; width: number; height: number } | null = null;

const nativeWindowTracker = new NativeWindowTracker();
let latestBrowserGeometry: BrowserVideoGeometry | null = null;
let activeNativeCapturePid: number | null = null;
let activeNativeCaptureWindowId: number | null = null;
let latestNativeContentRect: NativeContentRect | null = null;
let lastTrackedTargetKey = '';
let latestTrackedWindows: TrackedWindowInfo[] | null = null;
let lastOverlayBounds: ScreenBox | null = null;
let lastFullVisibleBounds: ScreenBox | null = null;
let lastOverlayFullscreen = false;
let lastOverlayInteractive = false;
let lastOverlayLayoutJson = '';
let stickyHoverPeeking = false;
let stickyPeekOutsideSinceMs = 0;
let stickyTopBarHovered = false;
let stickyTopBarOutsideSinceMs = 0;
let stickyIntroUntilMs = 0;
let hasShownOverlayThisRun = false;
let lastVideoVisibleAtMs = 0;
let floatingFallbackTimer: NodeJS.Timeout | null = null;
let lastAutoFollowTabAtMs = 0;
let stickyCursorPollTimer: NodeJS.Timeout | null = null;

const sonioxConfig: SonioxEndpointConfig = resolveSonioxEndpointEnv(process.env);

function getSettingsFilePath(): string {
  return path.join(app.getPath('userData'), 'soniox-settings.json');
}

function parseInitialTargetLanguageFromEnv(): SupportedLanguage {
  const targetEnv = (process.env.DEFAULT_TARGET_LANGUAGE || '').trim();
  if (targetEnv) {
    return normalizeLanguageCode(targetEnv, DEFAULT_TARGET_LANGUAGE);
  }
  return DEFAULT_TARGET_LANGUAGE;
}

let targetLanguage: SupportedLanguage = parseInitialTargetLanguageFromEnv();
let serverCredentials: ServerCredentials | undefined;
let useServer = false;
let engineMode: EngineMode = 'local';
let configuredRoomInvite: RoomInvite | undefined;
let configuredRoomLanguages: SupportedLanguage[] = [];
let activeRunMode: EngineMode | 'room-host' | null = null;
let startingPersonal = false;
let capturePreferences = readCapturePreferences(undefined);
let pendingSettingsSaveTimer: ReturnType<typeof setTimeout> | null = null;

function loadSavedSettings(): void {
  try {
    const file = getSettingsFilePath();
    if (!fs.existsSync(file)) return;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SonioxEndpointConfig> & {
      targetLanguage?: unknown;
      translation?: { targetLanguage?: unknown };
      serverCredentials?: unknown;
      useServer?: unknown;
      capturePreferences?: unknown;
      soundMode?: unknown;
      bgmVolume?: unknown;
    };
    if (!sonioxConfig.apiKey && typeof saved.apiKey === 'string' && saved.apiKey.trim()) {
      sonioxConfig.apiKey = saved.apiKey.trim();
    }
    if (typeof saved.ttsSpeed === 'number' && Number.isFinite(saved.ttsSpeed)) {
      sonioxConfig.ttsSpeed = clampTtsSpeed(saved.ttsSpeed);
    }
    if (typeof saved.multiSpeakerVoices === 'boolean') {
      sonioxConfig.multiSpeakerVoices = saved.multiSpeakerVoices;
    }
    if (Array.isArray(saved.translationTerms)) {
      sonioxConfig.translationTerms = normalizeTranslationTerms(
        saved.translationTerms as TranslationTerm[]
      );
    }
    const rawLang = saved.targetLanguage ?? saved.translation?.targetLanguage;
    if (isSupportedLanguage(rawLang)) {
      targetLanguage = rawLang;
    }
    if (saved.serverCredentials && typeof saved.serverCredentials === 'object') {
      try {
        serverCredentials = validateServerCredentials(saved.serverCredentials as ServerCredentials);
        useServer = saved.useServer === true;
        engineMode = useServer ? 'server' : 'local';
      } catch { /* Ignore invalid settings. */ }
    }
    capturePreferences = readCapturePreferences(saved.capturePreferences);
    playbackController.restoreSoundPreference(
      readSoundMode(saved.soundMode),
      readBgmVolume(saved.bgmVolume)
    );
  } catch {
    // Ignore corrupted settings file
  }
}

function saveSettings(): void {
  if (pendingSettingsSaveTimer) {
    clearTimeout(pendingSettingsSaveTimer);
    pendingSettingsSaveTimer = null;
  }
  try {
    const file = getSettingsFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          apiKey: sonioxConfig.apiKey || '',
          ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
          multiSpeakerVoices: sonioxConfig.multiSpeakerVoices !== false,
          translationTerms: normalizeTranslationTerms(sonioxConfig.translationTerms),
          targetLanguage,
          serverCredentials,
          useServer,
          capturePreferences,
          soundMode: playbackController.getSoundMode(),
          bgmVolume: playbackController.getPreferredBgmVolume(),
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
  } catch (err) {
    console.warn('[Settings] Failed to persist settings:', err);
  }
}

function scheduleSaveSettings(delayMs = 300): void {
  if (pendingSettingsSaveTimer) clearTimeout(pendingSettingsSaveTimer);
  pendingSettingsSaveTimer = setTimeout(() => {
    pendingSettingsSaveTimer = null;
    saveSettings();
  }, delayMs);
}

function rememberCapture(update: {
  app?: unknown;
  chromePreset?: unknown;
  zoomPreset?: unknown;
  browserTabUrl?: unknown;
}): void {
  const app = readRememberedApp(update?.app);
  const preset = update?.chromePreset;
  const zoomPreset = update?.zoomPreset;
  let changed = false;
  if (app && (app.name !== capturePreferences.lastApp?.name || app.bundleId !== capturePreferences.lastApp?.bundleId)) {
    capturePreferences.lastApp = app;
    changed = true;
  }
  if (isVideoPreset(preset) && preset !== capturePreferences.chromePreset) {
    capturePreferences.chromePreset = preset;
    changed = true;
  }
  if (isZoomPreset(zoomPreset) && zoomPreset !== capturePreferences.zoomPreset) {
    capturePreferences.zoomPreset = zoomPreset;
    changed = true;
  }
  if (update?.browserTabUrl && typeof update.browserTabUrl === 'object') {
    const { browser, url } = update.browserTabUrl as { browser?: unknown; url?: unknown };
    const cleanUrl = readRememberedTabUrl(url);
    if (typeof browser === 'string' && isSupportedBrowserBundleId(browser) && cleanUrl &&
        capturePreferences.browserTabUrls[browser] !== cleanUrl) {
      capturePreferences.browserTabUrls[browser] = cleanUrl;
      changed = true;
    }
  }
  if (changed) saveSettings();
}

const processTap: ProcessAudioTap = new ProcessTap();
const nativeVideoCapture = new NativeWindowCapture();
const youtubeCapture = new YoutubeCapture();
const playbackController = new PlaybackController();
const vocalSeparator = new AiVocalSeparator();
/** Rolling ~1.8s history of recent raw tapped stereo f32le PCM for instant AI vocal prefill on toggle ON */
interface RecentTapChunk {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  capturedAtMs: number;
  capturedPerfMs: number;
}
let recentTapChunks: RecentTapChunk[] = [];
const RECENT_TAP_WINDOW_MS = 1800;
/** ~60ms IPC batching buffer for Cinema Mode raw-voice same-language passthrough (0ms lip-sync) */
let rawPassBatchChunks: Buffer[] = [];
let rawPassBatchBytes = 0;
let rawPassLastFlushMs = 0;
let resampler: AudioResampler | null = null;
let silenceGate: SilenceGate | null = null;
let pipeline: TranslationPipelineLike | null = null;
let cinemaOriginalVoice = false;
function pushLocalRawPcmChunk(
  rawChunk: Buffer,
  fmt: { sampleRate: number; channels: number; format: 'f32le' | 's16le' }
): void {
  const chunkNowMs = Date.now();
  const bgmGain = playbackController.getBgmGain();
  const aiReady = vocalSeparator.isReady();
  // Only keep rolling prefill history when BGM isn't actively streaming through the warm worker
  if (fmt.format === 'f32le' && !(bgmGain > 0 && aiReady)) {
    const perfNow = performance.now();
    recentTapChunks.push({
      pcm: Buffer.from(rawChunk),
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      capturedAtMs: chunkNowMs,
      capturedPerfMs: perfNow,
    });
    const cutoffPerf = perfNow - RECENT_TAP_WINDOW_MS;
    while (recentTapChunks.length > 0 && recentTapChunks[0].capturedPerfMs < cutoffPerf) {
      recentTapChunks.shift();
    }
  }

  // Cinema Mode raw-voice same-language passthrough: batch raw tapped audio every ~60ms
  // so when the speaker already speaks the target language, bg-audio-worklet.js crossfades
  // cleanly to their real delayed voice at exact 0ms lip-sync!
  if (cinemaOriginalVoice) {
    rawPassBatchChunks.push(Buffer.from(rawChunk));
    rawPassBatchBytes += rawChunk.byteLength;
    if (rawPassLastFlushMs === 0) rawPassLastFlushMs = chunkNowMs;
    if (chunkNowMs - rawPassLastFlushMs >= 55 || rawPassBatchBytes >= 32768) {
      const merged =
        rawPassBatchChunks.length === 1
          ? rawPassBatchChunks[0]
          : Buffer.concat(rawPassBatchChunks, rawPassBatchBytes);
      rawPassBatchChunks = [];
      rawPassBatchBytes = 0;
      rawPassLastFlushMs = chunkNowMs;
      sendToUI('audio:rawPcm', {
        pcmBytes: new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength),
        sampleRate: fmt.sampleRate,
        channels: fmt.channels,
        format: fmt.format,
        endWallMs: chunkNowMs,
      });
    }
  }

  // AI Neural Vocal Separation (BGM mode)
  if (bgmGain > 0 && fmt.format === 'f32le' && aiReady) {
    vocalSeparator.pushPcm(rawChunk, fmt.sampleRate, fmt.channels, chunkNowMs);
  }
}

const isRoomRun = () => activeRunMode === 'room' || activeRunMode === 'room-host';

const rooms = new DesktopRooms(
  (snapshot) => {
    if (snapshot.languages.length > 0 && activeRunMode === 'room') {
      configuredRoomLanguages = snapshot.languages;
    }
    if (isRoomRun() && isRunning) {
      const nextConn =
        snapshot.state === 'live' && snapshot.provider === 'ready'
          ? 'connected'
          : snapshot.state === 'ended'
            ? 'disconnected'
            : 'reconnecting';
      if (nextConn !== connectionState) {
        connectionState = nextConn;
        broadcastState();
      }
      if (snapshot.state === 'ended') {
        emitToast('warn', snapshot.notice || 'Shared audio room ended.');
        void stopPipeline(true);
      }
    }
    sendToUI('rooms:state', snapshot);
  },
  () => {
    if (isRoomRun() && isRunning) {
      sendToUI('audio:interrupted');
    }
  },
  (audio) => {
    if (!isRoomRun() || !isRunning || isPaused) return;
    const dir = `auto→${targetLanguage}` as SingleDirection;
    if (playbackController.getSettings().playTranslatedVoice !== false) {
      sendToUI('audio:translated', {
        pcm24k: audio.pcm24k,
        direction: dir,
        isFirstChunk: audio.phraseStart,
        text: audio.text,
        latencyMs: audio.latencyMs,
      });
    }
    if (audio.phraseStart && audio.text) {
      sendToUI('translator:subtitle', {
        kind: 'translated',
        finalText: audio.text,
        interimText: '',
        text: audio.text,
        direction: dir,
        isFinal: true,
        latencyMs: audio.latencyMs,
      });
    }
  },
  undefined,
  undefined,
  (win) => {
    if (isRoomRun() && isRunning && !isPaused) {
      sendToUI('audio:rawPassWindow', win);
    }
  },
  () =>
    activeRunMode === 'room-host' &&
    isRunning &&
    !isPaused &&
    syncModeEnabled &&
    playbackController.shouldNativeTapMute(),
  (chunk, fmt) => {
    if (activeRunMode === 'room-host' && isRunning && !isPaused && syncModeEnabled) {
      pushLocalRawPcmChunk(chunk, fmt);
    }
  },
);

const SYSTEM_TOTAL_MEM_GB = os.totalmem() / (1024 * 1024 * 1024);
const SYSTEM_CPU_COUNT = Math.max(1, os.cpus().length);
/**
 * Automatically detect lower-capacity laptops (<=8 GB RAM, <=4 CPU cores, or Intel MacBook)
 * so video capture scales smoothly to crisp 720p30 @ 4 Mbps instead of pegging CPU/RAM,
 * while higher-capacity Apple Silicon / Windows PCs run full 1080p60 @ 8 Mbps.
 */
const HARDWARE_TIER: 'standard' | 'light' =
  SYSTEM_TOTAL_MEM_GB <= 8.5 ||
  SYSTEM_CPU_COUNT <= 4 ||
  (process.platform === 'darwin' && process.arch === 'x64')
    ? 'light'
    : 'standard';

function videoLimits() {
  if (HARDWARE_TIER === 'light') return { fps: 30, maxWidth: 1280, maxHeight: 720 };
  const display = mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds())
    : screen.getPrimaryDisplay();
  return { fps: Math.max(30, Math.min(60, Math.round(display.displayFrequency || 60))), maxWidth: 3840, maxHeight: 2160 };
}

let isRunning = false;
let isPaused = false;
let pauseTransitioning = false;
let hotkeyStartInFlight = false;
let isSwitchingApp = false;
let sessionSeq = 0;
let pauseSeq = 0;
let switchAppSeq = 0;
let langSwitchSeq = 0;
let selectedPid: number | null = null;
let selectedAppName: string | null = null;
let connectionState = 'disconnected';
let currentTapFormat: TapFormat | null = null;
let latestTelemetry: HandshakeTelemetry | null = null;

function hasValidSonioxKey(): boolean {
  return isValidSonioxApiKey(sonioxConfig.apiKey);
}

function hasPersonalCredentials() {
  if (engineMode === 'room') return !!configuredRoomInvite;
  return engineMode === 'server' ? !!serverCredentials : hasValidSonioxKey();
}

function getRoomInviteSummary() {
  if (!configuredRoomInvite) return null;
  const languages =
    configuredRoomLanguages.length > 0 && configuredRoomLanguages.includes(configuredRoomInvite.language)
      ? configuredRoomLanguages
      : [configuredRoomInvite.language];
  return {
    origin: configuredRoomInvite.origin,
    language: configuredRoomInvite.language,
    languages,
  };
}

function validateServerCredentials(params: ServerCredentials): ServerCredentials {
  if (typeof params?.origin !== 'string' || typeof params?.token !== 'string' || !TOKEN_PATTERN.test(params.token.trim())) {
    throw new Error('Enter a valid server access token.');
  }
  return { origin: parseServerBaseUrl(params.origin), token: params.token.trim() };
}

function getProviderLabel(): string {
  if (engineMode === 'room') return 'Shared audio';
  return engineMode === 'server' ? 'Translation server' : 'Soniox';
}

function sendToUI(channel: string, payload?: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getStateSnapshot() {
  return {
    running: isRunning,
    paused: isPaused,
    prewarmed: Boolean(pipeline?.isWarmed()),
    selectedPid,
    selectedAppName,
    targetLanguage,
    hasCredentials: hasPersonalCredentials(),
    providerLabel: getProviderLabel(),
    ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
    multiSpeakerVoices: sonioxConfig.multiSpeakerVoices !== false,
    translationTerms: normalizeTranslationTerms(sonioxConfig.translationTerms),
    hasApiKey: hasValidSonioxKey(),
    serverOrigin: serverCredentials?.origin ?? '',
    useServer,
    engineMode,
    roomInviteConfigured: Boolean(configuredRoomInvite),
    roomInviteSummary: getRoomInviteSummary(),
    capturePreferences,
    playback: playbackController.getSettings(),
    connectionState,
    tappedPids: currentTapFormat?.tappedPids ?? [],
    platform: process.platform,
    hardwareTier: HARDWARE_TIER,
    nativeReady: isNativeBinaryAvailable(),
    pinned: isPinned,
    viewMode,
    telemetry: latestTelemetry,
  };
}

function broadcastUsage(): void {
  if (!usageTracker) return;
  sendToUI('translator:usage', usageTracker.getSnapshot());
}

function startUsageBroadcastLoop(): void {
  stopUsageBroadcastLoop();
  broadcastUsage();
  usageBroadcastTimer = setInterval(() => {
    broadcastUsage();
  }, 1000);
}

function stopUsageBroadcastLoop(): void {
  if (usageBroadcastTimer) {
    clearInterval(usageBroadcastTimer);
    usageBroadcastTimer = null;
  }
}

function broadcastState(): void {
  sendToUI('translator:state', getStateSnapshot());
}

function emitToast(level: 'info' | 'warn' | 'error', text: string): void {
  sendToUI('translator:toast', { level, text });
}

function resolveAppIconPath(): string {
  return path.resolve(__dirname, '..', 'assets', 'icon.png');
}

function createWindow(): void {
  const isMac = process.platform === 'darwin';
  const iconPath = resolveAppIconPath();
  const workArea = screen.getPrimaryDisplay().workArea;
  cinemaBounds = {
    x: workArea.x,
    y: workArea.y,
    width: workArea.width,
    height: workArea.height,
  };

  mainWindow = new BrowserWindow({
    x: workArea.x,
    y: workArea.y,
    width: workArea.width,
    height: workArea.height,
    minWidth: 680,
    minHeight: 480,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: isMac ? { x: 14, y: 18 } : undefined,
    titleBarOverlay: !isMac
      ? {
          color: '#18191b',
          symbolColor: '#b0b4ba',
          height: 51,
        }
      : undefined,
    transparent: false,
    alwaysOnTop: isPinned,
    hasShadow: true,
    resizable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    backgroundColor: '#111113',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  if (isMac) {
    mainWindow.setAlwaysOnTop(isPinned, 'floating');
  }

  mainWindow.webContents.setWindowOpenHandler(({ frameName }) => {
    if (frameName === 'sticky-overlay') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 320,
          height: 180,
          frame: false,
          transparent: true,
          hasShadow: false,
          focusable: false,
          alwaysOnTop: true,
          skipTaskbar: true,
          resizable: false,
          movable: false,
          show: false,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            backgroundThrottling: false,
          },
        },
      };
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-create-window', (childWin, details) => {
    if (details.frameName !== 'sticky-overlay') return;
    if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow !== childWin) {
      overlayWindow.destroy();
    }
    overlayWindow = childWin;
    lastOverlayBounds = null;
    lastOverlayFullscreen = false;
    lastOverlayInteractive = false;
    childWin.setIgnoreMouseEvents(true, { forward: true });
    if (isMac) {
      childWin.setAlwaysOnTop(true, 'floating');
      childWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } else {
      childWin.setAlwaysOnTop(true);
    }
    childWin.on('closed', () => {
      if (overlayWindow === childWin) {
        overlayWindow = null;
        lastOverlayBounds = null;
      }
    });
    updateStickyOverlay();
  });

  void mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));

  mainWindow.webContents.on('did-start-loading', () => {
    if (rooms.isJoined()) rooms.leave();
    youtubeCapture.stop();
    stopStickyOverlayTracking(true);
    if (isRunning || startingPersonal) {
      void stopPipeline();
    } else if (viewMode === 'sticky' && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  });
  mainWindow.webContents.on('render-process-gone', () => {
    rooms.leave();
    void stopPipeline();
  });

  mainWindow.on('close', () => {
    emergencyFailSafeCleanup();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// MARK: - Stick-to-Video Overlay Tracker & Window Layout

function stopStickyCursorPoll(): void {
  if (stickyCursorPollTimer) {
    clearInterval(stickyCursorPollTimer);
    stickyCursorPollTimer = null;
  }
  stickyHoverPeeking = false;
  stickyPeekOutsideSinceMs = 0;
  stickyTopBarHovered = false;
  stickyTopBarOutsideSinceMs = 0;
  stickyIntroUntilMs = 0;
  if (overlayWindow && !overlayWindow.isDestroyed() && lastOverlayInteractive) {
    lastOverlayInteractive = false;
    overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  }
}

function startStickyCursorPoll(): void {
  if (stickyCursorPollTimer) return;
  stickyCursorPollTimer = setInterval(() => {
    const now = Date.now();
    if (viewMode !== 'sticky' || !isRunning || !lastFullVisibleBounds) {
      if (stickyHoverPeeking || stickyTopBarHovered || stickyIntroUntilMs > 0) {
        stickyHoverPeeking = false;
        stickyPeekOutsideSinceMs = 0;
        stickyTopBarHovered = false;
        stickyTopBarOutsideSinceMs = 0;
        stickyIntroUntilMs = 0;
        updateStickyOverlay();
      }
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    let changed = false;

    // 1. Top edge hover -> reveal in-video control bar & enable clicks on the overlay
    const inTopZone = isCursorInTopBarZone(cursor, lastFullVisibleBounds, stickyTopBarHovered);
    if (inTopZone) {
      stickyTopBarOutsideSinceMs = 0;
      if (!stickyTopBarHovered) {
        stickyTopBarHovered = true;
        changed = true;
      }
    } else if (stickyTopBarHovered) {
      if (stickyTopBarOutsideSinceMs === 0) {
        stickyTopBarOutsideSinceMs = now;
      } else if (now - stickyTopBarOutsideSinceMs >= 220) {
        stickyTopBarHovered = false;
        stickyTopBarOutsideSinceMs = 0;
        changed = true;
      }
    }

    // 2. Bottom hover strip -> peek underlying player / Zoom meeting toolbar controls
    // (Skip while paused because the overlay canvas is already transparent and click-through,
    // and skip for cropped Zoom stages whose bottom edge already clears Zoom's bottom toolbar.)
    let peekPx = HOVER_PEEK_BOTTOM_PX;
    if (isNativeWindowStickyActive()) {
      const activeWin = latestTrackedWindows?.find((w) => w.windowId === activeNativeCaptureWindowId);
      peekPx = activeWin
        ? computeNativeBottomPeekPx(activeWin.height, latestNativeContentRect, ZOOM_HOVER_PEEK_BOTTOM_PX)
        : ZOOM_HOVER_PEEK_BOTTOM_PX;
    }
    const inBottomZone =
      !isPaused &&
      !inTopZone &&
      isCursorInBottomPeekZone(cursor, lastFullVisibleBounds, stickyHoverPeeking, peekPx);
    if (inBottomZone) {
      stickyPeekOutsideSinceMs = 0;
      if (!stickyHoverPeeking) {
        stickyHoverPeeking = true;
        changed = true;
      }
    } else if (stickyHoverPeeking) {
      if (stickyPeekOutsideSinceMs === 0) {
        stickyPeekOutsideSinceMs = now;
      } else if (now - stickyPeekOutsideSinceMs >= 250) {
        stickyHoverPeeking = false;
        stickyPeekOutsideSinceMs = 0;
        changed = true;
      }
    }

    // 3. Auto-fade intro hint after 2.5s
    if (stickyIntroUntilMs > 0 && now >= stickyIntroUntilMs) {
      stickyIntroUntilMs = 0;
      changed = true;
    }

    if (changed) {
      updateStickyOverlay();
    }
  }, 80);
}

function isNativeWindowStickyActive(): boolean {
  return (
    activeNativeCapturePid !== null &&
    activeNativeCapturePid === selectedPid &&
    activeNativeCaptureWindowId !== null
  );
}

function setNativeContentRect(rect: NativeContentRect | null): void {
  const prev = latestNativeContentRect;
  const same =
    prev === rect ||
    (prev !== null &&
      rect !== null &&
      prev.left === rect.left &&
      prev.top === rect.top &&
      prev.right === rect.right &&
      prev.bottom === rect.bottom);
  if (same) return;
  latestNativeContentRect = rect;
  sendToUI('video:nativeContentRect', rect);
}

function emitOverlayLayoutToUI(payload: {
  visible: boolean;
  occluded: boolean;
  crop: NormalizedCrop;
  hoverPeeking: boolean;
  topBarVisible: boolean;
  floatingBarOnly: boolean;
  isFullscreen: boolean;
  windowAttached?: boolean;
  contentCropped?: boolean;
}): void {
  const json = JSON.stringify(payload);
  if (json === lastOverlayLayoutJson) return;
  lastOverlayLayoutJson = json;
  sendToUI('overlay:layout', payload);
}

function updateStickyOverlay(): void {
  const shouldTrack = viewMode === 'sticky' && isRunning;
  const nativeSticky = shouldTrack && isNativeWindowStickyActive();
  let layout;
  if (!shouldTrack) {
    layout = {
      visible: false,
      occluded: false,
      bounds: null,
      fullVisibleBounds: null,
      crop: FULL_CROP,
      isFullscreen: false,
      hoverPeeking: false,
    };
  } else if (nativeSticky) {
    const trackedList = process.platform === 'darwin' ? latestTrackedWindows : null;
    const matchedWin = trackedList?.find((w) => w.windowId === activeNativeCaptureWindowId) ?? null;
    const matchedDisplay = matchedWin
      ? screen.getDisplayMatching({
          x: matchedWin.x,
          y: matchedWin.y,
          width: matchedWin.width,
          height: matchedWin.height,
        })
      : null;
    layout = computeNativeWindowStickyLayout({
      trackedWindows: trackedList,
      targetWindowId: activeNativeCaptureWindowId,
      display: matchedDisplay
        ? { bounds: matchedDisplay.bounds, workArea: matchedDisplay.workArea }
        : null,
      hoverPeeking: isPaused ? false : stickyHoverPeeking,
      contentRect: latestNativeContentRect,
      peekBottomPx: ZOOM_HOVER_PEEK_BOTTOM_PX,
    });
  } else {
    layout = computeStickyOverlayLayout({
      browserGeometry: latestBrowserGeometry,
      trackedWindows: process.platform === 'darwin' ? latestTrackedWindows : null,
      hoverPeeking: isPaused ? false : stickyHoverPeeking,
    });
  }

  // Fallback compact floating toolbar: if Sticky already hid mainWindow and the user switches tabs
  // (e.g. opens a YouTube Short in a new tab), scrolls past a browser video, or a Zoom shared screen
  // ends while the meeting window stays visible, keep an interactive HUD pill anchored at top-center
  // so controls never disappear. Use a 450ms grace delay so brief Resume / SPA / share transitions
  // never flash the pill needlessly.
  if (layout.visible) {
    lastVideoVisibleAtMs = Date.now();
    if (floatingFallbackTimer) {
      clearTimeout(floatingFallbackTimer);
      floatingFallbackTimer = null;
    }
  }
  const now = Date.now();
  const msSinceVideo = now - lastVideoVisibleAtMs;
  const fallbackEligible =
    shouldTrack && !layout.visible && !layout.occluded && hasShownOverlayThisRun;
  if (fallbackEligible && msSinceVideo < 450) {
    if (!floatingFallbackTimer) {
      floatingFallbackTimer = setTimeout(() => {
        floatingFallbackTimer = null;
        updateStickyOverlay();
      }, 460 - msSinceVideo);
    }
  } else if (!fallbackEligible && floatingFallbackTimer) {
    clearTimeout(floatingFallbackTimer);
    floatingFallbackTimer = null;
  }

  const trackedForFallback = process.platform === 'darwin' ? latestTrackedWindows : null;
  let fallbackFullscreen = Boolean(
    latestBrowserGeometry?.isFullscreen || latestBrowserGeometry?.windowState === 'fullscreen',
  );
  if (!latestBrowserGeometry && trackedForFallback && trackedForFallback.length > 0) {
    const largest = trackedForFallback.reduce((best, cur) =>
      cur.width * cur.height > best.width * best.height ? cur : best,
    );
    const disp = screen.getDisplayMatching({
      x: largest.x,
      y: largest.y,
      width: largest.width,
      height: largest.height,
    });
    fallbackFullscreen = detectNativeWindowFullscreen(largest, {
      bounds: disp.bounds,
      workArea: disp.workArea,
    }).isFullscreen;
  }
  const floatingFallback =
    fallbackEligible && msSinceVideo >= 450
      ? computeFloatingBarBounds(
          trackedForFallback,
          latestBrowserGeometry?.windowBounds ?? null,
          fallbackFullscreen,
          latestBrowserGeometry ? 92 : 40,
        )
      : null;

  const floatingBarOnly = Boolean(floatingFallback);
  const effectiveVisible = layout.visible || floatingBarOnly;
  const effectiveBounds = layout.visible ? layout.bounds : (floatingFallback?.bounds ?? null);
  const effectiveFullscreen = layout.visible
    ? layout.isFullscreen
    : (floatingFallback?.isFullscreen ?? false);

  lastFullVisibleBounds = layout.fullVisibleBounds;
  const topBarVisible =
    floatingBarOnly || (layout.visible && (stickyTopBarHovered || Date.now() < stickyIntroUntilMs));
  const interactive = floatingBarOnly || (layout.visible && stickyTopBarHovered);

  if (overlayWindow && !overlayWindow.isDestroyed()) {
    if (interactive !== lastOverlayInteractive) {
      lastOverlayInteractive = interactive;
      if (interactive) {
        overlayWindow.setIgnoreMouseEvents(false);
      } else {
        overlayWindow.setIgnoreMouseEvents(true, { forward: true });
      }
    }
    if (effectiveVisible && effectiveBounds) {
      if (process.platform === 'darwin' && effectiveFullscreen !== lastOverlayFullscreen) {
        lastOverlayFullscreen = effectiveFullscreen;
        overlayWindow.setAlwaysOnTop(true, effectiveFullscreen ? 'screen-saver' : 'floating');
      }
      const b = effectiveBounds;
      if (
        !lastOverlayBounds ||
        lastOverlayBounds.x !== b.x ||
        lastOverlayBounds.y !== b.y ||
        lastOverlayBounds.width !== b.width ||
        lastOverlayBounds.height !== b.height
      ) {
        lastOverlayBounds = b;
        overlayWindow.setBounds(b, false);
      }
      if (!overlayWindow.isVisible()) {
        overlayWindow.showInactive();
      }
      if (layout.visible && !hasShownOverlayThisRun) {
        hasShownOverlayThisRun = true;
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          mainWindow.hide();
        }
      }
    } else if (overlayWindow.isVisible()) {
      overlayWindow.hide();
    }
  }

  const contentCropped = Boolean(
    nativeSticky &&
      layout.visible &&
      latestNativeContentRect &&
      (latestNativeContentRect.left > 0.01 ||
        latestNativeContentRect.top > 0.05 ||
        latestNativeContentRect.right < 0.99 ||
        latestNativeContentRect.bottom < 0.99),
  );

  emitOverlayLayoutToUI({
    visible: effectiveVisible,
    occluded: layout.occluded,
    crop: layout.crop,
    hoverPeeking: layout.hoverPeeking,
    topBarVisible,
    floatingBarOnly,
    isFullscreen: effectiveFullscreen,
    windowAttached: nativeSticky && layout.visible && !layout.isFullscreen,
    contentCropped,
  });
}

function syncStickyOverlayTracking(): void {
  if (viewMode === 'sticky' && isRunning && selectedPid && selectedPid > 0) {
    const trackWindowId = isNativeWindowStickyActive()
      ? (activeNativeCaptureWindowId ?? undefined)
      : undefined;
    const nextKey = `${selectedPid}:${trackWindowId ?? ''}`;
    if (nextKey !== lastTrackedTargetKey) {
      lastTrackedTargetKey = nextKey;
      latestTrackedWindows = null;
    }
    if (process.platform === 'darwin') {
      nativeWindowTracker.start(selectedPid, {
        windowId: trackWindowId,
        ignorePid: process.pid,
        intervalMs: 33,
      });
    }
    stickyIntroUntilMs = Date.now() + 2500;
    startStickyCursorPoll();
    updateStickyOverlay();
  } else {
    stopStickyOverlayTracking(false);
  }
}

function stopStickyOverlayTracking(destroyOverlay = false): void {
  nativeWindowTracker.stop();
  lastTrackedTargetKey = '';
  latestTrackedWindows = null;
  lastFullVisibleBounds = null;
  hasShownOverlayThisRun = false;
  lastVideoVisibleAtMs = 0;
  if (floatingFallbackTimer) {
    clearTimeout(floatingFallbackTimer);
    floatingFallbackTimer = null;
  }
  stopStickyCursorPoll();
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    if (destroyOverlay) {
      overlayWindow.destroy();
      overlayWindow = null;
    } else if (overlayWindow.isVisible()) {
      overlayWindow.hide();
    }
  }
  lastOverlayBounds = null;
  emitOverlayLayoutToUI({
    visible: false,
    occluded: false,
    crop: FULL_CROP,
    hoverPeeking: false,
    topBarVisible: false,
    floatingBarOnly: false,
    isFullscreen: false,
    windowAttached: false,
    contentCropped: false,
  });
}

nativeWindowTracker.on('update', (windows: TrackedWindowInfo[] | null) => {
  latestTrackedWindows = windows;
  updateStickyOverlay();
});

function applyViewMode(nextMode: ViewMode): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (nextMode === 'sticky' && process.platform !== 'darwin') return;
  if (viewMode === nextMode) return;
  const prevMode = viewMode;
  const current = mainWindow.getBounds();

  if (prevMode === 'cinema') {
    cinemaBounds = { x: current.x, y: current.y, width: current.width, height: current.height };
  } else if (prevMode === 'audio') {
    compactBounds = { width: current.width, height: current.height };
  }

  viewMode = nextMode;
  syncModeEnabled = nextMode !== 'audio';
  syncCinemaOriginalVoice();
  syncRoomLocalTapForViewMode();

  const workArea = screen.getDisplayMatching(current).workArea;
  const isMac = process.platform === 'darwin';

  const restoreCinemaBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setMaximumSize(0, 0);
    mainWindow.setMinimumSize(680, 480);
    const target = cinemaBounds ?? {
      x: workArea.x,
      y: workArea.y,
      width: workArea.width,
      height: workArea.height,
    };
    mainWindow.setBounds(
      {
        x: target.x ?? workArea.x,
        y: target.y ?? workArea.y,
        width: target.width,
        height: target.height,
      },
      true,
    );
  };

  if (nextMode === 'cinema') {
    stopStickyOverlayTracking(false);
    if (isMac) {
      mainWindow.setVisibleOnAllWorkspaces(false);
      mainWindow.setAlwaysOnTop(isPinned, 'floating');
    } else {
      mainWindow.setAlwaysOnTop(isPinned);
    }
    restoreCinemaBounds();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  } else if (nextMode === 'audio') {
    stopStickyOverlayTracking(false);
    mainWindow.setMaximumSize(0, 0);
    mainWindow.setMinimumSize(640, 240);
    if (isMac) {
      mainWindow.setVisibleOnAllWorkspaces(false);
      mainWindow.setAlwaysOnTop(isPinned, 'floating');
    } else {
      mainWindow.setAlwaysOnTop(isPinned);
    }
    mainWindow.setSize(compactBounds.width, compactBounds.height, true);
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  } else {
    // Keep mainWindow visible while idle (or until the overlay actually attaches onto the browser video)
    // so clicking Stick to Video before Start never hides the app with nothing on screen!
    if (prevMode === 'audio') {
      restoreCinemaBounds();
    }
    hasShownOverlayThisRun = false;
    syncStickyOverlayTracking();
  }

  broadcastState();
}

// MARK: - Soniox Dual-WebSocket Pipeline Factory & Telemetry Wiring

function ensurePipeline(): TranslationPipelineLike {
  if (pipeline) {
    void pipeline.updateConfig(sonioxConfig).catch((err) => {
      console.warn('[Pipeline] Config sync warning:', err instanceof Error ? err.message : err);
    });
    return pipeline;
  }

  cinemaOriginalVoice = playbackController.shouldPlayCinemaOriginalVoice(syncModeEnabled);
  const isRemote = Boolean(useServer && serverCredentials);
  const next: TranslationPipelineLike = isRemote
    ? new RemoteTranslationPipeline(serverCredentials!, targetLanguage, {
        ttsEnabled: playbackController.getSettings().playTranslatedVoice,
        rawPassthrough: cinemaOriginalVoice,
        ttsSpeed: sonioxConfig.ttsSpeed,
        multiSpeakerVoices: sonioxConfig.multiSpeakerVoices,
      })
    : new SonioxTranslationPipeline({
        ...sonioxConfig,
        targetLanguage,
        ttsEnabled: playbackController.getSettings().playTranslatedVoice,
      });
  if (!isRemote) {
    next.setCinemaRawPassthrough(cinemaOriginalVoice);
  }

  next.on('status', (status: PoolStatusEvent) => {
    connectionState = status.state;
    broadcastState();
  });

  next.on('telemetry', (telemetry: HandshakeTelemetry) => {
    latestTelemetry = telemetry;
    console.log(
      `[Telemetry] Handshake | stt=${telemetry.sttHandshakeMs}ms | tts=${telemetry.ttsHandshakeMs}ms | total=${telemetry.totalReadyMs}ms | tcpNoDelay=${telemetry.tcpNoDelayApplied}`
    );
    sendToUI('translator:telemetry', telemetry);
    broadcastState();
  });

  next.on('audio', (evt: TranslatedAudioEvent) => {
    // Only count direct-mode Soniox TTS output toward the user's local Soniox USD stats
    // (server mode uses the shared server key).
    if (!isRemote) {
      usageTracker?.recordOutputAudioBytes(evt.pcm24k.length);
    }
    if (typeof evt.latencyMs === 'number') {
      console.log(
        `[Telemetry] Soniox first-byte TTS audio | dir=${evt.direction} | latency=${evt.latencyMs}ms | bytes=${evt.pcm24k.length}`
      );
    }
    if (playbackController.getSettings().playTranslatedVoice) {
      sendToUI('audio:translated', {
        pcm24k: new Uint8Array(evt.pcm24k),
        direction: evt.direction,
        streamId: evt.streamId,
        isFirstChunk: evt.isFirstChunk,
        text: evt.text,
        latencyMs: evt.latencyMs,
      });
    }
  });

  if (next instanceof SonioxTranslationPipeline) {
    next.on('inputAudio', (evt: { bytes: number }) => {
      usageTracker?.recordInputAudioBytes(evt.bytes);
    });
  }

  next.on('inputTranscript', (evt: TranscriptEvent) => {
    sendToUI('translator:subtitle', {
      kind: 'source',
      finalText: evt.finalText,
      interimText: evt.interimText,
      text: evt.text,
      direction: evt.direction,
      isFinal: evt.isFinal,
      sourceCapturedAtMs: evt.sourceCapturedAtMs,
    });
  });

  next.on('outputTranscript', (evt: TranscriptEvent) => {
    sendToUI('translator:subtitle', {
      kind: 'translated',
      finalText: evt.finalText,
      interimText: evt.interimText,
      text: evt.text,
      direction: evt.direction,
      isFinal: evt.isFinal,
      sourceCapturedAtMs: evt.sourceCapturedAtMs,
      isSameTargetLang: evt.isSameTargetLang,
      latencyMs: evt.latencyMs,
    });
  });

  next.on('sameLangWindow', (win: { startWallMs: number; endWallMs: number }) => {
    if (!isRunning || isSwitchingApp || !cinemaOriginalVoice) return;
    sendToUI('audio:rawPassWindow', win);
  });

  next.on('error', (err: Error) => {
    if (isRemote) {
      if (pipeline !== next) return;
      emitToast('error', err.message);
      void stopPipeline();
    } else {
      emitToast('error', `Translation error: ${err.message}`);
    }
  });
  next.on('interrupted', () => {
    rawPassBatchChunks = [];
    rawPassBatchBytes = 0;
    rawPassLastFlushMs = 0;
    sendToUI('audio:interrupted');
  });

  pipeline = next;
  return next;
}

/**
 * Pre-warm both Soniox STT & TTS WebSockets immediately when the user selects a target app.
 */
async function prewarmForApp(params: { pid: number; appName: string }): Promise<void> {
  selectedPid = params.pid;
  selectedAppName = params.appName;
  broadcastState();

  if (engineMode !== 'local' || !hasValidSonioxKey() || isRunning || rooms.isJoined()) {
    return;
  }

  try {
    const active = ensurePipeline();
    if (!(active instanceof SonioxTranslationPipeline)) return;
    await active.prewarm();
    if (playbackController.getSettings().removeVoiceOnly) {
      void ensureAiVocalSeparatorReady();
    }
    broadcastState();
  } catch (err) {
    console.warn('[Prewarm] Deferred until start:', err instanceof Error ? err.message : err);
  }
}

// MARK: - Per-App Audio Capture & Soniox Pipeline Orchestration

async function attachAudioTapToApp(pid: number, appName: string, sendToStt = true): Promise<void> {
  // Detach stale listeners BEFORE spawning new tap so early PCM never hits an old resampler
  processTap.removeAllListeners('pcm');
  processTap.removeAllListeners('formatChanged');
  processTap.removeAllListeners('muteChanged');
  processTap.removeAllListeners('processesUpdated');
  processTap.removeAllListeners('outputRouteChanged');
  processTap.removeAllListeners('error');
  processTap.removeAllListeners('close');

  const shouldMuteNative = playbackController.shouldNativeTapMute();
  const tapFormat = await processTap.startCapture(pid, {
    muted: shouldMuteNative,
  });
  currentTapFormat = tapFormat;
  console.log(
    `[AudioTap] Started | app=${appName} (pid=${pid}) | muted=${tapFormat.muted} | stt=${sendToStt} | tappedPids=${JSON.stringify(tapFormat.tappedPids)} | out=${tapFormat.outputDeviceName ?? 'default'}`
  );
  // Sync native tap mute only if UI toggled while startCapture was initializing
  if (tapFormat.muted !== playbackController.shouldNativeTapMute()) {
    syncNativeMuteFromPlayback();
  }

  // Wire resampler (48kHz/44.1kHz stereo -> 16kHz 16-bit mono 20ms/640B) + VAD/onset probe
  resampler = sendToStt
    ? new AudioResampler({
        inputSampleRate: tapFormat.sampleRate,
        inputChannels: tapFormat.channels,
        inputFormat: tapFormat.format,
        outputSampleRate: AUDIO_CONFIG.INPUT_SAMPLE_RATE,
        frameSamples: AUDIO_CONFIG.FRAME_SAMPLES,
      })
    : null;
  silenceGate = sendToStt
    ? new SilenceGate({
        continuousMode: playbackController.getSettings().continuousStream,
      })
    : null;

  if (typeof tapFormat.outputHwLatencyMs === 'number') {
    sendToUI('audio:outputRoute', {
      outputHwLatencyMs: tapFormat.outputHwLatencyMs,
      outputTransport: tapFormat.outputTransport || 'other',
      outputDeviceName: tapFormat.outputDeviceName || 'Default Output',
    });
  }

  processTap.on('formatChanged', (fmt: { sampleRate: number; channels: number; format: 'f32le' | 's16le' }) => {
    if (currentTapFormat) {
      currentTapFormat.sampleRate = fmt.sampleRate;
      currentTapFormat.channels = fmt.channels;
      currentTapFormat.format = fmt.format;
    }
    if (sendToStt) {
      resampler = new AudioResampler({
        inputSampleRate: fmt.sampleRate,
        inputChannels: fmt.channels,
        inputFormat: fmt.format,
        outputSampleRate: AUDIO_CONFIG.INPUT_SAMPLE_RATE,
        frameSamples: AUDIO_CONFIG.FRAME_SAMPLES,
      });
    }
    recentTapChunks = [];
  });

  processTap.on('pcm', (rawChunk: Buffer) => {
    if (!isRunning || isSwitchingApp || !currentTapFormat) return;
    pushLocalRawPcmChunk(rawChunk, currentTapFormat);
    if (!sendToStt || !resampler || !silenceGate || !pipeline) return;

    const frames = resampler.process(rawChunk);

    for (const frame640 of frames) {
      const vad = silenceGate.processFrame(frame640);

      if (vad.speechStarted || vad.utteranceStarted) {
        pipeline.markSpeechOnset();
      }
      // Stream binary PCM frames immediately to Soniox STT without extra buffering
      for (const outFrame of vad.framesToSend) {
        pipeline.sendAudioFrame(outFrame);
      }
    }
  });

  processTap.on('muteChanged', (_muted: boolean, note?: string) => {
    if (note) emitToast('warn', note);
    broadcastState();
  });

  processTap.on('processesUpdated', (pids: number[]) => {
    if (currentTapFormat) {
      currentTapFormat.tappedPids = pids;
    }
    broadcastState();
  });

  processTap.on(
    'outputRouteChanged',
    (info: { outputHwLatencyMs: number; outputTransport: string; outputDeviceName: string }) => {
      console.log(
        `[AudioRoute] Default output: ${info.outputDeviceName} (${info.outputTransport}, hwLatency=${info.outputHwLatencyMs}ms)`
      );
      sendToUI('audio:outputRoute', info);
    }
  );

  processTap.on('error', (err: Error) => {
    emitToast('error', `Audio tap error: ${err.message}`);
  });

  processTap.on('close', () => {
    if (isRunning && !isPaused && !isSwitchingApp) {
      emitToast('warn', 'Target audio tap closed unexpectedly.');
      void stopPipeline();
    }
  });
}

/**
 * Smoothly switch the tapped target app while actively recording without closing Soniox
 * WebSockets or restarting the CoreML AI vocal separator worker (~150ms handoff).
 */
async function switchActiveApp(params: { pid: number; appName: string }): Promise<void> {
  if (!isRunning) {
    await prewarmForApp(params);
    return;
  }
  if (selectedPid === params.pid) return;

  if (isPaused) {
    // Bump pauseSeq so any in-flight resumePipeline() for the previous PID aborts cleanly
    pauseSeq++;
    selectedPid = params.pid;
    selectedAppName = params.appName;
    youtubeCapture.stopTab();
    youtubeCapture.setAcceptFrames(false);
    latestBrowserGeometry = null;
    activeNativeCapturePid = null;
    activeNativeCaptureWindowId = null;
    setNativeContentRect(null);
    latestTrackedWindows = null;
    syncStickyOverlayTracking();
    broadcastState();
    return;
  }

  const seq = ++switchAppSeq;
  const startSession = sessionSeq;
  const startPause = pauseSeq;
  isSwitchingApp = true;
  selectedPid = params.pid;
  selectedAppName = params.appName;
  youtubeCapture.stopTab();
  youtubeCapture.setAcceptFrames(false);
  recentTapChunks = [];
  rawPassBatchChunks = [];
  rawPassBatchBytes = 0;
  rawPassLastFlushMs = 0;
  vocalSeparator.reset();
  pipeline?.resetSpeakerVoices();
  sendToUI('audio:interrupted');
  broadcastState();

  try {
    await processTap.stopCapture();
    if (!isRunning || isPaused || seq !== switchAppSeq || startSession !== sessionSeq || startPause !== pauseSeq) {
      return;
    }
    if (activeRunMode === 'room-host') {
      await rooms.startHosting(params.pid, targetLanguage);
    } else if (activeRunMode === 'room') {
      if (syncModeEnabled) {
        await attachAudioTapToApp(params.pid, params.appName, false);
      }
    } else {
      await attachAudioTapToApp(params.pid, params.appName, true);
    }
    if (!isRunning || isPaused || seq !== switchAppSeq || startSession !== sessionSeq || startPause !== pauseSeq) {
      // Stop or Pause happened while attaching -> never leave the newly tapped app muted!
      // If a newer switch or resumed session now owns processTap, leave its tap alone.
      if (!isRunning || isPaused) {
        await processTap.stopCapture().catch(() => {});
      }
      return;
    }
    latestBrowserGeometry = null;
    activeNativeCapturePid = null;
    activeNativeCaptureWindowId = null;
    setNativeContentRect(null);
    latestTrackedWindows = null;
    syncStickyOverlayTracking();
    broadcastState();
  } catch (err) {
    if (seq === switchAppSeq && startSession === sessionSeq) {
      emitToast(
        'error',
        `Failed to switch to ${params.appName}: ${err instanceof Error ? err.message : String(err)}`
      );
      await stopPipeline();
    }
  } finally {
    if (seq === switchAppSeq) {
      isSwitchingApp = false;
    }
  }
}

async function startPipeline(params: {
  pid: number;
  appName: string;
  targetLanguage: SupportedLanguage;
}): Promise<void> {
  if (startingPersonal) return;
  startingPersonal = true;
  try {
    if (engineMode === 'room') {
      await startRoomSession(params);
    } else if (engineMode === 'server' && rooms.hasOwnedRoom()) {
      await startHostRoomSession(params);
    } else {
      await startPersonalPipeline(params);
    }
  } finally {
    startingPersonal = false;
  }
}

async function startHostRoomSession(params: {
  pid: number;
  appName: string;
  targetLanguage: SupportedLanguage;
}): Promise<void> {
  const owned = rooms.getOwnedRoom();
  if (!owned) {
    throw new Error('Create a room in Settings first.');
  }
  if (!Number.isSafeInteger(params.pid) || params.pid <= 0) {
    throw new Error('Select the app you want to share first.');
  }
  if (isRunning) {
    await stopPipeline(false);
  }

  const seq = ++sessionSeq;
  pauseSeq++;
  isPaused = false;
  isSwitchingApp = false;
  activeRunMode = 'room-host';
  selectedPid = params.pid;
  selectedAppName = params.appName;
  targetLanguage = owned.languages.includes(params.targetLanguage)
    ? params.targetLanguage
    : owned.languages[0];
  connectionState = 'reconnecting';

  try {
    if (playbackController.getSettings().removeVoiceOnly && syncModeEnabled) {
      void ensureAiVocalSeparatorReady();
    }
    isRunning = true;
    await rooms.startHosting(params.pid, targetLanguage);
    if (seq !== sessionSeq) {
      rooms.stopSession();
      return;
    }
    syncStickyOverlayTracking();
    broadcastState();
  } catch (err) {
    if (seq === sessionSeq) {
      await stopPipeline(true);
    } else {
      rooms.stopSession();
    }
    throw err;
  }
}

async function startRoomSession(params: {
  pid: number;
  appName: string;
  targetLanguage: SupportedLanguage;
}): Promise<void> {
  if (!configuredRoomInvite) {
    throw new Error('Paste a room invite link in Settings first.');
  }
  if (isRunning) {
    await stopPipeline(false);
  }

  const seq = ++sessionSeq;
  pauseSeq++;
  isPaused = false;
  isSwitchingApp = false;
  activeRunMode = 'room';
  selectedPid = params.pid > 0 ? params.pid : null;
  selectedAppName = params.pid > 0 ? params.appName : null;
  const preferredLang = isSupportedLanguage(params.targetLanguage)
    ? params.targetLanguage
    : configuredRoomInvite.language;
  targetLanguage =
    configuredRoomLanguages.length > 0 && !configuredRoomLanguages.includes(preferredLang)
      ? configuredRoomInvite.language
      : preferredLang;
  configuredRoomInvite = { ...configuredRoomInvite, language: targetLanguage };
  connectionState = 'reconnecting';

  try {
    // Only connect to the shared room when the user explicitly clicks Start.
    rooms.join({ ...configuredRoomInvite, language: targetLanguage });
    if (playbackController.getSettings().removeVoiceOnly && syncModeEnabled && selectedPid !== null) {
      void ensureAiVocalSeparatorReady();
    }
    if (selectedPid !== null && selectedAppName !== null && syncModeEnabled) {
      await attachAudioTapToApp(selectedPid, selectedAppName, false);
      if (seq !== sessionSeq) {
        await processTap.stopCapture();
        return;
      }
    }
    isRunning = true;
    syncStickyOverlayTracking();
    broadcastState();
  } catch (err) {
    if (seq === sessionSeq) {
      await stopPipeline(true);
    } else {
      await processTap.stopCapture().catch(() => {});
    }
    throw err;
  }
}

function syncRoomLocalTapForViewMode(): void {
  if (!isRoomRun() || !isRunning || isPaused) return;
  if (!syncModeEnabled) {
    rooms.setCaptureMuted(false);
    if (processTap.isCapturing()) {
      void processTap.stopCapture().catch(() => {});
      currentTapFormat = null;
    }
    return;
  }
  if (activeRunMode === 'room-host') {
    rooms.setCaptureMuted(playbackController.shouldNativeTapMute());
  } else if (selectedPid !== null && selectedAppName !== null && !processTap.isCapturing()) {
    const seq = sessionSeq;
    const pSeq = pauseSeq;
    void attachAudioTapToApp(selectedPid, selectedAppName, false).then(() => {
      if (seq !== sessionSeq || pSeq !== pauseSeq || !isRunning || isPaused || !syncModeEnabled || activeRunMode !== 'room') {
        void processTap.stopCapture().catch(() => {});
      }
    }).catch(() => {});
  }
}

async function startPersonalPipeline(params: {
  pid: number;
  appName: string;
  targetLanguage: SupportedLanguage;
}): Promise<void> {
  if (!hasPersonalCredentials()) {
    throw new Error('Configure your Soniox key or translation server first.');
  }
  if (rooms.isJoined()) throw new Error('Leave the shared channel before starting personal translation.');

  if (isRunning) {
    await stopPipeline(false);
  }

  const seq = ++sessionSeq;
  pauseSeq++;
  isPaused = false;
  activeRunMode = engineMode;
  selectedPid = params.pid;
  selectedAppName = params.appName;
  targetLanguage = isSupportedLanguage(params.targetLanguage)
    ? params.targetLanguage
    : DEFAULT_TARGET_LANGUAGE;
  isSwitchingApp = false;

  try {
    // 1. Ensure both Soniox STT + TTS WebSockets are open & ready BEFORE starting video relay
    const active = ensurePipeline();
    if (active.getTargetLanguage() !== targetLanguage) {
      await active.setTargetLanguage(targetLanguage);
    }
    if (seq !== sessionSeq) return;
    await active.start();
    if (seq !== sessionSeq) {
      active.stop();
      return;
    }
    if (playbackController.getSettings().removeVoiceOnly) {
      void ensureAiVocalSeparatorReady();
    }

    // 2. Start OS-native per-app audio tap & emit outputRoute BEFORE broadcasting running=true
    //    so audio begins flowing before Cinema Mode starts buffering video frames!
    await attachAudioTapToApp(params.pid, params.appName, true);
    if (seq !== sessionSeq) {
      await processTap.stopCapture();
      return;
    }

    isRunning = true;
    syncStickyOverlayTracking();
    usageTracker?.resetSession();
    startUsageBroadcastLoop();
    broadcastState();
  } catch (err) {
    if (seq === sessionSeq) {
      await stopPipeline();
    } else {
      await processTap.stopCapture();
    }
    throw err;
  }
}

async function teardownAudioPipeline(opts: {
  closeSockets: boolean;
  stopVocalWorker: boolean;
}): Promise<void> {
  currentTapFormat = null;
  stopUsageBroadcastLoop();
  usageTracker?.flushToDisk();
  broadcastUsage();

  if (opts.closeSockets && pipeline) {
    connectionState = 'disconnected';
    pipeline.stop();
    pipeline.removeAllListeners();
    pipeline = null;
  }

  processTap.removeAllListeners('pcm');
  processTap.removeAllListeners('close');
  resampler?.reset();
  resampler = null;
  silenceGate?.reset();
  silenceGate = null;
  recentTapChunks = [];
  rawPassBatchChunks = [];
  rawPassBatchBytes = 0;
  rawPassLastFlushMs = 0;
  if (opts.stopVocalWorker) {
    vocalSeparator.stop();
  } else {
    vocalSeparator.reset();
    vocalSeparator.scheduleIdleUnload(30_000);
  }

  await processTap.stopCapture();
  await nativeVideoCapture.stopCapture();
  sendToUI('audio:interrupted');
}

async function stopPipeline(closeSockets = true): Promise<void> {
  sessionSeq++;
  pauseSeq++;
  langSwitchSeq++;
  const wasRoomRun = isRoomRun();
  activeRunMode = null;
  isRunning = false;
  isPaused = false;
  latestBrowserGeometry = null;
  activeNativeCapturePid = null;
  activeNativeCaptureWindowId = null;
  setNativeContentRect(null);
  stopStickyOverlayTracking(false);
  if (viewMode === 'sticky') {
    applyViewMode('cinema');
  }
  youtubeCapture.stopTab();
  youtubeCapture.setAcceptFrames(false);
  switchAppSeq++;
  isSwitchingApp = false;

  if (wasRoomRun) {
    connectionState = 'disconnected';
    rooms.leave();
  }

  // Always unmute & tear down native process tap + video relay cleanly when stopping recording
  await teardownAudioPipeline({ closeSockets, stopVocalWorker: closeSockets });
  broadcastState();
}

async function pausePipeline(): Promise<void> {
  if (!isRunning || isPaused) return;
  pauseSeq++;
  switchAppSeq++;
  isSwitchingApp = false;
  isPaused = true;
  // Drop incoming video packets while paused, but keep the browser tab connected so Stick-to-Video
  // geometry keeps tracking the player window seamlessly until Resume.
  youtubeCapture.setAcceptFrames(false);

  if (isRoomRun()) {
    connectionState = 'disconnected';
    rooms.leave();
  }

  // Restore original app audio immediately while keeping Stick to Video attached
  await teardownAudioPipeline({ closeSockets: true, stopVocalWorker: false });

  if (viewMode === 'sticky') {
    stickyHoverPeeking = false;
    stickyPeekOutsideSinceMs = 0;
    stickyIntroUntilMs = Date.now() + 1800;
    updateStickyOverlay();
  }
  broadcastState();
}

async function resumePipeline(): Promise<void> {
  if (!isRunning || !isPaused) return;
  if (activeRunMode === 'room-host') {
    if (!rooms.hasOwnedRoom() || !selectedPid) {
      await stopPipeline(true);
      return;
    }
    const seq = sessionSeq;
    const pSeq = ++pauseSeq;
    try {
      connectionState = 'reconnecting';
      isPaused = false;
      await rooms.startHosting(selectedPid, targetLanguage);
      if (!isRunning || seq !== sessionSeq || pSeq !== pauseSeq) {
        rooms.stopSession();
        return;
      }
      syncStickyOverlayTracking();
      broadcastState();
    } catch (err) {
      if (seq === sessionSeq && pSeq === pauseSeq) {
        isPaused = true;
        rooms.stopSession();
        broadcastState();
      }
      throw err;
    }
    return;
  }
  if (activeRunMode === 'room') {
    if (!configuredRoomInvite) {
      await stopPipeline(true);
      return;
    }
    const seq = sessionSeq;
    const pSeq = ++pauseSeq;
    try {
      connectionState = 'reconnecting';
      rooms.join({ ...configuredRoomInvite, language: targetLanguage });
      if (selectedPid !== null && selectedAppName !== null && syncModeEnabled) {
        await attachAudioTapToApp(selectedPid, selectedAppName, false);
        if (!isRunning || seq !== sessionSeq || pSeq !== pauseSeq) {
          if (!isRunning || seq === sessionSeq) {
            await processTap.stopCapture().catch(() => {});
          }
          return;
        }
      }
      isPaused = false;
      syncStickyOverlayTracking();
      broadcastState();
    } catch (err) {
      if (seq === sessionSeq && pSeq === pauseSeq) {
        isPaused = true;
        rooms.leave();
        await processTap.stopCapture().catch(() => {});
        broadcastState();
      }
      throw err;
    }
    return;
  }
  if (!selectedPid || !selectedAppName) {
    await stopPipeline(true);
    return;
  }

  const seq = sessionSeq;
  const pSeq = ++pauseSeq;
  const pid = selectedPid;
  const appName = selectedAppName;

  const cleanupAbortedPipeline = () => {
    if (seq === sessionSeq && pipeline) {
      connectionState = 'disconnected';
      pipeline.stop();
      pipeline.removeAllListeners();
      pipeline = null;
      broadcastState();
    }
  };

  try {
    const active = ensurePipeline();
    if (active.getTargetLanguage() !== targetLanguage) {
      await active.setTargetLanguage(targetLanguage);
    }
    if (!isRunning || seq !== sessionSeq || pSeq !== pauseSeq) {
      cleanupAbortedPipeline();
      return;
    }
    await active.start();
    if (!isRunning || seq !== sessionSeq || pSeq !== pauseSeq) {
      if (seq === sessionSeq) {
        cleanupAbortedPipeline();
      } else {
        active.stop();
      }
      return;
    }
    if (playbackController.getSettings().removeVoiceOnly) {
      vocalSeparator.cancelIdleUnload();
      void ensureAiVocalSeparatorReady();
    }

    await attachAudioTapToApp(pid, appName);
    if (!isRunning || seq !== sessionSeq || pSeq !== pauseSeq) {
      // Only stop capture if no newer session has taken ownership of processTap
      if (!isRunning || seq === sessionSeq) {
        await processTap.stopCapture().catch(() => {});
      }
      cleanupAbortedPipeline();
      return;
    }

    isPaused = false;
    startUsageBroadcastLoop();
    syncStickyOverlayTracking();
    broadcastState();
  } catch (err) {
    if (seq === sessionSeq && pSeq === pauseSeq) {
      isPaused = true;
      cleanupAbortedPipeline();
      await processTap.stopCapture().catch(() => {});
      broadcastState();
    } else if (!isRunning || seq === sessionSeq) {
      await processTap.stopCapture().catch(() => {});
      cleanupAbortedPipeline();
    }
    throw err;
  }
}

function syncNativeMuteFromPlayback(): void {
  if (processTap.isCapturing()) {
    processTap.setOriginalMuted(playbackController.shouldNativeTapMute());
  }
  if (activeRunMode === 'room-host' && rooms.isHosting()) {
    rooms.setCaptureMuted(syncModeEnabled && playbackController.shouldNativeTapMute());
  }
  syncCinemaOriginalVoice();
}

function syncCinemaOriginalVoice(): void {
  const enabled = playbackController.shouldPlayCinemaOriginalVoice(syncModeEnabled);
  if (cinemaOriginalVoice === enabled) return;
  cinemaOriginalVoice = enabled;
  pipeline?.setCinemaRawPassthrough(enabled);
  rawPassBatchChunks = [];
  rawPassBatchBytes = 0;
  rawPassLastFlushMs = 0;
}

function prefillVocalSeparatorFromRecentTap(): void {
  if (!isRunning || !vocalSeparator.isReady() || recentTapChunks.length === 0) return;
  vocalSeparator.reset();
  for (const item of recentTapChunks) {
    vocalSeparator.pushPcm(item.pcm, item.sampleRate, item.channels, item.capturedAtMs);
  }
}

let vocalSeparatorWired = false;
async function ensureAiVocalSeparatorReady(prefillHistory = false): Promise<void> {
  if (!vocalSeparatorWired) {
    vocalSeparatorWired = true;
    vocalSeparator.on('instrumental', (evt: SeparatedInstrumentalEvent) => {
      if (!isRunning || isPaused || isSwitchingApp || !playbackController.getSettings().removeVoiceOnly) return;
      const gain = playbackController.getBgmGain();
      if (gain <= 0.01) return;
      sendToUI('audio:bgm', {
        pcmFloat32: evt.pcmFloat32,
        sampleRate: evt.sampleRate,
        channels: evt.channels,
        gain,
        capturedAtMs: evt.capturedAtMs,
      });
    });
    vocalSeparator.on('overloaded', (info: { avgInferMs: number }) => {
      if (!isRunning || !playbackController.getSettings().removeVoiceOnly) return;
      console.warn(
        `[VocalAI] Inference overloaded (${info.avgInferMs}ms/hop) — switching to Mute mode to protect sync.`
      );
      playbackController.setSoundMode('mute');
      syncNativeMuteFromPlayback();
      vocalSeparator.stop();
      emitToast(
        'warn',
        'Switched to Mute mode to keep video smooth (AI BGM exceeded device capacity).'
      );
      broadcastState();
    });
    vocalSeparator.on('error', (err: Error) => {
      emitToast('error', `AI Vocal Separator error: ${err.message}`);
    });
  }

  if (vocalSeparator.isReady()) {
    if (prefillHistory) prefillVocalSeparatorFromRecentTap();
    return;
  }

  let lastNotifiedPct = -10;
  try {
    const info = await vocalSeparator.ensureStarted((pct) => {
      if (pct < 100 && pct - lastNotifiedPct >= 15) {
        lastNotifiedPct = pct;
        emitToast('info', `Downloading AI vocal model (UVR-MDX-NET)… ${pct}%`);
      }
    });
    console.log(`[VocalAI] Ready | provider=${info.provider} | load=${info.loadMs}ms`);
    if (info.loadMs > 0) {
      emitToast('info', `AI Vocal Separator ready (${info.provider.toUpperCase()}).`);
    }
    if (playbackController.getSettings().removeVoiceOnly) {
      prefillVocalSeparatorFromRecentTap();
    }
  } catch (err) {
    // Ignore benign stop/cancel rejections when the user stopped or already switched out of BGM mode
    if (!isRunning || !playbackController.getSettings().removeVoiceOnly) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    emitToast('error', `AI Vocal Separator failed: ${msg}`);
    // Always fall back to Mute (never unmute raw speakers on AI failure!)
    playbackController.setSoundMode('mute');
    syncNativeMuteFromPlayback();
    broadcastState();
  }
}

// MARK: - IPC Handlers

function registerIpcHandlers(): void {
  ipcMain.handle('config:setTranslationServer', async (_e, params: ServerCredentials & { enabled: boolean }) => {
    if (isRunning || startingPersonal) throw new Error('Stop translation before changing providers.');
    const enabled = params?.enabled === true;
    if (!enabled && rooms.hasOwnedRoom()) {
      throw new Error('End your active room before switching connection mode.');
    }
    const origin = typeof params?.origin === 'string' ? params.origin.trim() : '';
    const token = typeof params?.token === 'string' ? params.token.trim() : '';
    let next = serverCredentials;
    if (origin || token) {
      const normalized = parseServerBaseUrl(origin);
      next = validateServerCredentials({ origin: normalized,
        token: token || (normalized === serverCredentials?.origin ? serverCredentials.token : '') });
    } else if (!enabled) {
      next = undefined;
    }
    if (enabled && !next) throw new Error('Enter the translation server address and access token.');
    await stopPipeline();
    serverCredentials = next;
    useServer = enabled;
    engineMode = enabled ? 'server' : 'local';
    saveSettings();
    broadcastState();
    if (!enabled && !isRunning && selectedPid !== null && selectedAppName !== null && hasValidSonioxKey()) {
      void prewarmForApp({ pid: selectedPid, appName: selectedAppName });
    }
  });
  ipcMain.handle('config:setRoomInvite', async (_e, params: { invite?: string; enabled: boolean }) => {
    if (isRunning || startingPersonal) throw new Error('Stop translation before changing connection mode.');
    const enabled = params?.enabled === true;
    if (enabled && rooms.hasOwnedRoom()) {
      throw new Error('End your active room before switching to Shared Audio.');
    }
    const rawInvite = typeof params?.invite === 'string' ? params.invite.trim() : '';
    if (rawInvite) {
      const parsed = readInvite(rawInvite);
      configuredRoomInvite = parsed;
      configuredRoomLanguages = [parsed.language];
      targetLanguage = parsed.language;
    } else if (enabled && !configuredRoomInvite) {
      throw new Error('Paste a valid room invite link.');
    }
    if (enabled) {
      await stopPipeline();
      engineMode = 'room';
      useServer = false;
      saveSettings();
      broadcastState();
    } else if (engineMode === 'room') {
      engineMode = serverCredentials && useServer ? 'server' : 'local';
      broadcastState();
    }
    return getRoomInviteSummary();
  });
  ipcMain.handle('rooms:getState', () => rooms.snapshot());
  ipcMain.handle('rooms:create', async (_e, language: unknown) => {
    if (isRunning || startingPersonal) throw new Error('Stop translation before creating a room.');
    if (!serverCredentials) throw new Error('Configure translation server access first.');
    if (!isSupportedLanguage(language)) {
      throw new Error('Select a supported language.');
    }
    await rooms.create(serverCredentials, [language], () => !isRunning && !startingPersonal);
    targetLanguage = language;
    useServer = true;
    engineMode = 'server';
    saveSettings();
    broadcastState();
    return rooms.snapshot();
  });
  ipcMain.handle('rooms:copyLink', () => {
    clipboard.writeText(rooms.link());
  });
  ipcMain.handle('rooms:end', async () => {
    if (activeRunMode === 'room-host' && isRunning) {
      await stopPipeline(true);
    }
    await rooms.endOwnedRoom();
    broadcastState();
  });
  ipcMain.handle('translator:getState', () => getStateSnapshot());

  ipcMain.handle(
    'config:rememberCapture',
    (_e, update: { app?: unknown; chromePreset?: unknown; zoomPreset?: unknown; browserTabUrl?: unknown }) =>
      rememberCapture(update),
  );

  const appIconCache = new Map<string, string | null>();
  ipcMain.handle('apps:list', async () => {
    const fetchedWithIcons = appIconCache.size === 0;
    let all = await processTap.listAudioApps({ includeIcons: fetchedWithIcons });
    let loadedIcons = fetchedWithIcons;
    const needsIcons = all.some((a) => a.bundleId && !appIconCache.has(a.bundleId));
    if (needsIcons && !loadedIcons) {
      all = await processTap.listAudioApps({ includeIcons: true });
      loadedIcons = true;
    }
    for (const appInfo of all) {
      if (appInfo.bundleId) {
        if (loadedIcons) {
          appIconCache.set(appInfo.bundleId, appInfo.iconDataUrl ?? null);
        } else if (appIconCache.has(appInfo.bundleId)) {
          appInfo.iconDataUrl = appIconCache.get(appInfo.bundleId) ?? null;
        }
      }
    }
    const remembered = findRememberedApp(all, capturePreferences.lastApp);
    return {
      apps: all,
      remembered,
    };
  });

  ipcMain.handle(
    'video:resolveWindowForApp',
    async (_e, params: { pid: number; appName: string; windowIds?: number[] }) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['window'],
          thumbnailSize: { width: 1, height: 1 },
        });

        const validSources = sources.filter((s) => {
          const lower = s.name.toLowerCase();
          return (
            s.name.trim().length > 0 &&
            lower !== 'live translate' &&
            lower !== 'live translator hud' &&
            lower !== 'lip-sync delayed video'
          );
        });

        if (Array.isArray(params.windowIds) && params.windowIds.length > 0) {
          for (const winId of params.windowIds) {
            const prefix = `window:${winId}:`;
            const exact = validSources.find((s) => s.id.startsWith(prefix));
            if (exact) {
              return { id: exact.id, name: exact.name };
            }
          }
        }

        const needle = (params.appName || '').toLowerCase();
        if (needle) {
          const byName = validSources.find((s) => s.name.toLowerCase().includes(needle));
          if (byName) {
            return { id: byName.id, name: byName.name };
          }
        }

        return null;
      } catch (err) {
        emitToast(
          'error',
          `Screen capture failed: ${err instanceof Error ? err.message : String(err)}`
        );
        return null;
      }
    }
  );

  const resolveBrowserExtensionKeyPath = (): string => {
    if (!app.isPackaged) {
      return path.resolve(__dirname, '../extensions/youtube-player/local.json');
    }
    const bundledDir = path.resolve(__dirname, '../extensions/youtube-player');
    const userExtDir = path.join(app.getPath('userData'), 'extensions', 'youtube-player');
    fs.mkdirSync(userExtDir, { recursive: true });
    if (fs.existsSync(bundledDir)) {
      fs.cpSync(bundledDir, userExtDir, {
        recursive: true,
        force: true,
        filter: (src) => path.basename(src) !== 'local.json',
      });
    }
    const keyFile = path.join(userExtDir, 'local.json');
    if (!fs.existsSync(keyFile)) {
      fs.writeFileSync(keyFile, JSON.stringify({ key: randomBytes(32).toString('hex') }), {
        mode: 0o600,
      });
    }
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch {
      // Ignore chmod errors on filesystems that don't support POSIX modes
    }
    return keyFile;
  };

  const readBrowserBridgeKey = (): Buffer => {
    const { key } = JSON.parse(fs.readFileSync(resolveBrowserExtensionKeyPath(), 'utf8'));
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
      throw new Error('Rebuild the app to configure the local browser video connection.');
    }
    return Buffer.from(key, 'hex');
  };

  const enrichBrowserTabs = (tabState: ReturnType<YoutubeCapture['getTabState']>) => {
    const browsers = { ...tabState.browsers };
    for (const bundleId of Object.values(BROWSER_PRESET_BUNDLE_IDS)) {
      const bState = browsers[bundleId];
      if (!bState) continue;
      const savedUrl = capturePreferences.browserTabUrls[bundleId];
      const matched = bState.extensionConnected
        ? findRememberedBrowserTab(bState.tabs, savedUrl)
        : null;
      browsers[bundleId] = { ...bState, rememberedTabId: matched?.id ?? null };
    }
    return { ...tabState, browsers };
  };

  const emitBrowserTabs = (tabState: ReturnType<YoutubeCapture['getTabState']>) => {
    sendToUI('video:browserTabs', enrichBrowserTabs(tabState));
    // In Stick to Video mode, if the user switches to a different active audible Chrome/Edge tab
    // (e.g. opens a YouTube Short in a new tab), automatically follow that tab so the overlay snaps
    // onto the new video instead of staying hidden on the backgrounded tab.
    if (viewMode === 'sticky' && isRunning && !isPaused) {
      const bState = tabState.browsers[tabState.activeBrowser];
      const currentSelected =
        bState.selectedTabId !== null
          ? bState.tabs.find((t) => t.id === bState.selectedTabId)
          : null;
      if (!currentSelected || !currentSelected.active) {
        const activeAudible = bState.tabs.find(
          (t) => t.active && t.audible && t.id !== bState.selectedTabId,
        );
        const now = Date.now();
        if (activeAudible && now - lastAutoFollowTabAtMs >= 1200) {
          lastAutoFollowTabAtMs = now;
          youtubeCapture.selectTab(activeAudible.id, tabState.activeBrowser);
        }
      }
    }
  };

  const parseBrowser = (raw: unknown): SupportedBrowserBundleId | undefined =>
    typeof raw === 'string' && isSupportedBrowserBundleId(raw) ? raw : undefined;

  const onBrowserGeometry = (geometry: BrowserVideoGeometry | null) => {
    const prev = latestBrowserGeometry;
    latestBrowserGeometry = geometry;
    // Briefly reveal the in-video HUD bar when attaching to a new tab or when video geometry
    // changes significantly (e.g. switching from 16:9 YouTube watch to a 9:16 YouTube Short).
    if (viewMode === 'sticky' && isRunning && geometry?.visible && geometry.videoRect) {
      const switchedTab = !prev || !prev.visible || prev.tabId !== geometry.tabId;
      const resizedMarkedly =
        prev?.videoRect &&
        (Math.abs(prev.videoRect.width - geometry.videoRect.width) > 100 ||
          Math.abs(prev.videoRect.height - geometry.videoRect.height) > 100);
      if (switchedTab || resizedMarkedly) {
        stickyIntroUntilMs = Date.now() + 2200;
      }
    }
    updateStickyOverlay();
  };

  ipcMain.handle('video:ensureBrowserBridge', async (_e, params?: { browser?: unknown }) => {
    const browser = parseBrowser(params?.browser);
    if (!youtubeCapture.isListening()) {
      await youtubeCapture.start(
        readBrowserBridgeKey(),
        videoLimits(),
        () => {},
        () => {},
        emitBrowserTabs,
        false,
        browser ?? BROWSER_PRESET_BUNDLE_IDS.chrome,
        onBrowserGeometry,
      );
    } else {
      youtubeCapture.updateCallbacks({ onTabs: emitBrowserTabs, onGeometry: onBrowserGeometry });
      youtubeCapture.requestTabs(browser);
    }
    return enrichBrowserTabs(youtubeCapture.getTabState(browser));
  });

  ipcMain.handle(
    'video:startYoutube',
    async (_e, params: { pid: number; runId: number; browser?: unknown; tabId?: number }) => {
      const seq = sessionSeq;
      const pSeq = pauseSeq;
      if (!isRunning || isPaused || params.pid !== selectedPid || !Number.isSafeInteger(params.runId)) {
        throw new Error('The translation source is no longer active.');
      }
      const browser = parseBrowser(params.browser) ?? BROWSER_PRESET_BUNDLE_IDS.chrome;
      const active = () =>
        isRunning && !isPaused && seq === sessionSeq && pSeq === pauseSeq && selectedPid === params.pid;
      const onFrame = (frame: NativeVideoFrame) => {
        if (active()) sendToUI('video:youtubeFrame', { runId: params.runId, frame });
      };
      const onStatus = (status: Parameters<Parameters<YoutubeCapture['start']>[3]>[0]) => {
        if (active()) sendToUI('video:youtubeStatus', { runId: params.runId, status });
      };
      if (!youtubeCapture.isListening()) {
        await youtubeCapture.start(
          readBrowserBridgeKey(),
          videoLimits(),
          onFrame,
          onStatus,
          emitBrowserTabs,
          true,
          browser,
          onBrowserGeometry,
        );
        if (!active()) {
          youtubeCapture.setAcceptFrames(false);
          throw new Error('The translation source is no longer active.');
        }
      } else {
        youtubeCapture.updateCallbacks({
          onFrame,
          onStatus,
          onTabs: emitBrowserTabs,
          onGeometry: onBrowserGeometry,
        });
        youtubeCapture.setActiveBrowser(browser);
        youtubeCapture.setAcceptFrames(true);
      }
      if (typeof params.tabId === 'number' && Number.isSafeInteger(params.tabId) && params.tabId > 0) {
        youtubeCapture.selectTab(params.tabId, browser);
      }
      activeNativeCapturePid = null;
      activeNativeCaptureWindowId = null;
      setNativeContentRect(null);
      syncStickyOverlayTracking();
      return enrichBrowserTabs(youtubeCapture.getTabState(browser));
    },
  );

  ipcMain.handle('video:selectBrowserTab', (_e, params: { browser?: unknown; tabId: number }) => {
    if (!isRunning || !Number.isSafeInteger(params?.tabId) || params.tabId <= 0) return false;
    return youtubeCapture.selectTab(params.tabId, parseBrowser(params.browser));
  });

  ipcMain.handle('video:refreshBrowserTabs', (_e, params?: { browser?: unknown }) => {
    const browser = parseBrowser(params?.browser);
    youtubeCapture.requestTabs(browser);
    return enrichBrowserTabs(youtubeCapture.getTabState(browser));
  });

  ipcMain.handle('video:stopYoutube', (_e, params?: { keepBridge?: boolean; browser?: unknown }) => {
    if (params?.keepBridge) {
      youtubeCapture.stopTab(parseBrowser(params.browser));
      youtubeCapture.setAcceptFrames(false);
    } else {
      youtubeCapture.stop();
    }
  });

  ipcMain.handle('video:listZoomWindows', async (_e, pid: number) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return { windows: [], sharedScreenWindowId: null };
    }
    const raw = await listAppWindows(pid);
    const shared = pickZoomSharedScreenWindow(raw);
    return {
      windows: sortZoomWindowsForMenu(raw),
      sharedScreenWindowId: shared?.windowId ?? null,
    };
  });

  ipcMain.handle(
    'video:startNative',
    async (
      _e,
      params: { pid: number; windowId?: number; requireWindow?: boolean; detectContentRect?: boolean }
    ) => {
      const seq = sessionSeq;
      const pSeq = pauseSeq;
      if (!isRunning || isPaused) {
        throw new Error('The translation source is no longer active.');
      }
      nativeVideoCapture.removeAllListeners('frame');
      nativeVideoCapture.removeAllListeners('contentRect');
      nativeVideoCapture.removeAllListeners('error');
      nativeVideoCapture.removeAllListeners('close');
      setNativeContentRect(null);

      nativeVideoCapture.once('close', () => {
        if (seq === sessionSeq && pSeq === pauseSeq) {
          activeNativeCapturePid = null;
          activeNativeCaptureWindowId = null;
          setNativeContentRect(null);
          if (viewMode === 'sticky' && isRunning && !isPaused) {
            syncStickyOverlayTracking();
          }
          if (
            isRunning &&
            !isPaused &&
            params.requireWindow &&
            typeof params.windowId === 'number' &&
            params.windowId > 0
          ) {
            sendToUI('video:windowClosed', params.windowId);
          }
        }
      });

      nativeVideoCapture.on('frame', (frame: NativeVideoFrame) => {
        if (!isRunning || isPaused || seq !== sessionSeq || pSeq !== pauseSeq) return;
        sendToUI('video:nativeFrame', {
          data: frame.data,
          timestampUs: frame.timestampUs,
          isKeyFrame: frame.isKeyFrame,
          capturedAtMs: frame.capturedAtMs,
        });
      });

      nativeVideoCapture.on('contentRect', (rect: NativeContentRect) => {
        if (!isRunning || isPaused || seq !== sessionSeq || pSeq !== pauseSeq) return;
        setNativeContentRect(rect);
        if (viewMode === 'sticky') {
          updateStickyOverlay();
        }
      });

      nativeVideoCapture.on('error', (err: Error) => {
        if (seq === sessionSeq && pSeq === pauseSeq) {
          emitToast('error', `Video relay error: ${err.message}`);
        }
      });

      const meta = await nativeVideoCapture.startCapture(params.pid, {
        ...videoLimits(),
        windowId: params.windowId,
        requireWindow: params.requireWindow,
        detectContentRect: params.detectContentRect,
      });
      if (!isRunning || isPaused || seq !== sessionSeq || pSeq !== pauseSeq) {
        await nativeVideoCapture.stopCapture();
        throw new Error('Native video start cancelled.');
      }
      latestBrowserGeometry = null;
      activeNativeCapturePid = params.pid;
      activeNativeCaptureWindowId = meta.windowId > 0 ? meta.windowId : null;
      if (viewMode === 'sticky') {
        syncStickyOverlayTracking();
      }
      return meta;
    }
  );

  ipcMain.handle('video:stopNative', async () => {
    await nativeVideoCapture.stopCapture();
    if (!isPaused) {
      activeNativeCapturePid = null;
      activeNativeCaptureWindowId = null;
      setNativeContentRect(null);
      if (viewMode === 'sticky' && isRunning) {
        syncStickyOverlayTracking();
      }
    }
  });

  ipcMain.handle('window:setSyncMode', (_e, enabled: boolean) => {
    if (enabled && viewMode === 'sticky') return;
    applyViewMode(enabled ? 'cinema' : 'audio');
  });

  ipcMain.handle('window:setViewMode', (_e, mode: ViewMode) => {
    if (mode !== 'cinema' && mode !== 'sticky' && mode !== 'audio') return viewMode;
    applyViewMode(mode);
    return viewMode;
  });

  ipcMain.handle(
    'translator:prewarm',
    async (_e, params: { pid: number; appName: string }) => {
      await prewarmForApp(params);
    }
  );

  ipcMain.handle(
    'translator:switchApp',
    async (_e, params: { pid: number; appName: string }) => {
      await switchActiveApp(params);
    }
  );

  ipcMain.handle(
    'translator:start',
    async (_e, params: { pid: number; appName: string; targetLanguage: SupportedLanguage }) => {
      await startPipeline(params);
    }
  );

  ipcMain.handle('translator:stop', async () => {
    await stopPipeline(true);
  });

  ipcMain.handle('translator:setPaused', async (_e, paused: boolean) => {
    if (!isRunning) return false;
    if (pauseTransitioning) return isPaused;
    pauseTransitioning = true;
    try {
      if (paused) {
        await pausePipeline();
      } else {
        await resumePipeline();
      }
      return isPaused;
    } finally {
      pauseTransitioning = false;
    }
  });

  ipcMain.handle('translator:setTargetLanguage', async (_e, nextLang: SupportedLanguage) => {
    const normalized = isSupportedLanguage(nextLang) ? nextLang : DEFAULT_TARGET_LANGUAGE;
    if (targetLanguage === normalized) return targetLanguage;
    const prevLang = targetLanguage;
    const seq = ++langSwitchSeq;
    const startSession = sessionSeq;
    if (engineMode === 'server' && rooms.hasOwnedRoom()) {
      const ownedLang = rooms.snapshot().ownedLanguage;
      if (ownedLang && ownedLang !== normalized) {
        return targetLanguage;
      }
    }
    if (engineMode === 'room' && configuredRoomInvite) {
      if (configuredRoomLanguages.length > 0 && !configuredRoomLanguages.includes(normalized)) {
        return targetLanguage;
      }
      targetLanguage = normalized;
      configuredRoomInvite = { ...configuredRoomInvite, language: normalized };
      if (isRunning && activeRunMode === 'room' && !isPaused) {
        rooms.select(normalized);
      }
      broadcastState();
      return targetLanguage;
    }
    targetLanguage = normalized;
    saveSettings();
    broadcastState();
    if (pipeline) {
      try {
        await pipeline.setTargetLanguage(targetLanguage);
      } catch (err) {
        if (seq === langSwitchSeq && startSession === sessionSeq && isRunning) {
          targetLanguage = prevLang;
          saveSettings();
          emitToast('error', `Language switch failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    broadcastState();
    return targetLanguage;
  });

  ipcMain.handle(
    'audio:setSoundMode',
    async (_e, mode: 'mute' | 'bgm', bgmVolume?: number) => {
      const settings = playbackController.setSoundMode(mode, bgmVolume);
      saveSettings();
      syncNativeMuteFromPlayback();
      broadcastState();
      if (settings.removeVoiceOnly) {
        if (!isPaused) {
          vocalSeparator.cancelIdleUnload();
          void ensureAiVocalSeparatorReady(true);
        }
      } else if (isRunning) {
        vocalSeparator.reset();
        // Keep worker warm 30s for instant toggle-back, then reclaim ~400-500 MB RAM automatically
        vocalSeparator.scheduleIdleUnload(30_000);
      } else {
        vocalSeparator.stop();
      }
      return settings;
    }
  );

  ipcMain.handle('audio:setOriginalMuted', (_e, muted: boolean) => {
    const settings = playbackController.setOriginalMuted(muted);
    saveSettings();
    if (!settings.removeVoiceOnly) {
      if (isRunning) {
        vocalSeparator.reset();
        vocalSeparator.scheduleIdleUnload(30_000);
      } else {
        vocalSeparator.stop();
      }
    }
    syncNativeMuteFromPlayback();
    broadcastState();
    return settings;
  });

  ipcMain.handle('audio:setRemoveVoiceOnly', async (_e, enabled: boolean) => {
    const settings = playbackController.setRemoveVoiceOnly(enabled);
    saveSettings();
    syncNativeMuteFromPlayback();
    broadcastState();
    if (enabled) {
      if (!isPaused) {
        vocalSeparator.cancelIdleUnload();
        void ensureAiVocalSeparatorReady(true);
      }
    } else if (isRunning) {
      // Keep CoreML worker warm 30s for instant toggle-back, then unload to reclaim RAM!
      vocalSeparator.reset();
      vocalSeparator.scheduleIdleUnload(30_000);
    } else {
      vocalSeparator.stop();
    }
    return settings;
  });

  ipcMain.handle('audio:setOriginalVolume', (_e, volume: number) => {
    const settings = playbackController.setOriginalVolume(volume);
    scheduleSaveSettings();
    syncNativeMuteFromPlayback();
    broadcastState();
    return settings;
  });

  ipcMain.handle('audio:setPlayTranslatedVoice', (_e, enabled: boolean) => {
    const settings = playbackController.setPlayTranslatedVoice(enabled);
    pipeline?.setTtsEnabled(enabled);
    syncCinemaOriginalVoice();
    if (!enabled) {
      sendToUI('audio:interrupted');
    }
    broadcastState();
    return settings;
  });

  ipcMain.on('audio:setBacklogSpeedBoost', (_e, boost: boolean) => {
    if (!pipeline || !isRunning) return;
    if (boost) {
      const base = sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED;
      pipeline.setRuntimeSpeedOverride(clampTtsSpeed(Math.max(base, 1.3)));
    } else {
      pipeline.setRuntimeSpeedOverride(null);
    }
  });

  ipcMain.handle('audio:setMultiSpeakerVoices', async (_e, enabled: boolean) => {
    const next = Boolean(enabled);
    sonioxConfig.multiSpeakerVoices = next;
    saveSettings();
    if (pipeline) {
      try {
        await pipeline.updateConfig({ multiSpeakerVoices: next });
      } catch (err) {
        emitToast('error', `Multi-speaker update failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    broadcastState();
    return next;
  });

  ipcMain.handle(
    'config:setCredentials',
    async (
      _e,
      params: {
        apiKey?: string;
        ttsSpeed?: number;
        translationTerms?: TranslationTerm[];
      }
    ) => {
      const prevKey = (sonioxConfig.apiKey || '').trim();
      const prevTermsKey = JSON.stringify(normalizeTranslationTerms(sonioxConfig.translationTerms));

      if (typeof params.apiKey === 'string' && params.apiKey.trim()) {
        sonioxConfig.apiKey = params.apiKey.trim();
      }
      if (typeof params.ttsSpeed === 'number' && Number.isFinite(params.ttsSpeed)) {
        sonioxConfig.ttsSpeed = clampTtsSpeed(params.ttsSpeed);
      }
      if (params.translationTerms !== undefined) {
        sonioxConfig.translationTerms = normalizeTranslationTerms(params.translationTerms);
      }

      const keyChanged =
        JSON.stringify(normalizeTranslationTerms(sonioxConfig.translationTerms)) !== prevTermsKey ||
        (sonioxConfig.apiKey || '').trim() !== prevKey;

      saveSettings();

      if (pipeline) {
        try {
          await pipeline.updateConfig(sonioxConfig);
        } catch (err) {
          emitToast('error', `Failed to apply settings: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else if (!isRunning && engineMode === 'local' && keyChanged && selectedPid !== null && selectedAppName !== null && hasValidSonioxKey()) {
        void prewarmForApp({ pid: selectedPid, appName: selectedAppName });
      }

      broadcastState();

      return {
        hasCredentials: hasPersonalCredentials(),
        providerLabel: getProviderLabel(),
      };
    }
  );

  ipcMain.handle('window:togglePin', () => {
    isPinned = !isPinned;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(isPinned, process.platform === 'darwin' ? 'floating' : 'normal');
    }
    broadcastState();
    return { pinned: isPinned };
  });

  ipcMain.handle('usage:getSnapshot', (): UsageSnapshot | null => {
    return usageTracker ? usageTracker.getSnapshot() : null;
  });

  ipcMain.handle('usage:resetAll', (): UsageSnapshot | null => {
    if (!usageTracker) return null;
    usageTracker.resetAll();
    const snap = usageTracker.getSnapshot();
    sendToUI('translator:usage', snap);
    return snap;
  });

  ipcMain.handle('usage:openBilling', async () => {
    await shell.openExternal('https://console.soniox.com');
  });
}

// MARK: - Global Hotkeys

function registerShortcuts(): void {
  globalShortcut.register('CommandOrControl+Shift+M', () => {
    const current = playbackController.getSettings();
    if (current.originalMuted) {
      playbackController.setSoundMode('bgm');
      saveSettings();
      syncNativeMuteFromPlayback();
      broadcastState();
      if (!isPaused) {
        vocalSeparator.cancelIdleUnload();
        void ensureAiVocalSeparatorReady(true);
      }
    } else {
      playbackController.setSoundMode('mute');
      saveSettings();
      if (isRunning) {
        vocalSeparator.reset();
        vocalSeparator.scheduleIdleUnload(30_000);
      } else {
        vocalSeparator.stop();
      }
      syncNativeMuteFromPlayback();
      broadcastState();
    }
  });

  globalShortcut.register('CommandOrControl+Shift+T', () => {
    if (isRunning) {
      void stopPipeline(true).catch((err) => {
        emitToast('error', `Stop failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (!startingPersonal && !hotkeyStartInFlight) {
      hotkeyStartInFlight = true;
      void (async () => {
        const available = await processTap.listAudioApps({ includeIcons: false });
        if (isRunning || startingPersonal) return;
        const source =
          available.find((a) => a.pid === selectedPid) ??
          findRememberedApp(available, capturePreferences.lastApp);
        if (!source) {
          if (engineMode === 'room' && viewMode === 'audio') {
            await startPipeline({ pid: 0, appName: 'Shared audio', targetLanguage });
            return;
          }
          emitToast('warn', 'Open your audio source or choose another app.');
          return;
        }
        rememberCapture({ app: source });
        await startPipeline({ pid: source.pid, appName: source.name, targetLanguage });
      })()
        .catch((err) => emitToast('error', err instanceof Error ? err.message : String(err)))
        .finally(() => {
          hotkeyStartInFlight = false;
        });
    }
  });

  if (process.platform === 'darwin') {
    globalShortcut.register('CommandOrControl+Shift+O', () => {
      applyViewMode(viewMode === 'sticky' ? 'cinema' : 'sticky');
    });
  }
}

// MARK: - Safety Fail-Safe Exit Hooks (NEVER leave user's Chrome/Zoom/VLC muted!)

function emergencyFailSafeCleanup(): void {
  try {
    rooms.leave();
  } catch {
    // Best-effort fail-safe restore
  }
  try {
    processTap.emergencyRestoreSync();
  } catch {
    // Best-effort fail-safe restore
  }
  try {
    stopStickyOverlayTracking(true);
  } catch {
    // Ignore
  }
  try {
    nativeVideoCapture.emergencyStopSync();
  } catch {
    // Ignore
  }
  try {
    youtubeCapture.stop();
  } catch {
    // Ignore
  }
  try {
    pipeline?.stop();
  } catch {
    // Ignore
  }
  try {
    vocalSeparator.stop();
  } catch {
    // Ignore
  }
  try {
    usageTracker?.flushToDisk();
  } catch {
    // Ignore
  }
}

process.on('SIGINT', () => {
  emergencyFailSafeCleanup();
  process.exit(0);
});

process.on('SIGTERM', () => {
  emergencyFailSafeCleanup();
  process.exit(0);
});

process.on('SIGHUP', () => {
  emergencyFailSafeCleanup();
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error('[FailSafe] Uncaught exception, restoring original app audio:', err);
  emergencyFailSafeCleanup();
  process.exit(1);
});

process.on('exit', () => {
  emergencyFailSafeCleanup();
});

// MARK: - App Lifecycle

app.whenReady().then(() => {
  app.setName('Live Translator');
  if (process.platform === 'darwin' && app.dock) {
    const iconPath = resolveAppIconPath();
    if (fs.existsSync(iconPath)) {
      const iconImg = nativeImage.createFromPath(iconPath);
      if (!iconImg.isEmpty()) {
        app.dock.setIcon(iconImg);
      }
    }
    void app.dock.show();
  }
  loadSavedSettings();
  usageTracker = new UsageTracker(path.join(app.getPath('userData'), 'soniox-usage-stats.json'));
  registerIpcHandlers();
  createWindow();
  registerShortcuts();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (viewMode === 'sticky' && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible())) {
      applyViewMode('cinema');
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on('before-quit', () => {
  if (pendingSettingsSaveTimer) {
    saveSettings();
  }
  emergencyFailSafeCleanup();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  emergencyFailSafeCleanup();
});

app.on('window-all-closed', () => {
  emergencyFailSafeCleanup();
  app.quit();
});
