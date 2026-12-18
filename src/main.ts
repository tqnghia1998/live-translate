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
import path from 'node:path';
import { isNativeBinaryAvailable } from './audio/appDiscovery';
import { PlaybackController } from './audio/playback';
import { ProcessAudioTap, ProcessTap, TapFormat } from './audio/processTap';
import { AudioResampler } from './audio/resampler';
import { SilenceGate } from './audio/vad';
import { AUDIO_CONFIG, SONIOX_CONFIG, TranslationDirection, TtsProvider } from './config/constants';
import { inspectAppleVoiceSync, resolveAppleTtsBinaryPath } from './soniox/appleTtsClient';
import {
  downloadMatchaModels,
  getLocalModelStatus,
  LocalTtsModelStatus,
} from './soniox/localModelManager';
import { SonioxTranslationPipeline } from './soniox/pipeline';
import {
  AppleVoiceInfo,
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

const envTtsProvider = (process.env.TTS_PROVIDER || '').trim().toLowerCase();
const sonioxConfig: SonioxEndpointConfig = {
  apiKey: (process.env.SONIOX_API_KEY || '').trim(),
  ttsProvider:
    envTtsProvider === 'apple' || envTtsProvider === 'local'
      ? (envTtsProvider as TtsProvider)
      : SONIOX_CONFIG.DEFAULT_TTS_PROVIDER,
  ttsSpeed: Number(process.env.SONIOX_TTS_SPEED) || SONIOX_CONFIG.DEFAULT_TTS_SPEED,
  sttModel: SONIOX_CONFIG.STT_MODEL,
};

let cachedAppleVoiceInfo: AppleVoiceInfo | null = null;

function refreshAppleVoiceInfo(dir: TranslationDirection = direction): void {
  if (process.platform !== 'darwin') {
    cachedAppleVoiceInfo = null;
    return;
  }
  const targetLang = dir === 'en-to-zh' ? 'zh-CN' : 'en-US';
  cachedAppleVoiceInfo = inspectAppleVoiceSync(targetLang);
}

function getSettingsFilePath(): string {
  return path.join(app.getPath('userData'), 'soniox-settings.json');
}

function loadSavedSettings(): void {
  try {
    const file = getSettingsFilePath();
    if (!fs.existsSync(file)) return;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SonioxEndpointConfig>;
    if (!sonioxConfig.apiKey && typeof saved.apiKey === 'string' && saved.apiKey.trim()) {
      sonioxConfig.apiKey = saved.apiKey.trim();
    }
    if (saved.ttsProvider === 'local' || saved.ttsProvider === 'apple') {
      sonioxConfig.ttsProvider = saved.ttsProvider;
    } else if ((saved.ttsProvider as string | undefined) === 'soniox') {
      // Automatically migrate legacy saved Soniox Cloud TTS setting to Matcha Local
      sonioxConfig.ttsProvider = 'local';
    }
    if (typeof saved.ttsSpeed === 'number' && saved.ttsSpeed >= 0.7 && saved.ttsSpeed <= 1.3) {
      sonioxConfig.ttsSpeed = saved.ttsSpeed;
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
          ttsProvider: sonioxConfig.ttsProvider || SONIOX_CONFIG.DEFAULT_TTS_PROVIDER,
          ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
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

const envDir = process.env.DEFAULT_DIRECTION as TranslationDirection | undefined;
let direction: TranslationDirection =
  envDir === 'zh-to-en' || envDir === 'en-to-zh' || envDir === 'bidirectional'
    ? envDir
    : 'zh-to-en';

const processTap: ProcessAudioTap = new ProcessTap();
const nativeVideoCapture = new NativeWindowCapture();
const playbackController = new PlaybackController();
let resampler: AudioResampler | null = null;
let silenceGate: SilenceGate | null = null;
let pipeline: SonioxTranslationPipeline | null = null;

let isRunning = false;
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

function getProviderLabel(): string {
  if (sonioxConfig.ttsProvider === 'apple') return 'soniox:stt-v6+apple-tts';
  return 'soniox:stt-v6+matcha-local';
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
    direction,
    hasCredentials: hasValidCredentials(),
    providerLabel: getProviderLabel(),
    ttsProvider: sonioxConfig.ttsProvider || SONIOX_CONFIG.DEFAULT_TTS_PROVIDER,
    appleTtsAvailable: resolveAppleTtsBinaryPath() !== null,
    appleVoiceInfo: pipeline?.getAppleVoiceInfo() ?? cachedAppleVoiceInfo,
    localModelStatus: getLocalModelStatus(),
    ttsSpeed: sonioxConfig.ttsSpeed ?? SONIOX_CONFIG.DEFAULT_TTS_SPEED,
    hasApiKey: hasValidCredentials(),
    playback: playbackController.getSettings(),
    connectionState,
    tappedPids: currentTapFormat?.tappedPids ?? [],
    platform: process.platform,
    nativeReady: isNativeBinaryAvailable(),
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
    trafficLightPosition: isMac ? { x: 12, y: 14 } : undefined,
    titleBarOverlay: !isMac
      ? {
          color: '#0f121a',
          symbolColor: '#cbd5e1',
          height: 38,
        }
      : undefined,
    transparent: isMac,
    alwaysOnTop: isPinned,
    hasShadow: true,
    resizable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    vibrancy: isMac ? 'under-window' : undefined,
    visualEffectState: isMac ? 'active' : undefined,
    backgroundColor: isMac ? '#00000000' : '#0f121a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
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
    pipeline.updateConfig(sonioxConfig);
    return pipeline;
  }

  const next = new SonioxTranslationPipeline({
    ...sonioxConfig,
    direction,
    ttsEnabled: playbackController.getSettings().playTranslatedVoice,
  });

  next.on('status', (status: PoolStatusEvent) => {
    connectionState = status.state;
    broadcastState();
  });

  next.on('appleVoiceInfo', (info: AppleVoiceInfo) => {
    cachedAppleVoiceInfo = info;
    broadcastState();
  });

  next.on('speechLatency', (evt: { latencyMs: number; provider: TtsProvider }) => {
    console.log(
      `[Telemetry] Apple on-device TTS speech start | latency=${evt.latencyMs}ms`
    );
    sendToUI('translator:speechLatency', evt);
  });

  next.on('telemetry', (telemetry: HandshakeTelemetry) => {
    latestTelemetry = telemetry;
    console.log(
      `[Telemetry] Soniox Handshake (${telemetry.ttsProvider}) | stt=${telemetry.sttHandshakeMs}ms | tts=${telemetry.ttsHandshakeMs}ms | total=${telemetry.totalReadyMs}ms | tcpNoDelay=${telemetry.tcpNoDelayApplied} | perMessageDeflate=${telemetry.perMessageDeflate}`
    );
    sendToUI('translator:telemetry', telemetry);
    broadcastState();
  });

  next.on('audio', (evt: TranslatedAudioEvent) => {
    usageTracker?.recordOutputAudioBytes(evt.pcm24k.length);
    if (typeof evt.latencyMs === 'number') {
      console.log(
        `[Telemetry] Soniox first-byte TTS audio | dir=${evt.direction} | latency=${evt.latencyMs}ms | bytes=${evt.pcm24k.length}`
      );
    }
    if (playbackController.getSettings().playTranslatedVoice) {
      sendToUI('audio:translated', {
        pcm24k: new Uint8Array(evt.pcm24k),
        direction: evt.direction,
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
      latencyMs: evt.latencyMs,
    });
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
    broadcastState();
  } catch (err) {
    console.warn('[Prewarm] Deferred until start:', err instanceof Error ? err.message : err);
  }
}

// MARK: - Per-App Audio Capture & Soniox Pipeline Orchestration

async function startPipeline(params: {
  pid: number;
  appName: string;
  direction: TranslationDirection;
}): Promise<void> {
  if (!hasValidCredentials()) {
    throw new Error('Configure SONIOX_API_KEY in .env or Settings first.');
  }

  if (isRunning) {
    await stopPipeline(false);
  }

  selectedPid = params.pid;
  selectedAppName = params.appName;
  direction = params.direction;
  isRunning = true;
  broadcastState();

  try {
    // 1. Ensure both Soniox STT + TTS WebSockets are open & ready (0ms if pre-warmed!)
    const active = ensurePipeline();
    if (active.getMode() !== direction) {
      await active.setDirection(direction);
    }
    await active.start();

    // 2. Start OS-native per-app audio tap (muting speaker output if Mute/Duck enabled)
    const shouldMuteNative = playbackController.shouldNativeTapMute();
    const tapFormat = await processTap.startCapture(params.pid, {
      muted: shouldMuteNative,
    });
    currentTapFormat = tapFormat;
    // Sync native tap mute only if UI toggled while startCapture was initializing
    if (tapFormat.muted !== playbackController.shouldNativeTapMute()) {
      syncNativeMuteFromPlayback();
    }

    // 3. Wire resampler (48kHz/44.1kHz stereo -> 16kHz 16-bit mono 20ms/640B) + VAD/onset probe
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

    processTap.removeAllListeners('pcm');
    processTap.removeAllListeners('muteChanged');
    processTap.removeAllListeners('processesUpdated');
    processTap.removeAllListeners('outputRouteChanged');
    processTap.removeAllListeners('error');
    processTap.removeAllListeners('close');

    if (typeof tapFormat.outputHwLatencyMs === 'number') {
      sendToUI('audio:outputRoute', {
        outputHwLatencyMs: tapFormat.outputHwLatencyMs,
        outputTransport: tapFormat.outputTransport || 'other',
        outputDeviceName: tapFormat.outputDeviceName || 'Default Output',
      });
    }

    processTap.on('pcm', (rawChunk: Buffer) => {
      if (!isRunning || !resampler || !silenceGate || !pipeline) return;

      // Ducking passthrough: when original volume is 1%..98% (e.g. 15% duck),
      // native tap silences speakers while renderer plays attenuated copy smoothly.
      const duckGain = playbackController.getDuckingPassthroughGain();
      if (duckGain > 0 && currentTapFormat && currentTapFormat.format === 'f32le') {
        sendToUI('audio:ducking', {
          pcmFloat32: new Uint8Array(rawChunk),
          sampleRate: currentTapFormat.sampleRate,
          channels: currentTapFormat.channels,
          gain: duckGain,
        });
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

    processTap.on('outputRouteChanged', (info: { outputHwLatencyMs: number; outputTransport: string; outputDeviceName: string }) => {
      console.log(
        `[AudioRoute] Default output: ${info.outputDeviceName} (${info.outputTransport}, hwLatency=${info.outputHwLatencyMs}ms)`
      );
      sendToUI('audio:outputRoute', info);
    });

    processTap.on('error', (err: Error) => {
      emitToast('error', `Audio tap error: ${err.message}`);
    });

    processTap.on('close', () => {
      if (isRunning) {
        emitToast('warn', 'Target audio tap closed unexpectedly.');
        void stopPipeline();
      }
    });

    usageTracker?.resetSession();
    startUsageBroadcastLoop();
    broadcastState();
  } catch (err) {
    await stopPipeline();
    throw err;
  }
}

async function stopPipeline(closeSockets = true): Promise<void> {
  isRunning = false;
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

  resampler?.reset();
  silenceGate?.reset();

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

// MARK: - IPC Handlers

function registerIpcHandlers(): void {
  ipcMain.handle('translator:getState', () => getStateSnapshot());

  ipcMain.handle('apps:list', async () => {
    try {
      return await processTap.listAudioApps({ includeIcons: true });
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
      nativeVideoCapture.removeAllListeners('frame');
      nativeVideoCapture.removeAllListeners('error');

      nativeVideoCapture.on('frame', (frame: NativeVideoFrame) => {
        if (!isRunning) return;
        sendToUI('video:nativeFrame', {
          data: frame.data,
          timestampUs: frame.timestampUs,
          isKeyFrame: frame.isKeyFrame,
          capturedAtMs: frame.capturedAtMs,
        });
      });

      nativeVideoCapture.on('error', (err: Error) => {
        emitToast('error', `Video relay error: ${err.message}`);
      });

      return await nativeVideoCapture.startCapture(params.pid, {
        windowId: params.windowId,
        fps: 60,
      });
    }
  );

  ipcMain.handle('video:stopNative', async () => {
    await nativeVideoCapture.stopCapture();
  });

  ipcMain.handle('window:setSyncMode', (_e, enabled: boolean) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (syncModeEnabled === enabled) return;
    syncModeEnabled = enabled;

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
    'translator:start',
    async (_e, params: { pid: number; appName: string; direction: TranslationDirection }) => {
      await startPipeline(params);
    }
  );

  ipcMain.handle('translator:stop', async () => {
    await stopPipeline(true);
  });

  ipcMain.handle('translator:setDirection', async (_e, nextDir: TranslationDirection) => {
    direction = nextDir;
    refreshAppleVoiceInfo(nextDir);
    if (pipeline) {
      await pipeline.setDirection(nextDir);
    }
    broadcastState();
  });

  ipcMain.handle('audio:setOriginalMuted', (_e, muted: boolean) => {
    const settings = playbackController.setOriginalMuted(muted);
    syncNativeMuteFromPlayback();
    broadcastState();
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

  ipcMain.handle(
    'config:setCredentials',
    async (
      _e,
      params: { apiKey?: string; ttsProvider?: TtsProvider; ttsSpeed?: number }
    ) => {
      const prevProvider = sonioxConfig.ttsProvider || SONIOX_CONFIG.DEFAULT_TTS_PROVIDER;
      if (typeof params.apiKey === 'string' && params.apiKey.trim()) {
        sonioxConfig.apiKey = params.apiKey.trim();
      }
      if (params.ttsProvider === 'local' || params.ttsProvider === 'apple') {
        sonioxConfig.ttsProvider = params.ttsProvider;
      }
      if (typeof params.ttsSpeed === 'number' && Number.isFinite(params.ttsSpeed)) {
        sonioxConfig.ttsSpeed = Math.max(0.7, Math.min(1.3, params.ttsSpeed));
      }

      saveSettings();
      refreshAppleVoiceInfo();

      const nextProvider = sonioxConfig.ttsProvider || SONIOX_CONFIG.DEFAULT_TTS_PROVIDER;
      if (!isRunning && pipeline) {
        pipeline.stop();
        pipeline.removeAllListeners();
        pipeline = null;
      } else if (pipeline) {
        pipeline.updateConfig(sonioxConfig);
        if (prevProvider !== nextProvider) {
          sendToUI('audio:interrupted');
          await pipeline.setTtsProvider(nextProvider);
        }
      }

      broadcastState();

      if (!isRunning && selectedPid !== null && selectedAppName !== null && hasValidCredentials()) {
        void prewarmForApp({ pid: selectedPid, appName: selectedAppName });
      }

      return {
        hasCredentials: hasValidCredentials(),
        providerLabel: getProviderLabel(),
      };
    }
  );

  ipcMain.handle('localTts:getStatus', () => getLocalModelStatus());

  ipcMain.handle('localTts:downloadModels', async () => {
    try {
      const status = await downloadMatchaModels({
        onProgress: (progress: LocalTtsModelStatus) => {
          sendToUI('localTts:progress', progress);
        },
      });
      broadcastState();
      return status;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emitToast('error', `Matcha model download failed: ${msg}`);
      broadcastState();
      return getLocalModelStatus();
    }
  });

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
    playbackController.setOriginalMuted(!current.originalMuted);
    syncNativeMuteFromPlayback();
    broadcastState();
  });

  globalShortcut.register('CommandOrControl+Shift+D', () => {
    const current = playbackController.getSettings();
    if (Math.abs(current.originalVolume - AUDIO_CONFIG.DEFAULT_DUCK_VOLUME) < 0.03) {
      playbackController.setOriginalVolume(0);
    } else {
      playbackController.setOriginalVolume(AUDIO_CONFIG.DEFAULT_DUCK_VOLUME);
    }
    syncNativeMuteFromPlayback();
    broadcastState();
  });

  globalShortcut.register('CommandOrControl+Shift+T', () => {
    if (isRunning) {
      void stopPipeline(true);
    } else if (selectedPid !== null && selectedAppName !== null) {
      void startPipeline({ pid: selectedPid, appName: selectedAppName, direction });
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
  refreshAppleVoiceInfo();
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
