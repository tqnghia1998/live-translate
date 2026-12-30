import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  BgmAudioPayload,
  NativeContentRectPayload,
  NativeVideoFramePayload,
  OverlayLayoutPayload,
  RawPassthroughAudioPayload,
  RawPassWindowPayload,
  SubtitlePayload,
  TranslatedAudioPayload,
  TranslatorAPI,
  TranslatorStateSnapshot,
  YoutubeTabState,
} from '../preload';
import type { HandshakeTelemetry, SingleDirection } from '../soniox/types';
import type { UsageSnapshot } from '../soniox/usageTracker';
import type { RoomSnapshot } from '../share/desktopRooms';
import type { YoutubeVideoStatus } from '../video/youtubeCapture';

const TAG_TRANSLATED_AUDIO = 1;
const TAG_BGM_AUDIO = 2;
const TAG_RAW_AUDIO = 3;
const TAG_NATIVE_VIDEO_FRAME = 4;
const TAG_YOUTUBE_VIDEO_FRAME = 5;

const textDecoder = new TextDecoder();

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    return new Uint8Array(raw);
  }
  return null;
}

function subscribeTauriEvent<T>(eventName: string, cb: (payload: T) => void): () => void {
  let active = true;
  let unlistenFn: (() => void) | null = null;
  void listen<T>(eventName, (event) => {
    if (active) cb(event.payload);
  }).then((fn) => {
    if (!active) {
      fn();
    } else {
      unlistenFn = fn;
    }
  });
  return () => {
    active = false;
    if (unlistenFn) {
      unlistenFn();
      unlistenFn = null;
    }
  };
}

export interface StickyFrameStats {
  visualDelayMs: number;
  poppedDelayMs: number;
  transitMs: number;
  decodeMs: number;
  fps: number;
  dtMs: number;
}

export interface StickyActionPayload {
  type:
    | 'ready'
    | 'toggle-pause'
    | 'toggle-stop'
    | 'set-language'
    | 'adjust-offset'
    | 'reset-offset'
    | 'open-settings'
    | 'set-cinema'
    | 'sticky-frame-stats';
  language?: string;
  deltaMs?: number;
  stats?: StickyFrameStats;
}

export function sendStickyState(payload: unknown): void {
  if (!isTauriRuntime()) return;
  void invoke('sticky_sync_state', { payload }).catch(() => {});
}

export function sendStickyDelay(delayMs: number): void {
  if (!isTauriRuntime()) return;
  void invoke('sticky_sync_delay', { delayMs }).catch(() => {});
}

export function sendStickyAction(payload: StickyActionPayload): void {
  if (!isTauriRuntime()) return;
  void invoke('sticky_action', { payload }).catch(() => {});
}

export function onStickyState<T>(cb: (payload: T) => void): () => void {
  return subscribeTauriEvent<T>('sticky:state', cb);
}

export function onStickyDelay(cb: (delayMs: number) => void): () => void {
  return subscribeTauriEvent<number>('sticky:delay', cb);
}

export function onStickyOverlayLayout(cb: (payload: OverlayLayoutPayload) => void): () => void {
  return subscribeTauriEvent<OverlayLayoutPayload>('overlay:layout', cb);
}

export function onStickyAction(cb: (payload: StickyActionPayload) => void): () => void {
  return subscribeTauriEvent<StickyActionPayload>('sticky:action', cb);
}

interface MediaWsEndpoint {
  port: number;
  token: string;
}

let mediaWsEndpointPromise: Promise<MediaWsEndpoint> | null = null;

function getMediaWsEndpoint(): Promise<MediaWsEndpoint> {
  if (!mediaWsEndpointPromise) {
    mediaWsEndpointPromise = invoke<MediaWsEndpoint>('get_media_ws_endpoint').catch((err) => {
      mediaWsEndpointPromise = null;
      throw err;
    });
  }
  return mediaWsEndpointPromise;
}

