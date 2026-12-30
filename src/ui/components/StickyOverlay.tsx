import React, { useEffect, useRef } from 'react';
import type { SupportedLanguage } from '../../config/constants';
import type { MediaController, UISnapshot } from '../mediaController';
import { isTauriRuntime, onStickyAction, sendStickyDelay, sendStickyState } from '../tauriBridge';

interface StickyOverlayProps {
  controller: MediaController;
  snapshot: UISnapshot;
  onOpenSettings: () => void;
}

export const OVERLAY_STYLES = `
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
  }
  .sticky-video-canvas {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: fill;
    pointer-events: none;
    transition: opacity 0.16s ease;
  }
  /* Only apply the bottom fade mask while actively peeking so 99% of 60fps playback
     avoids an extra offscreen mask texture + alpha-compositing pass on the live canvas. */
  .sticky-overlay-peeking .sticky-video-canvas {
    -webkit-mask-image: linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) calc(100% - 44px),
      rgba(0, 0, 0, 0) 100%
    );
    mask-image: linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) calc(100% - 44px),
      rgba(0, 0, 0, 0) 100%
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
    background: rgba(17, 17, 19, 0.90);
    border: 1px solid rgba(255, 255, 255, 0.12);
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
    background: rgba(17, 17, 19, 0.92);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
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

export const StickyOverlay: React.FC<StickyOverlayProps> = React.memo(({
  controller,
  snapshot,
  onOpenSettings,
}) => {
  const isTauri = isTauriRuntime();
  const latestSnapshotRef = useRef(snapshot);
  latestSnapshotRef.current = snapshot;
  const onOpenSettingsRef = useRef(onOpenSettings);
  onOpenSettingsRef.current = onOpenSettings;
  const lastPushedRef = useRef<{
    stageMode: UISnapshot['stageMode'];
    paused: boolean;
    captionsEnabled: boolean;
    sourceCaption: string;
    sourceCaptionFaded: boolean;
    translatedCaption: string;
    translatedCaptionFaded: boolean;
    syncStatus: UISnapshot['syncStatus'];
    audioSyncOffsetMs: number;
    targetLanguage: SupportedLanguage;
    startStopPending: UISnapshot['startStopPending'];
    pausePending: UISnapshot['pausePending'];
    appLabel: string;
    toastId: number | null;
  } | null>(null);

  const pushStickyState = (force = false) => {
    const snap = latestSnapshotRef.current;
    const paused = Boolean(snap.state?.paused);
    const targetLanguage = snap.state?.targetLanguage ?? 'en';
    const appLabel = snap.selectedApp?.name || snap.state?.selectedAppName || 'Browser';
    const toastId = snap.toast?.id ?? null;
    const prev = lastPushedRef.current;
    if (
      !force &&
      prev &&
      prev.stageMode === snap.stageMode &&
      prev.paused === paused &&
      prev.captionsEnabled === snap.captionsEnabled &&
      prev.sourceCaption === snap.sourceCaption &&
      prev.sourceCaptionFaded === snap.sourceCaptionFaded &&
      prev.translatedCaption === snap.translatedCaption &&
      prev.translatedCaptionFaded === snap.translatedCaptionFaded &&
      prev.syncStatus === snap.syncStatus &&
      prev.audioSyncOffsetMs === snap.audioSyncOffsetMs &&
      prev.targetLanguage === targetLanguage &&
      prev.startStopPending === snap.startStopPending &&
      prev.pausePending === snap.pausePending &&
      prev.appLabel === appLabel &&
      prev.toastId === toastId
    ) {
      return;
    }
    lastPushedRef.current = {
      stageMode: snap.stageMode,
      paused,
      captionsEnabled: snap.captionsEnabled,
      sourceCaption: snap.sourceCaption,
      sourceCaptionFaded: snap.sourceCaptionFaded,
      translatedCaption: snap.translatedCaption,
      translatedCaptionFaded: snap.translatedCaptionFaded,
      syncStatus: snap.syncStatus,
      audioSyncOffsetMs: snap.audioSyncOffsetMs,
      targetLanguage,
      startStopPending: snap.startStopPending,
      pausePending: snap.pausePending,
      appLabel,
      toastId,
    };
    sendStickyState({
      stageMode: snap.stageMode,
      paused,
      captionsEnabled: snap.captionsEnabled,
      sourceCaption: snap.sourceCaption,
      sourceCaptionFaded: snap.sourceCaptionFaded,
      translatedCaption: snap.translatedCaption,
      translatedCaptionFaded: snap.translatedCaptionFaded,
      syncStatus: snap.syncStatus,
      overlayLayout: snap.overlayLayout,
      audioSyncOffsetMs: snap.audioSyncOffsetMs,
      targetLanguage,
      startStopPending: snap.startStopPending,
      pausePending: snap.pausePending,
      appLabel,
      toast: snap.toast,
      videoDelayMs: controller.getVideoDelayMs(),
    });
  };

  // In Tauri v2, the sticky overlay is a native transparent always-on-top WebviewWindow
  // (`sticky.html`) that decodes H.264 frames directly from Rust's loopback binary WebSocket.
  // Push HUD/subtitle/sync/delay state into it and handle user actions coming back.
  useEffect(() => {
    if (!isTauri) return;
    const unsub = onStickyAction((action) => {
      switch (action.type) {
        case 'ready':
          pushStickyState(true);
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
          onOpenSettingsRef.current();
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
  }, [isTauri, controller]);

  useEffect(() => {
    if (!isTauri) return;
    pushStickyState(false);
  }, [isTauri, controller, snapshot]);

  return null;
});
