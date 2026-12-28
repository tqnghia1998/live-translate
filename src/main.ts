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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNativeBinaryAvailable } from './audio/appDiscovery';
import { PlaybackController } from './audio/playback';
import { ProcessAudioTap, ProcessTap, TapFormat } from './audio/processTap';
import { AudioResampler } from './audio/resampler';
import { SilenceGate } from './audio/vad';
import { AiVocalSeparator, SeparatedInstrumentalEvent } from './audio/vocalSeparator';
import {
  ActiveVoiceProvider,
  AUDIO_CONFIG,
  clampTtsSpeed,
  DEFAULT_TARGET_LANGUAGE,
  ELEVENLABS_CONFIG,
  GEMINI_CONFIG,
  isEndpointConfigured,
  isSupportedLanguage,
  isValidCartesiaApiKey,
  isValidElevenLabsApiKey,
  isValidElevenLabsVoiceId,
  isValidGeminiApiKey,
  isValidSonioxApiKey,
  normalizeApiBaseUrl,
  normalizeLanguageCode,
  normalizeTranslationTerms,
  resolveSonioxEndpointEnv,
  SONIOX_CONFIG,
  SUPPORTED_LANGUAGES,
  SupportedLanguage,
  TranslationMode,
  TranslationTerm,
  TtsProvider,
} from './config/constants';
import { GeminiLivePipeline } from './gemini/geminiLivePipeline';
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
  SonioxEndpointConfig,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslationPipelineLike,
} from './soniox/types';
import { UsageSnapshot, UsageTracker } from './soniox/usageTracker';
import { DesktopRooms, readInvite } from './share/desktopRooms';
import { parseServerBaseUrl, TOKEN_PATTERN, type ServerCredentials, type Speaking } from './share/protocol';
import { RemoteTranslationPipeline } from './share/remotePipeline';
import {
  listAppWindows,
  NativeVideoFrame,
  NativeWindowCapture,
  NativeWindowTracker,
  type ScreenBox,
  type TrackedWindowInfo,
} from './video/windowCapture';
import {
  computeFloatingBarBounds,
  computeStickyOverlayLayout,
  FULL_CROP,
  isCursorInBottomPeekZone,
  isCursorInTopBarZone,
  type NormalizedCrop,
} from './video/stickyOverlayMath';
import { pickZoomSharedScreenWindow, sortZoomWindowsForMenu } from './video/zoomWindows';
import { YoutubeCapture, type BrowserVideoGeometry } from './video/youtubeCapture';

