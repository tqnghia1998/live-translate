import type { AppInfo } from '../audio/appDiscovery';
import type { TranslationDirection } from '../config/constants';
import type { HandshakeTelemetry } from '../soniox/types';
import type { UsageSnapshot } from '../soniox/usageTracker';
import type {
  DuckingAudioPayload,
  NativeVideoFramePayload,
  SubtitlePayload,
  TranslatedAudioPayload,
  TranslatorAPI,
  TranslatorStateSnapshot,
  WindowCaptureSource,
} from '../preload';

declare global {
  interface Window {
    translatorAPI: TranslatorAPI;
    MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => {
      readable: ReadableStream<VideoFrame>;
    };
  }
}

const api = window.translatorAPI;

// MARK: - Native 24kHz Real-Time AudioWorklet Engine (+ Byte-Aligned Ducking Passthrough)

class WebAudioPlaybackEngine {
  /** Native 24kHz mono output context + dedicated real-time AudioWorklet ring buffer */
  private translatedCtx: AudioContext | null = null;
  private translatedGain: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletReady = false;
  private workletInitPromise: Promise<void> | null = null;
  private pendingChunks: Array<{
    samples: Float32Array<ArrayBuffer>;
    synthLatencyMs?: number;
    alignPadMs?: number;
  }> = [];
  private onQueueDepth:
    | ((queueMs: number, hwOutMs: number, prePushWaitMs?: number, synthLatencyMs?: number) => void)
    | null = null;

  /** Dedicated AudioWorklet context for Vis-synced AI BGM & ducking passthrough */
  private duckingCtx: AudioContext | null = null;
  private duckingSampleRate = 48000;
  private bgWorkletNode: AudioWorkletNode | null = null;
  private bgWorkletReady = false;
  private bgWorkletInitPromise: Promise<void> | null = null;
  private pendingDuckChunks: Array<{
    left: Float32Array<ArrayBuffer>;
    right: Float32Array<ArrayBuffer>;
    gain: number;
    tailAgeMs: number;
  }> = [];
  private duckByteRemainder: Uint8Array = new Uint8Array(0);
  private bgTargetDelayMs = 25;
  private bgLastSentDelayMs = -1;
  private bgTargetGain = 0;

  setQueueDepthCallback(
    cb: (queueMs: number, hwOutMs: number, prePushWaitMs?: number, synthLatencyMs?: number) => void
  ): void {
    this.onQueueDepth = cb;
  }

  getHardwareOutputLatencyMs(): number {
    if (!this.translatedCtx) return 15;
    const base = typeof this.translatedCtx.baseLatency === 'number' ? this.translatedCtx.baseLatency : 0;
    const out =
      typeof this.translatedCtx.outputLatency === 'number' ? this.translatedCtx.outputLatency : 0;
    const totalMs = (base + out) * 1000;
    return Number.isFinite(totalMs) && totalMs > 0 ? totalMs : 15;
  }

  private ensureTranslatedWorklet(): void {
    if (!this.translatedCtx) {
      // Use 'playback' latencyHint for glitch-free WebAudio under 60fps video decoding
      // (actual baseLatency + outputLatency is measured live and compensated by LiveLipSyncMath)
      this.translatedCtx = new AudioContext({
        sampleRate: 24000,
        latencyHint: 'playback',
      });
      this.translatedGain = this.translatedCtx.createGain();
      this.translatedGain.gain.value = 1.0;
      this.translatedGain.connect(this.translatedCtx.destination);
    }
    if (this.translatedCtx.state === 'suspended') {
      void this.translatedCtx.resume();
    }
    if (!this.workletInitPromise) {
      const ctx = this.translatedCtx;
      this.workletInitPromise = ctx.audioWorklet
        .addModule('./pcm-worklet.js')
        .then(() => {
          const node = new AudioWorkletNode(ctx, 'pcm-speech-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [1],
          });
          if (this.translatedGain) {
            node.connect(this.translatedGain);
          }
          node.port.onmessage = (e) => {
            const msg = e.data as {
              type?: string;
              queueMs?: number;
              waitMs?: number;
              synthLatencyMs?: number;
            };
            if (msg?.type === 'enqueue' && typeof msg.queueMs === 'number') {
              this.onQueueDepth?.(
                msg.queueMs,
                this.getHardwareOutputLatencyMs(),
                msg.waitMs,
                msg.synthLatencyMs
              );
            } else if (msg?.type === 'queue' && typeof msg.queueMs === 'number') {
              this.onQueueDepth?.(msg.queueMs, this.getHardwareOutputLatencyMs());
            }
          };
          this.workletNode = node;
          this.workletReady = true;
          for (const chunk of this.pendingChunks) {
            node.port.postMessage(
              {
                type: 'pcm',
                samples: chunk.samples,
                synthLatencyMs: chunk.synthLatencyMs,
                alignPadMs: chunk.alignPadMs,
              },
              [chunk.samples.buffer]
            );
          }
          this.pendingChunks = [];
        })
        .catch((err) => {
          console.error('[AudioWorklet] Failed to initialize:', err);
          this.workletInitPromise = null;
        });
    }
  }

  private ensureBgWorklet(sampleRate: number): void {
    const targetSr = sampleRate > 0 ? sampleRate : 48000;
    if (this.duckingCtx && this.duckingSampleRate !== targetSr) {
      try {
        void this.duckingCtx.close();
      } catch {
        // Ignore
      }
      this.duckingCtx = null;
      this.bgWorkletNode = null;
      this.bgWorkletReady = false;
      this.bgWorkletInitPromise = null;
      this.pendingDuckChunks = [];
    }

    if (!this.duckingCtx) {
      this.duckingSampleRate = targetSr;
      this.duckingCtx = new AudioContext({
        sampleRate: targetSr,
        latencyHint: 'playback',
      });
    }
    if (this.duckingCtx.state === 'suspended') {
      void this.duckingCtx.resume();
    }
    if (!this.bgWorkletInitPromise) {
      const ctx = this.duckingCtx;
      this.bgWorkletInitPromise = ctx.audioWorklet
        .addModule('./bg-audio-worklet.js')
        .then(() => {
          const node = new AudioWorkletNode(ctx, 'bg-audio-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: { sampleRate: targetSr },
          });
          node.connect(ctx.destination);
          this.bgWorkletNode = node;
          this.bgWorkletReady = true;
          this.bgLastSentDelayMs = this.bgTargetDelayMs;
          node.port.postMessage({
            type: 'config',
            delayMs: this.bgTargetDelayMs,
            gain: this.bgTargetGain,
          });
          for (const chunk of this.pendingDuckChunks) {
            node.port.postMessage(
              {
                type: 'pcm',
                left: chunk.left,
                right: chunk.right,
                gain: chunk.gain,
                tailAgeMs: chunk.tailAgeMs,
              },
              [chunk.left.buffer, chunk.right.buffer]
            );
          }
          this.pendingDuckChunks = [];
        })
        .catch((err) => {
          console.error('[BgAudioWorklet] Failed to initialize:', err);
          this.bgWorkletInitPromise = null;
        });
    }
  }

  /**
   * Sync background music / ducking delay to Cinema Mode's live Vis delay (or 25ms live in Compact Mode).
   */
  setBackgroundDelayMs(delayMs: number): void {
    const clamped = Math.max(25, Math.min(5000, Math.round(delayMs)));
    this.bgTargetDelayMs = clamped;
    if (
      this.bgWorkletReady &&
      this.bgWorkletNode &&
      Math.abs(clamped - this.bgLastSentDelayMs) >= 15
    ) {
      this.bgLastSentDelayMs = clamped;
      this.bgWorkletNode.port.postMessage({ type: 'config', delayMs: clamped });
    }
  }

  setBackgroundGain(gain: number): void {
    this.bgTargetGain = Math.max(0, Math.min(1, gain));
    if (this.bgWorkletReady && this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({
        type: 'config',
        gain: this.bgTargetGain,
      });
    }
  }

  /**
   * Stream native 24kHz Int16LE mono PCM directly into the real-time AudioWorklet ring buffer.
   */
  playTranslatedPcm24k(pcmBytes: Uint8Array, synthLatencyMs?: number, alignPadMs?: number): void {
    const sampleCount = Math.floor(pcmBytes.byteLength / 2);
    if (sampleCount === 0) return;

    this.ensureTranslatedWorklet();

    const samples = new Float32Array(sampleCount);
    const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }

    if (this.workletReady && this.workletNode) {
      this.workletNode.port.postMessage(
        { type: 'pcm', samples, synthLatencyMs, alignPadMs },
        [samples.buffer]
      );
    } else {
      this.pendingChunks.push({ samples, synthLatencyMs, alignPadMs });
    }
  }

  /**
   * Stream byte-aligned 48kHz stereo PCM (AI-separated BGM or ducking) into the Vis-synced AudioWorklet.
   */
  playDuckingPcmFloat32(payload: DuckingAudioPayload): void {
    if (payload.gain <= 0.01) return;
    this.bgTargetGain = payload.gain;
    const sr = payload.sampleRate || 48000;
    this.ensureBgWorklet(sr);

    const channels = Math.max(1, payload.channels);
    const bytesPerFrame = channels * 4;

    let combined = payload.pcmFloat32;
    if (this.duckByteRemainder.byteLength > 0) {
      const merged = new Uint8Array(
        this.duckByteRemainder.byteLength + payload.pcmFloat32.byteLength
      );
      merged.set(this.duckByteRemainder, 0);
      merged.set(payload.pcmFloat32, this.duckByteRemainder.byteLength);
      combined = merged;
    }

    const frames = Math.floor(combined.byteLength / bytesPerFrame);
    const consumedBytes = frames * bytesPerFrame;
    this.duckByteRemainder =
      consumedBytes < combined.byteLength
        ? combined.slice(consumedBytes)
        : new Uint8Array(0);
    if (frames === 0) return;

    const view = new DataView(combined.buffer, combined.byteOffset, consumedBytes);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    if (channels >= 2) {
      for (let f = 0; f < frames; f++) {
        const base = f * channels * 4;
        left[f] = view.getFloat32(base, true);
        right[f] = view.getFloat32(base + 4, true);
      }
    } else {
      for (let f = 0; f < frames; f++) {
        const s = view.getFloat32(f * 4, true);
        left[f] = s;
        right[f] = s;
      }
    }

    // Age of the chunk's trailing edge (subtracts upstream AI lookahead + inference latency so total delay === Vis!)
    const chunkDurMs = (frames / sr) * 1000;
    const tailAgeMs =
      payload.isAiSeparated && typeof payload.capturedAtMs === 'number'
        ? Math.max(0, Math.min(4500, Date.now() - (payload.capturedAtMs + chunkDurMs)))
        : 0;

    if (this.bgWorkletReady && this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage(
        {
          type: 'pcm',
          left,
          right,
          gain: payload.gain,
          tailAgeMs,
        },
        [left.buffer, right.buffer]
      );
    } else {
      this.pendingDuckChunks.push({
        left,
        right,
        gain: payload.gain,
        tailAgeMs,
      });
      if (this.pendingDuckChunks.length > 200) {
        this.pendingDuckChunks.shift();
      }
    }
  }

  /**
   * Immediately flush queued/playing translated audio inside the AudioWorklet.
   */
  flushTranslated(): void {
    this.pendingChunks = [];
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'flush' });
    }
  }

  flushAll(): void {
    this.flushTranslated();
    this.duckByteRemainder = new Uint8Array(0);
    this.pendingDuckChunks = [];
    if (this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({ type: 'flush' });
    }
  }
}

