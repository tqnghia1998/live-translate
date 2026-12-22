import {
  app,
  BrowserWindow,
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
  AUDIO_CONFIG,
  CARTESIA_CONFIG,
  DEFAULT_TARGET_LANGUAGE,
  isSupportedLanguage,
  normalizeLanguageCode,
  SONIOX_CONFIG,
  SupportedLanguage,
  TtsProvider,
} from './config/constants';
import { SonioxTranslationPipeline } from './soniox/pipeline';
import {
  HandshakeTelemetry,
  PoolStatusEvent,
  SonioxEndpointConfig,
  TranscriptEvent,
  TranslatedAudioEvent,
} from './soniox/types';
import { UsageSnapshot, UsageTracker } from './soniox/usageTracker';
import { NativeVideoFrame, NativeWindowCapture } from './video/windowCapture';

// Load .env from workspace root
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

let mainWindow: BrowserWindow | null = null;
let usageTracker: UsageTracker | null = null;
let usageBroadcastTimer: NodeJS.Timeout | null = null;
let isPinned = false;
let syncModeEnabled = true;
let compactBounds: { width: number; height: number } = { width: 720, height: 300 };
let cinemaBounds: { x?: number; y?: number; width: number; height: number } | null = null;

function parseTtsSpeedEnv(raw: string | undefined): number {
  const parsed = Number((raw || '').trim());
  if (Number.isFinite(parsed) && parsed >= 0.7 && parsed <= 1.3) return parsed;
  return SONIOX_CONFIG.DEFAULT_TTS_SPEED;
}

function parseTtsProviderEnv(raw: string | undefined, cartesiaKey: string): TtsProvider {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'cartesia') return 'cartesia';
  if (lower === 'soniox') return 'soniox';
  return cartesiaKey ? 'cartesia' : 'soniox';
}

const envCartesiaKey = (process.env.CARTESIA_API_KEY || '').trim();
const sonioxConfig: SonioxEndpointConfig = {
  apiKey: (process.env.SONIOX_API_KEY || '').trim(),
  ttsProvider: parseTtsProviderEnv(process.env.TTS_PROVIDER, envCartesiaKey),
  cartesiaApiKey: envCartesiaKey,
  cartesiaVoiceId: (process.env.CARTESIA_VOICE_ID || '').trim() || CARTESIA_CONFIG.DEFAULT_VOICE_ID,
  ttsSpeed: parseTtsSpeedEnv(process.env.SONIOX_TTS_SPEED),
  multiSpeakerVoices: true,
  sttModel: SONIOX_CONFIG.STT_MODEL,
  ttsModel: SONIOX_CONFIG.TTS_MODEL,
  cartesiaModel: CARTESIA_CONFIG.TTS_MODEL,
};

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