function connectLoopbackBinaryStream(
  kind: 'audio' | 'video',
  label: 'main' | 'sticky-overlay',
  onBytes: (bytes: Uint8Array) => void,
  fallbackCommand: 'attach_media_channel' | 'attach_video_channel'
): () => void {
  let active = true;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackAttached = false;

  const attachChannelFallback = () => {
    if (fallbackAttached || !active) return;
    fallbackAttached = true;
    const channel = new Channel<ArrayBuffer | Uint8Array>();
    channel.onmessage = (raw) => {
      if (!active) return;
      const bytes = toUint8Array(raw);
      if (bytes) onBytes(bytes);
    };
    void invoke(fallbackCommand, { channel }).catch((err) => {
      console.error(`[TauriBridge] Failed to attach fallback ${kind} channel:`, err);
    });
  };

  const openSocket = () => {
    if (!active) return;
    void getMediaWsEndpoint()
      .then((ep) => {
        if (!active) return;
        const url = `ws://127.0.0.1:${ep.port}/${ep.token}/${kind}/${label}`;
        const sock = new WebSocket(url);
        sock.binaryType = 'arraybuffer';
        ws = sock;
        sock.onmessage = (ev) => {
          if (!active) return;
          const bytes = toUint8Array(ev.data);
          if (bytes) onBytes(bytes);
        };
        sock.onerror = () => {
          // Close handler will trigger reconnect or fallback
        };
        sock.onclose = () => {
          if (ws === sock) ws = null;
          if (!active) return;
          reconnectTimer = setTimeout(openSocket, 250);
        };
      })
      .catch(() => {
        attachChannelFallback();
      });
  };

  openSocket();

  return () => {
    active = false;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
      ws = null;
    }
  };
}

export function attachStickyVideoChannel(
  onFrame: (frame: NativeVideoFramePayload) => void
): () => void {
  return connectLoopbackBinaryStream(
    'video',
    'sticky-overlay',
    (bytes) => {
      if (bytes.byteLength < 18) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const tag = bytes[0];
      if (tag === TAG_NATIVE_VIDEO_FRAME && bytes.byteLength > 18) {
        const timestampUs = Number(view.getBigInt64(1, true));
        const capturedAtMs = Number(view.getBigInt64(9, true));
        const isKeyFrame = bytes[17] === 1;
        onFrame({
          data: bytes.subarray(18),
          timestampUs,
          capturedAtMs,
          isKeyFrame,
        });
      } else if (tag === TAG_YOUTUBE_VIDEO_FRAME && bytes.byteLength > 26) {
        const timestampUs = Number(view.getBigInt64(9, true));
        const capturedAtMs = Number(view.getBigInt64(17, true));
        const isKeyFrame = bytes[25] === 1;
        onFrame({
          data: bytes.subarray(26),
          timestampUs,
          capturedAtMs,
          isKeyFrame,
        });
      }
    },
    'attach_video_channel'
  );
}

