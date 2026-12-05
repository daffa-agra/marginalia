/*
 * Marginalia service worker — the offline app shell.
 *
 * Marginalia is local-first (the library lives in IndexedDB), so once the
 * shell is cached the app opens and works with no network at all; sync and
 * book downloads simply wait for a connection.
 *
 * Strategy, for same-origin GET requests only (the sync API and the R2 book
 * files live on other origins and are never intercepted or cached):
 *   - navigations:            network-first, falling back to the cached
 *                             shell when the device is offline;
 *   - /assets/*:              cache-first — Vite emits content-hashed,
 *                             immutable files, so a cache hit is always fresh;
 *   - everything else:        stale-while-revalidate (serve cached, refresh
 *                             in the background) — manifest, icons, and the
 *                             like.
 *
 * Bump CACHE_VERSION when an unhashed file changes in a way installed apps
 * must pick up immediately; the activate step then drops every older cache.
 */
const CACHE_VERSION = 'v1';
const CACHE = `marginalia-shell-${CACHE_VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // Best-effort precache of the shell. Failure must not block install:
      // the runtime handlers below fill the cache during first use.
      try {
        const shell = await fetch('/', { cache: 'no-store' });
        if (shell.ok) {
          const cache = await caches.open(CACHE);
          await cache.put('/', shell);
        }
      } catch (_) {
        /* already offline; nothing to precache */
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Cross-origin (sync API, signed R2 book URLs) passes straight through:
  // large EPUBs must never land in the shell cache.
  if (url.origin !== self.location.origin) return;

  // App navigations. The network is tried first so updates reach installed
  // apps; offline, the cached shell answers for any route of the SPA.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response.ok) {
            const cache = await caches.open(CACHE);
            cache.put('/', response.clone());
          }
          return response;
        } catch (_) {
          const cache = await caches.open(CACHE);
          return (await cache.match('/')) ?? Response.error();
        }
      })(),
    );
    return;
  }

  // Hashed, immutable build output: a cache hit is always current.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        const response = await fetch(request);
        if (response.ok) cache.put(request, response.clone());
        return response;
      })(),
    );
    return;
  }

  // Other same-origin files: serve from cache when we have them and refresh
  // the copy in the background (stale-while-revalidate).
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      const fresh = fetch(request)
        .then((response) => {
          if (response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => undefined);
      if (hit) {
        event.waitUntil(fresh);
        return hit;
      }
      const response = await fresh;
      return response ?? Response.error();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
