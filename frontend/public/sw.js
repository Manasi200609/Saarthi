/**
 * Sarthi service worker — the smallest reliable PWA foundation.
 *
 * Strategy:
 *   - App shell + icons: precached at install.
 *   - Hashed Vite assets (/assets/*): cache-first (content-hashed = immutable).
 *   - Navigations: network-first, cached shell as offline fallback. The shell
 *     renders honestly — with the API unreachable it shows "Pipeline: offline".
 *     No claim is made that assistance works offline; it does not.
 *   - /api/*: NEVER touched — camera frames, sessions, transcripts, and
 *     observations are sensitive, user-specific, and perishable.
 *   - Cross-origin requests (Google Fonts): not intercepted.
 *
 * Updates: this worker never calls skipWaiting, so a newly deployed version
 * waits in `waiting` until every tab is closed — an active mobility session
 * is never interrupted, and the page is never reloaded by the worker.
 */
const VERSION = "v1";
const SHELL_CACHE = `sarthi-shell-${VERSION}`;
const STATIC_CACHE = `sarthi-static-${VERSION}`;

const SHELL_ASSETS = [
  "/",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-192.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipInstalling()),
  );
});

// Deliberate no-op: we do NOT skipWaiting. See the update note above.
function skipInstalling() {
  return Promise.resolve();
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, STATIC_CACHE]);
      const names = await caches.keys();
      await Promise.all(
        names.filter((name) => !keep.has(name)).map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // 1. API traffic: always the network, never cached or stored.
  if (url.origin === self.location.origin && url.pathname.startsWith("/api/")) {
    return;
  }

  // 2. App navigations: network-first, cached shell as offline fallback.
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          return await fetch(request);
        } catch {
          const shell = await caches.open(SHELL_CACHE);
          return (await shell.match("/")) || Response.error();
        }
      })(),
    );
    return;
  }

  // 3. Same-origin static (Vite hashed assets, icons): cache-first.
  if (url.origin === self.location.origin) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response.ok && response.type === "basic") {
            const cache = await caches.open(STATIC_CACHE);
            cache.put(request, response.clone());
          }
          return response;
        } catch {
          return Response.error();
        }
      })(),
    );
  }
  // 4. Cross-origin GETs (fonts): browser handles them; worker stays out.
});
