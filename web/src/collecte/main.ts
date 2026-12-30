// Entry point of the collection app (web/dist/index.html).

import '../styles/base.css';
import '../styles/cards.css';
import '../styles/collecte.css';
import '../styles/redacted.css';
import { App } from './app';

const root = document.getElementById('app');
if (root) {
  const app = new App(root);
  void app.boot();
}

// Service worker: only in collection mode (path /c/<token>/), scope /c/<token>/.
// It never caches /api/, /d/ or /recover/.
function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return;
  if (!/^\/c\/[A-Za-z0-9_-]+\/?/.test(window.location.pathname)) return;
  const swUrl = new URL('./sw.js', document.baseURI).href;
  navigator.serviceWorker.register(swUrl, { scope: './' }).catch((err) => {
    console.warn('[capsule] service worker not registered:', err);
  });
}

if (document.readyState === 'complete') registerServiceWorker();
else window.addEventListener('load', registerServiceWorker, { once: true });
