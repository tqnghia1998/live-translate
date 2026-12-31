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
import { drawCroppedVideoFrame, VideoCanvasRenderer } from '../videoCrop';
import {
  configureAnnexBDecoder,
  DECODE_LEAD_MS,
  MAX_DECODED_QUEUE,
  trimGopBufferOverflow,
} from '../videoDecoderConfig';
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
  const limit = Math.min(data.length, 4096);
  for (let i = 0; i + 7 < limit; i++) {
    let nalu = -1;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      nalu = i + 4;
    } else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      nalu = i + 3;
    }
    if (nalu !== -1 && nalu + 3 < limit && (data[nalu] & 0x1f) === 7) {
      const p = data[nalu + 1].toString(16).padStart(2, '0').toUpperCase();
      const c = data[nalu + 2].toString(16).padStart(2, '0').toUpperCase();
      const l = data[nalu + 3].toString(16).padStart(2, '0').toUpperCase();
      return `avc1.${p}${c}${l}`;
    }
  }
  return null;
}

const MAX_BUFFER_MS = 7000;

interface StickyQueuedPacket {
  chunk: EncodedVideoChunk;
  capturedAtPerf: number;
  isKeyFrame: boolean;
  codec?: string;
}

function layoutUiFlagsEqual(a: OverlayLayoutPayload, b: OverlayLayoutPayload): boolean {
  return (
    a.visible === b.visible &&
    a.occluded === b.occluded &&
    a.hoverPeeking === b.hoverPeeking &&
    a.topBarVisible === b.topBarVisible &&
    a.floatingBarOnly === b.floatingBarOnly &&
    a.isFullscreen === b.isFullscreen &&
    a.windowAttached === b.windowAttached &&
    a.contentCropped === b.contentCropped
  );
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
  const wakeRenderLoopRef = useRef<(() => void) | null>(null);
  const onHiddenOrOccludedRef = useRef<(() => void) | null>(null);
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
      const prevLayout = mirrorRef.current.overlayLayout;
      mirrorRef.current = { ...mirrorRef.current, overlayLayout: layout };
      // Skip React re-render when only crop coordinates changed (canvas redraw handles crop directly)
      if (!layoutUiFlagsEqual(prevLayout, layout)) {
        setMirror((prev) => ({ ...prev, overlayLayout: layout }));
      }
      if (layout.visible && !layout.occluded && !layout.floatingBarOnly) {
        wakeRenderLoopRef.current?.();
      } else {
        onHiddenOrOccludedRef.current?.();
      }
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
      } else {
        wakeRenderLoopRef.current?.();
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
    let disposed = false;
    let decoder: VideoDecoder | null = null;
    let lastCodec = 'avc1.64002A';
    let preferHwDecode = true;
    let consecutiveHwDecodeErrors = 0;
    let needsKey = true;
    let drawnOnce = false;
    let fedFramesSinceReset = 0;
    let firstFedAtPerf = 0;
    let decodedFramesSinceReset = 0;
    let flushingForFirstFrame = false;
    let lastRenderedFrame: VideoFrame | null = null;
    let cachedCtxCanvas: HTMLCanvasElement | null = null;
    let cachedRenderer: VideoCanvasRenderer | null = null;
    let cachedCtx: CanvasRenderingContext2D | null = null;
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
        if (drawnOnce) {
          drawnOnce = false;
          setHasDrawnFrame(false);
        }
        cachedRenderer?.clear();
        if (cachedCtx && cachedCtxCanvas && cachedCtxCanvas.width > 0 && cachedCtxCanvas.height > 0) {
          cachedCtx.clearRect(0, 0, cachedCtxCanvas.width, cachedCtxCanvas.height);
        }
      }
    };

    onHiddenOrOccludedRef.current = () => {
      resetPipelineBuffers(true);
    };

    const drawFrame = (frame: VideoFrame) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (canvas !== cachedCtxCanvas || (!cachedRenderer && !cachedCtx)) {
        cachedRenderer?.dispose();
        cachedRenderer = null;
        cachedCtx = null;
        cachedCtxCanvas = canvas;
        const glRenderer = new VideoCanvasRenderer(canvas);
        if (glRenderer.isWebGL) {
          cachedRenderer = glRenderer;
        } else {
          glRenderer.dispose();
          cachedCtx = canvas.getContext('2d', { alpha: false, desynchronized: true });
        }
      }
      const crop = mirrorRef.current.overlayLayout.crop;
      if (cachedRenderer && cachedRenderer.draw(frame, crop)) {
        // Rendered via WebGL2 GPU UV crop (zero backing-store reallocation on crop shifts)
      } else if (cachedCtx) {
        drawCroppedVideoFrame(canvas, cachedCtx, frame, crop);
      } else {
        return;
      }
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
        const created = new VideoDecoder({
          output: (decodedFrame) => {
            if (disposed || decoder !== created) {
              try {
                decodedFrame.close();
              } catch {
                // Ignore
              }
              return;
            }
            decodedFramesSinceReset++;
            consecutiveHwDecodeErrors = 0;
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
            if (disposed || decoder !== created) return;
            if (preferHwDecode) {
              consecutiveHwDecodeErrors++;
              if (consecutiveHwDecodeErrors >= 2) {
                preferHwDecode = false;
              }
            }
            needsKey = true;
            queueMicrotask(() => {
              if (!disposed && decoder === created) {
                reconfigureDecoder(lastCodec, true);
              }
            });
          },
        });
        decoder = created;
      } else {
        try {
          decoder.reset();
        } catch {
          reconfigureDecoder(codec, true);
          return;
        }
      }

      configureAnnexBDecoder(decoder, codec, preferHwDecode);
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
      const m = mirrorRef.current;
      if (m.paused || m.overlayLayout.floatingBarOnly) {
        resetPipelineBuffers(true);
        return;
      }
      if (hasMirrorStateRef.current && (!m.overlayLayout.visible || m.overlayLayout.occluded)) {
        // Purge queued pre-occlude packets immediately so post-occlude delta frames can
        // never splice onto a stale GOP and cause H.264 macroblock corruption.
        if (queue.length > 0 || decodedQueue.length > 0 || lastRenderedFrame !== null || drawnOnce || !needsKey) {
          resetPipelineBuffers(true);
        }
        return;
      }
      let packetCodec: string | undefined;
      if (pkt.isKeyFrame) {
        packetCodec = extractAvcCodec(pkt.data) ?? undefined;
        if (!decoder || decoder.state !== 'configured') {
          reconfigureDecoder(packetCodec || lastCodec, true);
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
      queue.push({ chunk, capturedAtPerf: smoothCapPerf, isKeyFrame: pkt.isKeyFrame, codec: packetCodec });
      if (trimGopBufferOverflow(queue, smoothCapPerf, MAX_BUFFER_MS, (item) => item.capturedAtPerf)) {
        needsKey = true;
      }
      wakeRenderLoopRef.current?.();
    });

    const scheduleNextTick = () => {
      if (!disposed && rafId === 0) {
        lastTickPerf = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    };
    wakeRenderLoopRef.current = scheduleNextTick;

    const tick = () => {
      rafId = 0;
      if (disposed) return;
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
        // Always discard queued packets & hide canvas on hide OR occlusion so resuming
        // stays transparent until a fresh IDR keyframe actually draws (zero black flash or datamosh).
        resetPipelineBuffers(true);
        return;
      }
      rafId = requestAnimationFrame(tick);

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
      // Decouple decodedQueue capacity from decodeQueueSize (already capped at 12 above)
      const freeSlots = Math.max(0, MAX_DECODED_QUEUE - decodedQueue.length);
      if (freeSlots === 0) return;
      const popBudget = Math.min(4, freeSlots);
      const due = popDuePackets(now + DECODE_LEAD_MS, currentDelayMs, popBudget);
      for (const item of due) {
        if (item.isKeyFrame && item.codec && item.codec !== lastCodec) {
          reconfigureDecoder(item.codec, false);
          needsKey = false;
        } else if (needsKey) {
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
          decoder?.decode(item.chunk);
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
      disposed = true;
      redrawLastFrameRef.current = null;
      wakeRenderLoopRef.current = null;
      onHiddenOrOccludedRef.current = null;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      detach();
      cachedRenderer?.dispose();
      cachedRenderer = null;
      cachedCtx = null;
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
  const layoutVisible = !hasDirectLayoutRef.current || (overlayLayout.visible && !overlayLayout.occluded);
  // Keep canvas transparent (opacity: 0) until Sticky has actually drawn its first decoded frame
  // so the initial ~1.5-2s lip-sync buffer never paints a black rectangle over the video.
  const canvasLive = hasDrawnFrame && !paused && !barOnly && layoutVisible;
  const subtitlesLive = (stageMode === 'live' || hasDrawnFrame) && !paused && !barOnly && layoutVisible;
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
        className={`sticky-video-canvas${!canvasLive ? ' sticky-video-hidden' : ''}`}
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

      {subtitlesLive && captionsEnabled && hasSubtitles && (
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
