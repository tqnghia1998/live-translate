import type { AppInfo } from '../audio/appDiscovery';
import type { TranslationDirection, TtsProvider } from '../config/constants';
import type { LocalTtsModelStatus } from '../soniox/localModelManager';
import type { AppleVoiceInfo, HandshakeTelemetry } from '../soniox/types';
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
  private pendingChunks: Float32Array<ArrayBuffer>[] = [];
  private onQueueDepth: ((queueMs: number, hwOutMs: number) => void) | null = null;

  /** Separate interactive context for optional 48kHz stereo ducking passthrough */
  private duckingCtx: AudioContext | null = null;
  private duckingGain: GainNode | null = null;
  private nextDuckingTime = 0;
  private activeDuckingSources = new Set<AudioBufferSourceNode>();
  private duckByteRemainder: Uint8Array = new Uint8Array(0);

  setQueueDepthCallback(cb: (queueMs: number, hwOutMs: number) => void): void {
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
      // Initialize OS output stream natively at 24kHz (`audio/pcm;rate=24000`)
      this.translatedCtx = new AudioContext({
        sampleRate: 24000,
        latencyHint: 'interactive',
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
        .addModule('./wsola-worklet.js')
        .then(() => {
          const node = new AudioWorkletNode(ctx, 'wsola-speech-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [1],
          });
          if (this.translatedGain) {
            node.connect(this.translatedGain);
          }
          node.port.onmessage = (e) => {
            const msg = e.data as { type?: string; queueMs?: number };
            if (msg?.type === 'queue' && typeof msg.queueMs === 'number') {
              this.onQueueDepth?.(msg.queueMs, this.getHardwareOutputLatencyMs());
            }
          };
          this.workletNode = node;
          this.workletReady = true;
          for (const chunk of this.pendingChunks) {
            node.port.postMessage({ type: 'pcm', samples: chunk }, [chunk.buffer]);
          }
          this.pendingChunks = [];
        })
        .catch((err) => {
          console.error('[AudioWorklet] Failed to initialize:', err);
          this.workletInitPromise = null;
        });
    }
  }

  private ensureDuckingContext(): AudioContext {
    if (!this.duckingCtx) {
      this.duckingCtx = new AudioContext({ latencyHint: 'interactive' });
      this.duckingGain = this.duckingCtx.createGain();
      this.duckingGain.gain.value = 0.0;
      this.duckingGain.connect(this.duckingCtx.destination);
    }
    if (this.duckingCtx.state === 'suspended') {
      void this.duckingCtx.resume();
    }
    return this.duckingCtx;
  }

  /**
   * Stream native 24kHz Int16LE mono PCM directly into the real-time AudioWorklet ring buffer.
   */
  playTranslatedPcm24k(pcmBytes: Uint8Array): void {
    const sampleCount = Math.floor(pcmBytes.byteLength / 2);
    if (sampleCount === 0) return;

    this.ensureTranslatedWorklet();

    const samples = new Float32Array(sampleCount);
    const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }

    if (this.workletReady && this.workletNode) {
      this.workletNode.port.postMessage({ type: 'pcm', samples }, [samples.buffer]);
    } else {
      this.pendingChunks.push(samples);
    }
  }

  /**
   * Mix a byte-aligned low-latency ducked passthrough copy (e.g., 15% original volume).
   */
  playDuckingPcmFloat32(payload: DuckingAudioPayload): void {
    if (payload.gain <= 0.01) return;
    const ctx = this.ensureDuckingContext();
    if (!this.duckingGain) return;

    this.duckingGain.gain.setTargetAtTime(payload.gain, ctx.currentTime, 0.015);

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
    const audioBuffer = ctx.createBuffer(channels, frames, payload.sampleRate || 48000);

    for (let ch = 0; ch < channels; ch++) {
      const chData = audioBuffer.getChannelData(ch);
      for (let f = 0; f < frames; f++) {
        chData[f] = view.getFloat32((f * channels + ch) * 4, true);
      }
    }

    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(this.duckingGain);

    const now = ctx.currentTime;
    if (this.nextDuckingTime < now + 0.005 || this.nextDuckingTime - now > 0.15) {
      this.nextDuckingTime = now + 0.025;
    }
    const startAt = this.nextDuckingTime;
    this.nextDuckingTime += audioBuffer.duration;

    this.activeDuckingSources.add(src);
    src.onended = () => {
      this.activeDuckingSources.delete(src);
    };
    src.start(startAt);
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
    for (const src of this.activeDuckingSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    this.activeDuckingSources.clear();
    this.nextDuckingTime = 0;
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
const ttsProviderButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.tts-provider-btn')
);
const localVoiceRow = document.getElementById('local-voice-row') as HTMLElement;
const localModelStatusTextEl = document.getElementById('local-model-status-text') as HTMLElement;
const downloadLocalModelsBtn = document.getElementById(
  'download-local-models-btn'
) as HTMLButtonElement;
const localDownloadBarWrap = document.getElementById('local-download-bar-wrap') as HTMLElement;
const localDownloadBarFill = document.getElementById('local-download-bar-fill') as HTMLElement;
const appleVoiceRow = document.getElementById('apple-voice-row') as HTMLElement;
const appleVoiceNameEl = document.getElementById('apple-voice-name') as HTMLElement;
const appleVoiceQualityEl = document.getElementById('apple-voice-quality') as HTMLElement;
const appleCompactHintEl = document.getElementById('apple-compact-hint') as HTMLElement;
const ttsSpeedSelect = document.getElementById('tts-speed-select') as HTMLSelectElement;
const saveCredentialsBtn = document.getElementById('save-credentials-btn') as HTMLButtonElement;
const toastEl = document.getElementById('toast') as HTMLElement;

let state: TranslatorStateSnapshot | null = null;
let selectedTtsProvider: TtsProvider = 'local';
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
    telemetryChip.title = `Soniox STT + ${telemetry.ttsProvider === 'apple' ? 'Apple Built-In' : 'Matcha Local'} | STT WS: ${telemetry.sttHandshakeMs}ms | Local TTS init: ${telemetry.ttsHandshakeMs}ms | Total: ${telemetry.totalReadyMs}ms | TCP_NODELAY: ${telemetry.tcpNoDelayApplied}`;
  } else {
    telemetryChip.textContent = prewarmed ? `${providerLabel} · warm` : providerLabel;
    telemetryChip.title = `Direct Soniox STT + local TTS: ${providerLabel} (TCP_NODELAY enabled, perMessageDeflate disabled)`;
  }
}