type ViewMode = 'cinema' | 'sticky' | 'audio';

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
let startingPersonal = false;
let capturePreferences = readCapturePreferences(undefined);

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
    };
    if (!sonioxConfig.apiKey && typeof saved.apiKey === 'string' && saved.apiKey.trim()) {
      sonioxConfig.apiKey = saved.apiKey.trim();
    }
    if (
      !(process.env.TRANSLATION_MODE || '').trim() &&
      (saved.translationMode === 'modular' || saved.translationMode === 'gemini-sts')
    ) {
      sonioxConfig.translationMode = saved.translationMode;
    }
    if (
      !sonioxConfig.cartesiaApiKey &&
      typeof saved.cartesiaApiKey === 'string' &&
      saved.cartesiaApiKey.trim()
    ) {
      sonioxConfig.cartesiaApiKey = saved.cartesiaApiKey.trim();
    }
    if (
      !sonioxConfig.elevenLabsApiKey &&
      typeof saved.elevenLabsApiKey === 'string' &&
      saved.elevenLabsApiKey.trim()
    ) {
      sonioxConfig.elevenLabsApiKey = saved.elevenLabsApiKey.trim();
    }
    if (
      !(process.env.ELEVENLABS_BASE_URL || '').trim() &&
      typeof saved.elevenLabsBaseUrl === 'string' &&
      saved.elevenLabsBaseUrl.trim()
    ) {
      try {
        sonioxConfig.elevenLabsBaseUrl = normalizeApiBaseUrl(
          saved.elevenLabsBaseUrl,
          ELEVENLABS_CONFIG.DEFAULT_BASE_URL
        );
      } catch {}
    }
    if (
      !(process.env.ELEVENLABS_MODEL || '').trim() &&
      typeof saved.elevenLabsModel === 'string' &&
      saved.elevenLabsModel.trim()
    ) {
      sonioxConfig.elevenLabsModel = saved.elevenLabsModel.trim();
    }
    if (
      !(process.env.ELEVENLABS_VOICE_ID || '').trim() &&
      typeof saved.elevenLabsVoiceId === 'string' &&
      isValidElevenLabsVoiceId(saved.elevenLabsVoiceId)
    ) {
      sonioxConfig.elevenLabsVoiceId = saved.elevenLabsVoiceId.trim();
    }
    if (
      !sonioxConfig.geminiApiKey &&
      typeof saved.geminiApiKey === 'string' &&
      saved.geminiApiKey.trim()
    ) {
      sonioxConfig.geminiApiKey = saved.geminiApiKey.trim();
    }
    if (
      !(process.env.GEMINI_BASE_URL || '').trim() &&
      typeof saved.geminiBaseUrl === 'string' &&
      saved.geminiBaseUrl.trim()
    ) {
      try {
        sonioxConfig.geminiBaseUrl = normalizeApiBaseUrl(
          saved.geminiBaseUrl,
          GEMINI_CONFIG.DEFAULT_BASE_URL
        );
      } catch {}
    }
    if (
      !(process.env.GEMINI_MODEL || '').trim() &&
      typeof saved.geminiModel === 'string' &&
      saved.geminiModel.trim()
    ) {
      sonioxConfig.geminiModel = saved.geminiModel.trim();
    }
    if (
      !(process.env.GEMINI_VOICE || '').trim() &&
      typeof saved.geminiVoice === 'string' &&
      saved.geminiVoice.trim()
    ) {
      sonioxConfig.geminiVoice = saved.geminiVoice.trim();
    }
    if (
      !(process.env.TTS_PROVIDER || '').trim() &&
      (saved.ttsProvider === 'soniox' ||
        saved.ttsProvider === 'cartesia' ||
        saved.ttsProvider === 'elevenlabs')
    ) {
      sonioxConfig.ttsProvider = saved.ttsProvider;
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
      } catch { /* Ignore invalid settings. */ }
    }
    capturePreferences = readCapturePreferences(saved.capturePreferences);
  } catch {
    // Ignore corrupted settings file
  }
}