const audioEngine = new WebAudioPlaybackEngine();

// MARK: - DOM References & UI State

const statusDot = document.getElementById('status-dot') as HTMLElement;
const telemetryChip = document.getElementById('telemetry-chip') as HTMLElement;
const latencyBadge = document.getElementById('latency-badge') as HTMLElement;
const appPickerBtn = document.getElementById('app-picker-btn') as HTMLButtonElement;
const selectedAppIcon = document.getElementById('selected-app-icon') as HTMLImageElement;
const selectedAppLabel = document.getElementById('selected-app-label') as HTMLElement;
const refreshAppsBtn = document.getElementById('refresh-apps-btn') as HTMLButtonElement;
const appDropdown = document.getElementById('app-dropdown') as HTMLElement;
const appListEl = document.getElementById('app-list') as HTMLElement;
const startStopBtn = document.getElementById('start-stop-btn') as HTMLButtonElement;
const mirrorBtn = document.getElementById('mirror-btn') as HTMLButtonElement;
const settingsBtn = document.getElementById('settings-btn') as HTMLButtonElement;
const pinBtn = document.getElementById('pin-btn') as HTMLButtonElement;

const dirButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.dir-btn'));
const muteOriginalToggle = document.getElementById('mute-original-toggle') as HTMLInputElement;
const removeVoiceToggle = document.getElementById('remove-voice-toggle') as HTMLInputElement;
const originalVolumeSlider = document.getElementById('original-volume-slider') as HTMLInputElement;
const originalVolumeLabel = document.getElementById('original-volume-label') as HTMLElement;
const duckPresetBtn = document.getElementById('duck-preset-btn') as HTMLButtonElement;
const playVoiceToggle = document.getElementById('play-voice-toggle') as HTMLInputElement;
const audioMeterFill = document.getElementById('audio-meter-fill') as HTMLElement;

const subtitlesPanel = document.getElementById('subtitles-panel') as HTMLElement;
const sourceCaptionEl = document.getElementById('source-caption') as HTMLElement;
const translatedCaptionEl = document.getElementById('translated-caption') as HTMLElement;

// Inline Lip-Sync Cinema DOM elements
const cinemaPanel = document.getElementById('cinema-panel') as HTMLElement;
const cinemaWindowTitleEl = document.getElementById('cinema-window-title') as HTMLElement;
const syncStatusEl = document.getElementById('sync-status') as HTMLElement;
const avDelayBadge = document.getElementById('av-delay-badge') as HTMLElement;
const delayMinusBtn = document.getElementById('delay-minus-btn') as HTMLButtonElement;
const delayPlusBtn = document.getElementById('delay-plus-btn') as HTMLButtonElement;
const delaySlider = document.getElementById('delay-slider') as HTMLInputElement;
const delayLabel = document.getElementById('delay-label') as HTMLElement;
const autoSyncBtn = document.getElementById('auto-sync-btn') as HTMLButtonElement;
const captionsToggle = document.getElementById('captions-toggle') as HTMLInputElement;
const videoCanvas = document.getElementById('video-canvas') as HTMLCanvasElement;
const videoCtx = videoCanvas.getContext('2d', { alpha: false, desynchronized: true });
const stageOverlay = document.getElementById('stage-overlay') as HTMLElement;
const overlayMessage = document.getElementById('overlay-message') as HTMLElement;
const bufferBarWrap = document.getElementById('buffer-bar-wrap') as HTMLElement;
const bufferBarFill = document.getElementById('buffer-bar-fill') as HTMLElement;
const cinemaSubtitleOverlay = document.getElementById('cinema-subtitle-overlay') as HTMLElement;
const cinemaSourceCaptionEl = document.getElementById('cinema-source-caption') as HTMLElement;
const cinemaTranslatedCaptionEl = document.getElementById(
  'cinema-translated-caption'
) as HTMLElement;

const settingsPopover = document.getElementById('settings-popover') as HTMLElement;
const usageBtn = document.getElementById('usage-btn') as HTMLButtonElement;
const usagePopover = document.getElementById('usage-popover') as HTMLElement;
const usageSourceBadge = document.getElementById('usage-source-badge') as HTMLElement;
const usageSessionCostEl = document.getElementById('usage-session-cost') as HTMLElement;
const usageSessionMetaEl = document.getElementById('usage-session-meta') as HTMLElement;
const usageTodayCostEl = document.getElementById('usage-today-cost') as HTMLElement;
const usageTodayMetaEl = document.getElementById('usage-today-meta') as HTMLElement;
const usageAllCostEl = document.getElementById('usage-all-cost') as HTMLElement;
const usageAllMetaEl = document.getElementById('usage-all-meta') as HTMLElement;
const usageResetBtn = document.getElementById('usage-reset-btn') as HTMLButtonElement;
const usageBillingBtn = document.getElementById('usage-billing-btn') as HTMLButtonElement;
const apiKeyInput = document.getElementById('api-key-input') as HTMLInputElement;
const ttsSpeedSelect = document.getElementById('tts-speed-select') as HTMLSelectElement;
const saveCredentialsBtn = document.getElementById('save-credentials-btn') as HTMLButtonElement;
const toastEl = document.getElementById('toast') as HTMLElement;

let state: TranslatorStateSnapshot | null = null;
let apps: AppInfo[] = [];
let selectedApp: AppInfo | null = null;
let dropdownOpen = false;
let dropdownRefreshTimer: number | null = null;
let toastTimer: number | null = null;

let sourceTextBuffer = '';
let translatedTextBuffer = '';

function showToast(level: 'info' | 'warn' | 'error', text: string): void {
  toastEl.textContent = text;
  toastEl.className = `toast ${level}`;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.add('hidden');
  }, 4500);
}

/**
 * Display real-time latency telemetry in milliseconds (speech onset -> first translated audio byte).
 */
