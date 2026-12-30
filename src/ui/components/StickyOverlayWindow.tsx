import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Clock,
  Maximize2,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import { SUPPORTED_LANGUAGES, type SupportedLanguage } from '../../config/constants';
import type { OverlayLayoutPayload } from '../../preload';
import {
  AUDIO_SYNC_OFFSET_MAX_MS,
  AUDIO_SYNC_OFFSET_MIN_MS,
  AUDIO_SYNC_OFFSET_STEP_MS,
  formatAudioSyncOffset,
  MAX_VIDEO_QUEUE_DELAY_MS,
} from '../lipSyncMath';
import type { SyncStatus, ToastMessage } from '../mediaController';
import {
  attachStickyVideoChannel,
  onStickyDelay,
  onStickyOverlayLayout,
  onStickyState,
  sendStickyAction,
} from '../tauriBridge';
import { drawCroppedVideoFrame } from '../videoCrop';
import { OVERLAY_STYLES } from './StickyOverlay';

export interface StickyMirrorState {
  stageMode: 'idle' | 'status' | 'buffering' | 'live';
  paused: boolean;
  captionsEnabled: boolean;
  sourceCaption: string;
  sourceCaptionFaded: boolean;
  translatedCaption: string;
  translatedCaptionFaded: boolean;
  syncStatus: SyncStatus;
  overlayLayout: OverlayLayoutPayload;
  audioSyncOffsetMs: number;
  targetLanguage: SupportedLanguage;
  startStopPending: 'starting' | 'stopping' | null;
  pausePending: 'pausing' | 'resuming' | null;
  appLabel: string;
  toast: ToastMessage | null;
  videoDelayMs: number;
}

const DEFAULT_MIRROR: StickyMirrorState = {
  stageMode: 'idle',
  paused: false,
  captionsEnabled: true,
  sourceCaption: '',
  sourceCaptionFaded: false,
  translatedCaption: '',
  translatedCaptionFaded: false,
  syncStatus: {
    visible: false,
    severity: 'neutral',
    syncLabel: '',
    delayLabel: '',
    fpsLabel: '',
    syncTooltip: '',
    delayTooltip: '',
    fpsTooltip: '',
  },
  overlayLayout: {
    visible: false,
    occluded: false,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    hoverPeeking: false,
    topBarVisible: false,
    floatingBarOnly: false,
    isFullscreen: false,
  },
  audioSyncOffsetMs: 0,
  targetLanguage: 'en',
  startStopPending: null,
  pausePending: null,
  appLabel: 'Browser',
  toast: null,
  videoDelayMs: 1550,
};

function extractAvcCodec(data: Uint8Array): string | null {
  for (let i = 0; i + 7 < data.length; i++) {
    let nalu = -1;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      nalu = i + 4;
    } else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      nalu = i + 3;
    }
    if (nalu !== -1 && nalu + 3 < data.length && (data[nalu] & 0x1f) === 7) {
      const p = data[nalu + 1].toString(16).padStart(2, '0').toUpperCase();
      const c = data[nalu + 2].toString(16).padStart(2, '0').toUpperCase();
      const l = data[nalu + 3].toString(16).padStart(2, '0').toUpperCase();
      return `avc1.${p}${c}${l}`;
    }
  }
  return null;
}

const DECODE_LEAD_MS = 35;
const MAX_DECODED_QUEUE = 6;
const MAX_BUFFER_MS = 7000;

interface StickyQueuedPacket {
  chunk: EncodedVideoChunk;
  capturedAtPerf: number;
  isKeyFrame: boolean;
}

interface StickyDecodedItem {
  frame: VideoFrame;
  capPerf: number;
  poppedDelayMs: number;
  presentAtPerf: number;
}

function evictOldest<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

