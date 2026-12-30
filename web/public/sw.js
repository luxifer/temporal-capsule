/* Temporal Capsule — collect shell service worker.
 * Scope: /c/<token>/ (the script is served from web/dist/sw.js).
 * Strategy: cache-first for the app's static assets (network fallback).
 * NEVER caches: /api/, /d/, /recover/ (nor any non-GET, Range or
 * Authorization request). Offline drafts live in IndexedDB, not in this cache.
 */

const SW_VERSION = 'v3';
const CACHE_PREFIX = 'capsule-shell-';
const CACHE_NAME = `${CACHE_PREFIX}${SW_VERSION}`;

const SHELL_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const urls = new Set(SHELL_URLS);

      // Bundle names are hashed by Vite: read index.html to discover the
      // referenced assets (JS/CSS) and precache them with the shell,
      // so the app also starts offline.
      try {
        const response = await fetch('./index.html', { cache: 'reload' });
        if (response && response.ok) {
          const html = await response.clone().text();
          await cache.put('./index.html', response.clone());
          const re = /(?:src|href)="\.\/(assets\/[^"?#]+)"/g;
          let match;
          while ((match = re.exec(html)) !== null) urls.add(`./${match[1]}`);
          const home = await fetch('./', { cache: 'reload' });
          if (home && home.ok) await cache.put('./', home.clone());
        }
      } catch (err) {
        /* the HTML shell will be retried below */
      }

      await Promise.all(
        [...urls].map(async (url) => {
          try {
            if (await cache.match(url)) return;
            const response = await fetch(url, { cache: 'reload' });
            if (response && response.ok) await cache.put(url, response);
          } catch (err) {
            /* a missing file must not prevent installation */
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

function isForbiddenPath(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/d' ||
    pathname.startsWith('/d/') ||
    pathname === '/recover' ||
    pathname.startsWith('/recover/')
  );
}

function offlineResponse() {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Temporal Capsule — offline</title><style>html{background:#1a110b;color:#f7ead0;font-family:Georgia,serif}body{min-height:100vh;margin:0;display:grid;place-items:center;padding:2rem;text-align:center}</style></head><body><p>Offline: the app is not available on this device yet. Reconnect and reload the page.</p></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Never intercept (and therefore never cache) the API, downloads
  // and recovery links.
  if (isForbiddenPath(url.pathname)) return;

  const scope = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scope.pathname)) return;

  // Partial (audio) or authenticated requests: network only.
  if (request.headers.has('range') || request.headers.has('authorization')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached =
          (await cache.match('./index.html')) || (await cache.match('./')) || undefined;
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response && response.ok) {
            cache.put('./index.html', response.clone()).catch(() => {});
          }
          return response;
        } catch (err) {
          return offlineResponse();
        }
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response && response.ok && response.type === 'basic') {
          cache.put(request, response.clone()).catch(() => {});
        }
        return response;
      } catch (err) {
        const fallback = await cache.match(request, { ignoreSearch: true });
        if (fallback) return fallback;
        return new Response('', { status: 504, statusText: 'Offline' });
      }
    })(),
  );
});