function updateLatencyBadge(latencyMs?: number): void {
  if (typeof latencyMs !== 'number' || Number.isNaN(latencyMs)) return;
  const rounded = Math.round(latencyMs);
  latencyBadge.textContent = `${rounded}ms`;
  latencyBadge.title = `Speech onset to first translated byte: ${rounded}ms`;
  latencyBadge.classList.remove('hidden', 'medium', 'slow');
  if (rounded >= 2000) {
    latencyBadge.classList.add('slow');
  } else if (rounded >= 1200) {
    latencyBadge.classList.add('medium');
  }
}

function updateTelemetryChip(
  providerLabel: string,
  telemetry: HandshakeTelemetry | null,
  prewarmed: boolean
): void {
  if (telemetry) {
    telemetryChip.textContent = `${telemetry.regionLabel} · ${telemetry.handshakeMs}ms`;
    telemetryChip.title = `Soniox STT + TTS | STT WS: ${telemetry.sttHandshakeMs}ms | TTS WS: ${telemetry.ttsHandshakeMs}ms | Total: ${telemetry.totalReadyMs}ms | TCP_NODELAY: ${telemetry.tcpNoDelayApplied}`;
  } else {
    telemetryChip.textContent = prewarmed ? `${providerLabel} · warm` : providerLabel;
    telemetryChip.title = `Direct Soniox STT + TTS: ${providerLabel} (TCP_NODELAY enabled, perMessageDeflate disabled)`;
  }
}

function renderState(snapshot: TranslatorStateSnapshot): void {
  state = snapshot;

  document.body.classList.toggle('platform-darwin', snapshot.platform === 'darwin');
  document.body.classList.toggle('platform-win32', snapshot.platform === 'win32');

  statusDot.className = `status-dot ${snapshot.connectionState}`;
  statusDot.title = `Status: ${snapshot.connectionState}${snapshot.prewarmed && !snapshot.running ? ' (pre-warmed)' : ''}`;

  updateTelemetryChip(snapshot.providerLabel, snapshot.telemetry, snapshot.prewarmed);

  // Sync saved non-secret settings into popover inputs when popover is closed
  if (settingsPopover.classList.contains('hidden')) {
    const speedStr = String(snapshot.ttsSpeed ?? 1);
    if (Array.from(ttsSpeedSelect.options).some((opt) => opt.value === speedStr)) {
      ttsSpeedSelect.value = speedStr;
    }
    apiKeyInput.placeholder = snapshot.hasApiKey
      ? '•••••••• (saved — enter new key to replace)'
      : 'SONIOX_API_KEY (Bearer token)';
  }

  startStopBtn.textContent = snapshot.running ? 'Stop' : 'Start';
  startStopBtn.classList.toggle('stop', snapshot.running);

  for (const btn of dirButtons) {
    btn.classList.toggle('active', btn.dataset.dir === snapshot.direction);
  }

  const pct = Math.round(snapshot.playback.originalVolume * 100);
  muteOriginalToggle.checked = snapshot.playback.originalMuted;
  removeVoiceToggle.checked = Boolean(snapshot.playback.removeVoiceOnly);
  originalVolumeSlider.value = String(pct);
  originalVolumeLabel.textContent = `${pct}%`;
  duckPresetBtn.classList.toggle('active', !snapshot.playback.removeVoiceOnly && pct >= 10 && pct <= 20);
  playVoiceToggle.checked = snapshot.playback.playTranslatedVoice;

  const bgGain =
    snapshot.playback.originalMuted || snapshot.playback.originalVolume <= 0.01
      ? 0
      : snapshot.playback.removeVoiceOnly
        ? snapshot.playback.originalVolume
        : snapshot.playback.originalVolume >= 0.99
          ? 0
          : snapshot.playback.originalVolume;
  audioEngine.setBackgroundGain(bgGain);

  const wasRunning = lastRunningState;
  lastRunningState = snapshot.running;

  if (!snapshot.running) {
    audioEngine.flushAll();
    if (wasRunning || isVideoRelayActive()) {
      void stopVideoCapture(true);
    }
  } else if (!wasRunning && cinemaOpen && selectedApp) {
    // Recording started (via Start button or hotkey) -> start cursor-free Lip-Sync relay!
    void syncVideoToApp(selectedApp);
  }
}

function renderAppDropdown(): void {
  appListEl.innerHTML = '';

  if (apps.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'app-option';
    empty.textContent = 'No running audio apps found.';
    appListEl.appendChild(empty);
    return;
  }

  for (const app of apps) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `app-option${selectedApp?.pid === app.pid ? ' selected' : ''}`;

    if (app.iconDataUrl) {
      const img = document.createElement('img');
      img.className = 'app-icon';
      img.src = app.iconDataUrl;
      img.alt = '';
      btn.appendChild(img);
    }

    const nameSpan = document.createElement('span');
    nameSpan.className = 'app-option-name';
    nameSpan.textContent = app.windowTitle ? `${app.name} — ${app.windowTitle}` : app.name;
    btn.appendChild(nameSpan);

    if (app.isProducingAudio) {
      const badge = document.createElement('span');
      badge.className = 'audio-live-badge';
      badge.textContent = 'AUDIO';
      btn.appendChild(badge);
    }

    const pidSpan = document.createElement('span');
    pidSpan.className = 'pid-meta';
    pidSpan.textContent = `#${app.pid}`;
    btn.appendChild(pidSpan);

    btn.addEventListener('click', () => {
      selectApp(app, true);
      closeDropdown();
    });

    appListEl.appendChild(btn);
  }
}

function selectApp(app: AppInfo, triggerPrewarm: boolean): void {
  const changed = selectedApp?.pid !== app.pid;
  selectedApp = app;
  selectedAppLabel.textContent = app.name;
  if (app.iconDataUrl) {
    selectedAppIcon.src = app.iconDataUrl;
    selectedAppIcon.classList.remove('hidden');
  } else {
    selectedAppIcon.classList.add('hidden');
  }

  // Mandatory ultra-low-latency optimization: pre-warm WebSocket + setup handshake immediately on app select!
  if (triggerPrewarm && changed) {
    void api.prewarmForApp({ pid: app.pid, appName: app.name });
  }

  // Only switch video relay if actively recording right now!
  if (cinemaOpen && changed && state?.running) {
    void syncVideoToApp(app);
  }
}

async function refreshApps(): Promise<void> {
  try {
    apps = await api.listApps();
    if (!selectedApp && apps.length > 0) {
      const active = apps.find((a) => a.isProducingAudio) ?? apps[0];
      selectApp(active, true);
    } else if (selectedApp) {
      const updated = apps.find((a) => a.pid === selectedApp?.pid);
      if (updated) selectApp(updated, false);
    }
    if (dropdownOpen) {
      renderAppDropdown();
    }
  } catch (err) {
    showToast('error', `Failed to list apps: ${String(err)}`);
  }
}

function openDropdown(): void {
  dropdownOpen = true;
  appDropdown.classList.remove('hidden');
  settingsPopover.classList.add('hidden');
  usagePopover.classList.add('hidden');
  renderAppDropdown();
  void refreshApps();
  if (dropdownRefreshTimer !== null) window.clearInterval(dropdownRefreshTimer);
  dropdownRefreshTimer = window.setInterval(() => {
    void refreshApps();
  }, 2000);
}

function closeDropdown(): void {
  dropdownOpen = false;
  appDropdown.classList.add('hidden');
  if (dropdownRefreshTimer !== null) {
    window.clearInterval(dropdownRefreshTimer);
    dropdownRefreshTimer = null;
  }
}

// MARK: - Event Bindings

appPickerBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (dropdownOpen) closeDropdown();
  else openDropdown();
});

refreshAppsBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  await refreshApps();
  if (cinemaOpen && state?.running && selectedApp) {
    currentVideoSourceId = null;
    await syncVideoToApp(selectedApp);
  }
});

document.addEventListener('click', (e) => {
  const target = e.target as Node;
  if (dropdownOpen && !appDropdown.contains(target) && !appPickerBtn.contains(target)) {
    closeDropdown();
  }
  if (
    !settingsPopover.classList.contains('hidden') &&
    !settingsPopover.contains(target) &&
    !settingsBtn.contains(target)
  ) {
    settingsPopover.classList.add('hidden');
  }
  if (
    !usagePopover.classList.contains('hidden') &&
    !usagePopover.contains(target) &&
    !usageBtn.contains(target)
  ) {
    usagePopover.classList.add('hidden');
  }
});

