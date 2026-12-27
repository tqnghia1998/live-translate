import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MediaController, UISnapshot } from '../mediaController';

interface StickyOverlayProps {
  controller: MediaController;
  snapshot: UISnapshot;
}

const OVERLAY_STYLES = `
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    user-select: none;
    pointer-events: none;
  }
  .sticky-overlay-root {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .sticky-video-canvas {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: fill;
  }
  .sticky-video-hidden {
    opacity: 0;
  }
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
    padding-bottom: 10px;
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
`;

export const StickyOverlay: React.FC<StickyOverlayProps> = ({ controller, snapshot }) => {
  const [mountNode, setMountNode] = useState<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const childWin = window.open('about:blank', 'sticky-overlay');
    if (!childWin) return;

    childWin.document.title = 'Live Translator Overlay';
    const styleEl = childWin.document.createElement('style');
    styleEl.textContent = OVERLAY_STYLES;
    childWin.document.head.appendChild(styleEl);

    const container = childWin.document.createElement('div');
    container.className = 'sticky-overlay-root';
    childWin.document.body.appendChild(container);
    setMountNode(container);

    return () => {
      controller.attachCanvas(null);
      setMountNode(null);
      try {
        if (!childWin.closed) childWin.close();
      } catch {
        // Ignore already-closed child window
      }
    };
  }, [controller]);

  useEffect(() => {
    if (!mountNode) return;
    controller.attachCanvas(canvasRef.current);
    return () => controller.attachCanvas(null);
  }, [controller, mountNode]);

  if (!mountNode) return null;

  const {
    stageMode,
    captionsEnabled,
    sourceCaption,
    sourceCaptionFaded,
    translatedCaption,
    translatedCaptionFaded,
    overlayLayout,
  } = snapshot;

  const isLive = stageMode === 'live';
  const hasSubtitles = Boolean(sourceCaption || translatedCaption);

  return createPortal(
    <>
      <canvas
        ref={canvasRef}
        className={`sticky-video-canvas${!isLive ? ' sticky-video-hidden' : ''}`}
      />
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
    </>,
    mountNode,
  );
};
