import type { AppInfo } from '../audio/appDiscovery';
import type { SupportedLanguage, TtsProvider } from '../config/constants';
import type { UsageSnapshot } from '../soniox/usageTracker';
import type {
  BgmAudioPayload,
  NativeVideoFramePayload,
  RawPassthroughAudioPayload,
  RawPassWindowPayload,
  SubtitlePayload,
  TranslatedAudioPayload,
  TranslatorAPI,
  TranslatorStateSnapshot,
  WindowCaptureSource,
} from '../preload';
import { LiveLipSyncMath } from './lipSyncMath.js';

declare global {
  interface Window {
    translatorAPI: TranslatorAPI;
    MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => {
      readable: ReadableStream<VideoFrame>;
    };
  }
}

const api = window.translatorAPI;

interface WorkletQueueTelemetry {
  queueMs: number;
  hwOutMs: number;
  prePushWaitMs?: number;
  synthLatencyMs?: number;
  trimmedMs?: number;
  primed?: boolean;
}

// MARK: - Native 24kHz Real-Time AudioWorklet Engine (+ Vis-Synced AI BGM Playback)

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
  private onQueueDepth: ((info: WorkletQueueTelemetry) => void) | null = null;

  /** Dedicated AudioWorklet context for Vis-synced AI BGM playback */
  private bgmCtx: AudioContext | null = null;
  private bgmGain: GainNode | null = null;
  private bgmSampleRate = 48000;
  private bgWorkletNode: AudioWorkletNode | null = null;
  private bgWorkletReady = false;
  private bgWorkletInitPromise: Promise<void> | null = null;
  private videoBufferingGated = false;
  private bufferingGateTimer: number | null = null;
  private pendingBgmChunks: Array<{
    left: Float32Array<ArrayBuffer>;
    right: Float32Array<ArrayBuffer>;
    gain: number;
    capturedAtMs?: number;
    chunkDurMs: number;
  }> = [];
  private pendingPassWindows: RawPassWindowPayload[] = [];
  private bgmByteRemainder: Uint8Array = new Uint8Array(0);
  private rawByteRemainder: Uint8Array = new Uint8Array(0);
  private bgTargetDelayMs = 25;
  private bgLastSentDelayMs = -1;
  private bgTargetGain = 0;

  setQueueDepthCallback(cb: (info: WorkletQueueTelemetry) => void): void {
    this.onQueueDepth = cb;
  }

  /** Pre-load BOTH speech & BGM AudioWorklets on Start so Chunk #1 has 0ms init pileup */
  warmUp(): void {
    this.ensureTranslatedWorklet();
    this.ensureBgWorklet(this.bgmSampleRate);
  }

  /**
   * Synchronized Cinema Mode startup gate: holds both translated voice & BGM output silently at 0
   * while video is still behind the "Buffering..." overlay, then fades both in smoothly (25ms)
   * on the exact rAF tick Video Frame #0 renders so audio NEVER plays early into a blank screen!
   * Includes a 4.5s safety timeout so audio-only or minimized windows never stay muted.
   */
  setVideoBufferingGate(gated: boolean): void {
    this.videoBufferingGated = gated;
    if (this.bufferingGateTimer !== null) {
      window.clearTimeout(this.bufferingGateTimer);
      this.bufferingGateTimer = null;
    }
    const target = gated ? 0.0 : 1.0;
    const rampSec = gated ? 0.01 : 0.025;
    if (this.translatedCtx && this.translatedGain) {
      const now = this.translatedCtx.currentTime;
      this.translatedGain.gain.cancelScheduledValues(now);
      this.translatedGain.gain.setValueAtTime(this.translatedGain.gain.value, now);
      this.translatedGain.gain.linearRampToValueAtTime(target, now + rampSec);
    }
    if (this.bgmCtx && this.bgmGain) {
      const now = this.bgmCtx.currentTime;
      this.bgmGain.gain.cancelScheduledValues(now);
      this.bgmGain.gain.setValueAtTime(this.bgmGain.gain.value, now);
      this.bgmGain.gain.linearRampToValueAtTime(target, now + rampSec);
    }
    if (gated) {
      this.bufferingGateTimer = window.setTimeout(() => {
        this.bufferingGateTimer = null;
        if (this.videoBufferingGated) {
          this.setVideoBufferingGate(false);
        }
      }, 4500);
    }
  }

  getHardwareOutputLatencyMs(): number {
    if (!this.translatedCtx) return 15;
    const base = typeof this.translatedCtx.baseLatency === 'number' ? this.translatedCtx.baseLatency : 0;
    const out =
      typeof this.translatedCtx.outputLatency === 'number' ? this.translatedCtx.outputLatency : 0;
    const totalMs = (base + out) * 1000;
    return Number.isFinite(totalMs) && totalMs > 0 ? totalMs : 15;
  }

  getBgmHardwareOutputLatencyMs(): number {
    if (!this.bgmCtx) return this.getHardwareOutputLatencyMs();
    const base = typeof this.bgmCtx.baseLatency === 'number' ? this.bgmCtx.baseLatency : 0;
    const out = typeof this.bgmCtx.outputLatency === 'number' ? this.bgmCtx.outputLatency : 0;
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
      this.translatedGain.gain.value = this.videoBufferingGated ? 0.0 : 1.0;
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
              trimmedMs?: number;
              primed?: boolean;
            };
            if (msg?.type === 'enqueue' && typeof msg.queueMs === 'number') {
              this.onQueueDepth?.({
                queueMs: msg.queueMs,
                hwOutMs: this.getHardwareOutputLatencyMs(),
                prePushWaitMs: msg.waitMs,
                synthLatencyMs: msg.synthLatencyMs,
                primed: msg.primed,
              });
            } else if (msg?.type === 'queue' && typeof msg.queueMs === 'number') {
              this.onQueueDepth?.({
                queueMs: msg.queueMs,
                hwOutMs: this.getHardwareOutputLatencyMs(),
                trimmedMs: msg.trimmedMs,
                primed: msg.primed,
              });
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
    if (this.bgmCtx && this.bgmSampleRate !== targetSr) {
      try {
        void this.bgmCtx.close();
      } catch {
        // Ignore
      }
      this.bgmCtx = null;
      this.bgmGain = null;
      this.bgWorkletNode = null;
      this.bgWorkletReady = false;
      this.bgWorkletInitPromise = null;
      this.pendingBgmChunks = [];
    }

    if (!this.bgmCtx) {
      this.bgmSampleRate = targetSr;
      this.bgmCtx = new AudioContext({
        sampleRate: targetSr,
        latencyHint: 'playback',
      });
      this.bgmGain = this.bgmCtx.createGain();
      this.bgmGain.gain.value = this.videoBufferingGated ? 0.0 : 1.0;
      this.bgmGain.connect(this.bgmCtx.destination);
    }
    if (this.bgmCtx.state === 'suspended') {
      void this.bgmCtx.resume();
    }
    if (!this.bgWorkletInitPromise) {
      const ctx = this.bgmCtx;
      this.bgWorkletInitPromise = ctx.audioWorklet
        .addModule('./bg-audio-worklet.js')
        .then(() => {
          const node = new AudioWorkletNode(ctx, 'bg-audio-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: { sampleRate: targetSr },
          });
          if (this.bgmGain) {
            node.connect(this.bgmGain);
          } else {
            node.connect(ctx.destination);
          }
          this.bgWorkletNode = node;
          this.bgWorkletReady = true;
          this.bgLastSentDelayMs = this.bgTargetDelayMs;
          node.port.postMessage({
            type: 'config',
            delayMs: this.bgTargetDelayMs,
            gain: this.bgTargetGain,
          });
          const flushNow = Date.now();
          for (const chunk of this.pendingBgmChunks) {
            const tailAgeMs =
              typeof chunk.capturedAtMs === 'number'
                ? Math.max(0, Math.min(4500, flushNow - (chunk.capturedAtMs + chunk.chunkDurMs)))
                : 0;
            node.port.postMessage(
              {
                type: 'pcm',
                left: chunk.left,
                right: chunk.right,
                gain: chunk.gain,
                tailAgeMs,
              },
              [chunk.left.buffer, chunk.right.buffer]
            );
          }
          this.pendingBgmChunks = [];
          for (const win of this.pendingPassWindows) {
            node.port.postMessage({
              type: 'passWindow',
              startWallMs: win.startWallMs,
              endWallMs: win.endWallMs,
            });
          }
          this.pendingPassWindows = [];
        })
        .catch((err) => {
          console.error('[BgAudioWorklet] Failed to initialize:', err);
          this.bgWorkletInitPromise = null;
        });
    }
  }

  /**
   * Sync background music delay to Cinema Mode's live Vis delay (or 25ms live in Compact Mode).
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
   * Stream byte-aligned 48kHz stereo AI-separated BGM PCM into the Vis-synced AudioWorklet.
   */
  playBgmPcmFloat32(payload: BgmAudioPayload): void {
    if (payload.gain <= 0.01) return;
    this.bgTargetGain = payload.gain;
    const sr = payload.sampleRate || 48000;
    this.ensureBgWorklet(sr);

    const channels = Math.max(1, payload.channels);
    const bytesPerFrame = channels * 4;

    let combined = payload.pcmFloat32;
    if (this.bgmByteRemainder.byteLength > 0) {
      const merged = new Uint8Array(
        this.bgmByteRemainder.byteLength + payload.pcmFloat32.byteLength
      );
      merged.set(this.bgmByteRemainder, 0);
      merged.set(payload.pcmFloat32, this.bgmByteRemainder.byteLength);
      combined = merged;
    }

    const frames = Math.floor(combined.byteLength / bytesPerFrame);
    const consumedBytes = frames * bytesPerFrame;
    this.bgmByteRemainder =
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

    if (this.bgWorkletReady && this.bgWorkletNode) {
      const tailAgeMs =
        typeof payload.capturedAtMs === 'number'
          ? Math.max(0, Math.min(4500, Date.now() - (payload.capturedAtMs + chunkDurMs)))
          : 0;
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
      this.pendingBgmChunks.push({
        left,
        right,
        gain: payload.gain,
        capturedAtMs: payload.capturedAtMs,
        chunkDurMs,
      });
      if (this.pendingBgmChunks.length > 200) {
        this.pendingBgmChunks.shift();
      }
    }
  }

  /**
   * Stream raw tapped stereo PCM into Ring B of bg-audio-worklet.js for 0ms-lip-sync
   * same-target-language original voice passthrough in Cinema Mode.
   */
  playRawPcmForPassthrough(payload: RawPassthroughAudioPayload): void {
    const sr = payload.sampleRate || 48000;
    this.ensureBgWorklet(sr);
    if (!this.bgWorkletReady || !this.bgWorkletNode) return;

    const channels = Math.max(1, payload.channels);
    const bytesPerSample = payload.format === 's16le' ? 2 : 4;
    const bytesPerFrame = channels * bytesPerSample;

    let combined = payload.pcmBytes;
    if (this.rawByteRemainder.byteLength > 0) {
      const merged = new Uint8Array(this.rawByteRemainder.byteLength + payload.pcmBytes.byteLength);
      merged.set(this.rawByteRemainder, 0);
      merged.set(payload.pcmBytes, this.rawByteRemainder.byteLength);
      combined = merged;
    }

    const frames = Math.floor(combined.byteLength / bytesPerFrame);
    const consumedBytes = frames * bytesPerFrame;
    this.rawByteRemainder =
      consumedBytes < combined.byteLength ? combined.slice(consumedBytes) : new Uint8Array(0);
    if (frames === 0) return;

    const view = new DataView(combined.buffer, combined.byteOffset, consumedBytes);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    if (payload.format === 's16le') {
      if (channels >= 2) {
        for (let f = 0; f < frames; f++) {
          const base = f * channels * 2;
          left[f] = view.getInt16(base, true) / 32768;
          right[f] = view.getInt16(base + 2, true) / 32768;
        }
      } else {
        for (let f = 0; f < frames; f++) {
          const s = view.getInt16(f * 2, true) / 32768;
          left[f] = s;
          right[f] = s;
        }
      }
    } else if (channels >= 2) {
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

    const tailAgeMs = Math.max(0, Math.min(4500, Date.now() - payload.endWallMs));
    this.bgWorkletNode.port.postMessage(
      {
        type: 'rawPcm',
        left,
        right,
        endWallMs: payload.endWallMs,
        tailAgeMs,
      },
      [left.buffer, right.buffer]
    );
  }

  addRawPassWindow(win: RawPassWindowPayload): void {
    if (this.bgWorkletReady && this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({
        type: 'passWindow',
        startWallMs: win.startWallMs,
        endWallMs: win.endWallMs,
      });
    } else {
      this.pendingPassWindows.push(win);
      if (this.pendingPassWindows.length > 32) {
        this.pendingPassWindows.shift();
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
    this.bgmByteRemainder = new Uint8Array(0);
    this.rawByteRemainder = new Uint8Array(0);
    this.pendingBgmChunks = [];
    this.pendingPassWindows = [];
    if (this.bgWorkletNode) {
      this.bgWorkletNode.port.postMessage({ type: 'flush' });
    }
  }
}

const audioEngine = new WebAudioPlaybackEngine();

// MARK: - DOM References & UI State

const appPickerBtn = document.getElementById('app-picker-btn') as HTMLButtonElement;
const selectedAppIcon = document.getElementById('selected-app-icon') as HTMLImageElement;
const selectedAppLabel = document.getElementById('selected-app-label') as HTMLElement;
const appDropdown = document.getElementById('app-dropdown') as HTMLElement;
const appListEl = document.getElementById('app-list') as HTMLElement;
const startStopBtn = document.getElementById('start-stop-btn') as HTMLButtonElement;
const settingsBtn = document.getElementById('settings-btn') as HTMLButtonElement;

const targetLangSelect = document.getElementById('target-lang-select') as HTMLSelectElement;
const soundModeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.seg-btn'));
const audioMeterFill = document.getElementById('audio-meter-fill') as HTMLElement;
const audPill = document.getElementById('aud-pill') as HTMLElement;
const audValueEl = document.getElementById('aud-value') as HTMLElement;
const audFpsEl = document.getElementById('aud-fps') as HTMLElement;

const subtitlesPanel = document.getElementById('subtitles-panel') as HTMLElement;
const sourceCaptionEl = document.getElementById('source-caption') as HTMLElement;
const translatedCaptionEl = document.getElementById('translated-caption') as HTMLElement;

// Inline Lip-Sync Video Stage DOM elements
const cinemaPanel = document.getElementById('cinema-panel') as HTMLElement;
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

const usageBtn = document.getElementById('usage-btn') as HTMLButtonElement;
const usagePopover = document.getElementById('usage-popover') as HTMLElement;
const usageSessionCostEl = document.getElementById('usage-session-cost') as HTMLElement;
const usageSessionMetaEl = document.getElementById('usage-session-meta') as HTMLElement;
const usageTodayCostEl = document.getElementById('usage-today-cost') as HTMLElement;
const usageTodayMetaEl = document.getElementById('usage-today-meta') as HTMLElement;
const usageAllCostEl = document.getElementById('usage-all-cost') as HTMLElement;
const usageAllMetaEl = document.getElementById('usage-all-meta') as HTMLElement;
const usageResetBtn = document.getElementById('usage-reset-btn') as HTMLButtonElement;
const usageBillingBtn = document.getElementById('usage-billing-btn') as HTMLButtonElement;

const settingsPopover = document.getElementById('settings-popover') as HTMLElement;
const settingsModelBadge = document.getElementById('settings-model-badge') as HTMLElement;
const apiKeyInput = document.getElementById('api-key-input') as HTMLInputElement;
const ttsProviderSelect = document.getElementById('tts-provider-select') as HTMLSelectElement;
const cartesiaKeyRow = document.getElementById('cartesia-key-row') as HTMLElement;
const cartesiaKeyInput = document.getElementById('cartesia-key-input') as HTMLInputElement;
const ttsSpeedSelect = document.getElementById('tts-speed-select') as HTMLSelectElement;
const bgmVolumeSlider = document.getElementById('bgm-volume-slider') as HTMLInputElement;
const bgmVolumeLabel = document.getElementById('bgm-volume-label') as HTMLElement;
const captionsToggle = document.getElementById('captions-toggle') as HTMLInputElement;
const videoRelayToggle = document.getElementById('video-relay-toggle') as HTMLInputElement;
const playVoiceToggle = document.getElementById('play-voice-toggle') as HTMLInputElement;
const multiSpeakerToggle = document.getElementById('multi-speaker-toggle') as HTMLInputElement;
const pinToggle = document.getElementById('pin-toggle') as HTMLInputElement;
const saveCredentialsBtn = document.getElementById('save-credentials-btn') as HTMLButtonElement;
const toastEl = document.getElementById('toast') as HTMLElement;

let state: TranslatorStateSnapshot | null = null;
let apps: AppInfo[] = [];
let selectedApp: AppInfo | null = null;
let preferredBgmVolumePct = 100;
let dropdownOpen = false;
let dropdownRefreshTimer: number | null = null;
let idleAppPollTimer: number | null = null;
let toastTimer: number | null = null;

interface SubtitleCueTrack {
  seq: number;
  finalBuf: string;
  sentenceDone: boolean;
  fadeTimer: number | null;
  clearTimer: number | null;
  pendingTimers: Set<number>;
}

function createCueTrack(): SubtitleCueTrack {
  return {
    seq: 0,
    finalBuf: '',
    sentenceDone: false,
    fadeTimer: null,
    clearTimer: null,
    pendingTimers: new Set<number>(),
  };
}

const sourceCue = createCueTrack();
const translatedCue = createCueTrack();

function resetCueTrack(
  track: SubtitleCueTrack,
  cinemaEl: HTMLElement,
  compactEl?: HTMLElement
): void {
  track.seq++;
  for (const id of track.pendingTimers) {
    window.clearTimeout(id);
  }
  track.pendingTimers.clear();
  if (track.fadeTimer !== null) {
    window.clearTimeout(track.fadeTimer);
    track.fadeTimer = null;
  }
  if (track.clearTimer !== null) {
    window.clearTimeout(track.clearTimer);
    track.clearTimer = null;
  }
  track.finalBuf = '';
  track.sentenceDone = false;
  cinemaEl.textContent = '';
  cinemaEl.classList.remove('faded');
  if (compactEl) {
    compactEl.textContent = '';
  }
}

interface SpokenSubtitleCue {
  streamId: string;
  text: string;
  startAtPerf: number;
  endAtPerf: number;
}

const spokenCuesById = new Map<string, SpokenSubtitleCue>();
let spokenCueQueue: SpokenSubtitleCue[] = [];
let activeSpokenCue: SpokenSubtitleCue | null = null;
let lastScheduledSpokenEndPerf = 0;
let spokenCueTimer: number | null = null;
let workletPrimed = false;

function resetSpokenSubtitles(): void {
  if (spokenCueTimer !== null) {
    window.clearTimeout(spokenCueTimer);
    spokenCueTimer = null;
  }
  spokenCuesById.clear();
  spokenCueQueue = [];
  activeSpokenCue = null;
  lastScheduledSpokenEndPerf = 0;
  workletPrimed = false;
}

function formatSpokenClause(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function tickSpokenSubtitleScheduler(): void {
  if (spokenCueTimer !== null) {
    window.clearTimeout(spokenCueTimer);
    spokenCueTimer = null;
  }
  if (!state?.running) {
    resetSpokenSubtitles();
    return;
  }

  const now = performance.now();
  const LEAD_MS = 80;
  const TAIL_HOLD_MS = 2200;
  const MIN_CUE_VISIBLE_MS = 1800;

  while (spokenCueQueue.length > 0 && spokenCueQueue[0].startAtPerf - LEAD_MS <= now + 15) {
    const next = spokenCueQueue.shift()!;
    if (activeSpokenCue && activeSpokenCue.streamId !== next.streamId) {
      spokenCuesById.delete(activeSpokenCue.streamId);
    }
    activeSpokenCue = next;
    translatedCue.seq++;
    // Clear any fade/clear timer and show exact spoken sentence in lockstep with the audio playout queue
    if (translatedCue.fadeTimer !== null) {
      window.clearTimeout(translatedCue.fadeTimer);
      translatedCue.fadeTimer = null;
    }
    if (translatedCue.clearTimer !== null) {
      window.clearTimeout(translatedCue.clearTimer);
      translatedCue.clearTimer = null;
    }
    cinemaTranslatedCaptionEl.classList.remove('faded');
    cinemaTranslatedCaptionEl.textContent = next.text;
    translatedCaptionEl.textContent = next.text;
  }

  let nextWakeMs: number | null = null;

  if (activeSpokenCue) {
    const hideAt = Math.max(
      activeSpokenCue.endAtPerf + TAIL_HOLD_MS,
      activeSpokenCue.startAtPerf + MIN_CUE_VISIBLE_MS
    );
    if (hideAt <= now + 15) {
      spokenCuesById.delete(activeSpokenCue.streamId);
      activeSpokenCue = null;
      scheduleCueAutoHide(translatedCue, cinemaTranslatedCaptionEl, translatedCaptionEl, 0);
    } else {
      nextWakeMs = Math.max(20, Math.round(hideAt - now));
    }
  }

  if (spokenCueQueue.length > 0) {
    const nextShowMs = Math.max(15, Math.round(spokenCueQueue[0].startAtPerf - LEAD_MS - now));
    nextWakeMs = nextWakeMs === null ? nextShowMs : Math.min(nextWakeMs, nextShowMs);
  }

  if (nextWakeMs !== null) {
    spokenCueTimer = window.setTimeout(tickSpokenSubtitleScheduler, nextWakeMs);
  }
}

function scheduleSpokenSubtitleForAudio(
  payload: TranslatedAudioPayload,
  alignPadMs?: number
): void {
  if (!payload.streamId) return;
  const now = performance.now();
  const chunkDurMs = (payload.pcm24k.byteLength / 48000) * 1000;
  const b = lipSyncMath.getBreakdown(delayQueue.getDelayMs());
  // Only include the 80ms prime-buffer offset while the worklet is unprimed
  const queueAheadMs = (workletPrimed ? b.liveQueueMs : Math.max(b.liveQueueMs, 80)) + b.hwOutMs;

  if (payload.isFirstChunk && payload.text) {
    // Match pcm-worklet.js: alignPadMs is only applied when current queue < 120ms
    const padMs =
      typeof alignPadMs === 'number' && alignPadMs > 0 && b.liveQueueMs < 120 ? alignPadMs : 0;
    const baseStart = Math.max(now + queueAheadMs, lastScheduledSpokenEndPerf);
    const startAtPerf = baseStart + padMs;
    const formatted = formatSpokenClause(payload.text);
    if (!formatted) return;

    const cue: SpokenSubtitleCue = {
      streamId: payload.streamId,
      text: formatted,
      startAtPerf,
      endAtPerf: startAtPerf + chunkDurMs,
    };
    spokenCuesById.set(payload.streamId, cue);
    spokenCueQueue.push(cue);
    lastScheduledSpokenEndPerf = cue.endAtPerf;
    tickSpokenSubtitleScheduler();
    return;
  }

  const existing = spokenCuesById.get(payload.streamId);
  if (existing) {
    existing.endAtPerf += chunkDurMs;
    lastScheduledSpokenEndPerf = Math.max(lastScheduledSpokenEndPerf, existing.endAtPerf);
    tickSpokenSubtitleScheduler();
  }
}

function clearMovieSubtitles(): void {
  resetSpokenSubtitles();
  resetCueTrack(sourceCue, cinemaSourceCaptionEl, sourceCaptionEl);
  resetCueTrack(translatedCue, cinemaTranslatedCaptionEl, translatedCaptionEl);
}

function scheduleCueAutoHide(
  track: SubtitleCueTrack,
  cinemaEl: HTMLElement,
  compactEl: HTMLElement,
  holdMs: number
): void {
  const mySeq = track.seq;
  if (track.fadeTimer !== null) {
    window.clearTimeout(track.fadeTimer);
    track.fadeTimer = null;
  }
  if (track.clearTimer !== null) {
    window.clearTimeout(track.clearTimer);
    track.clearTimer = null;
  }
  track.fadeTimer = window.setTimeout(() => {
    track.fadeTimer = null;
    if (track.seq !== mySeq) return;
    cinemaEl.classList.add('faded');
    track.clearTimer = window.setTimeout(() => {
      track.clearTimer = null;
      // Never wipe text or active finalBuf if a newer subtitle arrived during the 360ms fade!
      if (track.seq !== mySeq) return;
      track.finalBuf = '';
      track.sentenceDone = false;
      cinemaEl.textContent = '';
      cinemaEl.classList.remove('faded');
      if (state?.running) {
        compactEl.textContent = '';
      }
    }, 360);
  }, holdMs);
}

function pushCinemaSubtitle(
  kind: 'source' | 'translated',
  text: string,
  sourceCapturedAtMs?: number
): void {
  const track = kind === 'source' ? sourceCue : translatedCue;
  const cinemaEl = kind === 'source' ? cinemaSourceCaptionEl : cinemaTranslatedCaptionEl;
  const compactEl = kind === 'source' ? sourceCaptionEl : translatedCaptionEl;
  const holdMs = kind === 'source' ? 3600 : 3800;
  const mySeq = ++track.seq;

  const apply = () => {
    // Drop out-of-order delayed timers so older text can never overwrite newer text!
    if (mySeq !== track.seq) return;
    cinemaEl.classList.remove('faded');
    cinemaEl.textContent = text;
    compactEl.textContent = text;
    if (text) {
      scheduleCueAutoHide(track, cinemaEl, compactEl, holdMs);
    }
  };

  // Sync subtitles to the exact delayed Cinema video canvas frame clock
  if (cinemaOpen && hasRenderedFirstFrame) {
    const b = lipSyncMath.getBreakdown(delayQueue.getDelayMs());
    const delayMs =
      kind === 'source' && typeof sourceCapturedAtMs === 'number'
        ? Math.max(0, Math.min(4500, Math.round(sourceCapturedAtMs + b.liveVisualDelayMs - Date.now() - 80)))
        : Math.max(0, Math.min(2500, Math.round(b.liveVisualDelayMs - b.translationMs)));
    if (delayMs > 25) {
      const id = window.setTimeout(() => {
        track.pendingTimers.delete(id);
        if (state?.running) apply();
      }, delayMs);
      track.pendingTimers.add(id);
      return;
    }
  }
  apply();
}

function showToast(level: 'info' | 'warn' | 'error', text: string): void {
  toastEl.textContent = text;
  toastEl.className = `toast ${level}`;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.add('hidden');
  }, 4500);
}

function renderState(snapshot: TranslatorStateSnapshot): void {
  const prevPlayVoice = state?.playback.playTranslatedVoice;
  state = snapshot;

  document.body.classList.toggle('platform-darwin', snapshot.platform === 'darwin');
  document.body.classList.toggle('platform-win32', snapshot.platform === 'win32');

  settingsModelBadge.textContent = snapshot.providerLabel;

  // Sync saved non-secret settings into popover inputs when popover is closed
  if (settingsPopover.classList.contains('hidden')) {
    const speedStr = String(snapshot.ttsSpeed ?? 1.15);
    if (Array.from(ttsSpeedSelect.options).some((opt) => opt.value === speedStr)) {
      ttsSpeedSelect.value = speedStr;
    }
    ttsProviderSelect.value = snapshot.ttsProvider ?? 'soniox';
    cartesiaKeyRow.classList.toggle('hidden', ttsProviderSelect.value !== 'cartesia');
    apiKeyInput.placeholder = snapshot.hasApiKey
      ? '•••••••• (saved — enter new key to replace)'
      : 'SONIOX_API_KEY';
    cartesiaKeyInput.placeholder = snapshot.hasCartesiaKey
      ? '•••••••• (saved — enter new key to replace)'
      : 'CARTESIA_API_KEY';
  }

  renderStartStopButton(snapshot.running);

  targetLangSelect.value = snapshot.targetLanguage;

  const activeSoundMode = snapshot.playback.removeVoiceOnly ? 'bgm' : 'mute';
  for (const btn of soundModeButtons) {
    btn.classList.toggle('active', btn.dataset.sound === activeSoundMode);
  }
  if (snapshot.playback.removeVoiceOnly) {
    preferredBgmVolumePct = Math.max(10, Math.min(100, Math.round(snapshot.playback.originalVolume * 100)));
    bgmVolumeSlider.value = String(preferredBgmVolumePct);
    bgmVolumeLabel.textContent = `${preferredBgmVolumePct}%`;
  }
  playVoiceToggle.checked = snapshot.playback.playTranslatedVoice;
  multiSpeakerToggle.checked = snapshot.multiSpeakerVoices !== false;
  pinToggle.checked = snapshot.pinned;

  // Cancel stale Voice-Off subtitle timers when translated voice is turned back ON
  if (prevPlayVoice === false && snapshot.playback.playTranslatedVoice) {
    for (const id of translatedCue.pendingTimers) {
      window.clearTimeout(id);
    }
    translatedCue.pendingTimers.clear();
  }

  // If started via global shortcut (Cmd+Shift+T) after idle poll cleared selectedApp, recover from snapshot
  if (snapshot.running && !selectedApp && snapshot.selectedPid) {
    const recovered: AppInfo = apps.find((a) => a.pid === snapshot.selectedPid) ?? {
      pid: snapshot.selectedPid,
      name: snapshot.selectedAppName || 'App',
      bundleId: '',
      audioChildPids: [],
      windowIds: [],
      isProducingAudio: true,
    };
    selectedApp = recovered;
    selectedAppLabel.textContent = recovered.name;
    if (recovered.iconDataUrl) {
      selectedAppIcon.src = recovered.iconDataUrl;
      selectedAppIcon.classList.remove('hidden');
    }
  }

  const bgGain =
    snapshot.playback.removeVoiceOnly && !snapshot.playback.originalMuted
      ? snapshot.playback.originalVolume
      : 0;
  audioEngine.setBackgroundGain(bgGain);

  const wasRunning = lastRunningState;
  lastRunningState = snapshot.running;

  if (!snapshot.running) {
    backlogBoostActive = false;
    backlogHighSincePerf = 0;
    lastBacklogTogglePerf = 0;
    audioEngine.flushAll();
    clearMovieSubtitles();
    audPill.className = 'aud-pill hidden';
    audValueEl.textContent = '';
    audFpsEl.textContent = '';
    if (wasRunning || isVideoRelayActive()) {
      void stopVideoCapture(true);
    }
  } else if (!wasRunning && cinemaOpen && selectedApp) {
    // Pre-warm AudioWorklet immediately and start cursor-free Lip-Sync relay!
    audioEngine.warmUp();
    lipSyncMath.setProviderPrior(snapshot.ttsProvider ?? 'soniox');
    void syncVideoToApp(selectedApp);
  } else if (!wasRunning && !cinemaOpen) {
    audioEngine.warmUp();
    lipSyncMath.setProviderPrior(snapshot.ttsProvider ?? 'soniox');
    updateSyncStatusTooltip();
  } else if (snapshot.running) {
    lipSyncMath.setProviderPrior(snapshot.ttsProvider ?? 'soniox');
  }
}

function clearSelectedApp(): void {
  selectedApp = null;
  selectedAppLabel.textContent = 'Select Audio App…';
  selectedAppIcon.classList.add('hidden');
  if (!state?.running) {
    overlayMessage.textContent = 'Play audio in any app, select it above, and click Start.';
  }
}

function renderAppDropdown(): void {
  appListEl.innerHTML = '';

  if (apps.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'app-empty';
    empty.innerHTML = 'No apps playing audio right now.<br/>Play a video or call to detect it.';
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
      const dot = document.createElement('span');
      dot.className = 'audio-live-dot';
      dot.title = 'Playing audio';
      btn.appendChild(dot);
    }

    btn.addEventListener('click', () => {
      closeDropdown();
      void selectApp(app, true);
    });

    appListEl.appendChild(btn);
  }
}