function formatUsd(usd: number, compact = false): string {
  if (!Number.isFinite(usd) || usd <= 0) return compact ? '$0.00' : '$0.000';
  if (compact) {
    if (usd < 0.01) return `$${usd.toFixed(3)}`;
    return `$${usd.toFixed(2)}`;
  }
  return usd < 1 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

function formatDurationShort(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function renderUsage(usage: UsageSnapshot | null): void {
  if (!usage) return;

  const pillCost = state?.running
    ? usage.session.estimatedCostUsd
    : usage.today.estimatedCostUsd > 0
      ? usage.today.estimatedCostUsd
      : usage.allTime.estimatedCostUsd;
  const pillPrefix = state?.running ? '' : 'Today ';
  usageBtn.textContent =
    pillPrefix && usage.today.estimatedCostUsd > 0
      ? `${pillPrefix}${formatUsd(usage.today.estimatedCostUsd, true)}`
      : formatUsd(pillCost, true);

  usageSourceBadge.textContent = 'STT + TTS';
  usageSourceBadge.classList.add('exact');

  usageSessionCostEl.textContent = formatUsd(usage.session.estimatedCostUsd);
  usageSessionMetaEl.textContent = `${formatDurationShort(usage.session.inputAudioSec)} in · ${formatDurationShort(usage.session.outputAudioSec)} out`;

  usageTodayCostEl.textContent = formatUsd(usage.today.estimatedCostUsd);
  usageTodayMetaEl.textContent = `${formatDurationShort(usage.today.inputAudioSec)} in · ${formatDurationShort(usage.today.outputAudioSec)} out`;

  usageAllCostEl.textContent = formatUsd(usage.allTime.estimatedCostUsd);
  usageAllMetaEl.textContent = `${formatDurationShort(usage.allTime.inputAudioSec)} in · ${formatDurationShort(usage.allTime.outputAudioSec)} out`;
}

usageBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  closeDropdown();
  settingsPopover.classList.add('hidden');
  usagePopover.classList.toggle('hidden');
  if (!usagePopover.classList.contains('hidden')) {
    void api.getUsageSnapshot().then(renderUsage);
  }
});

usageResetBtn.addEventListener('click', async () => {
  const fresh = await api.resetUsage();
  renderUsage(fresh);
  showToast('info', 'Usage counters reset.');
});

usageBillingBtn.addEventListener('click', () => {
  void api.openBillingPage();
});

startStopBtn.addEventListener('click', async () => {
  if (!state) return;
  if (state.running) {
    await api.stopTranslation();
    return;
  }

  if (!selectedApp) {
    showToast('warn', 'Select a target application first.');
    openDropdown();
    return;
  }

  if (!state.hasCredentials) {
    settingsPopover.classList.remove('hidden');
    apiKeyInput.focus();
    showToast('warn', 'Enter SONIOX_API_KEY in Settings or .env first.');
    return;
  }

  sourceTextBuffer = '';
  translatedTextBuffer = '';
  sourceCaptionEl.textContent = state.prewarmed
    ? `Tap attached to ${selectedApp.name} (pre-warmed)…`
    : `Connecting to ${selectedApp.name}…`;
  translatedCaptionEl.textContent = 'Listening for speech…';

  try {
    await api.startTranslation({
      pid: selectedApp.pid,
      appName: selectedApp.name,
      direction: state.direction,
    });
    sourceCaptionEl.textContent = `Listening to ${selectedApp.name}…`;
  } catch (err) {
    showToast('error', err instanceof Error ? err.message : String(err));
  }
});

for (const btn of dirButtons) {
  btn.addEventListener('click', async () => {
    const dir = btn.dataset.dir as TranslationDirection;
    try {
      await api.setDirection(dir);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    }
  });
}

muteOriginalToggle.addEventListener('change', async () => {
  await api.setOriginalMuted(muteOriginalToggle.checked);
});

removeVoiceToggle.addEventListener('change', async () => {
  await api.setRemoveVoiceOnly(removeVoiceToggle.checked);
});

originalVolumeSlider.addEventListener('input', async () => {
  const pct = Number(originalVolumeSlider.value);
  originalVolumeLabel.textContent = `${pct}%`;
  await api.setOriginalVolume(pct / 100);
});

duckPresetBtn.addEventListener('click', async () => {
  const currentPct = Number(originalVolumeSlider.value);
  if (currentPct >= 10 && currentPct <= 20) {
    await api.setOriginalVolume(0);
  } else {
    await api.setOriginalVolume(0.15);
  }
});

playVoiceToggle.addEventListener('change', async () => {
  await api.setPlayTranslatedVoice(playVoiceToggle.checked);
});

settingsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  closeDropdown();
  usagePopover.classList.add('hidden');
  settingsPopover.classList.toggle('hidden');
  if (!settingsPopover.classList.contains('hidden')) {
    apiKeyInput.focus();
  }
});

saveCredentialsBtn.addEventListener('click', async () => {
  const key = apiKeyInput.value.trim();

  if (!key && !state?.hasApiKey) {
    showToast('warn', 'Enter your SONIOX_API_KEY first.');
    apiKeyInput.focus();
    return;
  }

  const parsedSpeed = Number(ttsSpeedSelect.value) || 1.0;
  const res = await api.setCredentials({
    apiKey: key || undefined,
    ttsSpeed: parsedSpeed,
  });
  apiKeyInput.value = '';
  settingsPopover.classList.add('hidden');
  showToast('info', `Saved settings (${res.providerLabel}).`);
});

pinBtn.addEventListener('click', async () => {
  const res = await api.togglePin();
  pinBtn.classList.toggle('active', res.pinned);
});

// MARK: - Inline Lip-Sync Delayed Video Engine (Cursor-Free macOS ScreenCaptureKit H.264 + Full Realtime Dynamic Sync)

class LiveLipSyncMath {
  private readonly audioTapOverheadMs = 25;
  // Post-drawImage compositor/vsync + ScreenCaptureKit grab constant (~30ms; transit & decode are measured live!)
  private readonly videoDisplayOverheadMs = 30;
  private readonly defaultPlayoutWaitMs = 80;
  // Tight deadband + smooth multi-gear slew locks Vis tightly within ±100ms without visible lurch
  private readonly deadbandMs = 35;
  private readonly minSlewMsPerSec = 45;
  private readonly maxSlewMsPerSec = 140;
  private readonly largeDriftMaxSlewMsPerSec = 240;

  // Paired exact per-phrase end-to-end audio delay: (tap + THIS phrase's synthLatency + THIS phrase's prePushWait + hwOut)
  private combinedAudioWindow: number[] = [];
  private latencyWindow: number[] = [];
  private smoothedAudioMsEma: number | null = null;
  private fallbackTranslationLatencyMs = 2450;
  private liveQueueMs = 0;
  private lastPlayoutWaitMs = 80;
  private audioOutputHwMs = 20;
  private nativeOutputHwFloorMs = 15;
  private outputDeviceLabel = '';
  private videoTransitMsEma = 25;
  private decodeMsEma = 12;
  private visualBiasMsEma = 0;
  private visualDelayMsEma: number | null = null;
  private hasInitialLock = false;

  resetForNewRun(): void {
    this.hasInitialLock = false;
    this.combinedAudioWindow = [];
    this.latencyWindow = [];
    this.smoothedAudioMsEma = null;
    this.liveQueueMs = 0;
    this.lastPlayoutWaitMs = 80;
    this.visualBiasMsEma = 0;
    this.visualDelayMsEma = null;
  }

  recordOutputRoute(info: {
    outputHwLatencyMs: number;
    outputTransport: string;
    outputDeviceName: string;
  }): void {
    if (Number.isFinite(info.outputHwLatencyMs) && info.outputHwLatencyMs >= 0 && info.outputHwLatencyMs <= 600) {
      this.nativeOutputHwFloorMs = info.outputHwLatencyMs;
      this.audioOutputHwMs = Math.max(this.audioOutputHwMs, info.outputHwLatencyMs);
      if (info.outputTransport !== 'bluetooth' && info.outputTransport !== 'airplay') {
        this.audioOutputHwMs = info.outputHwLatencyMs;
      }
    }
    this.outputDeviceLabel = info.outputDeviceName || '';
  }

