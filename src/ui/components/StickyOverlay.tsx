import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import { SUPPORTED_LANGUAGES, type SupportedLanguage } from '../../config/constants';
import {
  AUDIO_SYNC_OFFSET_MAX_MS,
  AUDIO_SYNC_OFFSET_MIN_MS,
  AUDIO_SYNC_OFFSET_STEP_MS,
  formatAudioSyncOffset,
} from '../lipSyncMath';
import type { MediaController, UISnapshot } from '../mediaController';

import { isTauriRuntime, onStickyAction, sendStickyDelay, sendStickyState } from '../tauriBridge';

interface StickyOverlayProps {
  controller: MediaController;
  snapshot: UISnapshot;
  onOpenSettings: () => void;
}

export const OVERLAY_STYLES = `
  @property --peek-fade-px {
    syntax: '<length>';
    inherits: true;
    initial-value: 0px;
  }
  @property --peek-edge-alpha {
    syntax: '<number>';
    inherits: true;
    initial-value: 1;
  }
  html, body, #root {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent !important;
    user-select: none;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .sticky-overlay-root {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    border-radius: 12px;
    container-type: inline-size;
    --peek-fade-px: 0px;
    --peek-edge-alpha: 1;
    transition:
      --peek-fade-px 0.18s ease,
      --peek-edge-alpha 0.18s ease,
      border-bottom-left-radius 0.14s ease,
      border-bottom-right-radius 0.14s ease;
  }
  .sticky-overlay-fullscreen {
    border-radius: 0;
  }
  .sticky-overlay-window {
    border-top-left-radius: 0;
    border-top-right-radius: 0;
    border-bottom-left-radius: 10px;
    border-bottom-right-radius: 10px;
  }
  .sticky-overlay-cropped {
    border-radius: 0;
  }
  .sticky-overlay-bar-only {
    border-radius: 10px;
  }
  .sticky-overlay-peeking {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
    --peek-fade-px: 44px;
    --peek-edge-alpha: 0;
  }
  .sticky-video-canvas {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: fill;
    pointer-events: none;
    transition: opacity 0.16s ease;
    -webkit-mask-image: linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) calc(100% - var(--peek-fade-px)),
      rgba(0, 0, 0, var(--peek-edge-alpha)) 100%
    );
    mask-image: linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) calc(100% - var(--peek-fade-px)),
      rgba(0, 0, 0, var(--peek-edge-alpha)) 100%
    );
  }
  .sticky-video-hidden {
    opacity: 0;
  }

  /* Hover-revealed sleek in-video control pill along top edge */
  .sticky-hud-bar {
    position: absolute;
    top: 10px;
    left: 10px;
    right: 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 10px;
    background: rgba(17, 17, 19, 0.82);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border: 1px solid rgba(255, 255, 255, 0.11);
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.42);
    opacity: 0;
    transform: translateY(-4px);
    transition: opacity 0.16s ease, transform 0.16s ease;
    pointer-events: none;
    z-index: 20;
  }
  .sticky-hud-bar-visible {
    opacity: 1;
    transform: translateY(0);
    pointer-events: auto;
  }
  .sticky-overlay-bar-only .sticky-hud-bar {
    top: 2px;
    left: 2px;
    right: 2px;
    opacity: 1;
    transform: none;
    pointer-events: auto;
    background: rgba(17, 17, 19, 0.92);
  }
  .sticky-hud-group {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .sticky-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 8px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    background: rgba(255, 255, 255, 0.09);
    color: rgba(244, 246, 248, 0.92);
  }
  .sticky-chip-synced {
    background: rgba(18, 165, 148, 0.22);
    color: rgba(94, 234, 212, 0.98);
  }
  .sticky-chip-warn {
    background: rgba(245, 158, 11, 0.22);
    color: rgba(253, 211, 77, 0.98);
  }
  .sticky-chip-lag {
    background: rgba(239, 68, 68, 0.24);
    color: rgba(252, 165, 165, 0.98);
  }
  .sticky-sync-adjuster {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.08);
  }
  .sticky-sync-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    border: 0;
    height: 22px;
    min-width: 22px;
    padding: 0 6px;
    border-radius: 6px;
    background: transparent;
    color: rgba(241, 245, 249, 0.9);
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: background-color 0.12s ease, opacity 0.12s ease;
  }
  .sticky-sync-btn-active {
    background: rgba(18, 165, 148, 0.28);
    color: rgba(94, 234, 212, 0.98);
  }
  .sticky-sync-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.16);
  }
  .sticky-sync-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .sticky-lang-group {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.07);
  }
  .sticky-lang-btn {
    border: 0;
    height: 22px;
    padding: 0 7px;
    border-radius: 6px;
    background: transparent;
    color: rgba(226, 232, 240, 0.78);
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.12s ease, color 0.12s ease;
  }
  .sticky-lang-btn:hover {
    background: rgba(255, 255, 255, 0.12);
    color: rgba(255, 255, 255, 0.96);
  }
  .sticky-lang-btn-active {
    background: rgba(18, 165, 148, 0.34);
    color: rgba(240, 253, 250, 1);
  }
  .sticky-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 26px;
    padding: 0 9px;
    border: 0;
    border-radius: 8px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: opacity 0.12s ease, background-color 0.12s ease;
  }
  .sticky-btn:disabled {
    opacity: 0.55;
    cursor: wait;
  }
  .sticky-btn-pause {
    background: rgba(255, 255, 255, 0.12);
    color: rgba(244, 246, 248, 0.96);
  }
  .sticky-btn-pause:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.2);
  }
  .sticky-btn-resume {
    background: rgba(18, 165, 148, 0.92);
    color: rgba(255, 255, 255, 1);
  }
  .sticky-btn-resume:hover:not(:disabled) {
    background: rgba(18, 165, 148, 1);
  }
  .sticky-btn-stop {
    background: rgba(229, 72, 77, 0.92);
    color: rgba(255, 255, 255, 1);
  }
  .sticky-btn-stop:hover:not(:disabled) {
    background: rgba(229, 72, 77, 1);
  }
  .sticky-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.08);
    color: rgba(241, 245, 249, 0.88);
    cursor: pointer;
    transition: background-color 0.12s ease;
  }
  .sticky-icon-btn:hover {
    background: rgba(255, 255, 255, 0.16);
    color: rgba(255, 255, 255, 1);
  }

  /* Crisp below-bar tooltips for Sticky HUD controls */
  .sticky-tip {
    position: relative;
  }
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip[data-tooltip]:hover::after,
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip[data-tooltip]:focus-visible::after {
    content: attr(data-tooltip);
    position: absolute;
    top: calc(100% + 8px);
    left: 50%;
    transform: translateX(-50%);
    padding: 5px 9px;
    border-radius: 7px;
    background: rgba(244, 246, 248, 0.96);
    color: rgba(17, 17, 19, 0.96);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1.25;
    white-space: nowrap;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
    pointer-events: none;
    z-index: 60;
  }
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip[data-tooltip]:hover::before,
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip[data-tooltip]:focus-visible::before {
    content: '';
    position: absolute;
    top: calc(100% + 3px);
    left: 50%;
    transform: translateX(-50%);
    border: 5px solid transparent;
    border-top-width: 0;
    border-bottom-color: rgba(244, 246, 248, 0.96);
    pointer-events: none;
    z-index: 60;
  }
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip-left[data-tooltip]:hover::after,
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip-left[data-tooltip]:focus-visible::after {
    left: 0;
    transform: none;
  }
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip-right[data-tooltip]:hover::after,
  .sticky-overlay-root:not(.sticky-overlay-bar-only) .sticky-tip-right[data-tooltip]:focus-visible::after {
    left: auto;
    right: 0;
    transform: none;
  }

  /* Cinema-grade subtitles */
  .sticky-subtitles {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    padding: 36px 7% 4.5%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 5px;
    pointer-events: none;
    text-align: center;
    background: linear-gradient(
      to top,
      rgba(0, 0, 0, 0.64) 0%,
      rgba(0, 0, 0, 0.24) 50%,
      transparent 100%
    );
  }
  .sticky-subtitles-peeking {
    padding-bottom: 26px;
    background: linear-gradient(
      to top,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.4) 34%,
      rgba(0, 0, 0, 0.16) 72%,
      transparent 100%
    );
  }
  .sticky-subtitle-source {
    max-width: 82%;
    font-size: clamp(11px, 1.3vw, 15px);
    font-weight: 500;
    line-height: 1.3;
    letter-spacing: 0.01em;
    color: rgba(255, 255, 255, 0.78);
    opacity: 1;
    transition: opacity 0.2s ease;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-shadow:
      0 1px 2px rgba(0, 0, 0, 0.95),
      0 2px 6px rgba(0, 0, 0, 0.85);
  }
  .sticky-subtitle-translated {
    max-width: 88%;
    font-size: clamp(17px, 2.5vw, 30px);
    font-weight: 600;
    line-height: 1.3;
    letter-spacing: 0.005em;
    color: rgba(255, 255, 255, 1);
    opacity: 1;
    transition: opacity 0.2s ease;
    text-wrap: balance;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    text-shadow:
      0 0 2px rgba(0, 0, 0, 0.98),
      0 1px 3px rgba(0, 0, 0, 0.95),
      0 2px 10px rgba(0, 0, 0, 0.9),
      0 4px 18px rgba(0, 0, 0, 0.65);
  }
  .sticky-subtitle-faded {
    opacity: 0;
    transition: opacity 0.35s ease;
  }
  .sticky-toast {
    position: absolute;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    max-width: calc(100% - 24px);
    padding: 6px 11px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.96);
    background: rgba(17, 17, 19, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    pointer-events: none;
    z-index: 30;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sticky-toast-error {
    background: rgba(153, 27, 27, 0.92);
    border-color: rgba(248, 113, 113, 0.45);
  }
  .sticky-toast-warn {
    background: rgba(146, 64, 14, 0.92);
    border-color: rgba(251, 191, 36, 0.45);
  }
  @container (min-width: 521px) and (max-width: 720px) {
    .sticky-chip-fps {
      display: none;
    }
  }
  @container (min-width: 521px) and (max-width: 620px) {
    .sticky-chip-delay {
      display: none;
    }
  }
  @container (max-width: 520px) {
    .sticky-hud-bar {
      top: 8px;
      left: 8px;
      right: 8px;
      padding: 5px 6px;
      gap: 5px;
      flex-wrap: wrap;
      justify-content: space-between;
    }
    .sticky-hud-group {
      gap: 4px;
    }
    .sticky-chip {
      height: 24px;
      padding: 0 7px;
      font-size: 11px;
    }
    .sticky-lang-btn {
      height: 20px;
      padding: 0 6px;
      font-size: 10.5px;
    }
    .sticky-btn {
      height: 24px;
      padding: 0 7px;
      font-size: 11px;
    }
    .sticky-icon-btn {
      width: 24px;
      height: 24px;
    }
    .sticky-subtitle-translated {
      font-size: clamp(14px, 4.8cqw, 22px);
    }
    .sticky-subtitle-source {
      font-size: clamp(10px, 3cqw, 13px);
    }
  }
  @container (max-width: 340px) {
    .sticky-hud-group {
      flex-wrap: wrap;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .sticky-overlay-root,
    .sticky-video-canvas,
    .sticky-hud-bar,
    .sticky-subtitle-source,
    .sticky-subtitle-translated,
    .sticky-sync-btn,
    .sticky-lang-btn,
    .sticky-btn,
    .sticky-icon-btn {
      transition: none;
    }
  }
`;

