// Lets the app open with no internet. It keeps a copy of the app's own files (never any hotel data or API traffic).
// Online it always fetches the newest files and refreshes the copy. Offline it falls back to the copy.
const CACHE = "hb-shell-v1";
const SHELL = ["/", "/assets/app.js", "/assets/common.js", "/assets/offline.js", "/assets/style.css"];

self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (!(url.pathname === "/" || url.pathname.startsWith("/assets/"))) return;       // API calls and WebSockets are never touched
  e.respondWith(
    fetch(e.request).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return res; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit ?? new Response("Offline and not cached yet", { status: 503 }))),
  );
});
