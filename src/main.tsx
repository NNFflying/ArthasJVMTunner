import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import OverlayApp from './components/OverlayApp';
import './styles.css';

interface TauriInternalsShape {
  metadata?: { currentWindow?: { label?: string } };
}
const tauriLabel = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsShape }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label;
const isOverlay = tauriLabel === 'overlay' || (tauriLabel != null && tauriLabel.startsWith('overlay-')) || new URLSearchParams(window.location.search).get('overlay') === '1';
if (isOverlay) {
  document.documentElement.classList.add('overlay-mode');
  document.documentElement.dataset.theme = 'dark';
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    {isOverlay ? <OverlayApp windowLabel={tauriLabel ?? 'overlay'} /> : <App />}
  </React.StrictMode>
);
