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
import { AiVocalSeparator, SeparatedInstrumentalEvent } from './audio/vocalSeparator';
import {
  AUDIO_CONFIG,
  SONIOX_CONFIG,
  TranslationDirection,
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

const sonioxConfig: SonioxEndpointConfig = {
  apiKey: (process.env.SONIOX_API_KEY || '').trim(),
  ttsSpeed: parseTtsSpeedEnv(process.env.SONIOX_TTS_SPEED),
  sttModel: SONIOX_CONFIG.STT_MODEL,
  ttsModel: SONIOX_CONFIG.TTS_MODEL,
};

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
    if (typeof saved.ttsSpeed === 'number' && Number.isFinite(saved.ttsSpeed)) {
      sonioxConfig.ttsSpeed = Math.max(0.7, Math.min(1.3, saved.ttsSpeed));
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
const vocalSeparator = new AiVocalSeparator();
/** Rolling ~1.8s history of recent raw tapped stereo f32le PCM for instant AI vocal prefill on toggle ON */
interface RecentTapChunk {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  capturedAtMs: number;
}
let recentTapChunks: RecentTapChunk[] = [];
const RECENT_TAP_WINDOW_MS = 1800;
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
  return 'soniox:stt-v6+tts-v2';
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

  next.on('telemetry', (telemetry: HandshakeTelemetry) => {
    latestTelemetry = telemetry;
    console.log(
      `[Telemetry] Handshake | stt=${telemetry.sttHandshakeMs}ms | tts=${telemetry.ttsHandshakeMs}ms | total=${telemetry.totalReadyMs}ms | tcpNoDelay=${telemetry.tcpNoDelayApplied}`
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
    if (playbackController.getSettings().removeVoiceOnly) {
      void ensureAiVocalSeparatorReady();
    }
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
    if (playbackController.getSettings().removeVoiceOnly) {
      void ensureAiVocalSeparatorReady();
    }

    // 2. Start OS-native per-app audio tap (muting speaker output if Mute/Duck enabled)
    const shouldMuteNative = playbackController.shouldNativeTapMute();
    const tapFormat = await processTap.startCapture(params.pid, {
      muted: shouldMuteNative,
    });
    currentTapFormat = tapFormat;
    console.log(
      `[AudioTap] Started | app=${params.appName} (pid=${params.pid}) | muted=${tapFormat.muted} | tappedPids=${JSON.stringify(tapFormat.tappedPids)} | out=${tapFormat.outputDeviceName ?? 'default'}`
    );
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

      const chunkNowMs = Date.now();
      if (currentTapFormat && currentTapFormat.format === 'f32le') {
        recentTapChunks.push({
          pcm: Buffer.from(rawChunk),
          sampleRate: currentTapFormat.sampleRate,
          channels: currentTapFormat.channels,
          capturedAtMs: chunkNowMs,
        });
        const cutoffMs = chunkNowMs - RECENT_TAP_WINDOW_MS;
        while (recentTapChunks.length > 0 && recentTapChunks[0].capturedAtMs < cutoffMs) {
          recentTapChunks.shift();
        }
      }

      // AI Neural Vocal Separation / Ducking passthrough:
      // native tap silences speakers while renderer plays either AI-cleaned BGM or attenuated copy.
      const duckGain = playbackController.getDuckingPassthroughGain();
      if (duckGain > 0 && currentTapFormat && currentTapFormat.format === 'f32le') {
        if (playbackController.getSettings().removeVoiceOnly) {
          if (vocalSeparator.isReady()) {
            vocalSeparator.pushPcm(
              rawChunk,
              currentTapFormat.sampleRate,
              currentTapFormat.channels,
              chunkNowMs
            );
          }
        } else {
          sendToUI('audio:ducking', {
            pcmFloat32: new Uint8Array(rawChunk),
            sampleRate: currentTapFormat.sampleRate,
            channels: currentTapFormat.channels,
            gain: duckGain,
            capturedAtMs: chunkNowMs,
            isAiSeparated: false,
          });
        }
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
  recentTapChunks = [];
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
      if (!isRunning || !playbackController.getSettings().removeVoiceOnly) return;
      const gain = playbackController.getDuckingPassthroughGain();
      if (gain <= 0.01) return;
      sendToUI('audio:ducking', {
        pcmFloat32: evt.pcmFloat32,
        sampleRate: evt.sampleRate,
        channels: evt.channels,
        gain,
        capturedAtMs: evt.capturedAtMs,
        isAiSeparated: true,
      });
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
    const msg = err instanceof Error ? err.message : String(err);
    emitToast('error', `AI Vocal Separator failed: ${msg}`);
    playbackController.setRemoveVoiceOnly(false);
    syncNativeMuteFromPlayback();
    broadcastState();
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
    if (pipeline) {
      await pipeline.setDirection(nextDir);
    }
    broadcastState();
  });

  ipcMain.handle('audio:setOriginalMuted', (_e, muted: boolean) => {
    const settings = playbackController.setOriginalMuted(muted);
    if (!settings.removeVoiceOnly) {
      if (isRunning) {
        vocalSeparator.reset();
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
      void ensureAiVocalSeparatorReady(true);
    } else if (isRunning) {
      // Keep CoreML worker warm (0% GPU/CPU while idle) so toggling back ON is instant!
      vocalSeparator.reset();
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

  ipcMain.handle(
    'config:setCredentials',
    async (_e, params: { apiKey?: string; ttsSpeed?: number }) => {
      if (typeof params.apiKey === 'string' && params.apiKey.trim()) {
        sonioxConfig.apiKey = params.apiKey.trim();
      }
      if (typeof params.ttsSpeed === 'number' && Number.isFinite(params.ttsSpeed)) {
        sonioxConfig.ttsSpeed = Math.max(0.7, Math.min(1.3, params.ttsSpeed));
      }

      saveSettings();

      if (!isRunning && pipeline) {
        pipeline.stop();
        pipeline.removeAllListeners();
        pipeline = null;
      } else if (pipeline) {
        // Updates speed setting live on the active SonioxTtsClient with zero interruption
        pipeline.updateConfig(sonioxConfig);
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