export function createTauriTranslatorAPI(): TranslatorAPI {
  const translatedAudioListeners = new Set<(p: TranslatedAudioPayload) => void>();
  const bgmAudioListeners = new Set<(p: BgmAudioPayload) => void>();
  const rawAudioListeners = new Set<(p: RawPassthroughAudioPayload) => void>();
  const nativeVideoListeners = new Set<(p: NativeVideoFramePayload) => void>();
  const youtubeFrameListeners = new Set<
    (e: { runId: number; frame: NativeVideoFramePayload }) => void
  >();

  // Dedicated low-latency loopback binary WebSocket for audio (bypasses Tauri Channel eval/fetch)
  connectLoopbackBinaryStream(
    'audio',
    'main',
    (bytes) => {
      if (bytes.byteLength < 2) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const tag = bytes[0];

      if (tag === TAG_TRANSLATED_AUDIO && bytes.byteLength >= 5) {
        const metaLen = view.getUint32(1, true);
        if (5 + metaLen > bytes.byteLength) return;
        try {
          const meta = JSON.parse(
            textDecoder.decode(bytes.subarray(5, 5 + metaLen))
          ) as {
            direction: SingleDirection;
            streamId?: string | null;
            isFirstChunk?: boolean;
            text?: string | null;
            latencyMs?: number | null;
          };
          const payload: TranslatedAudioPayload = {
            pcm24k: bytes.subarray(5 + metaLen),
            direction: meta.direction,
            ...(meta.streamId ? { streamId: meta.streamId } : {}),
            ...(meta.isFirstChunk !== undefined ? { isFirstChunk: meta.isFirstChunk } : {}),
            ...(meta.text ? { text: meta.text } : {}),
            ...(typeof meta.latencyMs === 'number' ? { latencyMs: meta.latencyMs } : {}),
          };
          for (const cb of translatedAudioListeners) cb(payload);
        } catch {
          // Ignore malformed meta
        }
      } else if (tag === TAG_BGM_AUDIO && bytes.byteLength > 25) {
        const sampleRate = view.getUint32(1, true);
        const channels = view.getUint32(5, true);
        const gain = view.getFloat64(9, true);
        const capturedAtMs = view.getFloat64(17, true);
        const payload: BgmAudioPayload = {
          pcmFloat32: bytes.subarray(25),
          sampleRate,
          channels,
          gain,
          capturedAtMs,
        };
        for (const cb of bgmAudioListeners) cb(payload);
      } else if (tag === TAG_RAW_AUDIO && bytes.byteLength > 18) {
        const sampleRate = view.getUint32(1, true);
        const channels = view.getUint32(5, true);
        const format: 'f32le' | 's16le' = bytes[9] === 1 ? 's16le' : 'f32le';
        const endWallMs = view.getFloat64(10, true);
        const payload: RawPassthroughAudioPayload = {
          pcmBytes: bytes.subarray(18),
          sampleRate,
          channels,
          format,
          endWallMs,
        };
        for (const cb of rawAudioListeners) cb(payload);
      }
    },
    'attach_media_channel'
  );

  // Dedicated loopback binary WebSocket for 60fps H.264 video (Cinema mode; bypassed while Sticky owns video)
  connectLoopbackBinaryStream(
    'video',
    'main',
    (bytes) => {
      if (bytes.byteLength < 18) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const tag = bytes[0];

      if (tag === TAG_NATIVE_VIDEO_FRAME && bytes.byteLength > 18) {
        const timestampUs = Number(view.getBigInt64(1, true));
        const capturedAtMs = Number(view.getBigInt64(9, true));
        const isKeyFrame = bytes[17] === 1;
        const frame: NativeVideoFramePayload = {
          data: bytes.subarray(18),
          timestampUs,
          capturedAtMs,
          isKeyFrame,
        };
        for (const cb of nativeVideoListeners) cb(frame);
      } else if (tag === TAG_YOUTUBE_VIDEO_FRAME && bytes.byteLength > 26) {
        const runId = Number(view.getBigInt64(1, true));
        const timestampUs = Number(view.getBigInt64(9, true));
        const capturedAtMs = Number(view.getBigInt64(17, true));
        const isKeyFrame = bytes[25] === 1;
        const event = {
          runId,
          frame: {
            data: bytes.subarray(26),
            timestampUs,
            capturedAtMs,
            isKeyFrame,
          },
        };
        for (const cb of youtubeFrameListeners) cb(event);
      }
    },
    'attach_video_channel'
  );

  const addSetListener = <T>(set: Set<(v: T) => void>, cb: (v: T) => void): (() => void) => {
    set.add(cb);
    return () => set.delete(cb);
  };

  return {
    setTranslationServer: (params) => invoke('set_translation_server', { params }),
    setRoomInvite: (params) => invoke('set_room_invite', { params }),
    rooms: {
      getState: () => invoke<RoomSnapshot>('rooms_get_state'),
      create: (language) => invoke<RoomSnapshot>('rooms_create', { language }),
      copyLink: () => invoke('rooms_copy_link'),
      end: () => invoke('rooms_end'),
      onState: (cb) => subscribeTauriEvent<RoomSnapshot>('rooms:state', cb),
    },
    getState: () => invoke<TranslatorStateSnapshot>('get_state'),
    listApps: () => invoke('list_apps'),
    rememberCapture: (update) => invoke('remember_capture', { update }),
    resolveWindowForApp: () => invoke('resolve_window_for_app'),
    listZoomWindows: (pid) => invoke('list_zoom_windows', { pid }),
    startNativeVideo: (params) => invoke('start_native_video', { params }),
    stopNativeVideo: () => invoke('stop_native_video'),
    ensureBrowserBridge: (params) => invoke<YoutubeTabState>('ensure_browser_bridge', { params }),
    startYoutubeVideo: (params) => invoke<YoutubeTabState>('start_youtube_video', { params }),
    selectBrowserTab: (params) => invoke<boolean>('select_browser_tab', { params }),
    refreshBrowserTabs: (params) => invoke<YoutubeTabState>('refresh_browser_tabs', { params }),
    stopYoutubeVideo: (params) => invoke('stop_youtube_video', { params }),
    setSyncMode: (enabled) => invoke('set_sync_mode', { enabled }),
    setViewMode: (mode) => invoke('set_view_mode', { mode }),
    prewarmForApp: (params) => invoke('prewarm_for_app', { params }),
    switchApp: (params) => invoke('switch_app', { params }),
    startTranslation: (params) => invoke('start_translation', { params }),
    stopTranslation: () => invoke('stop_translation'),
    setPaused: (paused) => invoke('set_paused', { paused }),
    setTargetLanguage: (targetLanguage) => invoke('set_target_language', { targetLanguage }),
    setSoundMode: (mode, bgmVolume) =>
      invoke('set_sound_mode', { mode, bgmVolume: bgmVolume ?? null }),
    setOriginalMuted: (muted) => invoke('set_original_muted', { muted }),
    setRemoveVoiceOnly: (enabled) => invoke('set_remove_voice_only', { enabled }),
    setOriginalVolume: (volume) => invoke('set_original_volume', { volume }),
    setPlayTranslatedVoice: (enabled) => invoke('set_play_translated_voice', { enabled }),
    setMultiSpeakerVoices: (enabled) => invoke('set_multi_speaker_voices', { enabled }),
    setBacklogSpeedBoost: (boost) => {
      void invoke('set_backlog_speed_boost', { boost }).catch(() => {});
    },
    setCredentials: (params) => invoke('set_credentials', { params }),
    togglePin: () => invoke('toggle_pin'),
    copyText: (text) => invoke('copy_text', { text }),
    getUsageSnapshot: () => invoke<UsageSnapshot | null>('get_usage_snapshot'),
    resetUsage: () => invoke<UsageSnapshot | null>('reset_usage'),
    openBillingPage: () => invoke('open_billing_page'),

    onStateChanged: (cb) => subscribeTauriEvent<TranslatorStateSnapshot>('translator:state', cb),
    onUsageChanged: (cb) => subscribeTauriEvent<UsageSnapshot>('translator:usage', cb),
    onSubtitle: (cb) => subscribeTauriEvent<SubtitlePayload>('translator:subtitle', cb),
    onTranslatedAudio: (cb) => addSetListener(translatedAudioListeners, cb),
    onBgmAudio: (cb) => addSetListener(bgmAudioListeners, cb),
    onRawAudio: (cb) => addSetListener(rawAudioListeners, cb),
    onRawPassWindow: (cb) => subscribeTauriEvent<RawPassWindowPayload>('audio:rawPassWindow', cb),
    onInterrupted: (cb) => subscribeTauriEvent('audio:interrupted', () => cb()),
    onTelemetry: (cb) => subscribeTauriEvent<HandshakeTelemetry>('translator:telemetry', cb),
    onOutputRoute: (cb) => subscribeTauriEvent('audio:outputRoute', cb),
    onNativeVideoFrame: (cb) => addSetListener(nativeVideoListeners, cb),
    onNativeContentRect: (cb) =>
      subscribeTauriEvent<NativeContentRectPayload | null>('video:nativeContentRect', cb),
    onLockedWindowClosed: (cb) => subscribeTauriEvent<number>('video:windowClosed', cb),
    onYoutubeFrame: (cb) => addSetListener(youtubeFrameListeners, cb),
    onYoutubeStatus: (cb) =>
      subscribeTauriEvent<{ runId: number; status: YoutubeVideoStatus }>('video:youtubeStatus', cb),
    onBrowserTabs: (cb) => subscribeTauriEvent<YoutubeTabState>('video:browserTabs', cb),
    onOverlayLayout: (cb) => subscribeTauriEvent<OverlayLayoutPayload>('overlay:layout', cb),
    onToast: (cb) => subscribeTauriEvent('translator:toast', cb),
  };
}
