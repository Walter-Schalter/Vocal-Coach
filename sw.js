/* StimmCoach Service Worker – strikt isoliert auf Scope './' und Präfix 'vocal-coach-cache-' */

const CACHE_PREFIX = 'vocal-coach-cache-';
// Einzige Stelle für die Versionsnummer: Die App liest sie zur Anzeige aus dieser Datei
const CACHE_NAME = 'vocal-coach-cache-v16';

const PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './db.js',
  './dsp-worklet.js',
  './spotify-sync.js',
  './ai-coach.js',
  './app.js',
  './sw.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(PRECACHE_URLS.map((url) => new Request(url, { cache: 'reload' })))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const scopeUrl = self.registration.scope;
  if (!request.url.startsWith(scopeUrl)) {
    return;
  }

  // cache: 'no-cache' fragt immer beim Server nach (GitHub Pages erlaubt sonst 10 Minuten alte Dateien)
  // Navigations-Anfragen innerhalb dieses Scopes: Network-First mit Offline-Fallback auf ./index.html
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() =>
          caches.open(CACHE_NAME).then((cache) =>
            cache.match('./index.html').then((cached) => cached || cache.match('./'))
          )
        )
    );
    return;
  }

  // App-Ressourcen: Network-First mit Offline-Cache-Fallback
  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then((networkResponse) => {
        if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
          const copy = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return networkResponse;
      })
      .catch(() => caches.open(CACHE_NAME).then((cache) => cache.match(request)))
  );
});
