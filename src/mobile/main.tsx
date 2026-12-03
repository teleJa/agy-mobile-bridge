import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { captureAndScrubInitialPairCode } from './bootstrap.js';
import { App } from './App.js';
import './styles.css';

// Immediately extract `#c=<code_base64url>` and scrub the URL bar BEFORE React mounts or fetches.
captureAndScrubInitialPairCode();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
