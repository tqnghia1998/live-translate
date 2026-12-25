import React from 'react';
import { createRoot } from 'react-dom/client';
import '@radix-ui/themes/styles.css';
import './app.css';
import type { TranslatorAPI } from '../preload';
import { MediaController } from './mediaController';
import { App } from './App';

declare global {
  interface Window {
    translatorAPI?: TranslatorAPI;
    MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => {
      readable: ReadableStream<VideoFrame>;
    };
  }
}

const rootEl = document.getElementById('root');
// Guard for headless harness (scripts/e2e-youtube.mjs loads dist/ui/index.html without preload)
if (rootEl && window.translatorAPI) {
  const controller = new MediaController(window.translatorAPI);
  createRoot(rootEl).render(
    <React.StrictMode>
      <App controller={controller} />
    </React.StrictMode>
  );
}