function loadSavedSettings(): void {
  try {
    const file = getSettingsFilePath();
    if (!fs.existsSync(file)) return;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SonioxEndpointConfig> & {
      targetLanguage?: unknown;
      translation?: { targetLanguage?: unknown };
    };
    if (!sonioxConfig.apiKey && typeof saved.apiKey === 'string' && saved.apiKey.trim()) {
      sonioxConfig.apiKey = saved.apiKey.trim();
    }
    if (
      !sonioxConfig.cartesiaApiKey &&
      typeof saved.cartesiaApiKey === 'string' &&
      saved.cartesiaApiKey.trim()
    ) {
      sonioxConfig.cartesiaApiKey = saved.cartesiaApiKey.trim();
    }
    if (
      !(process.env.TTS_PROVIDER || '').trim() &&
      (saved.ttsProvider === 'soniox' || saved.ttsProvider === 'cartesia')
    ) {
      sonioxConfig.ttsProvider = saved.ttsProvider;
    }
    if (typeof saved.ttsSpeed === 'number' && Number.isFinite(saved.ttsSpeed)) {
      sonioxConfig.ttsSpeed = Math.max(0.7, Math.min(1.3, saved.ttsSpeed));
    }
    if (typeof saved.multiSpeakerVoices === 'boolean') {
      sonioxConfig.multiSpeakerVoices = saved.multiSpeakerVoices;
    }
    const rawLang = saved.targetLanguage ?? saved.translation?.targetLanguage;
    if (isSupportedLanguage(rawLang)) {
      targetLanguage = rawLang;
    }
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
          apiKey: sonioxConfig.apiKey || '',
          ttsProvider: sonioxConfig.ttsProvider ?? 'soniox',
          cartesiaApiKey: sonioxConfig.cartesiaApiKey || '',
          ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
          multiSpeakerVoices: sonioxConfig.multiSpeakerVoices !== false,
          targetLanguage,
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

const processTap: ProcessAudioTap = new ProcessTap();
const nativeVideoCapture = new NativeWindowCapture();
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
let pipeline: SonioxTranslationPipeline | null = null;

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

let isRunning = false;
let isSwitchingApp = false;
let sessionSeq = 0;
let switchAppSeq = 0;
let selectedPid: number | null = null;
let selectedAppName: string | null = null;
let connectionState = 'disconnected';
let currentTapFormat: TapFormat | null = null;
let latestTelemetry: HandshakeTelemetry | null = null;
let lastLevelEmitAt = 0;

function hasValidCredentials(): boolean {
  const key = (sonioxConfig.apiKey || '').trim();
  return key.length > 0 && key !== 'your_soniox_api_key_here';
}

function hasValidCartesiaKey(): boolean {
  const key = (sonioxConfig.cartesiaApiKey || '').trim();
  return key.length > 0 && key !== 'your_cartesia_api_key_here';
}

function getEffectiveTtsProvider(): TtsProvider {
  return sonioxConfig.ttsProvider === 'cartesia' && hasValidCartesiaKey() ? 'cartesia' : 'soniox';
}

function getProviderLabel(): string {
  return getEffectiveTtsProvider() === 'cartesia'
    ? 'stt-rt-v6 + sonic-3.6'
    : 'stt-rt-v6 + tts-rt-v2';
}

function sendToUI(channel: string, payload?: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getStateSnapshot() {
  return {
    running: isRunning,
    prewarmed: Boolean(pipeline?.isWarmed()),
    selectedPid,
    selectedAppName,
    targetLanguage,
    hasCredentials: hasValidCredentials(),
    providerLabel: getProviderLabel(),
    ttsProvider: getEffectiveTtsProvider(),
    hasCartesiaKey: hasValidCartesiaKey(),
    ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
    multiSpeakerVoices: sonioxConfig.multiSpeakerVoices !== false,
    hasApiKey: hasValidCredentials(),
    playback: playbackController.getSettings(),
    connectionState,
    tappedPids: currentTapFormat?.tappedPids ?? [],
    platform: process.platform,
    hardwareTier: HARDWARE_TIER,
    nativeReady: isNativeBinaryAvailable(),
    pinned: isPinned,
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
    trafficLightPosition: isMac ? { x: 14, y: 15 } : undefined,
    titleBarOverlay: !isMac
      ? {
          color: '#0f121a',
          symbolColor: '#cbd5e1',
          height: 38,
        }
      : undefined,
    transparent: false,
    alwaysOnTop: isPinned,
    hasShadow: true,
    resizable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    backgroundColor: '#0f121a',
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

  void mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));

  mainWindow.on('close', () => {
    emergencyFailSafeCleanup();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// MARK: - Soniox Dual-WebSocket Pipeline Factory & Telemetry Wiring

function ensurePipeline(): SonioxTranslationPipeline {
  if (pipeline) {
    void pipeline.updateConfig(sonioxConfig).catch((err) => {
      console.warn('[Pipeline] Config sync warning:', err instanceof Error ? err.message : err);
    });
    return pipeline;
  }

  const next = new SonioxTranslationPipeline({
    ...sonioxConfig,
    targetLanguage,
    ttsEnabled: playbackController.getSettings().playTranslatedVoice,
  });
  next.setCinemaRawPassthrough(syncModeEnabled);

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
    // Only count Soniox TTS output toward Soniox estimated USD cost (Cartesia is billed separately)
    if (next.getActiveTtsProvider() === 'soniox') {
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

  next.on('inputAudio', (evt: { bytes: number }) => {
    usageTracker?.recordInputAudioBytes(evt.bytes);
  });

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
    if (!isRunning || isSwitchingApp || !syncModeEnabled) return;
    sendToUI('audio:rawPassWindow', win);
  });

  next.on('fallback', (message: string) => {
    sonioxConfig.ttsProvider = 'soniox';
    saveSettings();
    emitToast('warn', message);
    broadcastState();
  });

  next.on('error', (err: Error) => {
    emitToast('error', `Soniox error: ${err.message}`);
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

  if (!hasValidCredentials() || isRunning) {
    return;
  }

  try {
    const active = ensurePipeline();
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
    if (syncModeEnabled && currentTapFormat) {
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
    let maxRms = 0;

    for (const frame640 of frames) {
      const vad = silenceGate.processFrame(frame640);
      if (vad.rms > maxRms) maxRms = vad.rms;

      if (vad.speechStarted || vad.utteranceStarted) {
        pipeline.markSpeechOnset();
      }
      // Stream binary PCM frames immediately to Soniox STT without extra buffering
      for (const outFrame of vad.framesToSend) {
        pipeline.sendAudioFrame(outFrame);
      }
    }

    const now = Date.now();
    if (now - lastLevelEmitAt >= 60) {
      lastLevelEmitAt = now;
      sendToUI('audio:level', maxRms);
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
    if (isRunning && !isSwitchingApp) {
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

  const seq = ++switchAppSeq;
  const startSession = sessionSeq;
  isSwitchingApp = true;
  selectedPid = params.pid;
  selectedAppName = params.appName;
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
    if (!isRunning || seq !== switchAppSeq || startSession !== sessionSeq) return;
    await attachAudioTapToApp(params.pid, params.appName);
    if (!isRunning || seq !== switchAppSeq || startSession !== sessionSeq) {
      // Stop or another switch happened while attaching -> never leave the newly tapped app muted!
      await processTap.stopCapture();
      return;
    }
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
  if (!hasValidCredentials()) {
    throw new Error('Configure SONIOX_API_KEY in .env or Settings first.');
  }

  if (isRunning) {
    await stopPipeline(false);
  }

  const seq = ++sessionSeq;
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

async function stopPipeline(closeSockets = true): Promise<void> {
  sessionSeq++;
  isRunning = false;
  switchAppSeq++;
  isSwitchingApp = false;
  currentTapFormat = null;
  stopUsageBroadcastLoop();
  usageTracker?.flushToDisk();
  broadcastUsage();

  if (closeSockets && pipeline) {
    connectionState = 'disconnected';
    pipeline.stop();
    pipeline.removeAllListeners();
    pipeline = null;
  }

  processTap.removeAllListeners('pcm');
  resampler?.reset();
  resampler = null;
  silenceGate?.reset();
  silenceGate = null;
  recentTapChunks = [];
  rawPassBatchChunks = [];
  rawPassBatchBytes = 0;
  rawPassLastFlushMs = 0;
  if (closeSockets) {
    vocalSeparator.stop();
  } else {
    vocalSeparator.reset();
  }

  // Always unmute & tear down native process tap + video relay cleanly when stopping recording
  await processTap.stopCapture();
  await nativeVideoCapture.stopCapture();
  sendToUI('audio:interrupted');
  sendToUI('audio:level', 0);
  broadcastState();
}

function syncNativeMuteFromPlayback(): void {
  if (processTap.isCapturing()) {
    processTap.setOriginalMuted(playbackController.shouldNativeTapMute());
  }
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
      if (!isRunning || isSwitchingApp || !playbackController.getSettings().removeVoiceOnly) return;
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
  ipcMain.handle('translator:getState', () => getStateSnapshot());

  ipcMain.handle('apps:list', async () => {
    try {
      const all = await processTap.listAudioApps({ includeIcons: true });
      // Only show apps actively producing audio (keep the currently tapped app visible if paused)
      return all.filter((a) => a.isProducingAudio || (isRunning && a.pid === selectedPid));
    } catch (err) {
      emitToast('error', err instanceof Error ? err.message : String(err));
      return [];
    }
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

  ipcMain.handle(
    'video:startNative',
    async (_e, params: { pid: number; windowId?: number }) => {
      const seq = sessionSeq;
      if (!isRunning) {
        throw new Error('Cannot start native video while translator is stopped.');
      }
      nativeVideoCapture.removeAllListeners('frame');
      nativeVideoCapture.removeAllListeners('error');

      nativeVideoCapture.on('frame', (frame: NativeVideoFrame) => {
        if (!isRunning || seq !== sessionSeq) return;
        sendToUI('video:nativeFrame', {
          data: frame.data,
          timestampUs: frame.timestampUs,
          isKeyFrame: frame.isKeyFrame,
          capturedAtMs: frame.capturedAtMs,
        });
      });

      nativeVideoCapture.on('error', (err: Error) => {
        if (seq === sessionSeq) {
          emitToast('error', `Video relay error: ${err.message}`);
        }
      });

      const displayFreq =
        mainWindow && !mainWindow.isDestroyed()
          ? screen.getDisplayMatching(mainWindow.getBounds()).displayFrequency
          : screen.getPrimaryDisplay().displayFrequency;
      // Standard machines: crisp native Retina up to 4K@60; low-capacity / Intel / 8GB laptops: smooth 720p30
      const targetFps =
        HARDWARE_TIER === 'light'
          ? 30
          : Math.max(30, Math.min(60, Math.round(displayFreq || 60)));
      const maxWidth = HARDWARE_TIER === 'light' ? 1280 : 3840;
      const maxHeight = HARDWARE_TIER === 'light' ? 720 : 2160;

      const meta = await nativeVideoCapture.startCapture(params.pid, {
        windowId: params.windowId,
        fps: targetFps,
        maxWidth,
        maxHeight,
      });
      if (!isRunning || seq !== sessionSeq) {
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
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (syncModeEnabled === enabled) return;
    syncModeEnabled = enabled;
    pipeline?.setCinemaRawPassthrough(enabled);
    rawPassBatchChunks = [];
    rawPassBatchBytes = 0;
    rawPassLastFlushMs = 0;

    const current = mainWindow.getBounds();
    if (enabled) {
      compactBounds = { width: current.width, height: current.height };
      mainWindow.setMinimumSize(680, 480);
      const workArea = screen.getDisplayMatching(current).workArea;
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
        true
      );
    } else {
      cinemaBounds = {
        x: current.x,
        y: current.y,
        width: current.width,
        height: current.height,
      };
      mainWindow.setMinimumSize(640, 240);
      mainWindow.setSize(compactBounds.width, compactBounds.height, true);
    }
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

  ipcMain.handle('translator:setTargetLanguage', async (_e, nextLang: SupportedLanguage) => {
    const normalized = isSupportedLanguage(nextLang) ? nextLang : DEFAULT_TARGET_LANGUAGE;
    if (targetLanguage === normalized) return targetLanguage;
    const prevLang = targetLanguage;
    targetLanguage = normalized;
    saveSettings();
    broadcastState();
    if (pipeline) {
      try {
        await pipeline.setTargetLanguage(targetLanguage);
      } catch (err) {
        targetLanguage = prevLang;
        saveSettings();
        emitToast('error', `Language switch failed: ${err instanceof Error ? err.message : String(err)}`);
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
        vocalSeparator.cancelIdleUnload();
        void ensureAiVocalSeparatorReady(true);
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
      vocalSeparator.cancelIdleUnload();
      void ensureAiVocalSeparatorReady(true);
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
      pipeline.setRuntimeSpeedOverride(Math.min(1.3, Math.max(base, 1.28)));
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
        ttsProvider?: TtsProvider;
        cartesiaApiKey?: string;
        ttsSpeed?: number;
      }
    ) => {
      const prevKey = (sonioxConfig.apiKey || '').trim();
      const prevProvider = getEffectiveTtsProvider();
      const prevCartesiaKey = (sonioxConfig.cartesiaApiKey || '').trim();

      if (typeof params.apiKey === 'string' && params.apiKey.trim()) {
        sonioxConfig.apiKey = params.apiKey.trim();
      }
      if (typeof params.cartesiaApiKey === 'string' && params.cartesiaApiKey.trim()) {
        sonioxConfig.cartesiaApiKey = params.cartesiaApiKey.trim();
      }
      if (params.ttsProvider === 'soniox' || params.ttsProvider === 'cartesia') {
        sonioxConfig.ttsProvider = params.ttsProvider;
      }
      if (typeof params.ttsSpeed === 'number' && Number.isFinite(params.ttsSpeed)) {
        sonioxConfig.ttsSpeed = Math.max(0.7, Math.min(1.3, params.ttsSpeed));
      }

      const keyChanged =
        (sonioxConfig.apiKey || '').trim() !== prevKey ||
        getEffectiveTtsProvider() !== prevProvider ||
        (sonioxConfig.cartesiaApiKey || '').trim() !== prevCartesiaKey;

      saveSettings();

      if (pipeline) {
        // Smooth live update: speed updates in 0ms; TTS provider or API key hot-swaps seamlessly!
        try {
          await pipeline.updateConfig(sonioxConfig);
        } catch (err) {
          emitToast('error', `Failed to apply settings: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else if (!isRunning && keyChanged && selectedPid !== null && selectedAppName !== null && hasValidCredentials()) {
        void prewarmForApp({ pid: selectedPid, appName: selectedAppName });
      }

      broadcastState();

      return {
        hasCredentials: hasValidCredentials(),
        providerLabel: getProviderLabel(),
      };
    }
  );

  ipcMain.handle('window:togglePin', () => {
    isPinned = !isPinned;
    if (mainWindow) {
      mainWindow.setAlwaysOnTop(isPinned, process.platform === 'darwin' ? 'floating' : 'normal');
    }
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
      vocalSeparator.cancelIdleUnload();
      void ensureAiVocalSeparatorReady(true);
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
    } else if (selectedPid !== null && selectedAppName !== null) {
      void startPipeline({ pid: selectedPid, appName: selectedAppName, targetLanguage }).catch(
        (err) => {
          emitToast('error', err instanceof Error ? err.message : String(err));
        }
      );
    }
  });
}

// MARK: - Safety Fail-Safe Exit Hooks (NEVER leave user's Chrome/Zoom/VLC muted!)

function emergencyFailSafeCleanup(): void {
  try {
    processTap.emergencyRestoreSync();
  } catch {
    // Best-effort fail-safe restore
  }
  try {
    nativeVideoCapture.emergencyStopSync();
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