  recordTranslationLatency(latencyMs: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 800 || latencyMs > 4500) return;
    this.latencyWindow.push(latencyMs);
    if (this.latencyWindow.length > 9) this.latencyWindow.shift();
  }

  recordAudioPlayoutQueue(
    queueMs: number,
    hwOutMs?: number,
    prePushWaitMs?: number,
    synthLatencyMs?: number
  ): void {
    if (Number.isFinite(queueMs) && queueMs >= 0 && queueMs <= 30_000) {
      this.liveQueueMs = Math.round(queueMs);
    }
    if (typeof hwOutMs === 'number' && Number.isFinite(hwOutMs) && hwOutMs >= 0 && hwOutMs <= 600) {
      const effectiveHw = Math.max(hwOutMs, this.nativeOutputHwFloorMs);
      this.audioOutputHwMs = this.audioOutputHwMs * 0.8 + effectiveHw * 0.2;
    }
    if (typeof prePushWaitMs === 'number' && Number.isFinite(prePushWaitMs) && prePushWaitMs >= 0) {
      const clampedWait = Math.max(80, Math.min(2500, Math.round(prePushWaitMs)));
      this.lastPlayoutWaitMs = clampedWait;
      // Pair THIS phrase's synthLatency with THIS phrase's prePushWait -> zero double-counting!
      if (
        typeof synthLatencyMs === 'number' &&
        Number.isFinite(synthLatencyMs) &&
        synthLatencyMs >= 800 &&
        synthLatencyMs <= 4500
      ) {
        const pairedTotal =
          this.audioTapOverheadMs + synthLatencyMs + clampedWait + Math.round(this.audioOutputHwMs);
        if (pairedTotal >= 500 && pairedTotal <= 5000) {
          this.combinedAudioWindow.push(pairedTotal);
          if (this.combinedAudioWindow.length > 9) this.combinedAudioWindow.shift();
          const med = this.medianOf(this.combinedAudioWindow, pairedTotal);
          this.smoothedAudioMsEma =
            this.smoothedAudioMsEma === null
              ? med
              : this.smoothedAudioMsEma * 0.35 + med * 0.65;
        }
      }
    } else if (queueMs === 0) {
      this.lastPlayoutWaitMs = 80;
    }
  }

  recordVideoTransitMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 800) return;
    this.videoTransitMsEma = this.videoTransitMsEma * 0.85 + ms * 0.15;
  }

  recordDecodeMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 500) return;
    this.decodeMsEma = this.decodeMsEma * 0.8 + ms * 0.2;
  }

  recordVisualDelayMs(ms: number, poppedTargetDelayMs?: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 6000) return;
    this.visualDelayMsEma =
      this.visualDelayMsEma === null ? ms : this.visualDelayMsEma * 0.75 + ms * 0.25;
    if (typeof poppedTargetDelayMs === 'number' && Number.isFinite(poppedTargetDelayMs)) {
      // Unmodeled rAF / decoder buffering bias independent of delay slewing -> zero overshoot!
      const modeled = poppedTargetDelayMs + this.videoDisplayOverheadMs + this.decodeMsEma;
      const residual = Math.max(-100, Math.min(200, ms - modeled));
      this.visualBiasMsEma = this.visualBiasMsEma * 0.88 + residual * 0.12;
    }
  }

  private medianOf(arr: number[], fallback: number): number {
    if (arr.length === 0) return fallback;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  getMedianTranslationMs(): number {
    return this.medianOf(this.latencyWindow, this.fallbackTranslationLatencyMs);
  }

  getBreakdown(currentQueueDelayMs?: number) {
    const translationMs = Math.round(this.getMedianTranslationMs());
    const hwOutMs = Math.round(this.audioOutputHwMs);
    const fallbackTotalAudioMs =
      this.audioTapOverheadMs + translationMs + this.defaultPlayoutWaitMs + hwOutMs;
    const totalAudioMs = Math.round(
      this.smoothedAudioMsEma ?? this.medianOf(this.combinedAudioWindow, fallbackTotalAudioMs)
    );
    const liveAudioDelayMs = totalAudioMs;
    const liveQueueMs = this.liveQueueMs;
    const livePlayoutWaitMs = Math.round(this.lastPlayoutWaitMs);
    const transitMs = Math.round(this.videoTransitMsEma);
    const decodeMs = Math.round(this.decodeMsEma);
    // Note: transitMs is subtracted per-frame from effectiveCapturedAtMs in delayQueue,
    // so targetQueueDelayMs subtracts display + decode + measured residual rAF/decoder bias (zero double-counting!)
    const visualBiasMs = Math.round(this.visualBiasMsEma);
    const totalVideoOverheadMs = this.videoDisplayOverheadMs + decodeMs + visualBiasMs;
    const targetQueueDelayMs = Math.max(
      0,
      Math.min(4500, Math.round(totalAudioMs - totalVideoOverheadMs))
    );
    const liveVisualDelayMs =
      this.visualDelayMsEma !== null
        ? Math.round(this.visualDelayMsEma)
        : Math.round((currentQueueDelayMs ?? targetQueueDelayMs) + totalVideoOverheadMs);
    const avDeltaMs = liveAudioDelayMs - liveVisualDelayMs;
    return {
      translationMs,
      playoutMs: Math.max(0, totalAudioMs - this.audioTapOverheadMs - translationMs - hwOutMs),
      livePlayoutWaitMs,
      liveQueueMs,
      hwOutMs,
      totalAudioMs,
      liveAudioDelayMs,
      liveVisualDelayMs,
      avDeltaMs,
      transitMs,
      decodeMs,
      totalVideoOverheadMs,
      targetQueueDelayMs,
      samples: this.combinedAudioWindow.length || this.latencyWindow.length,
      outputDeviceLabel: this.outputDeviceLabel,
    };
  }

  stepAutoDelay(currentDelayMs: number, dtMs: number, allowInitialSnap = true): number {
    const target = this.getBreakdown(currentDelayMs).targetQueueDelayMs;
    if (!this.hasInitialLock && (this.combinedAudioWindow.length >= 1 || this.latencyWindow.length >= 1)) {
      this.hasInitialLock = true;
      // Only snap instantaneously while still on the buffering overlay; once video is visible,
      // always slew smoothly so the video never freezes or hard-jumps on the first phrase!
      if (allowInitialSnap) {
        return target;
      }
    }
    const err = target - currentDelayMs;
    const absErr = Math.abs(err);
    if (absErr < this.deadbandMs) return currentDelayMs;
    const slewCap = absErr > 350 ? this.largeDriftMaxSlewMsPerSec : this.maxSlewMsPerSec;
    const slew = Math.min(slewCap, Math.max(this.minSlewMsPerSec, absErr * 0.65));
    const maxStep = Math.max(1, (slew * Math.max(0, dtMs)) / 1000);
    return absErr <= maxStep ? target : currentDelayMs + Math.sign(err) * maxStep;
  }
}

interface QueuedEncodedPacket {
  chunk: EncodedVideoChunk;
  capturedAtMs: number;
  isKeyFrame: boolean;
}

class EncodedDelayQueue {
  private queue: QueuedEncodedPacket[] = [];
  private delayMs = 1550;
  private readonly maxBufferMs = 6000;