function syncLocalModelStatusUI(localStatus: LocalTtsModelStatus | null | undefined): void {
  if (!localStatus) return;
  localModelStatusTextEl.textContent = localStatus.stageLabel;
  if (localStatus.downloading) {
    downloadLocalModelsBtn.disabled = true;
    downloadLocalModelsBtn.textContent = `${localStatus.progressPct}%`;
    localDownloadBarWrap.classList.remove('hidden');
    localDownloadBarFill.style.width = `${localStatus.progressPct}%`;
  } else if (localStatus.installed) {
    downloadLocalModelsBtn.disabled = true;
    downloadLocalModelsBtn.textContent = 'Ready ✓';
    localDownloadBarWrap.classList.add('hidden');
  } else {
    downloadLocalModelsBtn.disabled = false;
    downloadLocalModelsBtn.textContent = 'Download (~170 MB)';
    localDownloadBarWrap.classList.add('hidden');
  }
}

function syncTtsProviderUI(
  provider: TtsProvider,
  appleInfo: AppleVoiceInfo | null,
  localStatus?: LocalTtsModelStatus | null
): void {
  const normalized: TtsProvider = provider === 'apple' ? 'apple' : 'local';
  selectedTtsProvider = normalized;
  for (const btn of ttsProviderButtons) {
    btn.classList.toggle('active', btn.dataset.tts === normalized);
  }
  localVoiceRow.classList.toggle('hidden', normalized !== 'local');
  appleVoiceRow.classList.toggle('hidden', normalized !== 'apple');

  syncLocalModelStatusUI(localStatus ?? state?.localModelStatus);

  if (appleInfo) {
    appleVoiceNameEl.textContent = `${appleInfo.voiceName} (${appleInfo.language})`;
    appleVoiceQualityEl.textContent = appleInfo.quality;
    appleVoiceQualityEl.classList.toggle('exact', !appleInfo.isCompactOnly);
    appleCompactHintEl.classList.toggle('hidden', !appleInfo.isCompactOnly);
  } else {
    appleVoiceNameEl.textContent = 'System Default (macOS AVSpeechSynthesizer)';
    appleVoiceQualityEl.textContent = 'default';
    appleVoiceQualityEl.classList.remove('exact');
    appleCompactHintEl.classList.add('hidden');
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
    syncTtsProviderUI(snapshot.ttsProvider, snapshot.appleVoiceInfo, snapshot.localModelStatus);
    const speedStr = String(snapshot.ttsSpeed ?? 1.1);
    if (Array.from(ttsSpeedSelect.options).some((opt) => opt.value === speedStr)) {
      ttsSpeedSelect.value = speedStr;
    }
    apiKeyInput.placeholder = snapshot.hasApiKey
      ? '•••••••• (saved — enter new key to replace)'
      : 'SONIOX_API_KEY (Bearer token)';
  } else {
    syncLocalModelStatusUI(snapshot.localModelStatus);
  }

  startStopBtn.textContent = snapshot.running ? 'Stop' : 'Start';
  startStopBtn.classList.toggle('stop', snapshot.running);

  for (const btn of dirButtons) {
    btn.classList.toggle('active', btn.dataset.dir === snapshot.direction);
  }

  const pct = Math.round(snapshot.playback.originalVolume * 100);
  muteOriginalToggle.checked = snapshot.playback.originalMuted;
  originalVolumeSlider.value = String(pct);
  originalVolumeLabel.textContent = `${pct}%`;
  duckPresetBtn.classList.toggle('active', pct >= 10 && pct <= 20);
  playVoiceToggle.checked = snapshot.playback.playTranslatedVoice;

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

  usageSourceBadge.textContent = 'STT Only ($0 TTS)';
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

for (const btn of ttsProviderButtons) {
  btn.addEventListener('click', () => {
    const next = btn.dataset.tts as TtsProvider;
    if (next === 'apple' && state && !state.appleTtsAvailable) {
      showToast('warn', 'Apple Built-In TTS requires macOS (run "npm run build" to compile native/bin/apple_tts).');
      return;
    }
    syncTtsProviderUI(next, state?.appleVoiceInfo ?? null, state?.localModelStatus ?? null);
  });
}

downloadLocalModelsBtn.addEventListener('click', async () => {
  downloadLocalModelsBtn.disabled = true;
  downloadLocalModelsBtn.textContent = 'Starting…';
  localDownloadBarWrap.classList.remove('hidden');
  const finalStatus = await api.downloadLocalTtsModels();
  syncLocalModelStatusUI(finalStatus);
  if (finalStatus.installed) {
    showToast('info', 'Matcha EN + ZH local models downloaded and ready!');
  }
});

settingsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  closeDropdown();
  usagePopover.classList.add('hidden');
  settingsPopover.classList.toggle('hidden');
  if (!settingsPopover.classList.contains('hidden')) {
    syncTtsProviderUI(
      state?.ttsProvider ?? 'local',
      state?.appleVoiceInfo ?? null,
      state?.localModelStatus ?? null
    );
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

  if (selectedTtsProvider === 'local') {
    const localSt = await api.getLocalTtsStatus();
    if (!localSt.installed) {
      showToast('warn', 'Click "Download (~170 MB)" first to install Matcha Local models.');
      syncLocalModelStatusUI(localSt);
      return;
    }
  }

  const res = await api.setCredentials({
    apiKey: key || undefined,
    ttsProvider: selectedTtsProvider,
    ttsSpeed: Number(ttsSpeedSelect.value) || 1.1,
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
  // Steady worklet jitter cushion (kept constant for video delay so transient PCM bursts NEVER freeze/jerk video!)
  private readonly steadyPlayoutCushionMs = 120;
  private readonly deadbandMs = 90;
  private readonly smoothSlewMsPerSec = 50;
  private readonly fastSlewMsPerSec = 180;

  private latencyWindow: number[] = [];
  private fallbackTranslationLatencyMs = 1150;
  private liveQueueMs = 0;
  private audioOutputHwMs = 20;
  private nativeOutputHwFloorMs = 15;
  private outputDeviceLabel = '';
  private videoTransitMsEma = 25;
  private decodeMsEma = 12;
  private hasInitialLock = false;

  resetForNewRun(): void {
    this.hasInitialLock = false;
    this.liveQueueMs = 0;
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
    if (!Number.isFinite(latencyMs) || latencyMs < 550 || latencyMs > 3800) return;
    this.latencyWindow.push(latencyMs);
    if (this.latencyWindow.length > 5) this.latencyWindow.shift();
  }

  recordAudioPlayoutQueue(queueMs: number, hwOutMs?: number): void {
    if (Number.isFinite(queueMs) && queueMs >= 0 && queueMs <= 5000) {
      this.liveQueueMs = Math.round(queueMs);
    }
    if (typeof hwOutMs === 'number' && Number.isFinite(hwOutMs) && hwOutMs >= 0 && hwOutMs <= 600) {
      const effectiveHw = Math.max(hwOutMs, this.nativeOutputHwFloorMs);
      this.audioOutputHwMs = this.audioOutputHwMs * 0.8 + effectiveHw * 0.2;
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

  getMedianTranslationMs(): number {
    if (this.latencyWindow.length === 0) return this.fallbackTranslationLatencyMs;
    const sorted = [...this.latencyWindow].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  getBreakdown() {
    const translationMs = Math.round(this.getMedianTranslationMs());
    const playoutMs = this.steadyPlayoutCushionMs;
    const liveQueueMs = this.liveQueueMs;
    const hwOutMs = Math.round(this.audioOutputHwMs);
    const totalAudioMs = this.audioTapOverheadMs + translationMs + playoutMs + hwOutMs;
    const transitMs = Math.round(this.videoTransitMsEma);
    const decodeMs = Math.round(this.decodeMsEma);
    // Note: transitMs is subtracted per-frame from effectiveCapturedAtMs in delayQueue,
    // so targetQueueDelayMs only subtracts display + decode overhead (zero double-counting!)
    const totalVideoOverheadMs = this.videoDisplayOverheadMs + decodeMs;
    const targetQueueDelayMs = Math.max(
      0,
      Math.min(3500, Math.round(totalAudioMs - totalVideoOverheadMs))
    );
    return {
      translationMs,
      playoutMs,
      liveQueueMs,
      hwOutMs,
      totalAudioMs,
      transitMs,
      decodeMs,
      totalVideoOverheadMs,
      targetQueueDelayMs,
      samples: this.latencyWindow.length,
      outputDeviceLabel: this.outputDeviceLabel,
    };
  }

  stepAutoDelay(currentDelayMs: number, dtMs: number): number {
    const target = this.getBreakdown().targetQueueDelayMs;
    if (!this.hasInitialLock && this.latencyWindow.length >= 1) {
      this.hasInitialLock = true;
      return target;
    }
    const err = target - currentDelayMs;
    const absErr = Math.abs(err);
    if (absErr < this.deadbandMs) return currentDelayMs;
    const slew = absErr > 200 ? this.fastSlewMsPerSec : this.smoothSlewMsPerSec;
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
    this.delayMs = Math.max(0, Math.min(3500, ms));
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
    const oldestAge = nowMs - this.queue[0].capturedAtMs;
    if (oldestAge > this.delayMs + 250) {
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

let activeVideoStream: MediaStream | null = null;
let activeVideoReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let videoEncoder: VideoEncoder | null = null;
let videoDecoder: VideoDecoder | null = null;
let renderRafId: number | null = null;
let captureRunId = 0;

let encodedWidth = 0;
let encodedHeight = 0;
let frameCounter = 0;
let renderedFrames = 0;
let fpsWindowStart = performance.now();
let lastTickMs = performance.now();
let currentFps = 0;
let hasRenderedFirstFrame = false;

const encodeStartTimes = new Map<number, number>();
const decodeStartTimes = new Map<number, number>();

function isVideoRelayActive(): boolean {
  return nativeVideoActive || activeVideoStream !== null || renderRafId !== null;
}

audioEngine.setQueueDepthCallback((queueMs, hwOutMs) => {
  lipSyncMath.recordAudioPlayoutQueue(queueMs, hwOutMs);
});

function updateDelayUI(ms: number): void {
  const clamped = Math.max(0, Math.min(3500, Math.round(ms)));
  delayQueue.setDelayMs(clamped);
  delaySlider.value = String(Math.round(clamped / 50) * 50);
  delayLabel.textContent = `${(clamped / 1000).toFixed(2)}s`;
}

function updateSyncStatusTooltip(): void {
  const b = lipSyncMath.getBreakdown();
  const mode = autoSyncEnabled ? 'Auto' : 'Manual';
  const delaySec = (delayQueue.getDelayMs() / 1000).toFixed(2);
  if (hasRenderedFirstFrame) {
    syncStatusEl.textContent = `${mode} · ${delaySec}s · ${currentFps}fps`;
  }
  const hwTag = b.outputDeviceLabel ? `hwOut ${b.outputDeviceLabel}` : 'hwOut';
  const detail =
    `Realtime Lip-Sync: Audio ${b.totalAudioMs}ms (25ms tap + ${b.translationMs}ms Soniox [${b.samples}] + ${b.playoutMs}ms cushion [liveQ ${b.liveQueueMs}ms] + ${b.hwOutMs}ms ${hwTag})` +
    ` − Video ${b.totalVideoOverheadMs}ms (30ms vsync + ${b.decodeMs}ms dec; ${b.transitMs}ms enc/IPC compensated per-frame) = ${b.targetQueueDelayMs}ms`;
  syncStatusEl.title = detail;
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
  delayQueue.clear();
  encodeStartTimes.clear();
  decodeStartTimes.clear();
  encodedWidth = 0;
  encodedHeight = 0;
  frameCounter = 0;
  hasRenderedFirstFrame = false;
  syncStatusEl.textContent = 'Idle';
  syncStatusEl.classList.remove('live');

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

    if (autoSyncEnabled) {
      const nextDelay = lipSyncMath.stepAutoDelay(delayQueue.getDelayMs(), dtMs);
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
              codedWidth: encodedWidth || undefined,
              codedHeight: encodedHeight || undefined,
              hardwareAcceleration: 'prefer-hardware',
              optimizeForLatency: true,
              avc: { format: 'annexb' },
            } as VideoDecoderConfig);
            nativeDecoderHasKeyFrame = false;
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
            if (decodeStartTimes.size > 240) decodeStartTimes.clear();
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
      updateSyncStatusTooltip();
    }

    renderRafId = requestAnimationFrame(tick);
  };
  renderRafId = requestAnimationFrame(tick);
}

function createSharedVideoDecoder(): VideoDecoder {
  return new VideoDecoder({
    output: (decodedFrame: VideoFrame) => {
      const decodeStart = decodeStartTimes.get(decodedFrame.timestamp);
      if (decodeStart !== undefined) {
        decodeStartTimes.delete(decodedFrame.timestamp);
        lipSyncMath.recordDecodeMs(performance.now() - decodeStart);
      }
      if (videoCtx) {
        if (
          videoCanvas.width !== decodedFrame.displayWidth ||
          videoCanvas.height !== decodedFrame.displayHeight
        ) {
          videoCanvas.width = decodedFrame.displayWidth;
          videoCanvas.height = decodedFrame.displayHeight;
        }
        videoCtx.drawImage(decodedFrame, 0, 0, videoCanvas.width, videoCanvas.height);
        if (!hasRenderedFirstFrame) {
          hasRenderedFirstFrame = true;
          stageOverlay.classList.add('hidden');
          syncStatusEl.classList.add('live');
          updateSyncStatusTooltip();
        }
        renderedFrames++;
      }
      decodedFrame.close();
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
  if (videoDecoder && videoDecoder.state === 'unconfigured') {
    if (!frame.isKeyFrame) return;
    const codec = extractAvcCodecFromAnnexB(frame.data) ?? 'avc1.64002A';
    lastNativeCodec = codec;
    videoDecoder.configure({
      codec,
      codedWidth: encodedWidth || undefined,
      codedHeight: encodedHeight || undefined,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
      avc: { format: 'annexb' },
    } as VideoDecoderConfig);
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

function configureVideoCodecs(width: number, height: number): void {
  const w = Math.max(160, width & ~1);
  const h = Math.max(90, height & ~1);
  if (w === encodedWidth && h === encodedHeight && videoEncoder && videoDecoder) return;

  encodedWidth = w;
  encodedHeight = h;
  delayQueue.clear();
  encodeStartTimes.clear();
  decodeStartTimes.clear();
  frameCounter = 0;

  if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close();
  if (videoDecoder && videoDecoder.state !== 'closed') videoDecoder.close();

  videoDecoder = createSharedVideoDecoder();
  videoDecoder.configure({ codec: 'vp8', codedWidth: w, codedHeight: h, optimizeForLatency: true });

  videoEncoder = new VideoEncoder({
    output: (chunk: EncodedVideoChunk) => {
      const now = performance.now();
      const encStart = encodeStartTimes.get(chunk.timestamp);
      if (encStart !== undefined) encodeStartTimes.delete(chunk.timestamp);
      delayQueue.push(chunk, encStart ?? now);
    },
    error: (err) => console.error('[Sync] VideoEncoder error:', err),
  });

  videoEncoder.configure({
    codec: 'vp8',
    width: w,
    height: h,
    bitrate: 12_000_000,
    framerate: 60,
    latencyMode: 'realtime',
  });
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
          configureVideoCodecs(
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
    updateDelayUI(lipSyncMath.getBreakdown().targetQueueDelayMs);
    setAutoSync(autoSyncEnabled);
    if (state?.running && selectedApp) {
      await syncVideoToApp(selectedApp);
    } else {
      await stopVideoCapture(true);
    }
  } else {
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
  if (payload.latencyMs !== undefined) {
    updateLatencyBadge(payload.latencyMs);
    lipSyncMath.recordTranslationLatency(payload.latencyMs);
    updateSyncStatusTooltip();
  }
  audioEngine.playTranslatedPcm24k(payload.pcm24k);
});

api.onSpeechLatency((evt) => {
  if (typeof evt.latencyMs === 'number') {
    updateLatencyBadge(evt.latencyMs);
    lipSyncMath.recordTranslationLatency(evt.latencyMs);
    updateSyncStatusTooltip();
  }
});

api.onLocalTtsProgress((localStatus) => {
  if (state) state.localModelStatus = localStatus;
  syncLocalModelStatusUI(localStatus);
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