export const StickyOverlayWindow: React.FC = () => {
  const [mirror, setMirror] = useState<StickyMirrorState>(DEFAULT_MIRROR);
  const [hasDrawnFrame, setHasDrawnFrame] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mirrorRef = useRef<StickyMirrorState>(DEFAULT_MIRROR);
  const hasMirrorStateRef = useRef(false);
  const hasDirectLayoutRef = useRef(false);
  const hasDelaySyncedRef = useRef(false);
  const mountedAtPerfRef = useRef(performance.now());
  const videoDelayMsRef = useRef<number>(DEFAULT_MIRROR.videoDelayMs);
  const redrawLastFrameRef = useRef<(() => void) | null>(null);
  mirrorRef.current = mirror;

  useEffect(() => {
    document.title = 'Live Translator Overlay';
    document.documentElement.classList.add('sticky-window');
    const styleEl = document.createElement('style');
    styleEl.textContent = OVERLAY_STYLES;
    document.head.appendChild(styleEl);
    return () => {
      styleEl.remove();
    };
  }, []);

  useEffect(() => {
    const unsubLayout = onStickyOverlayLayout((layout) => {
      hasDirectLayoutRef.current = true;
      hasMirrorStateRef.current = true;
      mirrorRef.current = { ...mirrorRef.current, overlayLayout: layout };
      setMirror((prev) => ({ ...prev, overlayLayout: layout }));
      redrawLastFrameRef.current?.();
    });
    const unsubState = onStickyState<StickyMirrorState>((next) => {
      hasMirrorStateRef.current = true;
      setMirror((prev) => {
        const merged: StickyMirrorState = hasDirectLayoutRef.current
          ? { ...next, overlayLayout: prev.overlayLayout }
          : next;
        mirrorRef.current = merged;
        return merged;
      });
      if (typeof next.videoDelayMs === 'number' && Number.isFinite(next.videoDelayMs)) {
        hasDelaySyncedRef.current = true;
        videoDelayMsRef.current = Math.max(0, Math.min(MAX_VIDEO_QUEUE_DELAY_MS, next.videoDelayMs));
      }
      if (next.paused || next.stageMode !== 'live') {
        setHasDrawnFrame(false);
      }
    });
    const unsubDelay = onStickyDelay((delayMs) => {
      if (typeof delayMs === 'number' && Number.isFinite(delayMs)) {
        hasDelaySyncedRef.current = true;
        videoDelayMsRef.current = Math.max(0, Math.min(MAX_VIDEO_QUEUE_DELAY_MS, delayMs));
      }
    });
    // Ask Rust + the main window for the latest layout & snapshot right after subscribing
    sendStickyAction({ type: 'ready' });
    return () => {
      unsubLayout();
      unsubState();
      unsubDelay();
    };
  }, []);

  // Precision lip-sync Annex-B H.264 decoder inside the native Tauri overlay WebviewWindow
  // (mirrors MediaController's monotonic PTS smoothing, 35ms pre-decode lead, exact presentAtPerf
  // pacing, and reports real-time visualDelayMs + fps back to main so hidden-WKWebView rAF
  // throttling never stalls or corrupts LiveLipSyncMath).
  useEffect(() => {
    if (typeof VideoDecoder === 'undefined') return;
    let decoder: VideoDecoder | null = null;
    let lastCodec = 'avc1.64002A';
    let needsKey = true;
    let drawnOnce = false;
    let fedFramesSinceReset = 0;
    let firstFedAtPerf = 0;
    let decodedFramesSinceReset = 0;
    let flushingForFirstFrame = false;
    let lastRenderedFrame: VideoFrame | null = null;
    const queue: StickyQueuedPacket[] = [];
    const decodedQueue: StickyDecodedItem[] = [];
    const decodeStartTimes = new Map<number, number>();
    const frameCapturePerfTimes = new Map<number, { capPerf: number; poppedDelayMs: number }>();
    let nativePtsOffsetMs: number | null = null;
    let lastNativePtsMs = -1;
    let lastSmoothCapPerf = 0;
    let latestTransitMs = 0;
    let latestDecodeMs = 0;
    let renderedFrames = 0;
    let currentFps = 0;
    let fpsWindowStart = performance.now();
    let lastTickPerf = fpsWindowStart;
    let lastStatsSentPerf = 0;
    let statsAccumDtMs = 0;
    let rafId = 0;

    const clearLastRenderedFrame = () => {
      if (lastRenderedFrame) {
        try {
          lastRenderedFrame.close();
        } catch {
          // Ignore already-closed frame
        }
        lastRenderedFrame = null;
      }
    };

    const clearDecodedQueue = () => {
      while (decodedQueue.length > 0) {
        try {
          decodedQueue.shift()?.frame.close();
        } catch {
          // Ignore already-closed frame
        }
      }
    };

    const resetPipelineBuffers = (resetDrawn: boolean) => {
      queue.length = 0;
      clearDecodedQueue();
      clearLastRenderedFrame();
      decodeStartTimes.clear();
      frameCapturePerfTimes.clear();
      needsKey = true;
      fedFramesSinceReset = 0;
      firstFedAtPerf = 0;
      decodedFramesSinceReset = 0;
      flushingForFirstFrame = false;
      nativePtsOffsetMs = null;
      lastNativePtsMs = -1;
      lastSmoothCapPerf = 0;
      if (resetDrawn) {
        drawnOnce = false;
      }
    };

    const drawFrame = (frame: VideoFrame) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (!ctx) return;
      drawCroppedVideoFrame(canvas, ctx, frame, mirrorRef.current.overlayLayout.crop);
      if (!drawnOnce) {
        drawnOnce = true;
        setHasDrawnFrame(true);
      }
    };

    redrawLastFrameRef.current = () => {
      const m = mirrorRef.current;
      if (!lastRenderedFrame || m.paused || m.overlayLayout.floatingBarOnly || !m.overlayLayout.visible || m.overlayLayout.occluded) {
        return;
      }
      drawFrame(lastRenderedFrame);
    };

    const reconfigureDecoder = (codec: string, forceRecreate = false) => {
      lastCodec = codec;
      needsKey = true;
      fedFramesSinceReset = 0;
      firstFedAtPerf = 0;
      decodedFramesSinceReset = 0;
      flushingForFirstFrame = false;
      decodeStartTimes.clear();
      frameCapturePerfTimes.clear();
      clearDecodedQueue();

      if (forceRecreate || !decoder || decoder.state === 'closed') {
        try {
          if (decoder && decoder.state !== 'closed') decoder.close();
        } catch {
          // Ignore
        }
        decoder = new VideoDecoder({
          output: (decodedFrame) => {
            decodedFramesSinceReset++;
            const nowPerf = performance.now();
            const decodeStart = decodeStartTimes.get(decodedFrame.timestamp);
            if (decodeStart !== undefined) {
              decodeStartTimes.delete(decodedFrame.timestamp);
              latestDecodeMs = nowPerf - decodeStart;
            }
            const capInfo = frameCapturePerfTimes.get(decodedFrame.timestamp);
            let capPerf = nowPerf;
            let poppedDelayMs = videoDelayMsRef.current;
            if (capInfo !== undefined) {
              frameCapturePerfTimes.delete(decodedFrame.timestamp);
              capPerf = capInfo.capPerf;
              poppedDelayMs = capInfo.poppedDelayMs;
            }
            const presentAtPerf = capInfo !== undefined ? capPerf + poppedDelayMs : nowPerf;
            decodedQueue.push({
              frame: decodedFrame,
              capPerf,
              poppedDelayMs,
              presentAtPerf,
            });
            while (decodedQueue.length > MAX_DECODED_QUEUE) {
              try {
                decodedQueue.shift()?.frame.close();
              } catch {
                // Ignore
              }
            }
          },
          error: () => {
            needsKey = true;
            queueMicrotask(() => {
              reconfigureDecoder(lastCodec, true);
            });
          },
        });
      } else {
        try {
          decoder.reset();
        } catch {
          reconfigureDecoder(codec, true);
          return;
        }
      }

      decoder.configure({
        codec,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-software',
        avc: { format: 'annexb' },
      } as VideoDecoderConfig);
    };

    const popDuePackets = (nowPerf: number, delayMs: number, maxPop: number): StickyQueuedPacket[] => {
      if (queue.length === 0) return [];
      const oldestAge = nowPerf - queue[0].capturedAtPerf;
      if (oldestAge > delayMs + 350) {
        let bestKeyIdx = -1;
        for (let i = 1; i < queue.length; i++) {
          const age = nowPerf - queue[i].capturedAtPerf;
          if (queue[i].isKeyFrame && age >= delayMs - 100) bestKeyIdx = i;
        }
        if (bestKeyIdx > 0) queue.splice(0, bestKeyIdx);
      }
      const due: StickyQueuedPacket[] = [];
      while (
        due.length < maxPop &&
        queue.length > 0 &&
        nowPerf - queue[0].capturedAtPerf >= delayMs
      ) {
        const item = queue.shift();
        if (item) due.push(item);
      }
      return due;
    };

    const detach = attachStickyVideoChannel((pkt) => {
      if (mirrorRef.current.paused || mirrorRef.current.overlayLayout.floatingBarOnly) {
        resetPipelineBuffers(true);
        return;
      }
      if (pkt.isKeyFrame) {
        const parsed = extractAvcCodec(pkt.data);
        if (!decoder || decoder.state !== 'configured') {
          reconfigureDecoder(parsed || lastCodec, true);
        } else if (parsed && parsed !== lastCodec) {
          reconfigureDecoder(parsed, false);
        }
      } else if (!decoder || decoder.state !== 'configured') {
        return;
      }

      const arrivalNow = performance.now();
      const transitMs =
        typeof pkt.capturedAtMs === 'number' && pkt.capturedAtMs > 0
          ? Math.max(0, Math.min(600, Date.now() - pkt.capturedAtMs))
          : 0;
      if (transitMs > 0) {
        latestTransitMs = transitMs;
      }
      const rawCapPerf = arrivalNow - transitMs;
      const ptsMs = pkt.timestampUs / 1000;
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
          nativePtsOffsetMs = nativePtsOffsetMs * 0.98 + measuredOffset * 0.02;
        }
        lastNativePtsMs = ptsMs;
        smoothCapPerf = ptsMs + nativePtsOffsetMs;
      }
      if (lastSmoothCapPerf > 0 && smoothCapPerf <= lastSmoothCapPerf) {
        smoothCapPerf = lastSmoothCapPerf + 1;
      }
      lastSmoothCapPerf = smoothCapPerf;

      const chunk = new EncodedVideoChunk({
        type: pkt.isKeyFrame ? 'key' : 'delta',
        timestamp: pkt.timestampUs,
        data: pkt.data,
      });
      queue.push({ chunk, capturedAtPerf: smoothCapPerf, isKeyFrame: pkt.isKeyFrame });
      while (queue.length > 2 && smoothCapPerf - queue[0].capturedAtPerf > MAX_BUFFER_MS) {
        const nextKey = queue.findIndex((item, idx) => idx > 0 && item.isKeyFrame);
        if (nextKey > 0) queue.splice(0, nextKey);
        else queue.shift();
      }
    });

    const tick = () => {
      rafId = requestAnimationFrame(tick);
      const now = performance.now();
      const rawTickDtMs = now - lastTickPerf;
      lastTickPerf = now;
      const dtMs = Math.min(100, Math.max(1, rawTickDtMs));

      const m = mirrorRef.current;
      const hiddenOrOccluded =
        hasMirrorStateRef.current && (!m.overlayLayout.visible || m.overlayLayout.occluded);
      if (m.paused || m.overlayLayout.floatingBarOnly) {
        return;
      }
      if (hiddenOrOccluded) {
        if (!m.overlayLayout.visible && !m.overlayLayout.occluded) {
          // Overlay exited Sticky mode or stopped — discard queued packets so re-entry starts fresh
          resetPipelineBuffers(true);
        } else {
          clearDecodedQueue();
          clearLastRenderedFrame();
          needsKey = true;
        }
        return;
      }

      statsAccumDtMs += dtMs;

      // 1. Present due decoded frames at exact presentAtPerf = capPerf + poppedDelayMs
      if (decodedQueue.length > 0) {
        let dueItem: StickyDecodedItem | null = null;
        while (decodedQueue.length > 0 && decodedQueue[0].presentAtPerf <= now + 4) {
          if (dueItem) {
            try {
              dueItem.frame.close();
            } catch {
              // Ignore
            }
          }
          dueItem = decodedQueue.shift()!;
        }

        if (dueItem) {
          const wasFirst = !drawnOnce;
          drawFrame(dueItem.frame);
          clearLastRenderedFrame();
          lastRenderedFrame = dueItem.frame;
          renderedFrames++;

          if (now - fpsWindowStart >= 1000) {
            currentFps = Math.round((renderedFrames * 1000) / (now - fpsWindowStart));
            renderedFrames = 0;
            fpsWindowStart = now;
          }

          // Skip reporting a single frame right after an rAF stall (>250ms, e.g. window un-occlude)
          // so stale frames never bias LiveLipSyncMath.visualBiasMsEma.
          if (rawTickDtMs <= 250 && (wasFirst || now - lastStatsSentPerf >= 80)) {
            const reportDt = Math.min(200, Math.max(1, statsAccumDtMs));
            statsAccumDtMs = 0;
            lastStatsSentPerf = now;
            sendStickyAction({
              type: 'sticky-frame-stats',
              stats: {
                visualDelayMs: now - dueItem.capPerf + 30,
                poppedDelayMs: dueItem.poppedDelayMs,
                transitMs: latestTransitMs,
                decodeMs: latestDecodeMs,
                fps: currentFps,
                dtMs: reportDt,
              },
            });
          }
        }
      }

      // 2. Pre-decode packets DECODE_LEAD_MS ahead so decode latency is absorbed before display
      if (!decoder || decoder.state === 'closed') {
        if (queue.length > 0) {
          reconfigureDecoder(lastCodec, true);
        }
        return;
      }
      if (decoder.state !== 'configured' || flushingForFirstFrame) return;

      if (decoder.decodeQueueSize >= 12) {
        if (decoder.decodeQueueSize >= 24) {
          reconfigureDecoder(lastCodec, false);
        }
        return;
      }

      // Wait briefly for main's real videoDelayMs before popping Frame #1 so we don't pop early at
      // 1550ms and then stall for >1s when the true Cinema delay (e.g. 2800ms) arrives.
      if (!hasDelaySyncedRef.current && now - mountedAtPerfRef.current < 400) {
        return;
      }

      const currentDelayMs = videoDelayMsRef.current;
      // Never pop more frames than decodedQueue can hold without evicting freshly decoded frames!
      const freeSlots = Math.max(0, MAX_DECODED_QUEUE - decodedQueue.length - decoder.decodeQueueSize);
      if (freeSlots === 0) return;
      const popBudget = Math.min(4, freeSlots);
      const due = popDuePackets(now + DECODE_LEAD_MS, currentDelayMs, popBudget);
      for (const item of due) {
        if (needsKey) {
          if (!item.isKeyFrame) continue;
          needsKey = false;
        }
        try {
          decodeStartTimes.set(item.chunk.timestamp, now);
          frameCapturePerfTimes.set(item.chunk.timestamp, {
            capPerf: item.capturedAtPerf,
            poppedDelayMs: currentDelayMs,
          });
          evictOldest(decodeStartTimes, 480);
          evictOldest(frameCapturePerfTimes, 480);
          decoder.decode(item.chunk);
          if (fedFramesSinceReset === 0) {
            firstFedAtPerf = now;
          }
          fedFramesSinceReset++;
        } catch {
          reconfigureDecoder(lastCodec, true);
          break;
        }
      }

      const stallElapsedMs = fedFramesSinceReset > 0 ? now - firstFedAtPerf : 0;
      if (
        !drawnOnce &&
        decoder &&
        decoder.state === 'configured' &&
        fedFramesSinceReset > 0 &&
        decodedFramesSinceReset === 0 &&
        !flushingForFirstFrame &&
        ((queue.length === 0 && stallElapsedMs >= 120) || stallElapsedMs >= 650)
      ) {
        const activeDec = decoder;
        flushingForFirstFrame = true;
        void activeDec
          .flush()
          .catch(() => {
            // Ignore flush abort if decoder was reset/closed concurrently
          })
          .finally(() => {
            if (decoder !== activeDec) return;
            flushingForFirstFrame = false;
            needsKey = true;
            fedFramesSinceReset = 0;
            firstFedAtPerf = 0;
          });
      }
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      redrawLastFrameRef.current = null;
      cancelAnimationFrame(rafId);
      detach();
      resetPipelineBuffers(false);
      try {
        decoder?.close();
      } catch {
        // Ignore
      }
    };
  }, []);

  const {
    stageMode,
    paused,
    captionsEnabled,
    sourceCaption,
    sourceCaptionFaded,
    translatedCaption,
    translatedCaptionFaded,
    syncStatus,
    overlayLayout,
    audioSyncOffsetMs,
    targetLanguage,
    startStopPending,
    pausePending,
    appLabel,
    toast,
  } = mirror;

  const barOnly = Boolean(overlayLayout.floatingBarOnly);
  const isLive = (stageMode === 'live' || hasDrawnFrame) && !paused && !barOnly;
  const hasSubtitles = Boolean(sourceCaption || translatedCaption);
  const busy = startStopPending !== null || pausePending !== null;

  const rootClasses = ['sticky-overlay-root'];
  if (barOnly) rootClasses.push('sticky-overlay-bar-only');
  if (overlayLayout.isFullscreen && !barOnly) rootClasses.push('sticky-overlay-fullscreen');
  if (overlayLayout.windowAttached && !overlayLayout.isFullscreen && !barOnly) {
    rootClasses.push(
      overlayLayout.contentCropped ? 'sticky-overlay-cropped' : 'sticky-overlay-window'
    );
  }
  if (overlayLayout.hoverPeeking && !paused && !barOnly) {
    rootClasses.push('sticky-overlay-peeking');
  }

  const syncChipClass =
    syncStatus.severity === 'lag' ? 'sticky-chip sticky-chip-lag' : 'sticky-chip';

  return (
    <div className={rootClasses.join(' ')}>
      <canvas
        ref={canvasRef}
        className={`sticky-video-canvas${!isLive ? ' sticky-video-hidden' : ''}`}
      />

      <div
        className={`sticky-hud-bar${overlayLayout.topBarVisible ? ' sticky-hud-bar-visible' : ''}`}
      >
        <div className="sticky-hud-group">
          {paused ? (
            <span
              className="sticky-chip sticky-chip-warn sticky-tip sticky-tip-left"
              data-tooltip="Paused — original audio active"
              title="Paused — original audio active"
            >
              <Pause size={11} strokeWidth={2.2} aria-hidden="true" />
              <span>Paused</span>
            </span>
          ) : barOnly ? (
            <span className="sticky-chip sticky-chip-synced" title={`Translating ${appLabel}`}>
              <Activity size={11} strokeWidth={2} aria-hidden="true" />
              <span>Translating {appLabel}</span>
            </span>
          ) : (
            <>
              {syncStatus.visible && syncStatus.syncLabel && (
                <>
                  <span
                    className={`${syncChipClass} sticky-tip sticky-tip-left`}
                    data-tooltip={syncStatus.syncTooltip || undefined}
                    title={syncStatus.syncTooltip}
                  >
                    {syncStatus.severity === 'lag' ? (
                      <AlertTriangle size={12} strokeWidth={2} aria-hidden="true" />
                    ) : (
                      <Check size={12} strokeWidth={2.3} aria-hidden="true" />
                    )}
                    <span>{syncStatus.syncLabel}</span>
                  </span>
                  <div className="sticky-sync-adjuster" role="group" aria-label="Audio timing offset">
                    <button
                      type="button"
                      className="sticky-sync-btn sticky-tip"
                      data-tooltip={`Click if audio late (−${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                      aria-label={`Click if audio late (−${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                      disabled={audioSyncOffsetMs <= AUDIO_SYNC_OFFSET_MIN_MS}
                      onClick={() =>
                        sendStickyAction({
                          type: 'adjust-offset',
                          deltaMs: -AUDIO_SYNC_OFFSET_STEP_MS,
                        })
                      }
                    >
                      <Minus size={11} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`sticky-sync-btn sticky-tip${audioSyncOffsetMs !== 0 ? ' sticky-sync-btn-active' : ''}`}
                      data-tooltip={audioSyncOffsetMs === 0 ? 'Audio timing' : 'Reset timing'}
                      disabled={audioSyncOffsetMs === 0}
                      onClick={() => sendStickyAction({ type: 'reset-offset' })}
                    >
                      {audioSyncOffsetMs !== 0 && (
                        <RotateCcw size={10} strokeWidth={2.1} aria-hidden="true" />
                      )}
                      <span>{formatAudioSyncOffset(audioSyncOffsetMs)}</span>
                    </button>
                    <button
                      type="button"
                      className="sticky-sync-btn sticky-tip"
                      data-tooltip={`Click if audio early (+${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                      aria-label={`Click if audio early (+${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                      disabled={audioSyncOffsetMs >= AUDIO_SYNC_OFFSET_MAX_MS}
                      onClick={() =>
                        sendStickyAction({
                          type: 'adjust-offset',
                          deltaMs: AUDIO_SYNC_OFFSET_STEP_MS,
                        })
                      }
                    >
                      <Plus size={11} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  </div>
                </>
              )}
              {syncStatus.visible && syncStatus.delayLabel && (
                <span
                  className="sticky-chip sticky-chip-delay sticky-tip"
                  data-tooltip={syncStatus.delayTooltip || undefined}
                  title={syncStatus.delayTooltip}
                >
                  <Clock size={11} strokeWidth={1.9} aria-hidden="true" style={{ opacity: 0.75 }} />
                  <span>{syncStatus.delayLabel}</span>
                </span>
              )}
              {syncStatus.visible && syncStatus.fpsLabel && (
                <span
                  className="sticky-chip sticky-chip-fps sticky-tip"
                  data-tooltip={syncStatus.fpsTooltip || undefined}
                  title={syncStatus.fpsTooltip}
                >
                  <Activity size={11} strokeWidth={1.9} aria-hidden="true" style={{ opacity: 0.75 }} />
                  <span>{syncStatus.fpsLabel}</span>
                </span>
              )}
            </>
          )}
        </div>

        <div className="sticky-hud-group">
          <div className="sticky-lang-group" role="group" aria-label="Target language">
            {SUPPORTED_LANGUAGES.map((lang) => (
              <button
                key={lang.code}
                type="button"
                className={`sticky-lang-btn sticky-tip${targetLanguage === lang.code ? ' sticky-lang-btn-active' : ''}`}
                data-tooltip={lang.label}
                aria-pressed={targetLanguage === lang.code}
                onClick={() => {
                  if (targetLanguage !== lang.code) {
                    sendStickyAction({ type: 'set-language', language: lang.code });
                  }
                }}
              >
                {lang.shortLabel}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`sticky-btn sticky-tip ${paused ? 'sticky-btn-resume' : 'sticky-btn-pause'}`}
            disabled={busy}
            onClick={() => sendStickyAction({ type: 'toggle-pause' })}
            data-tooltip={paused ? 'Resume' : 'Pause'}
          >
            {paused ? (
              <Play size={10} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
            ) : (
              <Pause size={10} strokeWidth={2.2} aria-hidden="true" />
            )}
            <span>
              {pausePending === 'pausing'
                ? 'Pausing…'
                : pausePending === 'resuming'
                  ? 'Resuming…'
                  : paused
                    ? 'Resume'
                    : 'Pause'}
            </span>
          </button>

          <button
            type="button"
            className="sticky-btn sticky-btn-stop sticky-tip sticky-tip-right"
            disabled={busy}
            onClick={() => sendStickyAction({ type: 'toggle-stop' })}
            data-tooltip="Stop (⌘⇧T)"
          >
            <Square size={10} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
            <span>Stop</span>
          </button>

          <button
            type="button"
            className="sticky-icon-btn sticky-tip sticky-tip-right"
            aria-label="Settings"
            data-tooltip="Settings"
            onClick={() => sendStickyAction({ type: 'open-settings' })}
          >
            <SlidersHorizontal size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="sticky-icon-btn sticky-tip sticky-tip-right"
            aria-label="Cinema view"
            data-tooltip="Cinema (⌘⇧O)"
            onClick={() => sendStickyAction({ type: 'set-cinema' })}
          >
            <Maximize2 size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      </div>

      {isLive && captionsEnabled && hasSubtitles && (
        <div
          className={`sticky-subtitles${overlayLayout.hoverPeeking ? ' sticky-subtitles-peeking' : ''}`}
          aria-live="polite"
        >
          {sourceCaption && (
            <div
              className={`sticky-subtitle-source${sourceCaptionFaded ? ' sticky-subtitle-faded' : ''}`}
            >
              {sourceCaption}
            </div>
          )}
          {translatedCaption && (
            <div
              className={`sticky-subtitle-translated${translatedCaptionFaded ? ' sticky-subtitle-faded' : ''}`}
            >
              {translatedCaption}
            </div>
          )}
        </div>
      )}

      {toast && !barOnly && (
        <div
          className={`sticky-toast${
            toast.level === 'error'
              ? ' sticky-toast-error'
              : toast.level === 'warn'
                ? ' sticky-toast-warn'
                : ''
          }`}
          role="status"
          aria-live="polite"
        >
          {toast.text}
        </div>
      )}
    </div>
  );
};