  getDelayMs(): number {
    return this.delayMs;
  }
  setDelayMs(ms: number): void {
    this.delayMs = Math.max(0, Math.min(4500, ms));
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
  popDue(nowMs: number): QueuedEncodedPacket[] {
    if (this.queue.length === 0) return [];
    // Only skip ahead to a keyframe on large downward shifts (>350ms) so normal playback never lurches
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
    while (this.queue.length > 0 && nowMs - this.queue[0].capturedAtMs >= this.delayMs) {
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

const lipSyncMath = new LiveLipSyncMath();
const delayQueue = new EncodedDelayQueue();
let cinemaOpen = true;
let autoSyncEnabled = true;
let lastRunningState = false;
let currentVideoSourceId: string | null = null;
let nativeVideoActive = false;
let nativeDecoderHasKeyFrame = false;
let lastNativeCodec = 'avc1.64002A';
let webCodecsActiveCodec: 'h264' | 'vp8' = 'vp8';
let webCodecsH264CodecString = 'avc1.640032';
let configuringWebCodecs = false;

let activeVideoStream: MediaStream | null = null;
let activeVideoReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let videoEncoder: VideoEncoder | null = null;
let videoDecoder: VideoDecoder | null = null;
const decodedFrameQueue: VideoFrame[] = [];
const MAX_DECODED_QUEUE = 3;
let renderRafId: number | null = null;
let captureRunId = 0;

let encodedWidth = 0;
let encodedHeight = 0;
let frameCounter = 0;
let renderedFrames = 0;
let fpsWindowStart = performance.now();
let lastTickMs = performance.now();
let lastStatusUiUpdateMs = 0;
let currentFps = 0;
let hasRenderedFirstFrame = false;

const encodeStartTimes = new Map<number, number>();
const decodeStartTimes = new Map<number, number>();
const frameCapturePerfTimes = new Map<number, { capPerf: number; poppedDelayMs: number }>();

function isVideoRelayActive(): boolean {
  return nativeVideoActive || activeVideoStream !== null || renderRafId !== null;
}

audioEngine.setQueueDepthCallback((queueMs, hwOutMs, prePushWaitMs, synthLatencyMs) => {
  lipSyncMath.recordAudioPlayoutQueue(queueMs, hwOutMs, prePushWaitMs, synthLatencyMs);
  if (hasRenderedFirstFrame) {
    updateSyncStatusTooltip();
  }
});

let lastRenderedDelaySliderVal = '';
let lastRenderedDelayLabelText = '';

function updateDelayUI(ms: number): void {
  const clamped = Math.max(0, Math.min(4500, Math.round(ms)));
  delayQueue.setDelayMs(clamped);
  if (cinemaOpen && !hasRenderedFirstFrame) {
    const b = lipSyncMath.getBreakdown(clamped);
    audioEngine.setBackgroundDelayMs(Math.max(25, b.liveVisualDelayMs - 25 - b.hwOutMs));
  }
  const sliderVal = String(Math.round(clamped / 50) * 50);
  if (sliderVal !== lastRenderedDelaySliderVal) {
    lastRenderedDelaySliderVal = sliderVal;
    delaySlider.value = sliderVal;
  }
  const labelText = `${(clamped / 1000).toFixed(2)}s`;
  if (labelText !== lastRenderedDelayLabelText) {
    lastRenderedDelayLabelText = labelText;
    delayLabel.textContent = labelText;
  }
}

function updateSyncStatusTooltip(): void {
  const b = lipSyncMath.getBreakdown(delayQueue.getDelayMs());
  const mode = autoSyncEnabled ? 'Auto' : 'Manual';
  if (hasRenderedFirstFrame) {
    syncStatusEl.textContent = `${mode} · ${currentFps}fps`;

    const visSec = (b.liveVisualDelayMs / 1000).toFixed(2);
    const audSec = (b.liveAudioDelayMs / 1000).toFixed(2);
    const absDelta = Math.abs(b.avDeltaMs);
    const sign = b.avDeltaMs > 0 ? '+' : '';
    let offsetText: string;
    let severity: 'synced' | 'warn' | 'lag';
    if (absDelta <= 120) {
      offsetText = `Δ ${sign}${b.avDeltaMs}ms`;
      severity = 'synced';
    } else if (b.avDeltaMs > 0) {
      offsetText = `Aud +${b.avDeltaMs}ms behind`;
      severity = absDelta <= 350 ? 'warn' : 'lag';
    } else {
      offsetText = `Aud ${absDelta}ms ahead`;
      severity = absDelta <= 350 ? 'warn' : 'lag';
    }
    avDelayBadge.textContent = `Vis ${visSec}s · Aud ${audSec}s · ${offsetText}`;
    avDelayBadge.className = `av-delay-badge ${severity}`;
    if (cinemaOpen) {
      audioEngine.setBackgroundDelayMs(Math.max(25, b.liveVisualDelayMs - 25 - b.hwOutMs));
    }
  }
  const hwTag = b.outputDeviceLabel ? `hwOut ${b.outputDeviceLabel}` : 'hwOut';
  const offsetDesc =
    Math.abs(b.avDeltaMs) <= 20
      ? 'in sync'
      : b.avDeltaMs > 0
        ? `audio ${b.avDeltaMs}ms behind visual`
        : `audio ${Math.abs(b.avDeltaMs)}ms ahead of visual`;
  const detail =
    `Visual Delay: ${b.liveVisualDelayMs}ms (${Math.round(delayQueue.getDelayMs())}ms queue + ${b.decodeMs}ms dec + 30ms vsync; ${b.transitMs}ms transit comp.)\n` +
    `Audio Delay: ${b.liveAudioDelayMs}ms (25ms tap + ${b.translationMs}ms STT+TTS [${b.samples}] + ${b.livePlayoutWaitMs}ms wait [liveQ ${b.liveQueueMs}ms] + ${b.hwOutMs}ms ${hwTag})\n` +
    `Offset (Audio − Visual): ${b.avDeltaMs > 0 ? '+' : ''}${b.avDeltaMs}ms (${offsetDesc}) · Auto target: ${b.targetQueueDelayMs}ms`;
  syncStatusEl.title = detail;
  avDelayBadge.title = detail;
  autoSyncBtn.title = detail;
}

function setAutoSync(enabled: boolean): void {
  autoSyncEnabled = enabled;
  autoSyncBtn.classList.toggle('active', enabled);
  if (enabled) {
    updateDelayUI(lipSyncMath.getBreakdown().targetQueueDelayMs);
  }
  updateSyncStatusTooltip();
}

async function stopVideoCapture(showIdleMessage = false): Promise<void> {
  captureRunId++;
  nativeVideoActive = false;
  nativeDecoderHasKeyFrame = false;
  currentVideoSourceId = null;

  if (renderRafId !== null) {
    cancelAnimationFrame(renderRafId);
    renderRafId = null;
  }
  try {
    await api.stopNativeVideo();
  } catch {
    // Ignore
  }
  if (activeVideoReader) {
    try {
      await activeVideoReader.cancel();
    } catch {
      // Ignore
    }
    activeVideoReader = null;
  }
  if (activeVideoStream) {
    for (const track of activeVideoStream.getTracks()) track.stop();
    activeVideoStream = null;
  }
  if (videoEncoder) {
    try {
      if (videoEncoder.state !== 'closed') videoEncoder.close();
    } catch {
      // Ignore
    }
    videoEncoder = null;
  }
  if (videoDecoder) {
    try {
      if (videoDecoder.state !== 'closed') videoDecoder.close();
    } catch {
      // Ignore
    }
    videoDecoder = null;
  }
  while (decodedFrameQueue.length > 0) {
    try {
      decodedFrameQueue.shift()?.close();
    } catch {
      // Ignore
    }
  }
  delayQueue.clear();
  encodeStartTimes.clear();
  decodeStartTimes.clear();
  frameCapturePerfTimes.clear();
  encodedWidth = 0;
  encodedHeight = 0;
  frameCounter = 0;
  hasRenderedFirstFrame = false;
  syncStatusEl.textContent = 'Idle';
  syncStatusEl.classList.remove('live');
  avDelayBadge.classList.add('hidden');
  avDelayBadge.textContent = '';

  if (videoCtx && videoCanvas.width > 0 && videoCanvas.height > 0) {
    videoCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
  }

  if (showIdleMessage) {
    cinemaWindowTitleEl.textContent = selectedApp
      ? `${selectedApp.name} — ready (stopped)`
      : 'Select an app and click Start';
    stageOverlay.classList.remove('hidden');
    bufferBarWrap.classList.add('hidden');
    overlayMessage.textContent =
      'Click Start to begin live translation & cursor-free Lip-Sync video.';
  }
}

function startRenderLoop(runId: number): void {
  fpsWindowStart = performance.now();
  lastTickMs = fpsWindowStart;
  renderedFrames = 0;

  const tick = () => {
    if (runId !== captureRunId) return;
    const now = performance.now();
    const dtMs = now - lastTickMs;
    lastTickMs = now;

    // Paced 1-frame-per-vsync presentation prevents rAF jitter from discarding real 60fps frames
    if (decodedFrameQueue.length > 0 && videoCtx) {
      const frameToDraw = decodedFrameQueue.shift()!;
      if (
        videoCanvas.width !== frameToDraw.displayWidth ||
        videoCanvas.height !== frameToDraw.displayHeight
      ) {
        videoCanvas.width = frameToDraw.displayWidth;
        videoCanvas.height = frameToDraw.displayHeight;
      }
      videoCtx.drawImage(frameToDraw, 0, 0, videoCanvas.width, videoCanvas.height);
      frameToDraw.close();
      if (!hasRenderedFirstFrame) {
        hasRenderedFirstFrame = true;
        stageOverlay.classList.add('hidden');
        syncStatusEl.classList.add('live');
        updateSyncStatusTooltip();
      }
      renderedFrames++;
    }

    if (autoSyncEnabled) {
      const nextDelay = lipSyncMath.stepAutoDelay(
        delayQueue.getDelayMs(),
        dtMs,
        !hasRenderedFirstFrame
      );
      if (Math.abs(nextDelay - delayQueue.getDelayMs()) >= 1) {
        updateDelayUI(nextDelay);
      }
    }

    if (!hasRenderedFirstFrame) {
      const span = delayQueue.bufferedSpanMs(now);
      const target = Math.max(1, delayQueue.getDelayMs());
      const pct = Math.min(100, Math.round((span / target) * 100));
      bufferBarFill.style.width = `${pct}%`;
      overlayMessage.textContent = `Buffering ${(delayQueue.getDelayMs() / 1000).toFixed(2)}s cursor-free lip-sync delay… (${pct}%)`;
    }

    if (videoDecoder && videoDecoder.state === 'configured') {
      // Never let WebCodecs decodeQueueSize pile up and add hidden growing lag!
      if (videoDecoder.decodeQueueSize >= 8) {
        // Wait for hardware decoder to drain; if severely backed up, reset cleanly on next keyframe
        if (videoDecoder.decodeQueueSize >= 14) {
          videoDecoder.reset();
          if (nativeVideoActive) {
            const codec = lastNativeCodec || 'avc1.64002A';
            videoDecoder.configure({
              codec,
              hardwareAcceleration: 'prefer-hardware',
              optimizeForLatency: true,
              avc: { format: 'annexb' },
            } as VideoDecoderConfig);
            nativeDecoderHasKeyFrame = false;
          } else if (webCodecsActiveCodec === 'h264') {
            videoDecoder.configure({
              codec: webCodecsH264CodecString,
              hardwareAcceleration: 'prefer-hardware',
              optimizeForLatency: true,
              avc: { format: 'annexb' },
            } as VideoDecoderConfig);
          } else {
            videoDecoder.configure({
              codec: 'vp8',
              codedWidth: encodedWidth || undefined,
              codedHeight: encodedHeight || undefined,
              hardwareAcceleration: 'prefer-hardware',
              optimizeForLatency: true,
            });
          }
        }
      } else {
        const due = delayQueue.popDue(now);
        for (const item of due) {
          if (nativeVideoActive && !nativeDecoderHasKeyFrame) {
            if (!item.isKeyFrame) continue;
            nativeDecoderHasKeyFrame = true;
          }
          try {
            decodeStartTimes.set(item.chunk.timestamp, now);
            frameCapturePerfTimes.set(item.chunk.timestamp, {
              capPerf: item.capturedAtMs,
              poppedDelayMs: delayQueue.getDelayMs(),
            });
            if (decodeStartTimes.size > 240) decodeStartTimes.clear();
            if (frameCapturePerfTimes.size > 240) frameCapturePerfTimes.clear();
            videoDecoder.decode(item.chunk);
          } catch {
            nativeDecoderHasKeyFrame = false;
          }
        }
      }
    }

    if (now - fpsWindowStart >= 1000) {
      currentFps = Math.round((renderedFrames * 1000) / (now - fpsWindowStart));
      renderedFrames = 0;
      fpsWindowStart = now;
      lastStatusUiUpdateMs = now;
      updateSyncStatusTooltip();
    } else if (hasRenderedFirstFrame && now - lastStatusUiUpdateMs >= 250) {
      lastStatusUiUpdateMs = now;
      updateSyncStatusTooltip();
    }

    renderRafId = requestAnimationFrame(tick);
  };
  renderRafId = requestAnimationFrame(tick);
}

function createSharedVideoDecoder(): VideoDecoder {
  return new VideoDecoder({
    output: (decodedFrame: VideoFrame) => {
      const nowPerf = performance.now();
      const decodeStart = decodeStartTimes.get(decodedFrame.timestamp);
      if (decodeStart !== undefined) {
        decodeStartTimes.delete(decodedFrame.timestamp);
        lipSyncMath.recordDecodeMs(nowPerf - decodeStart);
      }
      const capInfo = frameCapturePerfTimes.get(decodedFrame.timestamp);
      if (capInfo !== undefined) {
        frameCapturePerfTimes.delete(decodedFrame.timestamp);
        lipSyncMath.recordVisualDelayMs(nowPerf - capInfo.capPerf + 30, capInfo.poppedDelayMs);
      }
      decodedFrameQueue.push(decodedFrame);
      while (decodedFrameQueue.length > MAX_DECODED_QUEUE) {
        try {
          decodedFrameQueue.shift()?.close();
        } catch {
          // Ignore
        }
      }
    },
    error: (err) => {
      console.error('[Sync] VideoDecoder error:', err);
      nativeDecoderHasKeyFrame = false;
    },
  });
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

async function startNativeMacCursorFreeCapture(app: AppInfo): Promise<void> {
  await stopVideoCapture(false);
  lipSyncMath.resetForNewRun();
  const runId = ++captureRunId;

  stageOverlay.classList.remove('hidden');
  bufferBarWrap.classList.remove('hidden');
  bufferBarFill.style.width = '0%';
  overlayMessage.textContent = `Buffering ${(delayQueue.getDelayMs() / 1000).toFixed(2)}s cursor-free lip-sync delay…`;
  syncStatusEl.textContent = 'Buffering…';

  // Arm decoder & listener BEFORE startNativeVideo resolves so Keyframe #0 is NEVER dropped
  // (critical when starting capture on a paused/static window before playback begins!).
  nativeVideoActive = true;
  nativeDecoderHasKeyFrame = false;
  videoDecoder = createSharedVideoDecoder();

  try {
    const meta = await api.startNativeVideo({
      pid: app.pid,
      windowId: app.windowIds?.[0],
    });
    if (runId !== captureRunId || !state?.running) {
      nativeVideoActive = false;
      await api.stopNativeVideo();
      return;
    }

    cinemaWindowTitleEl.textContent = meta.windowTitle || app.name;
    encodedWidth = meta.width;
    encodedHeight = meta.height;

    startRenderLoop(runId);
  } catch (err) {
    if (runId === captureRunId) {
      nativeVideoActive = false;
      overlayMessage.textContent = `Cursor-free capture failed: ${err instanceof Error ? err.message : String(err)}.`;
      bufferBarWrap.classList.add('hidden');
      syncStatusEl.textContent = 'Error';
    }
  }
}

api.onNativeVideoFrame((frame: NativeVideoFramePayload) => {
  if (!nativeVideoActive || !state?.running) return;
  if (frame.isKeyFrame && videoDecoder) {
    const codec = extractAvcCodecFromAnnexB(frame.data);
    if (videoDecoder.state === 'unconfigured') {
      const resolvedCodec = codec ?? 'avc1.64002A';
      lastNativeCodec = resolvedCodec;
      // Omit hardcoded codedWidth/codedHeight so Annex-B SPS seamlessly drives live resize/fullscreen!
      videoDecoder.configure({
        codec: resolvedCodec,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
        avc: { format: 'annexb' },
      } as VideoDecoderConfig);
    } else if (codec && codec !== lastNativeCodec) {
      lastNativeCodec = codec;
    }
  } else if (videoDecoder && videoDecoder.state === 'unconfigured') {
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
    lipSyncMath.recordVideoTransitMs(transitMs);
  }
  delayQueue.push(chunk, arrivalNow - transitMs);
});

async function configureVideoCodecs(width: number, height: number): Promise<void> {
  const w = Math.max(160, width & ~1);
  const h = Math.max(90, height & ~1);
  if ((w === encodedWidth && h === encodedHeight && videoEncoder && videoDecoder) || configuringWebCodecs) {
    return;
  }

  configuringWebCodecs = true;
  try {
    encodedWidth = w;
    encodedHeight = h;
    while (decodedFrameQueue.length > 0) {
      try {
        decodedFrameQueue.shift()?.close();
      } catch {
        // Ignore
      }
    }
    delayQueue.clear();
    encodeStartTimes.clear();
    decodeStartTimes.clear();
    frameCapturePerfTimes.clear();
    frameCounter = 0;

    if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close();
    if (videoDecoder && videoDecoder.state !== 'closed') videoDecoder.close();

    // Cap at 1080p60 @ 12 Mbps for silky-smooth 60fps across all GPUs & IPC
    const bitrate = 12_000_000;

    // Prefer hardware H.264 (NVENC / QuickSync / AMF / VA-API) on Windows & Linux for minimal CPU usage
    let chosenH264: string | null = null;
    for (const candidate of ['avc1.640032', 'avc1.42E02A']) {
      try {
        const encSupport = await VideoEncoder.isConfigSupported({
          codec: candidate,
          width: w,
          height: h,
          bitrate,
          framerate: 60,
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

    videoDecoder = createSharedVideoDecoder();
    videoEncoder = new VideoEncoder({
      output: (chunk: EncodedVideoChunk) => {
        const now = performance.now();
        const encStart = encodeStartTimes.get(chunk.timestamp);
        if (encStart !== undefined) encodeStartTimes.delete(chunk.timestamp);
        delayQueue.push(chunk, encStart ?? now);
      },
      error: (err) => console.error('[Sync] VideoEncoder error:', err),
    });

    if (chosenH264) {
      webCodecsActiveCodec = 'h264';
      webCodecsH264CodecString = chosenH264;
      videoDecoder.configure({
        codec: chosenH264,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
        avc: { format: 'annexb' },
      } as VideoDecoderConfig);
      videoEncoder.configure({
        codec: chosenH264,
        width: w,
        height: h,
        bitrate,
        framerate: 60,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'realtime',
        avc: { format: 'annexb' },
      } as VideoEncoderConfig);
    } else {
      webCodecsActiveCodec = 'vp8';
      videoDecoder.configure({
        codec: 'vp8',
        codedWidth: w,
        codedHeight: h,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
      });
      videoEncoder.configure({
        codec: 'vp8',
        width: w,
        height: h,
        bitrate,
        framerate: 60,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'realtime',
      });
    }
  } finally {
    configuringWebCodecs = false;
  }
}

async function startVideoCaptureForWindow(sourceId: string): Promise<void> {
  await stopVideoCapture(false);
  if (!sourceId) return;

  const runId = ++captureRunId;
  stageOverlay.classList.remove('hidden');
  bufferBarWrap.classList.remove('hidden');
  bufferBarFill.style.width = '0%';
  overlayMessage.textContent = `Buffering ${(delayQueue.getDelayMs() / 1000).toFixed(2)}s lip-sync delay…`;
  syncStatusEl.textContent = 'Buffering…';

  try {
    const constraints = {
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
          maxWidth: 1920,
          maxHeight: 1080,
          maxFrameRate: 60,
        },
      },
    } as unknown as MediaStreamConstraints;

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (runId !== captureRunId || !state?.running) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    activeVideoStream = stream;
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) throw new Error('No video track returned.');
    if (!window.MediaStreamTrackProcessor || typeof VideoEncoder === 'undefined') {
      throw new Error('WebCodecs / MediaStreamTrackProcessor unavailable.');
    }

    const processor = new window.MediaStreamTrackProcessor({ track: videoTrack });
    const reader = processor.readable.getReader();
    activeVideoReader = reader;

    startRenderLoop(runId);

    void (async () => {
      try {
        while (runId === captureRunId) {
          const { value: frame, done } = await reader.read();
          if (done || !frame) break;
          if (runId !== captureRunId) {
            frame.close();
            break;
          }
          await configureVideoCodecs(
            frame.displayWidth || frame.codedWidth,
            frame.displayHeight || frame.codedHeight
          );
          if (videoEncoder && videoEncoder.state === 'configured' && videoEncoder.encodeQueueSize < 12) {
            encodeStartTimes.set(frame.timestamp, performance.now());
            if (encodeStartTimes.size > 240) encodeStartTimes.clear();
            const keyFrame = frameCounter % 30 === 0;
            frameCounter++;
            videoEncoder.encode(frame, { keyFrame });
          }
          frame.close();
        }
      } catch (err) {
        if (runId === captureRunId) console.error('[Sync] Capture pump error:', err);
      }
    })();
  } catch (err) {
    if (runId === captureRunId) {
      overlayMessage.textContent = `Capture failed: ${err instanceof Error ? err.message : String(err)}.`;
      bufferBarWrap.classList.add('hidden');
      syncStatusEl.textContent = 'Error';
    }
  }
}

async function syncVideoToApp(app: AppInfo | null): Promise<void> {
  if (!cinemaOpen || !state?.running) return;
  if (!app) {
    await stopVideoCapture(true);
    return;
  }

  // On macOS, use native ScreenCaptureKit (`showsCursor = false`) + VideoToolbox H.264!
  if (state.platform === 'darwin') {
    await startNativeMacCursorFreeCapture(app);
    return;
  }

  // Fallback on Windows/Linux: Electron desktopCapturer + WebCodecs VP8
  const resolved: WindowCaptureSource | null = await api.resolveWindowForApp({
    pid: app.pid,
    appName: app.name,
    windowIds: app.windowIds,
  });

  if (!resolved) {
    currentVideoSourceId = null;
    cinemaWindowTitleEl.textContent = `${app.name} (no visible window)`;
    await stopVideoCapture(false);
    stageOverlay.classList.remove('hidden');
    bufferBarWrap.classList.add('hidden');
    overlayMessage.textContent = `No visible window found for ${app.name}.`;
    return;
  }

  cinemaWindowTitleEl.textContent = resolved.name;
  if (resolved.id === currentVideoSourceId && activeVideoStream) {
    return;
  }
  currentVideoSourceId = resolved.id;
  await startVideoCaptureForWindow(resolved.id);
}

async function toggleCinemaMode(open: boolean): Promise<void> {
  cinemaOpen = open;
  mirrorBtn.classList.toggle('active', open);
  cinemaPanel.classList.toggle('hidden', !open);
  subtitlesPanel.classList.toggle('hidden', open);
  await api.setSyncMode(open);

  if (open) {
    const b = lipSyncMath.getBreakdown();
    updateDelayUI(b.targetQueueDelayMs);
    audioEngine.setBackgroundDelayMs(Math.max(25, b.liveVisualDelayMs - 25 - b.hwOutMs));
    setAutoSync(autoSyncEnabled);
    if (state?.running && selectedApp) {
      await syncVideoToApp(selectedApp);
    } else {
      await stopVideoCapture(true);
    }
  } else {
    audioEngine.setBackgroundDelayMs(25);
    await stopVideoCapture(false);
  }
}

mirrorBtn.addEventListener('click', () => {
  void toggleCinemaMode(!cinemaOpen);
});

delaySlider.addEventListener('input', () => {
  setAutoSync(false);
  updateDelayUI(Number(delaySlider.value));
  updateSyncStatusTooltip();
});

delayMinusBtn.addEventListener('click', () => {
  setAutoSync(false);
  updateDelayUI(delayQueue.getDelayMs() - 100);
  updateSyncStatusTooltip();
});

delayPlusBtn.addEventListener('click', () => {
  setAutoSync(false);
  updateDelayUI(delayQueue.getDelayMs() + 100);
  updateSyncStatusTooltip();
});

autoSyncBtn.addEventListener('click', () => {
  setAutoSync(!autoSyncEnabled);
});

captionsToggle.addEventListener('change', () => {
  cinemaSubtitleOverlay.classList.toggle('hidden', !captionsToggle.checked);
});

window.addEventListener('beforeunload', () => {
  void stopVideoCapture();
});

// MARK: - IPC Subscriptions

api.onStateChanged((snapshot) => {
  renderState(snapshot);
});

api.onUsageChanged((usage) => {
  renderUsage(usage);
});

api.onTelemetry((telemetry) => {
  if (state) {
    updateTelemetryChip(state.providerLabel, telemetry, state.prewarmed);
  }
});

api.onSubtitle((payload: SubtitlePayload) => {
  if (payload.latencyMs !== undefined) {
    updateLatencyBadge(payload.latencyMs);
    lipSyncMath.recordTranslationLatency(payload.latencyMs);
    updateSyncStatusTooltip();
  }

  if (payload.kind === 'source') {
    if (payload.finalText) {
      sourceTextBuffer = appendCaptionText(sourceTextBuffer, payload.finalText);
    }
    const display = trimCaptionWindow(sourceTextBuffer + (payload.interimText || ''));
    sourceCaptionEl.textContent = display;
    cinemaSourceCaptionEl.textContent = display;
  } else {
    if (payload.finalText) {
      translatedTextBuffer = appendCaptionText(translatedTextBuffer, payload.finalText);
    }
    const display = trimCaptionWindow(translatedTextBuffer + (payload.interimText || ''));
    translatedCaptionEl.textContent = display;
    cinemaTranslatedCaptionEl.textContent = display;
  }
});

api.onTranslatedAudio((payload: TranslatedAudioPayload) => {
  let alignPadMs: number | undefined;
  if (payload.latencyMs !== undefined) {
    updateLatencyBadge(payload.latencyMs);
    lipSyncMath.recordTranslationLatency(payload.latencyMs);
    const b = lipSyncMath.getBreakdown(delayQueue.getDelayMs());
    // If a short phrase arrives earlier than live Cinema video while playout queue is nearly empty,
    // pad the difference so the voice aligns right with the delayed speaker's lips on screen!
    if (cinemaOpen && hasRenderedFirstFrame && payload.latencyMs >= 800) {
      const estPhraseAudMs = 25 + payload.latencyMs + Math.max(80, b.liveQueueMs) + b.hwOutMs;
      const earlyByMs = b.liveVisualDelayMs - estPhraseAudMs;
      if (earlyByMs > 30) {
        alignPadMs = Math.min(450, Math.round(earlyByMs));
      }
    }
    updateSyncStatusTooltip();
  }
  audioEngine.playTranslatedPcm24k(payload.pcm24k, payload.latencyMs, alignPadMs);
});

api.onOutputRoute((info) => {
  lipSyncMath.recordOutputRoute(info);
  updateSyncStatusTooltip();
});

api.onDuckingAudio((payload: DuckingAudioPayload) => {
  audioEngine.playDuckingPcmFloat32(payload);
});

api.onInterrupted(() => {
  audioEngine.flushTranslated();
});

api.onAudioLevel((rms: number) => {
  const pct = Math.min(100, Math.round(Math.pow(rms * 4.2, 0.7) * 100));
  audioMeterFill.style.width = `${pct}%`;
});

api.onToast((toast) => {
  showToast(toast.level, toast.text);
});

function trimCaptionWindow(text: string): string {
  const clean = text.trim();
  if (clean.length > 180) {
    return '…' + clean.slice(clean.length - 179);
  }
  return clean;
}

function appendCaptionText(existing: string, incoming: string): string {
  return trimCaptionWindow(existing + incoming);
}

// MARK: - Bootstrap

async function init(): Promise<void> {
  updateDelayUI(lipSyncMath.getBreakdown().targetQueueDelayMs);
  setAutoSync(true);
  const snapshot = await api.getState();
  renderState(snapshot);
  renderUsage(await api.getUsageSnapshot());
  await refreshApps();
  // Do NOT start video relay until the user clicks Start!
  await stopVideoCapture(true);
}

void init();
