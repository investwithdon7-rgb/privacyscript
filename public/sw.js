// PrivacyScript Service Worker
//
// Caching strategy:
//   - /_next/static/** files are content-hashed by the build → cache-first is
//     safe (a changed file always gets a new URL).
//   - Pages and WASM binaries are NOT content-hashed → network-first, with the
//     cache only as an offline fallback. Cache-first here pinned users to a
//     stale build after every deploy: the cached HTML referenced chunk hashes
//     that no longer existed, producing a permanently blank app.
//   - Next router payload fetches (RSC / prefetch) are never intercepted.
//     Answering them with cached HTML breaks client-side navigation and forces
//     a full page load, which wipes the in-memory session mid-flow.

const CACHE_NAME = 'privacyscript-v5';

const STATIC_ASSET = /\/_next\/static\//;
const OFFLINE_SHELL = [
  /^\/privacyscript\/?$/,
  /^\/privacyscript\/(process|review|output|batch|check)(\/report)?\/?$/,
  /\/privacyscript\/wasm\//,
  /\/privacyscript\/tesseract\//,
  // PDF reading works offline too once used (name models: model-assets.ts).
  /\/privacyscript\/pdf\.worker\.min\.mjs$/,
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await cache.addAll([
          '/privacyscript/',
          '/privacyscript/process/',
          '/privacyscript/review/',
          '/privacyscript/output/',
        ]);
        // All of the app's own code (~3 MB, listed at build time), so every
        // screen works offline after one online visit. Large assets (OCR
        // data, WASM, the name model) are cached when first used.
        const list = await fetch('/privacyscript/precache.json').then((r) => r.json());
        for (const url of list.files) {
          if (!(await cache.match(url))) await cache.add(url).catch(() => null);
        }
      })
      .catch(() => {
        // Pre-cache failure is non-fatal on first install (e.g. offline first load).
      })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      // Only this worker's own older caches. The name model's caches
      // ('transformers-cache', 'privacyscript-model-parts') belong to the page:
      // deleting them here removed a model the page had just stored, so its
      // first load failed (model-assets.ts keeps them versioned and verified).
      Promise.all(keys.filter((k) => /^privacyscript-v\d+$/.test(k) && k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Router payloads: only the exported index.txt of a page, matched by its
  // exact path (never answered with HTML). Offline, this keeps navigation
  // client-side so the in-memory session survives.
  if (req.headers.get('RSC') || req.headers.get('Next-Router-Prefetch')) {
    if (/\/index\.txt$/.test(url.pathname)) event.respondWith(networkFirst(req, true));
    return;
  }

  if (STATIC_ASSET.test(url.pathname)) {
    event.respondWith(cacheFirst(req));
    return;
  }
  if (req.mode === 'navigate' || OFFLINE_SHELL.some((p) => p.test(url.pathname))) {
    event.respondWith(networkFirst(req));
  }
});

// The page sends the same-origin app files it loaded before this worker took
// control (first visit), so they are cached for offline use too. Only
// content-hashed static files and the offline shell are accepted.
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'cache-urls' || !Array.isArray(data.urls)) return;
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        data.urls.map((u) => {
          let url;
          try {
            url = new URL(u, self.location.origin);
          } catch {
            return null;
          }
          if (url.origin !== self.location.origin) return null;
          if (!STATIC_ASSET.test(url.pathname) && !OFFLINE_SHELL.some((p) => p.test(url.pathname))) return null;
          return cache.match(url.href).then((hit) => hit || cache.add(url.href).catch(() => null));
        })
      )
    )
  );
});

async function cacheFirst(req) {
  const cached = await caches.match(req);
  if (cached) return cached;
  const response = await fetch(req);
  if (response.ok) {
    const cache = await caches.open(CACHE_NAME);
    cache.put(req, response.clone());
  }
  return response;
}

async function networkFirst(req, byPath = false) {
  const key = byPath ? new URL(req.url).pathname : req;
  try {
    const response = await fetch(req);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(key, response.clone());
    }
    return response;
  } catch (err) {
    const cached = await caches.match(key);
    if (cached) return cached;
    throw err;
  }
}