function saveSettings(): void {
  try {
    const file = getSettingsFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          translationMode: sonioxConfig.translationMode ?? 'modular',
          apiKey: sonioxConfig.apiKey || '',
          ttsProvider: sonioxConfig.ttsProvider ?? 'soniox',
          cartesiaApiKey: sonioxConfig.cartesiaApiKey || '',
          elevenLabsApiKey: sonioxConfig.elevenLabsApiKey || '',
          elevenLabsBaseUrl: sonioxConfig.elevenLabsBaseUrl || ELEVENLABS_CONFIG.DEFAULT_BASE_URL,
          elevenLabsModel: sonioxConfig.elevenLabsModel || ELEVENLABS_CONFIG.DEFAULT_MODEL,
          elevenLabsVoiceId: sonioxConfig.elevenLabsVoiceId || ELEVENLABS_CONFIG.DEFAULT_VOICE_ID,
          geminiApiKey: sonioxConfig.geminiApiKey || '',
          geminiBaseUrl: sonioxConfig.geminiBaseUrl || GEMINI_CONFIG.DEFAULT_BASE_URL,
          geminiModel: sonioxConfig.geminiModel || GEMINI_CONFIG.DEFAULT_MODEL,
          geminiVoice: sonioxConfig.geminiVoice || GEMINI_CONFIG.DEFAULT_VOICE,
          ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
          multiSpeakerVoices: sonioxConfig.multiSpeakerVoices !== false,
          translationTerms: normalizeTranslationTerms(sonioxConfig.translationTerms),
          targetLanguage,
          serverCredentials,
          useServer,
          capturePreferences,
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
const rooms = new DesktopRooms(
  (snapshot) => sendToUI('rooms:state', snapshot),
  () => sendToUI('rooms:reset'),
  (audio) => sendToUI('rooms:audio', audio),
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

function hasValidCredentials(): boolean {
  return isEndpointConfigured(sonioxConfig);
}

function hasValidSonioxKey(): boolean {
  return isValidSonioxApiKey(sonioxConfig.apiKey);
}

function hasPersonalCredentials() {
  return useServer ? !!serverCredentials : hasValidCredentials();
}

function validateServerCredentials(params: ServerCredentials): ServerCredentials {
  if (typeof params?.origin !== 'string' || typeof params?.token !== 'string' || !TOKEN_PATTERN.test(params.token.trim())) {
    throw new Error('Enter a valid server access token.');
  }
  return { origin: parseServerBaseUrl(params.origin), token: params.token.trim() };
}

function hasValidCartesiaKey(): boolean {
  return isValidCartesiaApiKey(sonioxConfig.cartesiaApiKey);
}

function hasValidElevenLabsKey(): boolean {
  return isValidElevenLabsApiKey(sonioxConfig.elevenLabsApiKey);
}

function hasValidGeminiKey(): boolean {
  return isValidGeminiApiKey(sonioxConfig.geminiApiKey);
}

function getEffectiveTranslationMode(): TranslationMode {
  return sonioxConfig.translationMode === 'gemini-sts' ? 'gemini-sts' : 'modular';
}

function getEffectiveTtsProvider(): TtsProvider {
  if (sonioxConfig.ttsProvider === 'elevenlabs' && hasValidElevenLabsKey()) return 'elevenlabs';
  if (sonioxConfig.ttsProvider === 'cartesia' && hasValidCartesiaKey()) return 'cartesia';
  return 'soniox';
}

function getActiveTtsProvider(): ActiveVoiceProvider {
  if (pipeline) return pipeline.getActiveTtsProvider();
  return getEffectiveTranslationMode() === 'gemini-sts' ? 'gemini-sts' : getEffectiveTtsProvider();
}

function getProviderLabel(): string {
  if (useServer) return 'Translation server';
  if (getEffectiveTranslationMode() === 'gemini-sts') return 'Gemini Live STS';
  const tts = getEffectiveTtsProvider();
  if (tts === 'elevenlabs') return 'Soniox + ElevenLabs';
  if (tts === 'cartesia') return 'Soniox + Cartesia';
  return 'Soniox';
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
    translationMode: getEffectiveTranslationMode(),
    ttsProvider: getEffectiveTtsProvider(),
    activeTtsProvider: getActiveTtsProvider(),
    hasCartesiaKey: hasValidCartesiaKey(),
    hasElevenLabsKey: hasValidElevenLabsKey(),
    elevenLabsBaseUrl: sonioxConfig.elevenLabsBaseUrl || ELEVENLABS_CONFIG.DEFAULT_BASE_URL,
    elevenLabsModel: sonioxConfig.elevenLabsModel || ELEVENLABS_CONFIG.DEFAULT_MODEL,
    elevenLabsVoiceId: sonioxConfig.elevenLabsVoiceId || '',
    hasGeminiKey: hasValidGeminiKey(),
    geminiBaseUrl: sonioxConfig.geminiBaseUrl || GEMINI_CONFIG.DEFAULT_BASE_URL,
    geminiModel: sonioxConfig.geminiModel || GEMINI_CONFIG.DEFAULT_MODEL,
    geminiVoice: sonioxConfig.geminiVoice || GEMINI_CONFIG.DEFAULT_VOICE,
    ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
    multiSpeakerVoices: sonioxConfig.multiSpeakerVoices !== false,
    translationTerms: normalizeTranslationTerms(sonioxConfig.translationTerms),
    hasApiKey: hasValidSonioxKey(),
    serverOrigin: serverCredentials?.origin ?? '',
    useServer,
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

    // 2. Bottom 56px hover -> peek YouTube's real play/seek/fullscreen bar underneath
    // (Skip while paused because the overlay canvas is already transparent and click-through.)
    const inBottomZone =
      !isPaused &&
      !inTopZone &&
      isCursorInBottomPeekZone(cursor, lastFullVisibleBounds, stickyHoverPeeking);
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

function emitOverlayLayoutToUI(payload: {
  visible: boolean;
  occluded: boolean;
  crop: NormalizedCrop;
  hoverPeeking: boolean;
  topBarVisible: boolean;
  floatingBarOnly: boolean;
  isFullscreen: boolean;
}): void {
  const json = JSON.stringify(payload);
  if (json === lastOverlayLayoutJson) return;
  lastOverlayLayoutJson = json;
  sendToUI('overlay:layout', payload);
}

function updateStickyOverlay(): void {
  const shouldTrack = viewMode === 'sticky' && isRunning;
  const layout = shouldTrack
    ? computeStickyOverlayLayout({
        browserGeometry: latestBrowserGeometry,
        trackedWindows: process.platform === 'darwin' ? latestTrackedWindows : null,
        hoverPeeking: isPaused ? false : stickyHoverPeeking,
      })
    : {
        visible: false,
        occluded: false,
        bounds: null,
        fullVisibleBounds: null,
        crop: FULL_CROP,
        isFullscreen: false,
        hoverPeeking: false,
      };

  // Fallback compact floating toolbar: if Sticky already hid mainWindow and the user switches tabs
  // (e.g. opens a YouTube Short in a new tab) or scrolls past the video while Chrome is still visible,
  // keep a sleek interactive HUD pill anchored at the top-center of Chrome so controls never disappear.
  // Use a 450ms grace delay after the last visible video frame so brief Resume / SPA tab re-injections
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

  const browserFullscreen = Boolean(
    latestBrowserGeometry?.isFullscreen || latestBrowserGeometry?.windowState === 'fullscreen',
  );
  const floatingFallback =
    fallbackEligible && msSinceVideo >= 450
      ? computeFloatingBarBounds(
          process.platform === 'darwin' ? latestTrackedWindows : null,
          latestBrowserGeometry?.windowBounds ?? null,
          browserFullscreen,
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

  emitOverlayLayoutToUI({
    visible: effectiveVisible,
    occluded: layout.occluded,
    crop: layout.crop,
    hoverPeeking: layout.hoverPeeking,
    topBarVisible,
    floatingBarOnly,
    isFullscreen: effectiveFullscreen,
  });
}

function syncStickyOverlayTracking(): void {
  if (viewMode === 'sticky' && isRunning && selectedPid && selectedPid > 0) {
    if (process.platform === 'darwin') {
      nativeWindowTracker.start(selectedPid, { ignorePid: process.pid, intervalMs: 33 });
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
    : getEffectiveTranslationMode() === 'gemini-sts'
      ? new GeminiLivePipeline({
          ...sonioxConfig,
          targetLanguage,
          ttsEnabled: playbackController.getSettings().playTranslatedVoice,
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
    // (server mode uses the shared server key; Cartesia is billed separately).
    if (!isRemote && !(next instanceof GeminiLivePipeline) && next.getActiveTtsProvider() === 'soniox') {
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

  next.on('fallback', (message: string) => {
    if (!isRemote) {
      sonioxConfig.ttsProvider = 'soniox';
      saveSettings();
    }
    emitToast('warn', message);
    broadcastState();
  });

  next.on('error', (err: Error) => {
    if (isRemote) {
      if (pipeline !== next) return;
      emitToast('error', err.message);
      void stopPipeline();
    } else {
      const prefix = next instanceof GeminiLivePipeline ? 'Gemini Live error' : 'Translation error';
      emitToast('error', `${prefix}: ${err.message}`);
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
  rooms.sourceChanged(params.pid);
  selectedPid = params.pid;
  selectedAppName = params.appName;
  broadcastState();

  if (useServer || !hasValidCredentials() || isRunning || rooms.isJoined()) {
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

async function attachAudioTapToApp(pid: number, appName: string): Promise<void> {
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
    `[AudioTap] Started | app=${appName} (pid=${pid}) | muted=${tapFormat.muted} | tappedPids=${JSON.stringify(tapFormat.tappedPids)} | out=${tapFormat.outputDeviceName ?? 'default'}`
  );
  // Sync native tap mute only if UI toggled while startCapture was initializing
  if (tapFormat.muted !== playbackController.shouldNativeTapMute()) {
    syncNativeMuteFromPlayback();
  }

  // Wire resampler (48kHz/44.1kHz stereo -> 16kHz 16-bit mono 20ms/640B) + VAD/onset probe
  resampler = new AudioResampler({
    inputSampleRate: tapFormat.sampleRate,
    inputChannels: tapFormat.channels,
    inputFormat: tapFormat.format,
    outputSampleRate: AUDIO_CONFIG.INPUT_SAMPLE_RATE,
    frameSamples: AUDIO_CONFIG.FRAME_SAMPLES,
  });
  silenceGate = new SilenceGate({
    continuousMode: playbackController.getSettings().continuousStream,
  });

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
    resampler = new AudioResampler({
      inputSampleRate: fmt.sampleRate,
      inputChannels: fmt.channels,
      inputFormat: fmt.format,
      outputSampleRate: AUDIO_CONFIG.INPUT_SAMPLE_RATE,
      frameSamples: AUDIO_CONFIG.FRAME_SAMPLES,
    });
    recentTapChunks = [];
  });

  processTap.on('pcm', (rawChunk: Buffer) => {
    if (!isRunning || isSwitchingApp || !resampler || !silenceGate || !pipeline) return;

    const chunkNowMs = Date.now();
    const bgmGain = playbackController.getBgmGain();
    const aiReady = vocalSeparator.isReady();
    // Only keep rolling prefill history when BGM isn't actively streaming through the warm worker
    if (currentTapFormat && currentTapFormat.format === 'f32le' && !(bgmGain > 0 && aiReady)) {
      const perfNow = performance.now();
      recentTapChunks.push({
        pcm: Buffer.from(rawChunk),
        sampleRate: currentTapFormat.sampleRate,
        channels: currentTapFormat.channels,
        capturedAtMs: chunkNowMs,
        capturedPerfMs: perfNow,
      });
      const cutoffPerf = perfNow - RECENT_TAP_WINDOW_MS;
      while (recentTapChunks.length > 0 && recentTapChunks[0].capturedPerfMs < cutoffPerf) {
        recentTapChunks.shift();
      }
    }

    // Cinema Mode raw-voice same-language passthrough: batch raw tapped audio every ~60ms
    // so when the speaker already speaks the target language (e.g. English intro when target=EN),
    // bg-audio-worklet.js crossfades cleanly to their real delayed voice at exact 0ms lip-sync!
    if (cinemaOriginalVoice && currentTapFormat) {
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
          sampleRate: currentTapFormat.sampleRate,
          channels: currentTapFormat.channels,
          format: currentTapFormat.format,
          endWallMs: chunkNowMs,
        });
      }
    }

    // AI Neural Vocal Separation (BGM mode):
    // native tap silences speakers while the AI worker extracts clean instrumental BGM/SFX.
    if (bgmGain > 0 && currentTapFormat && currentTapFormat.format === 'f32le' && aiReady) {
      vocalSeparator.pushPcm(
        rawChunk,
        currentTapFormat.sampleRate,
        currentTapFormat.channels,
        chunkNowMs
      );
    }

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
    await attachAudioTapToApp(params.pid, params.appName);
    if (!isRunning || isPaused || seq !== switchAppSeq || startSession !== sessionSeq || startPause !== pauseSeq) {
      // Stop or Pause happened while attaching -> never leave the newly tapped app muted!
      // If a newer switch or resumed session now owns processTap, leave its tap alone.
      if (!isRunning || isPaused) {
        await processTap.stopCapture().catch(() => {});
      }
      return;
    }
    latestBrowserGeometry = null;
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
    await startPersonalPipeline(params);
  } finally {
    startingPersonal = false;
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
    await attachAudioTapToApp(params.pid, params.appName);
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
  isRunning = false;
  isPaused = false;
  latestBrowserGeometry = null;
  stopStickyOverlayTracking(false);
  if (viewMode === 'sticky') {
    applyViewMode('cinema');
  }
  youtubeCapture.stopTab();
  youtubeCapture.setAcceptFrames(false);
  switchAppSeq++;
  isSwitchingApp = false;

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
  const requirePersonalStopped = () => {
    if (isRunning || startingPersonal) throw new Error('Stop personal translation before joining a room.');
  };
  ipcMain.handle('config:setTranslationServer', async (_e, params: ServerCredentials & { enabled: boolean }) => {
    if (isRunning || startingPersonal) throw new Error('Stop personal translation before changing providers.');
    const enabled = params?.enabled === true;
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
    saveSettings();
    broadcastState();
  });
  ipcMain.handle('rooms:getState', () => rooms.snapshot());
  ipcMain.handle('rooms:create', async (_e, languages: unknown) => {
    requirePersonalStopped();
    if (!serverCredentials) throw new Error('Configure translation server access first.');
    if (!Array.isArray(languages) || !languages.length || languages.length > SUPPORTED_LANGUAGES.length || !languages.every(isSupportedLanguage)) {
      throw new Error('Select at least one supported language.');
    }
    await rooms.create(serverCredentials, languages, () => !isRunning && !startingPersonal);
  });
  ipcMain.handle('rooms:join', (_e, invite: string) => {
    requirePersonalStopped();
    if (typeof invite !== 'string') throw new Error('Invalid room invitation.');
    rooms.join(readInvite(invite));
  });
  ipcMain.handle('rooms:select', (_e, language: SupportedLanguage) => {
    requirePersonalStopped();
    rooms.select(language);
  });
  ipcMain.handle('rooms:leave', () => rooms.leave());
  ipcMain.handle('rooms:copy', (_e, role: 'listen' | 'publish') => clipboard.writeText(rooms.link(role)));
  ipcMain.handle('rooms:volunteer', async (_e, params: { pid: number; speaking: Speaking; consent: boolean }) => {
    requirePersonalStopped();
    if (params?.consent !== true || !Number.isSafeInteger(params.pid) || params.pid < 1 ||
        (params.speaking !== 'listen-only' && params.speaking !== 'target-language')) {
      throw new Error('Choose the call app and confirm consent.');
    }
    await rooms.optIn(params.pid, params.speaking);
  });
  ipcMain.handle('rooms:withdraw', () => rooms.withdraw());
  ipcMain.handle('rooms:command', async (_e, action: 'end' | 'handoff') => {
    if (action === 'end' || action === 'handoff') await rooms.command(action);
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

  const readBrowserBridgeKey = (): Buffer => {
    const { key } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../extensions/youtube-player/local.json'), 'utf8'));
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
    async (_e, params: { pid: number; windowId?: number; requireWindow?: boolean }) => {
      const seq = sessionSeq;
      const pSeq = pauseSeq;
      if (!isRunning || isPaused) {
        throw new Error('The translation source is no longer active.');
      }
      nativeVideoCapture.removeAllListeners('frame');
      nativeVideoCapture.removeAllListeners('error');
      nativeVideoCapture.removeAllListeners('close');

      if (params.requireWindow && typeof params.windowId === 'number' && params.windowId > 0) {
        nativeVideoCapture.once('close', () => {
          if (isRunning && !isPaused && seq === sessionSeq && pSeq === pauseSeq) {
            sendToUI('video:windowClosed', params.windowId);
          }
        });
      }

      nativeVideoCapture.on('frame', (frame: NativeVideoFrame) => {
        if (!isRunning || isPaused || seq !== sessionSeq || pSeq !== pauseSeq) return;
        sendToUI('video:nativeFrame', {
          data: frame.data,
          timestampUs: frame.timestampUs,
          isKeyFrame: frame.isKeyFrame,
          capturedAtMs: frame.capturedAtMs,
        });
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
      });
      if (!isRunning || isPaused || seq !== sessionSeq || pSeq !== pauseSeq) {
        await nativeVideoCapture.stopCapture();
        throw new Error('Native video start cancelled.');
      }
      return meta;
    }
  );

  ipcMain.handle('video:stopNative', async () => {
    await nativeVideoCapture.stopCapture();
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
    syncNativeMuteFromPlayback();
    broadcastState();
    return settings;
  });

  ipcMain.handle('audio:setPlayTranslatedVoice', (_e, enabled: boolean) => {
    const settings = playbackController.setPlayTranslatedVoice(enabled);
    pipeline?.setTtsEnabled(enabled);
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
      }
    ) => {
      const prevMode = getEffectiveTranslationMode();
      const prevKey = (sonioxConfig.apiKey || '').trim();
      const prevTermsKey = JSON.stringify(normalizeTranslationTerms(sonioxConfig.translationTerms));
      const prevProvider = getEffectiveTtsProvider();
      const prevCartesiaKey = (sonioxConfig.cartesiaApiKey || '').trim();
      const prevElevenKey = (sonioxConfig.elevenLabsApiKey || '').trim();
      const prevElevenBase = (sonioxConfig.elevenLabsBaseUrl || '').trim();
      const prevElevenModel = (sonioxConfig.elevenLabsModel || '').trim();
      const prevElevenVoice = (sonioxConfig.elevenLabsVoiceId || '').trim();
      const prevGeminiKey = (sonioxConfig.geminiApiKey || '').trim();
      const prevGeminiBase = (sonioxConfig.geminiBaseUrl || '').trim();
      const prevGeminiModel = (sonioxConfig.geminiModel || '').trim();
      const prevGeminiVoice = (sonioxConfig.geminiVoice || '').trim();

      const nextElevenBase =
        typeof params.elevenLabsBaseUrl === 'string'
          ? normalizeApiBaseUrl(params.elevenLabsBaseUrl, ELEVENLABS_CONFIG.DEFAULT_BASE_URL)
          : sonioxConfig.elevenLabsBaseUrl || ELEVENLABS_CONFIG.DEFAULT_BASE_URL;
      const nextGeminiBase =
        typeof params.geminiBaseUrl === 'string'
          ? normalizeApiBaseUrl(params.geminiBaseUrl, GEMINI_CONFIG.DEFAULT_BASE_URL)
          : sonioxConfig.geminiBaseUrl || GEMINI_CONFIG.DEFAULT_BASE_URL;
      let nextElevenVoice = sonioxConfig.elevenLabsVoiceId || ELEVENLABS_CONFIG.DEFAULT_VOICE_ID;
      if (typeof params.elevenLabsVoiceId === 'string') {
        const trimmedVoice = params.elevenLabsVoiceId.trim();
        if (trimmedVoice && !isValidElevenLabsVoiceId(trimmedVoice)) {
          throw new Error('Enter a valid ElevenLabs Voice ID (letters, numbers, - or _).');
        }
        nextElevenVoice = trimmedVoice || ELEVENLABS_CONFIG.DEFAULT_VOICE_ID;
      }

      if (params.translationMode === 'modular' || params.translationMode === 'gemini-sts') {
        sonioxConfig.translationMode = params.translationMode;
      }
      if (typeof params.apiKey === 'string' && params.apiKey.trim()) {
        sonioxConfig.apiKey = params.apiKey.trim();
      }
      if (typeof params.cartesiaApiKey === 'string' && params.cartesiaApiKey.trim()) {
        sonioxConfig.cartesiaApiKey = params.cartesiaApiKey.trim();
      }
      if (typeof params.elevenLabsApiKey === 'string' && params.elevenLabsApiKey.trim()) {
        sonioxConfig.elevenLabsApiKey = params.elevenLabsApiKey.trim();
      }
      sonioxConfig.elevenLabsBaseUrl = nextElevenBase;
      if (typeof params.elevenLabsModel === 'string' && params.elevenLabsModel.trim()) {
        sonioxConfig.elevenLabsModel = params.elevenLabsModel.trim();
      }
      if (typeof params.elevenLabsVoiceId === 'string') {
        sonioxConfig.elevenLabsVoiceId = nextElevenVoice;
      }
      if (typeof params.geminiApiKey === 'string' && params.geminiApiKey.trim()) {
        sonioxConfig.geminiApiKey = params.geminiApiKey.trim();
      }
      sonioxConfig.geminiBaseUrl = nextGeminiBase;
      if (typeof params.geminiModel === 'string') {
        sonioxConfig.geminiModel = params.geminiModel.trim() || GEMINI_CONFIG.DEFAULT_MODEL;
      }
      if (typeof params.geminiVoice === 'string' && params.geminiVoice.trim()) {
        sonioxConfig.geminiVoice = params.geminiVoice.trim();
      }
      if (
        params.ttsProvider === 'soniox' ||
        params.ttsProvider === 'cartesia' ||
        params.ttsProvider === 'elevenlabs'
      ) {
        sonioxConfig.ttsProvider = params.ttsProvider;
      }
      if (typeof params.ttsSpeed === 'number' && Number.isFinite(params.ttsSpeed)) {
        sonioxConfig.ttsSpeed = clampTtsSpeed(params.ttsSpeed);
      }
      if (params.translationTerms !== undefined) {
        sonioxConfig.translationTerms = normalizeTranslationTerms(params.translationTerms);
      }

      const modeChanged = getEffectiveTranslationMode() !== prevMode;
      const keyChanged =
        modeChanged ||
        JSON.stringify(normalizeTranslationTerms(sonioxConfig.translationTerms)) !== prevTermsKey ||
        (sonioxConfig.apiKey || '').trim() !== prevKey ||
        getEffectiveTtsProvider() !== prevProvider ||
        (sonioxConfig.cartesiaApiKey || '').trim() !== prevCartesiaKey ||
        (sonioxConfig.elevenLabsApiKey || '').trim() !== prevElevenKey ||
        (sonioxConfig.elevenLabsBaseUrl || '').trim() !== prevElevenBase ||
        (sonioxConfig.elevenLabsModel || '').trim() !== prevElevenModel ||
        (sonioxConfig.elevenLabsVoiceId || '').trim() !== prevElevenVoice ||
        (sonioxConfig.geminiApiKey || '').trim() !== prevGeminiKey ||
        (sonioxConfig.geminiBaseUrl || '').trim() !== prevGeminiBase ||
        (sonioxConfig.geminiModel || '').trim() !== prevGeminiModel ||
        (sonioxConfig.geminiVoice || '').trim() !== prevGeminiVoice;

      saveSettings();

      if (pipeline) {
        try {
          if (modeChanged && !useServer) {
            const old = pipeline;
            pipeline = null;
            old.removeAllListeners();
            old.stop();
            if (isRunning) {
              if (!hasValidCredentials()) {
                await stopPipeline();
                emitToast('warn', 'Translation stopped: enter an API key for the selected mode.');
              } else {
                const replacement = ensurePipeline();
                try {
                  await replacement.start();
                } catch (startErr) {
                  await stopPipeline();
                  throw startErr;
                }
              }
            }
          } else {
            await pipeline.updateConfig(sonioxConfig);
          }
        } catch (err) {
          emitToast('error', `Failed to apply settings: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else if (!isRunning && keyChanged && selectedPid !== null && selectedAppName !== null && hasValidCredentials()) {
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
      syncNativeMuteFromPlayback();
      broadcastState();
      if (!isPaused) {
        vocalSeparator.cancelIdleUnload();
        void ensureAiVocalSeparatorReady(true);
      }
    } else {
      playbackController.setSoundMode('mute');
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