export const StickyOverlay: React.FC<StickyOverlayProps> = ({
  controller,
  snapshot,
  onOpenSettings,
}) => {
  const isTauri = isTauriRuntime();
  const [mountNode, setMountNode] = useState<HTMLDivElement | null>(null);
  const [langBusy, setLangBusy] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const latestSnapshotRef = useRef(snapshot);
  latestSnapshotRef.current = snapshot;

  const pushStickyState = () => {
    const snap = latestSnapshotRef.current;
    sendStickyState({
      stageMode: snap.stageMode,
      paused: Boolean(snap.state?.paused),
      captionsEnabled: snap.captionsEnabled,
      sourceCaption: snap.sourceCaption,
      sourceCaptionFaded: snap.sourceCaptionFaded,
      translatedCaption: snap.translatedCaption,
      translatedCaptionFaded: snap.translatedCaptionFaded,
      syncStatus: snap.syncStatus,
      overlayLayout: snap.overlayLayout,
      audioSyncOffsetMs: snap.audioSyncOffsetMs,
      targetLanguage: snap.state?.targetLanguage ?? 'en',
      startStopPending: snap.startStopPending,
      pausePending: snap.pausePending,
      appLabel: snap.selectedApp?.name || snap.state?.selectedAppName || 'Browser',
      toast: snap.toast,
      videoDelayMs: controller.getVideoDelayMs(),
    });
  };

  // In Tauri v2, the sticky overlay is a native transparent always-on-top WebviewWindow
  // (`?window=sticky`) that decodes H.264 frames directly from Rust's binary media channel.
  // Push HUD/subtitle/sync/delay state into it and handle user actions coming back.
  useEffect(() => {
    if (!isTauri) return;
    const unsub = onStickyAction((action) => {
      switch (action.type) {
        case 'ready':
          pushStickyState();
          sendStickyDelay(controller.getVideoDelayMs());
          break;
        case 'toggle-pause':
          void controller.togglePause();
          break;
        case 'toggle-stop':
          void controller.toggleStartStop();
          break;
        case 'set-language':
          if (action.language) {
            void controller.setTargetLanguage(action.language as SupportedLanguage);
          }
          break;
        case 'adjust-offset':
          if (typeof action.deltaMs === 'number') {
            controller.adjustAudioSyncOffsetMs(action.deltaMs);
          }
          break;
        case 'reset-offset':
          controller.resetAudioSyncOffset();
          break;
        case 'open-settings':
          void controller.setViewMode('cinema');
          onOpenSettings();
          break;
        case 'set-cinema':
          void controller.setViewMode('cinema');
          break;
        case 'sticky-frame-stats':
          if (action.stats) {
            controller.handleStickyFrameStats(action.stats);
          }
          break;
      }
    });
    return unsub;
  }, [isTauri, controller, onOpenSettings]);

  useEffect(() => {
    if (!isTauri) return;
    pushStickyState();
  }, [isTauri, controller, snapshot]);

  useEffect(() => {
    if (isTauri) return;
    const childWin = window.open('about:blank', 'sticky-overlay');
    if (!childWin) {
      controller.showToast('warn', 'Could not open overlay. Returning to Cinema.');
      void controller.setViewMode('cinema');
      return;
    }

    childWin.document.title = 'Live Translator Overlay';
    const styleEl = childWin.document.createElement('style');
    styleEl.textContent = OVERLAY_STYLES;
    childWin.document.head.appendChild(styleEl);

    const container = childWin.document.createElement('div');
    container.className = 'sticky-overlay-root';
    childWin.document.body.appendChild(container);
    setMountNode(container);

    const handleBeforeUnload = () => {
      controller.attachCanvas(null);
      setMountNode(null);
    };
    childWin.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      childWin.removeEventListener('beforeunload', handleBeforeUnload);
      controller.attachCanvas(null);
      setMountNode(null);
      try {
        if (!childWin.closed) childWin.close();
      } catch {
        // Ignore already-closed child window
      }
    };
  }, [isTauri, controller]);

  useEffect(() => {
    if (!mountNode) return;
    controller.attachCanvas(canvasRef.current);
    return () => controller.attachCanvas(null);
  }, [controller, mountNode]);

  const paused = Boolean(snapshot.state?.paused);
  const barOnly = Boolean(snapshot.overlayLayout.floatingBarOnly);

  useEffect(() => {
    if (!mountNode) return;
    const classes = ['sticky-overlay-root'];
    if (barOnly) classes.push('sticky-overlay-bar-only');
    if (snapshot.overlayLayout.isFullscreen && !barOnly) classes.push('sticky-overlay-fullscreen');
    if (snapshot.overlayLayout.windowAttached && !snapshot.overlayLayout.isFullscreen && !barOnly) {
      classes.push(
        snapshot.overlayLayout.contentCropped ? 'sticky-overlay-cropped' : 'sticky-overlay-window'
      );
    }
    if (snapshot.overlayLayout.hoverPeeking && !paused && !barOnly) {
      classes.push('sticky-overlay-peeking');
    }
    mountNode.className = classes.join(' ');
  }, [
    mountNode,
    barOnly,
    snapshot.overlayLayout.isFullscreen,
    snapshot.overlayLayout.windowAttached,
    snapshot.overlayLayout.contentCropped,
    snapshot.overlayLayout.hoverPeeking,
    paused,
  ]);

  if (!mountNode) return null;

  const {
    state,
    stageMode,
    captionsEnabled,
    sourceCaption,
    sourceCaptionFaded,
    translatedCaption,
    translatedCaptionFaded,
    syncStatus,
    overlayLayout,
    audioSyncOffsetMs,
    startStopPending,
    pausePending,
  } = snapshot;

  const isLive = stageMode === 'live' && !paused && !barOnly;
  const hasSubtitles = Boolean(sourceCaption || translatedCaption);
  const currentLang: SupportedLanguage = state?.targetLanguage ?? 'en';
  const busy = startStopPending !== null || pausePending !== null;
  const appLabel = snapshot.selectedApp?.name || state?.selectedAppName || 'Browser';
  const syncChipClass =
    syncStatus.severity === 'synced'
      ? 'sticky-chip sticky-chip-synced'
      : syncStatus.severity === 'warn'
        ? 'sticky-chip sticky-chip-warn'
        : syncStatus.severity === 'lag'
          ? 'sticky-chip sticky-chip-lag'
          : 'sticky-chip';

  return createPortal(
    <>
      <canvas
        ref={canvasRef}
        className={`sticky-video-canvas${!isLive ? ' sticky-video-hidden' : ''}`}
      />

      {/* Sleek in-video hover control bar */}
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
            <span
              className="sticky-chip sticky-chip-synced"
              title={`Translating ${appLabel}`}
            >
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
                    {syncStatus.severity === 'synced' ? (
                      <Check size={12} strokeWidth={2.3} aria-hidden="true" />
                    ) : syncStatus.severity === 'warn' ? (
                      <RefreshCw size={11} strokeWidth={2} aria-hidden="true" />
                    ) : (
                      <AlertTriangle size={12} strokeWidth={2} aria-hidden="true" />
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
                      onClick={() => controller.adjustAudioSyncOffsetMs(-AUDIO_SYNC_OFFSET_STEP_MS)}
                    >
                      <Minus size={11} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`sticky-sync-btn sticky-tip${audioSyncOffsetMs !== 0 ? ' sticky-sync-btn-active' : ''}`}
                      data-tooltip={audioSyncOffsetMs === 0 ? 'Audio timing' : 'Reset timing'}
                      disabled={audioSyncOffsetMs === 0}
                      onClick={() => controller.resetAudioSyncOffset()}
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
                      onClick={() => controller.adjustAudioSyncOffsetMs(AUDIO_SYNC_OFFSET_STEP_MS)}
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
                className={`sticky-lang-btn sticky-tip${currentLang === lang.code ? ' sticky-lang-btn-active' : ''}`}
                data-tooltip={lang.label}
                aria-pressed={currentLang === lang.code}
                disabled={langBusy}
                onClick={async () => {
                  if (langBusy || currentLang === lang.code) return;
                  setLangBusy(true);
                  try {
                    await controller.setTargetLanguage(lang.code);
                  } finally {
                    setLangBusy(false);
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
            onClick={() => void controller.togglePause()}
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
            onClick={() => void controller.toggleStartStop()}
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
            onClick={() => {
              void controller.setViewMode('cinema');
              onOpenSettings();
            }}
          >
            <SlidersHorizontal size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="sticky-icon-btn sticky-tip sticky-tip-right"
            aria-label="Cinema view"
            data-tooltip="Cinema (⌘⇧O)"
            onClick={() => void controller.setViewMode('cinema')}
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
      {snapshot.toast && !barOnly && (
        <div
          className={`sticky-toast${
            snapshot.toast.level === 'error'
              ? ' sticky-toast-error'
              : snapshot.toast.level === 'warn'
                ? ' sticky-toast-warn'
                : ''
          }`}
          role="status"
          aria-live="polite"
        >
          {snapshot.toast.text}
        </div>
      )}
    </>,
    mountNode,
  );
};
