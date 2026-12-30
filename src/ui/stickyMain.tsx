import React from 'react';
import { createRoot } from 'react-dom/client';
import { StickyOverlayWindow } from './components/StickyOverlayWindow';

const rootEl = document.getElementById('root');
if (rootEl) {
  document.documentElement.classList.add('sticky-window');
  createRoot(rootEl).render(
    <React.StrictMode>
      <StickyOverlayWindow />
    </React.StrictMode>
  );
}
