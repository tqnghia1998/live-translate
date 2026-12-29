import React from 'react';
import { createRoot } from 'react-dom/client';
import '@radix-ui/themes/styles.css';
import './app.css';
import type { TranslatorAPI } from '../preload';
import { MediaController } from './mediaController';
import { App } from './App';
import { StickyOverlayWindow } from './components/StickyOverlayWindow';
import { createTauriTranslatorAPI, isTauriRuntime } from './tauriBridge';

declare global {
  interface Window {
    translatorAPI?: TranslatorAPI;
    MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => {
      readable: ReadableStream<VideoFrame>;
    };
  }
}

const rootEl = document.getElementById('root');
const windowMode = new URLSearchParams(window.location.search).get('window');

if (rootEl && windowMode === 'sticky' && isTauriRuntime()) {
  document.documentElement.classList.add('sticky-window');
  createRoot(rootEl).render(
    <React.StrictMode>
      <StickyOverlayWindow />
    </React.StrictMode>
  );
} else if (rootEl) {
  if (!window.translatorAPI && isTauriRuntime()) {
    window.translatorAPI = createTauriTranslatorAPI();
  }
  // Guard for headless harness (scripts/e2e-youtube.mjs loads dist/ui/index.html without preload/Tauri)
  if (window.translatorAPI) {
    const controller = new MediaController(window.translatorAPI);
    createRoot(rootEl).render(
      <React.StrictMode>
        <App controller={controller} />
      </React.StrictMode>
    );
  }
}
