/* App shell cache. Network first so updates arrive at once; the cache is only the offline fallback.
   API responses and other origins are never cached. */
const CACHE = "sigma-shell-v2";
const SHELL = [
  "./", "index.html", "styles.css", "features.css", "boot-guard.js", "firebase-config.js", "runtime-config.js",
  "engine.js", "local-store.js", "providers.js", "store.js", "studio.js", "app.js",
  "splash-logo.webp", "icon-192.png", "manifest.webmanifest"
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((c) => c.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((hit) => hit || caches.match("index.html")))
  );
});