async function selectApp(app: AppInfo, userInitiated: boolean): Promise<void> {
  const changed = selectedApp?.pid !== app.pid;
  selectedApp = app;
  selectedAppLabel.textContent = app.name;
  if (app.iconDataUrl) {
    selectedAppIcon.src = app.iconDataUrl;
    selectedAppIcon.classList.remove('hidden');
  } else {
    selectedAppIcon.classList.add('hidden');
  }

  if (!changed) return;

  if (state?.running) {
    // Smooth live handoff: keep Soniox STT/TTS WebSockets & CoreML worker warm while switching tap + video!
    clearMovieSubtitles();
    sourceCaptionEl.textContent = `Listening to ${app.name}…`;
    translatedCaptionEl.textContent = '';
    audioEngine.flushAll();
    lipSyncMath.resetForNewRun();

    const tapPromise = api.switchApp({ pid: app.pid, appName: app.name });
    const videoPromise = cinemaOpen ? syncVideoToApp(app) : Promise.resolve();
    try {
      await Promise.all([tapPromise, videoPromise]);
      showToast('info', `Switched to ${app.name}`);
    } catch (err) {
      showToast('error', `Switch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  // Pre-warm Soniox WebSocket + setup handshake immediately on idle app select
  overlayMessage.textContent = `Ready for ${app.name}. Click Start to begin live translation.`;
  if (userInitiated) {
    void api.prewarmForApp({ pid: app.pid, appName: app.name });
  }
}

async function refreshApps(): Promise<void> {
  try {
    apps = await api.listApps();
    if (selectedApp) {
      const updated = apps.find((a) => a.pid === selectedApp?.pid);
      if (updated) {
        void selectApp(updated, false);
      } else if (!state?.running) {
        clearSelectedApp();
      }
    }
    if (!selectedApp && apps.length > 0) {
      void selectApp(apps[0], true);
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
  }, 1500);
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
  usageBtn.textContent = formatUsd(pillCost, true);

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

type StartStopPending = 'starting' | 'stopping' | null;
let startStopPending: StartStopPending = null;

function renderStartStopButton(running: boolean): void {
  if (startStopPending === 'starting') {
    startStopBtn.disabled = true;
    startStopBtn.classList.add('loading');
    startStopBtn.classList.remove('stop');
    startStopBtn.textContent = 'Starting…';
    startStopBtn.setAttribute('aria-busy', 'true');
    return;
  }
  if (startStopPending === 'stopping') {
    startStopBtn.disabled = true;
    startStopBtn.classList.add('loading', 'stop');
    startStopBtn.textContent = 'Stopping…';
    startStopBtn.setAttribute('aria-busy', 'true');
    return;
  }
  startStopBtn.disabled = false;
  startStopBtn.classList.remove('loading');
  startStopBtn.classList.toggle('stop', running);
  startStopBtn.textContent = running ? 'Stop' : 'Start';
  startStopBtn.removeAttribute('aria-busy');
}

startStopBtn.addEventListener('click', async () => {
  if (!state || startStopBtn.disabled || startStopPending !== null) return;
  if (state.running) {
    startStopPending = 'stopping';
    renderStartStopButton(true);
    try {
      await api.stopTranslation();
    } finally {
      startStopPending = null;
      renderStartStopButton(Boolean(state?.running));
    }
    return;
  }

  if (!selectedApp) {
    showToast('warn', 'Play audio in an app and select it first.');
    openDropdown();
    return;
  }

  if (!state.hasCredentials) {
    settingsPopover.classList.remove('hidden');
    apiKeyInput.focus();
    showToast('warn', 'Enter SONIOX_API_KEY in Settings or .env first.');
    return;
  }

  const targetApp = selectedApp;
  clearMovieSubtitles();
  const startSeq = sourceCue.seq;
  sourceCaptionEl.textContent = state.prewarmed
    ? `Listening to ${targetApp.name}…`
    : `Connecting to ${targetApp.name}…`;
  translatedCaptionEl.textContent = 'Listening for speech…';

  startStopPending = 'starting';
  renderStartStopButton(false);
  try {
    await api.startTranslation({
      pid: targetApp.pid,
      appName: targetApp.name,
      targetLanguage: state.targetLanguage,
    });
    if (state?.running && sourceCue.seq === startSeq) {
      sourceCaptionEl.textContent = `Listening to ${targetApp.name}…`;
    }
  } catch (err) {
    showToast('error', err instanceof Error ? err.message : String(err));
  } finally {
    startStopPending = null;
    renderStartStopButton(Boolean(state?.running));
  }
});

const LANG_DISPLAY_NAMES: Record<SupportedLanguage, string> = {
  en: 'English',
  zh: 'Chinese',
  id: 'Indonesian',
  ja: 'Japanese',
  vi: 'Vietnamese',
};

targetLangSelect.addEventListener('change', async () => {
  const nextLang = targetLangSelect.value as SupportedLanguage;
  targetLangSelect.disabled = true;
  try {
    const applied = await api.setTargetLanguage(nextLang);
    if (state?.running) {
      clearMovieSubtitles();
      audioEngine.flushTranslated();
      showToast('info', `Switched live to ${LANG_DISPLAY_NAMES[applied]}`);
    }
  } catch (err) {
    showToast('error', err instanceof Error ? err.message : String(err));
  } finally {
    targetLangSelect.disabled = false;
  }
});

for (const btn of soundModeButtons) {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.sound;
    if (mode === 'mute' || mode === 'bgm') {
      await api.setSoundMode(mode, preferredBgmVolumePct / 100);
    }
  });
}

bgmVolumeSlider.addEventListener('input', () => {
  const pct = Math.max(10, Math.min(100, Number(bgmVolumeSlider.value)));
  preferredBgmVolumePct = pct;
  bgmVolumeLabel.textContent = `${pct}%`;
  if (state?.playback.removeVoiceOnly) {
    void api.setOriginalVolume(pct / 100);
  }
});

function syncCaptionsVisibility(): void {
  const visible = captionsToggle.checked;
  cinemaSubtitleOverlay.classList.toggle('hidden', !visible);
  subtitlesPanel.classList.toggle('hidden', cinemaOpen || !visible);
}

captionsToggle.addEventListener('change', () => {
  syncCaptionsVisibility();
});

videoRelayToggle.addEventListener('change', () => {
  void toggleCinemaMode(videoRelayToggle.checked);
});

playVoiceToggle.addEventListener('change', async () => {
  await api.setPlayTranslatedVoice(playVoiceToggle.checked);
});

multiSpeakerToggle.addEventListener('change', async () => {
  const enabled = await api.setMultiSpeakerVoices(multiSpeakerToggle.checked);
  multiSpeakerToggle.checked = enabled;
  if (state?.running) {
    showToast('info', enabled ? 'Multi-speaker voices enabled.' : 'Single voice mode enabled.');
  }
});

pinToggle.addEventListener('change', async () => {
  const res = await api.togglePin();
  pinToggle.checked = res.pinned;
});

settingsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  closeDropdown();
  usagePopover.classList.add('hidden');
  settingsPopover.classList.toggle('hidden');
});

ttsProviderSelect.addEventListener('change', () => {
  cartesiaKeyRow.classList.toggle('hidden', ttsProviderSelect.value !== 'cartesia');
});

saveCredentialsBtn.addEventListener('click', async () => {
  if (saveCredentialsBtn.disabled) return;
  const key = apiKeyInput.value.trim();
  const ttsProvider = (ttsProviderSelect.value === 'cartesia' ? 'cartesia' : 'soniox') as TtsProvider;
  const cartesiaKey = cartesiaKeyInput.value.trim();

  if (!key && !state?.hasApiKey) {
    showToast('warn', 'Enter your SONIOX_API_KEY first.');
    apiKeyInput.focus();
    return;
  }

  if (ttsProvider === 'cartesia' && !cartesiaKey && !state?.hasCartesiaKey) {
    showToast('warn', 'Enter your CARTESIA_API_KEY to use Cartesia Sonic 3.');
    cartesiaKeyInput.focus();
    return;
  }

  const parsedSpeed = Number(ttsSpeedSelect.value) || 1.15;
  saveCredentialsBtn.disabled = true;
  try {
    const res = await api.setCredentials({
      apiKey: key || undefined,
      ttsProvider,
      cartesiaApiKey: cartesiaKey || undefined,
      ttsSpeed: parsedSpeed,
    });
    apiKeyInput.value = '';
    cartesiaKeyInput.value = '';
    settingsPopover.classList.add('hidden');
    showToast('info', `Saved settings (${res.providerLabel}).`);
  } catch (err) {
    showToast('error', err instanceof Error ? err.message : String(err));
  } finally {
    saveCredentialsBtn.disabled = false;
  }
});

// MARK: - Inline Lip-Sync Delayed Video Engine (Cursor-Free macOS ScreenCaptureKit H.264 + Full Realtime Dynamic Sync)

interface QueuedEncodedPacket {
  chunk: EncodedVideoChunk;
  capturedAtMs: number;
  isKeyFrame: boolean;
}

class EncodedDelayQueue {
  private queue: QueuedEncodedPacket[] = [];
  private delayMs = 1550;
  private readonly maxBufferMs = 4800;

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
  popDue(nowMs: number, maxPop = 4): QueuedEncodedPacket[] {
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
    // Pace drain to <= maxPop frames per rAF tick so downward delay shifts never burst-flood
    // VideoDecoder and trigger decodeQueueSize >= 24 resets!
    while (
      due.length < maxPop &&
      this.queue.length > 0 &&
      nowMs - this.queue[0].capturedAtMs >= this.delayMs
    ) {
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
let lastRunningState = false;
let currentVideoSourceId: string | null = null;
let nativeVideoActive = false;
let decoderNeedsKeyFrame = true;
let lastNativeCodec = 'avc1.64002A';
let webCodecsActiveCodec: 'h264' | 'vp8' = 'vp8';
let webCodecsH264CodecString = 'avc1.640032';
let configuringWebCodecs = false;

interface DecodedVideoItem {
  frame: VideoFrame;
  capPerf: number;
  poppedDelayMs: number;
  presentAtPerf: number;
}

let activeVideoStream: MediaStream | null = null;
let activeVideoReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let videoEncoder: VideoEncoder | null = null;
let videoDecoder: VideoDecoder | null = null;
const decodedFrameQueue: DecodedVideoItem[] = [];
/** Decode 35ms ahead of target presentation time so decode jitter is 100% absorbed before vsync! */
const DECODE_LEAD_MS = 35;
/** Keep decoded GPU/RAM frame pool lean (4 frames covers ~66ms @ 60fps, saving ~65 MB VRAM/RAM vs 12) */
const MAX_DECODED_QUEUE = 4;
let renderRafId: number | null = null;
let captureRunId = 0;
/** Smooth lock between ScreenCaptureKit hardware PTS (ms) and performance.now() for jitter-free frame cadence */
let nativePtsOffsetMs: number | null = null;
let lastNativePtsMs = -1;
let lastSmoothCapPerf = 0;

let encodedWidth = 0;
let encodedHeight = 0;
let frameCounter = 0;
let renderedFrames = 0;
let fpsWindowStart = performance.now();
let lastTickMs = performance.now();
let lastStatusUiUpdateMs = 0;
let lastPillSeverity: 'synced' | 'warn' | 'lag' = 'synced';
let currentFps = 0;
let hasRenderedFirstFrame = false;

const encodeStartTimes = new Map<number, number>();
const decodeStartTimes = new Map<number, number>();
const frameCapturePerfTimes = new Map<number, { capPerf: number; poppedDelayMs: number }>();

function evictOldestMapEntries<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

let backlogBoostActive = false;
let backlogHighSincePerf = 0;
let lastBacklogTogglePerf = 0;

function isVideoRelayActive(): boolean {
  return nativeVideoActive || activeVideoStream !== null || renderRafId !== null;
}

audioEngine.setQueueDepthCallback((info) => {
  const { queueMs, hwOutMs, prePushWaitMs, synthLatencyMs, trimmedMs, primed } = info;
  if (typeof primed === 'boolean') {
    workletPrimed = primed;
  }
  lipSyncMath.recordAudioPlayoutQueue(queueMs, hwOutMs, prePushWaitMs, synthLatencyMs);

  // Smooth backlog catchup via 0ms-interruption TTS speed boost (no worklet chopping)
  if (state?.running) {
    const nowPerf = performance.now();
    if (!backlogBoostActive) {
      if (queueMs >= 1100) {
        if (backlogHighSincePerf === 0) backlogHighSincePerf = nowPerf;
        if (nowPerf - backlogHighSincePerf >= 500 && nowPerf - lastBacklogTogglePerf >= 2500) {
          backlogBoostActive = true;
          lastBacklogTogglePerf = nowPerf;
          api.setBacklogSpeedBoost(true);
        }
      } else {
        backlogHighSincePerf = 0;
      }
    } else {
      backlogHighSincePerf = 0;
      if (queueMs <= 450 && nowPerf - lastBacklogTogglePerf >= 2500) {
        backlogBoostActive = false;
        lastBacklogTogglePerf = nowPerf;
        api.setBacklogSpeedBoost(false);
      }
    }
  }

  // Compensate scheduled subtitle timestamps whenever 5:1 pause trimming removes silence from the worklet!
  if (typeof trimmedMs === 'number' && trimmedMs > 0) {
    const nowPerf = performance.now();
    lastScheduledSpokenEndPerf = Math.max(nowPerf, lastScheduledSpokenEndPerf - trimmedMs);
    if (activeSpokenCue) {
      activeSpokenCue.endAtPerf = Math.max(nowPerf, activeSpokenCue.endAtPerf - trimmedMs);
    }
    for (const cue of spokenCueQueue) {
      cue.startAtPerf -= trimmedMs;
      cue.endAtPerf -= trimmedMs;
    }
    tickSpokenSubtitleScheduler();
  }

  // Only snap active cue end when worklet is genuinely drained/unprimed (not mid-sentence network lull)
  if (queueMs === 0 && !workletPrimed) {
    const nowEnd = performance.now() + hwOutMs;
    if (spokenCueQueue.length === 0) {
      lastScheduledSpokenEndPerf = Math.min(lastScheduledSpokenEndPerf, nowEnd);
      if (activeSpokenCue && activeSpokenCue.endAtPerf > nowEnd) {
        activeSpokenCue.endAtPerf = nowEnd;
        tickSpokenSubtitleScheduler();
      }
    } else if (spokenCueQueue[0].startAtPerf > nowEnd + 250) {
      // Shift overdue queued cues forward if audio drained ahead of estimate
      const shift = spokenCueQueue[0].startAtPerf - nowEnd;
      for (const cue of spokenCueQueue) {
        cue.startAtPerf -= shift;
        cue.endAtPerf -= shift;
      }
      lastScheduledSpokenEndPerf = Math.max(nowEnd, lastScheduledSpokenEndPerf - shift);
      tickSpokenSubtitleScheduler();
    }
  }

  if (state?.running && (hasRenderedFirstFrame || !cinemaOpen)) {
    const nowPerf = performance.now();
    if (nowPerf - lastStatusUiUpdateMs >= 350) {
      lastStatusUiUpdateMs = nowPerf;
      updateSyncStatusTooltip();
    }
  }
});

function updateDelayTarget(ms: number): void {
  const clamped = Math.max(0, Math.min(4500, Math.round(ms)));
  delayQueue.setDelayMs(clamped);
  if (cinemaOpen && !hasRenderedFirstFrame) {
    const b = lipSyncMath.getBreakdown(clamped);
    audioEngine.setBackgroundDelayMs(
      Math.max(25, b.liveVisualDelayMs - 25 - audioEngine.getBgmHardwareOutputLatencyMs())
    );
  }
}

function updateSyncStatusTooltip(): void {
  if (!state?.running) {
    lastPillSeverity = 'synced';
    audPill.className = 'aud-pill hidden';
    audValueEl.textContent = '';
    audFpsEl.textContent = '';
    return;
  }

  const b = lipSyncMath.getBreakdown(delayQueue.getDelayMs());
  const delayShortSec = (b.liveAudioDelayMs / 1000).toFixed(1);
  const audSec = (b.liveAudioDelayMs / 1000).toFixed(2);
  const hwTag = b.outputDeviceLabel ? ` (${b.outputDeviceLabel})` : '';
  const backlogTag = b.liveQueueMs > 700 ? ` · ${b.liveQueueMs}ms live backlog` : '';

  if (cinemaOpen && hasRenderedFirstFrame) {
    const visSec = (b.liveVisualDelayMs / 1000).toFixed(2);
    const absDelta = Math.abs(b.avDeltaMs);
    const sign = b.avDeltaMs >= 0 ? '+' : '';
    // Hysteresis prevents header pill from flickering rapidly right around 125ms / 360ms boundaries
    let severity: 'synced' | 'warn' | 'lag' = lastPillSeverity;
    if (absDelta <= 125) {
      severity = 'synced';
    } else if (absDelta >= 360) {
      severity = 'lag';
    } else if (lastPillSeverity === 'synced' && absDelta > 165) {
      severity = 'warn';
    } else if (lastPillSeverity === 'lag' && absDelta <= 290) {
      severity = 'warn';
    }
    lastPillSeverity = severity;

    if (severity === 'synced') {
      audValueEl.textContent = `Synced · ${delayShortSec}s`;
    } else if (severity === 'warn') {
      audValueEl.textContent = `Syncing · ${delayShortSec}s`;
    } else {
      const offSec = (absDelta / 1000).toFixed(1);
      audValueEl.textContent =
        b.avDeltaMs > 0 ? `Audio +${offSec}s late` : `Audio ${offSec}s early`;
    }
    audFpsEl.textContent = currentFps > 0 ? `· ${currentFps}fps` : '';
    audPill.className = `aud-pill ${severity}`;

    const offsetDesc =
      absDelta <= 20
        ? 'lip-sync locked'
        : b.avDeltaMs > 0
          ? `audio ${b.avDeltaMs}ms behind video`
          : `audio ${absDelta}ms ahead of video`;
    const biasTag = b.visualBiasMs !== 0 ? ` + ${b.visualBiasMs}ms bias` : '';
    const tooltipText =
      `${audSec}s behind live · ${offsetDesc} · ${currentFps}fps\n` +
      `Video delay: ${visSec}s (${Math.round(delayQueue.getDelayMs())}ms queue + 30ms display${biasTag}; ${b.decodeMs}ms decode pre-absorbed)\n` +
      `Audio delay: ${audSec}s (25ms tap + ${b.translationMs}ms translate + ${b.playoutMs}ms buffer + ${b.hwOutMs}ms output${hwTag}${backlogTag})\n` +
      `Sync offset: ${sign}${b.avDeltaMs}ms`;
    audPill.dataset.tooltip = tooltipText;
    audPill.removeAttribute('title');

    audioEngine.setBackgroundDelayMs(
      Math.max(25, b.liveVisualDelayMs - 25 - audioEngine.getBgmHardwareOutputLatencyMs())
    );
  } else if (!cinemaOpen) {
    audValueEl.textContent = `${delayShortSec}s delay`;
    audFpsEl.textContent = '';
    audPill.className = 'aud-pill';
    audPill.dataset.tooltip =
      `${audSec}s behind live\n` +
      `25ms tap + ${b.translationMs}ms translate + ${b.playoutMs}ms buffer + ${b.hwOutMs}ms output${hwTag}${backlogTag}`;
    audPill.removeAttribute('title');
  }
}

async function stopVideoCapture(showIdleMessage = false): Promise<void> {
  captureRunId++;
  const wasNativeActive = nativeVideoActive;
  nativeVideoActive = false;
  decoderNeedsKeyFrame = true;
  currentVideoSourceId = null;
  audioEngine.setVideoBufferingGate(false);

  if (renderRafId !== null) {
    cancelAnimationFrame(renderRafId);
    renderRafId = null;
  }
  if (wasNativeActive) {
    try {
      await api.stopNativeVideo();
    } catch {
      // Ignore
    }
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
      decodedFrameQueue.shift()?.frame.close();
    } catch {
      // Ignore
    }
  }
  delayQueue.clear();
  encodeStartTimes.clear();
  decodeStartTimes.clear();
  frameCapturePerfTimes.clear();
  nativePtsOffsetMs = null;
  lastNativePtsMs = -1;
  lastSmoothCapPerf = 0;
  encodedWidth = 0;
  encodedHeight = 0;
  frameCounter = 0;
  hasRenderedFirstFrame = false;
  if (!state?.running || cinemaOpen) {
    audPill.className = 'aud-pill hidden';
    audValueEl.textContent = '';
    audFpsEl.textContent = '';
  }

  if (videoCtx && videoCanvas.width > 0 && videoCanvas.height > 0) {
    videoCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
  }

  if (showIdleMessage) {
    stageOverlay.classList.remove('hidden');
    bufferBarWrap.classList.add('hidden');
    overlayMessage.textContent = selectedApp
      ? `Ready for ${selectedApp.name}. Click Start to begin live translation.`
      : 'Play audio in any app, select it above, and click Start.';
  }
}

function reconfigureVideoDecoder(forceRecreate = false): void {
  decoderNeedsKeyFrame = true;
  decodeStartTimes.clear();
  frameCapturePerfTimes.clear();
  while (decodedFrameQueue.length > 0) {
    try {
      decodedFrameQueue.shift()?.frame.close();
    } catch {
      // Ignore
    }
  }

  if (forceRecreate || !videoDecoder || videoDecoder.state === 'closed') {
    if (videoDecoder) {
      try {
        if (videoDecoder.state !== 'closed') videoDecoder.close();
      } catch {
        // Ignore
      }
    }
    videoDecoder = createSharedVideoDecoder();
  } else {
    try {
      videoDecoder.reset();
    } catch {
      try {
        videoDecoder.close();
      } catch {
        // Ignore
      }
      videoDecoder = createSharedVideoDecoder();
    }
  }

  if (nativeVideoActive) {
    const codec = lastNativeCodec || 'avc1.42C032';
    // FFmpeg SIMD (prefer-software) decodes Constrained Baseline 1080p60 @ 8Mbps in ~4ms with
    // zero DPB reorder lag (VideoToolbox hardware buffers 4 frames = 160ms on VTCompressionSession SPS).
    videoDecoder.configure({
      codec,
      hardwareAcceleration: 'prefer-software',
      optimizeForLatency: true,
      avc: { format: 'annexb' },
    } as VideoDecoderConfig);
  } else if (webCodecsActiveCodec === 'h264') {
    videoDecoder.configure({
      codec: webCodecsH264CodecString,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
      avc: { format: 'annexb' },
    } as VideoDecoderConfig);
  } else if (encodedWidth > 0 && encodedHeight > 0) {
    videoDecoder.configure({
      codec: 'vp8',
      codedWidth: encodedWidth,
      codedHeight: encodedHeight,
      hardwareAcceleration: 'no-preference',
      optimizeForLatency: true,
    });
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

    // Exact hardware-PTS presentation pacing: draw a pre-decoded frame right at its target vsync
    // (eliminates 120Hz double-draw / 30fps burst-then-freeze judder & absorbs decode jitter completely!)
    if (decodedFrameQueue.length > 0 && videoCtx) {
      let dueItem: DecodedVideoItem | null = null;
      // 4ms lead tolerance snaps cleanly to the nearest 60Hz/120Hz vsync boundary
      while (decodedFrameQueue.length > 0 && decodedFrameQueue[0].presentAtPerf <= now + 4) {
        if (dueItem) {
          try {
            dueItem.frame.close();
          } catch {
            // Ignore
          }
        }
        dueItem = decodedFrameQueue.shift()!;
      }

      if (dueItem) {
        const frameToDraw = dueItem.frame;
        if (
          videoCanvas.width !== frameToDraw.displayWidth ||
          videoCanvas.height !== frameToDraw.displayHeight
        ) {
          videoCanvas.width = frameToDraw.displayWidth;
          videoCanvas.height = frameToDraw.displayHeight;
        }
        videoCtx.drawImage(frameToDraw, 0, 0, videoCanvas.width, videoCanvas.height);
        frameToDraw.close();
        lipSyncMath.recordVisualDelayMs(now - dueItem.capPerf + 30, dueItem.poppedDelayMs, true);
        if (!hasRenderedFirstFrame) {
          hasRenderedFirstFrame = true;
          stageOverlay.classList.add('hidden');
          // Reveal BGM + translated audio smoothly on the exact Frame #0 vsync tick!
          audioEngine.setVideoBufferingGate(false);
          updateSyncStatusTooltip();
        }
        renderedFrames++;
      }
    }

    const nextDelay = lipSyncMath.stepAutoDelay(
      delayQueue.getDelayMs(),
      dtMs,
      !hasRenderedFirstFrame,
      true
    );
    if (Math.abs(nextDelay - delayQueue.getDelayMs()) >= 1) {
      updateDelayTarget(nextDelay);
    }

    if (!hasRenderedFirstFrame) {
      const span = delayQueue.bufferedSpanMs(now);
      const target = Math.max(1, delayQueue.getDelayMs());
      const pct = Math.min(100, Math.round((span / target) * 100));
      bufferBarFill.style.width = `${pct}%`;
      overlayMessage.textContent = `Buffering ${(delayQueue.getDelayMs() / 1000).toFixed(2)}s cursor-free lip-sync delay… (${pct}%)`;
    }

    // Self-heal if VideoDecoder closed on a transient bitstream error
    if (videoDecoder && videoDecoder.state === 'closed' && (nativeVideoActive || activeVideoStream)) {
      reconfigureVideoDecoder(true);
    }

    if (videoDecoder && videoDecoder.state === 'configured') {
      // Never let WebCodecs decodeQueueSize pile up and add hidden growing lag!
      if (videoDecoder.decodeQueueSize >= 12) {
        if (videoDecoder.decodeQueueSize >= 24) {
          reconfigureVideoDecoder(false);
        }
      } else {
        // Pace drain by real decoder headroom (up to 12 frames/tick while decodeQueueSize < 12):
        // prevents decoder flooding without falling behind when heavy CPU load drops rAF to 10-15fps!
        const popBudget = Math.max(1, Math.min(12, 12 - videoDecoder.decodeQueueSize));
        const due = delayQueue.popDue(now + DECODE_LEAD_MS, popBudget);
        const currentTargetDelay = delayQueue.getDelayMs();
        for (const item of due) {
          if (decoderNeedsKeyFrame) {
            if (!item.isKeyFrame) continue;
            decoderNeedsKeyFrame = false;
          }
          try {
            decodeStartTimes.set(item.chunk.timestamp, now);
            frameCapturePerfTimes.set(item.chunk.timestamp, {
              capPerf: item.capturedAtMs,
              poppedDelayMs: currentTargetDelay,
            });
            evictOldestMapEntries(decodeStartTimes, 480);
            evictOldestMapEntries(frameCapturePerfTimes, 480);
            videoDecoder.decode(item.chunk);
          } catch {
            reconfigureVideoDecoder(true);
            break;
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
    } else if (hasRenderedFirstFrame && now - lastStatusUiUpdateMs >= 400) {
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
      let capPerf = nowPerf;
      let poppedDelayMs = delayQueue.getDelayMs();
      if (capInfo !== undefined) {
        frameCapturePerfTimes.delete(decodedFrame.timestamp);
        capPerf = capInfo.capPerf;
        poppedDelayMs = capInfo.poppedDelayMs;
      }
      const presentAtPerf = capInfo !== undefined ? capPerf + poppedDelayMs : nowPerf;
      decodedFrameQueue.push({
        frame: decodedFrame,
        capPerf,
        poppedDelayMs,
        presentAtPerf,
      });
      while (decodedFrameQueue.length > MAX_DECODED_QUEUE) {
        try {
          decodedFrameQueue.shift()?.frame.close();
        } catch {
          // Ignore
        }
      }
    },
    error: (err) => {
      console.error('[Sync] VideoDecoder error (self-healing on next keyframe):', err);
      decoderNeedsKeyFrame = true;
      // Recreate immediately if still capturing so video never freezes permanently
      if (state?.running && (nativeVideoActive || activeVideoStream)) {
        queueMicrotask(() => {
          if (state?.running && (nativeVideoActive || activeVideoStream)) {
            reconfigureVideoDecoder(true);
          }
        });
      }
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

async function startNativeMacCursorFreeCapture(
  app: AppInfo,
  preserveLipSync = false
): Promise<void> {
  await stopVideoCapture(false);
  if (!preserveLipSync) {
    lipSyncMath.resetForNewRun();
    // Silence voice & BGM cleanly until Video Frame #0 renders so audio never leaks into "Buffering..."
    audioEngine.setVideoBufferingGate(true);
  }
  updateDelayTarget(lipSyncMath.getBreakdown().targetQueueDelayMs);
  const runId = ++captureRunId;

  stageOverlay.classList.remove('hidden');
  bufferBarWrap.classList.remove('hidden');
  bufferBarFill.style.width = '0%';
  overlayMessage.textContent = `Buffering ${(delayQueue.getDelayMs() / 1000).toFixed(2)}s lip-sync delay…`;

  // Arm decoder & listener BEFORE startNativeVideo resolves so Keyframe #0 is NEVER dropped
  // (critical when starting capture on a paused/static window before playback begins!).
  nativeVideoActive = true;
  decoderNeedsKeyFrame = true;
  videoDecoder = createSharedVideoDecoder();

  try {
    const meta = await api.startNativeVideo({
      pid: app.pid,
      windowId: app.windowIds?.[0],
    });
    // If a newer capture run started while awaiting IPC, exit quietly without killing the newer run!
    if (runId !== captureRunId) {
      return;
    }
    if (!state?.running) {
      nativeVideoActive = false;
      audioEngine.setVideoBufferingGate(false);
      await api.stopNativeVideo();
      return;
    }

    encodedWidth = meta.width;
    encodedHeight = meta.height;

    startRenderLoop(runId);
  } catch (err) {
    if (runId === captureRunId) {
      nativeVideoActive = false;
      audioEngine.setVideoBufferingGate(false);
      overlayMessage.textContent = `Video capture failed: ${err instanceof Error ? err.message : String(err)}.`;
      bufferBarWrap.classList.add('hidden');
    }
  }
}

api.onNativeVideoFrame((frame: NativeVideoFramePayload) => {
  if (!nativeVideoActive || !state?.running) return;
  if (frame.isKeyFrame && videoDecoder) {
    const codec = extractAvcCodecFromAnnexB(frame.data);
    if (videoDecoder.state === 'unconfigured') {
      const resolvedCodec = codec ?? 'avc1.42C032';
      lastNativeCodec = resolvedCodec;
      // Omit hardcoded codedWidth/codedHeight so Annex-B SPS seamlessly drives live resize/fullscreen!
      // FFmpeg SIMD decodes Constrained Baseline 1080p60 @ 8Mbps in ~4ms with zero DPB reorder lag.
      videoDecoder.configure({
        codec: resolvedCodec,
        hardwareAcceleration: 'prefer-software',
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
  const rawCapPerf = arrivalNow - transitMs;
  const ptsMs = frame.timestampUs / 1000;
  let smoothCapPerf = rawCapPerf;
  if (Number.isFinite(ptsMs) && ptsMs > 0) {
    const measuredOffset = rawCapPerf - ptsMs;
    if (
      nativePtsOffsetMs === null ||
      lastNativePtsMs < 0 ||
      ptsMs < lastNativePtsMs ||
      ptsMs - lastNativePtsMs > 500 ||
      Math.abs(measuredOffset - nativePtsOffsetMs) > 250
    ) {
      nativePtsOffsetMs = measuredOffset;
    } else {
      // Smooth clock lock preserves exact sub-millisecond ScreenCaptureKit hardware frame spacing!
      nativePtsOffsetMs = nativePtsOffsetMs * 0.98 + measuredOffset * 0.02;
    }
    lastNativePtsMs = ptsMs;
    smoothCapPerf = ptsMs + nativePtsOffsetMs;
  }
  // Guarantee strictly monotonic presentation timestamps so clock-lock nudges never invert frame order
  if (lastSmoothCapPerf > 0 && smoothCapPerf <= lastSmoothCapPerf) {
    smoothCapPerf = lastSmoothCapPerf + 1;
  }
  lastSmoothCapPerf = smoothCapPerf;
  delayQueue.push(chunk, smoothCapPerf);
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
        decodedFrameQueue.shift()?.frame.close();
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

    const isLightTier = state?.hardwareTier === 'light';
    const targetFps = isLightTier ? 30 : 60;
    const h264Bitrate = isLightTier ? 4_000_000 : 8_000_000;

    // Prefer hardware H.264 (NVENC / QuickSync / AMF / VA-API) on Windows & Linux for minimal CPU usage
    let chosenH264: string | null = null;
    for (const candidate of ['avc1.640032', 'avc1.42E02A']) {
      try {
        const encSupport = await VideoEncoder.isConfigSupported({
          codec: candidate,
          width: w,
          height: h,
          bitrate: h264Bitrate,
          framerate: targetFps,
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
      error: (err) => {
        console.error('[Sync] VideoEncoder error (will reconfigure on next frame):', err);
        encodedWidth = 0;
        encodedHeight = 0;
      },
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
        bitrate: h264Bitrate,
        framerate: targetFps,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'realtime',
        avc: { format: 'annexb' },
      } as VideoEncoderConfig);
    } else {
      // Software VP8 fallback on Windows/Linux without HW H.264: use lean 4 Mbps / no-preference
      // so integrated/older GPUs never fail or peg CPU at 100%!
      webCodecsActiveCodec = 'vp8';
      videoDecoder.configure({
        codec: 'vp8',
        codedWidth: w,
        codedHeight: h,
        hardwareAcceleration: 'no-preference',
        optimizeForLatency: true,
      });
      videoEncoder.configure({
        codec: 'vp8',
        width: w,
        height: h,
        bitrate: 4_000_000,
        framerate: 30,
        hardwareAcceleration: 'no-preference',
        latencyMode: 'realtime',
      });
    }
  } finally {
    configuringWebCodecs = false;
  }
}

async function startVideoCaptureForWindow(
  sourceId: string,
  preserveLipSync = false
): Promise<void> {
  await stopVideoCapture(false);
  if (!sourceId) return;
  if (!preserveLipSync) {
    lipSyncMath.resetForNewRun();
    audioEngine.setVideoBufferingGate(true);
  }
  updateDelayTarget(lipSyncMath.getBreakdown().targetQueueDelayMs);

  const runId = ++captureRunId;
  stageOverlay.classList.remove('hidden');
  bufferBarWrap.classList.remove('hidden');
  bufferBarFill.style.width = '0%';
  overlayMessage.textContent = `Buffering ${(delayQueue.getDelayMs() / 1000).toFixed(2)}s lip-sync delay…`;

  try {
    const isLightTier = state?.hardwareTier === 'light';
    const constraints = {
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
          maxWidth: isLightTier ? 1280 : 3840,
          maxHeight: isLightTier ? 720 : 2160,
          maxFrameRate: isLightTier ? 30 : 60,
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
          if (videoEncoder && videoEncoder.state === 'configured' && videoEncoder.encodeQueueSize < 8) {
            // If falling back to software VP8 on a 60fps desktop stream, drop alternate frames to ~30fps
            // so laptops without HW H.264 encode stay smooth and cool.
            if (webCodecsActiveCodec === 'vp8' && !isLightTier && frameCounter % 2 === 1) {
              frameCounter++;
              frame.close();
              continue;
            }
            encodeStartTimes.set(frame.timestamp, performance.now());
            evictOldestMapEntries(encodeStartTimes, 240);
            const keyInterval = isLightTier || webCodecsActiveCodec === 'vp8' ? 90 : 120;
            const keyFrame = frameCounter % keyInterval === 0;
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
      audioEngine.setVideoBufferingGate(false);
      overlayMessage.textContent = `Capture failed: ${err instanceof Error ? err.message : String(err)}.`;
      bufferBarWrap.classList.add('hidden');
    }
  }
}

async function syncVideoToApp(app: AppInfo | null, preserveLipSync = false): Promise<void> {
  if (!cinemaOpen || !state?.running) return;
  if (!app) {
    await stopVideoCapture(true);
    return;
  }

  // On macOS, use native ScreenCaptureKit (`showsCursor = false`) + VideoToolbox H.264!
  if (state.platform === 'darwin') {
    await startNativeMacCursorFreeCapture(app, preserveLipSync);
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
    await stopVideoCapture(false);
    stageOverlay.classList.remove('hidden');
    bufferBarWrap.classList.add('hidden');
    overlayMessage.textContent = `No visible window found for ${app.name}.`;
    return;
  }

  if (resolved.id === currentVideoSourceId && activeVideoStream) {
    return;
  }
  currentVideoSourceId = resolved.id;
  await startVideoCaptureForWindow(resolved.id, preserveLipSync);
}

async function toggleCinemaMode(open: boolean): Promise<void> {
  cinemaOpen = open;
  videoRelayToggle.checked = open;
  cinemaPanel.classList.toggle('hidden', !open);
  syncCaptionsVisibility();
  await api.setSyncMode(open);

  if (open) {
    const b = lipSyncMath.getBreakdown();
    updateDelayTarget(b.targetQueueDelayMs);
    audioEngine.setBackgroundDelayMs(
      Math.max(25, b.liveVisualDelayMs - 25 - audioEngine.getBgmHardwareOutputLatencyMs())
    );
    if (state?.running && selectedApp) {
      // Preserve learned audio delay when toggling Cinema Mode ON mid-session!
      await syncVideoToApp(selectedApp, true);
    } else {
      await stopVideoCapture(true);
    }
  } else {
    audioEngine.setBackgroundDelayMs(25);
    await stopVideoCapture(false);
    updateSyncStatusTooltip();
  }
}

window.addEventListener('beforeunload', () => {
  clearMovieSubtitles();
  if (idleAppPollTimer !== null) {
    window.clearInterval(idleAppPollTimer);
    idleAppPollTimer = null;
  }
  void stopVideoCapture();
});

// MARK: - IPC Subscriptions

api.onStateChanged((snapshot) => {
  renderState(snapshot);
});

api.onUsageChanged((usage) => {
  renderUsage(usage);
});

api.onSubtitle((payload: SubtitlePayload) => {
  if (payload.latencyMs !== undefined) {
    lipSyncMath.recordTranslationLatency(payload.latencyMs);
    updateSyncStatusTooltip();
  }

  const isSource = payload.kind === 'source';

  // When translated voice is enabled, translated subtitles are locked directly to the spoken
  // audio playout queue (via `audio:translated`) so text never appears early or disappears before audio plays!
  // Exception: Cinema Mode same-target-language passthrough skips TTS, so allow those subtitles through
  // delayed by `sourceCapturedAtMs` to match the speaker's real delayed voice!
  const allowCinemaSameLangSub = cinemaOpen && payload.isSameTargetLang === true;
  if (!isSource && state?.playback.playTranslatedVoice !== false && !allowCinemaSameLangSub) {
    return;
  }

  const track = isSource ? sourceCue : translatedCue;
  const maxChars = isSource ? 64 : 84;

  const incomingFinal = payload.finalText || '';
  const incomingInterim = payload.interimText || '';

  // Movie-subtitle cue replacement: as soon as new words begin after a finished sentence,
  // discard the old finished sentence immediately so old text never lingers on screen!
  if (track.sentenceDone && (incomingFinal.trim().length > 0 || incomingInterim.trim().length > 0)) {
    track.finalBuf = '';
    track.sentenceDone = false;
  }

  if (incomingFinal.length > 0) {
    const combined = (track.finalBuf + incomingFinal).replace(/\s+/g, ' ');
    const sentences = splitCompletedSentences(combined);
    if (sentences.length > 1) {
      // Keep only the newest sentence/fragment (drop all older finished sentences!)
      track.finalBuf = sentences[sentences.length - 1];
    } else {
      track.finalBuf = combined;
    }
    // Page-flip cleanly if a long unpunctuated run-on sentence exceeds a 2-line movie cue
    const effectiveMax = computeCueLimit(track.finalBuf, maxChars);
    if (track.finalBuf.trim().length > effectiveMax) {
      track.finalBuf = trimAtCleanBoundary(track.finalBuf.trim(), Math.round(effectiveMax * 0.72));
    }
    track.sentenceDone = SENTENCE_END_TAIL_RE.test(track.finalBuf.trim());
  }

  const displayRaw = (track.finalBuf + incomingInterim).replace(/\s+/g, ' ').trim();
  const cueText = formatActiveCue(displayRaw, maxChars);
  pushCinemaSubtitle(payload.kind, cueText, payload.sourceCapturedAtMs);
});

api.onTranslatedAudio((payload: TranslatedAudioPayload) => {
  let alignPadMs: number | undefined;
  if (payload.latencyMs !== undefined) {
    lipSyncMath.recordTranslationLatency(payload.latencyMs);
    const b = lipSyncMath.getBreakdown(delayQueue.getDelayMs());
    // If a startup or short phrase arrives earlier than Cinema video while playout queue is nearly empty,
    // pad the difference (<= 550ms) so the voice aligns with lips without inserting jarring pauses under CPU jitter.
    if (cinemaOpen && payload.latencyMs >= 600 && b.liveQueueMs < 120) {
      const targetVisMs = hasRenderedFirstFrame
        ? b.liveVisualDelayMs
        : delayQueue.getDelayMs() + 30;
      const estPhraseAudMs = 25 + payload.latencyMs + Math.max(80, b.liveQueueMs) + b.hwOutMs;
      const earlyByMs = targetVisMs - estPhraseAudMs;
      if (earlyByMs > 30) {
        alignPadMs = Math.min(550, Math.round(earlyByMs));
      }
    }
    updateSyncStatusTooltip();
  }
  scheduleSpokenSubtitleForAudio(payload, alignPadMs);
  audioEngine.playTranslatedPcm24k(payload.pcm24k, payload.latencyMs, alignPadMs);
});

api.onOutputRoute((info) => {
  lipSyncMath.recordOutputRoute(info);
  updateSyncStatusTooltip();
});

api.onBgmAudio((payload: BgmAudioPayload) => {
  audioEngine.playBgmPcmFloat32(payload);
});

api.onRawAudio((payload: RawPassthroughAudioPayload) => {
  if (cinemaOpen && state?.running) {
    audioEngine.playRawPcmForPassthrough(payload);
  }
});

api.onRawPassWindow((payload: RawPassWindowPayload) => {
  if (cinemaOpen && state?.running) {
    audioEngine.addRawPassWindow(payload);
  }
});

api.onInterrupted(() => {
  audioEngine.flushTranslated();
  resetSpokenSubtitles();
  resetCueTrack(translatedCue, cinemaTranslatedCaptionEl, translatedCaptionEl);
});

api.onAudioLevel((rms: number) => {
  const level = Math.max(0, Math.min(1, Math.pow(rms * 4.2, 0.7)));
  audioMeterFill.style.transform = `scaleX(${level.toFixed(3)})`;
});

api.onToast((toast) => {
  showToast(toast.level, toast.text);
});

const SENTENCE_END_TAIL_RE = /[.!?。！？]["'”’»）)]*$/;

function splitCompletedSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？])|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function computeCueLimit(text: string, latinMaxChars: number): number {
  const cjkCount = (text.match(/[\u3040-\u30ff\u3400-\u9fff]/g) || []).length;
  return cjkCount > text.length * 0.3 ? Math.round(latinMaxChars * 0.48) : latinMaxChars;
}

/**
 * Formats ONLY the active movie subtitle cue (never stacks older finished sentences):
 * - Drops previous completed sentences as soon as a new sentence begins.
 * - Page-flips cleanly on clause/word boundaries if a single run-on sentence exceeds 2 lines.
 */
function formatActiveCue(text: string, latinMaxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';

  const sentences = splitCompletedSentences(clean);
  const current = sentences.length > 0 ? sentences[sentences.length - 1] : clean;
  const maxChars = computeCueLimit(current, latinMaxChars);
  if (current.length <= maxChars) return current;
  return trimAtCleanBoundary(current, maxChars);
}

function trimAtCleanBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = text.slice(text.length - maxChars);

  // Prefer clause boundary (comma / semicolon) near the start of the window
  const clauseMatch = tail.match(/^[^,，、;；]{1,24}[,，、;；]\s*(.+)$/);
  if (clauseMatch && clauseMatch[1].length >= Math.round(maxChars * 0.45)) {
    return clauseMatch[1].trim();
  }

  // Otherwise start cleanly on the next whole word (no mid-word chop)
  const firstSpace = tail.indexOf(' ');
  if (firstSpace > 0 && firstSpace < Math.round(maxChars * 0.35)) {
    return tail.slice(firstSpace + 1).trim();
  }
  return tail.trim();
}

// MARK: - Bootstrap

async function init(): Promise<void> {
  updateDelayTarget(lipSyncMath.getBreakdown().targetQueueDelayMs);
  const snapshot = await api.getState();
  renderState(snapshot);
  renderUsage(await api.getUsageSnapshot());
  await refreshApps();
  // Do NOT start video relay until the user clicks Start!
  await stopVideoCapture(true);

  // Lightly auto-detect newly playing audio apps while idle so the user never needs a Refresh button
  idleAppPollTimer = window.setInterval(() => {
    if (!state?.running && !dropdownOpen && !selectedApp) {
      void refreshApps();
    }
  }, 2500);
}

void init();
