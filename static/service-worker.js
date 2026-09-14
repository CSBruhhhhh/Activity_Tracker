// Service worker for the Activity Tracker PWA.
//
// Only the app shell (HTML/CSS/JS/icons/manifest) is cached — never
// /api/* responses. Offline data lives entirely in IndexedDB (see
// localdb.js); this worker's only job is letting the shell itself load
// with zero connectivity so that code gets a chance to run at all.
//
// Bump CACHE_NAME whenever a shell file changes so clients pick up the
// new version instead of serving stale cached assets forever.
const CACHE_NAME = "activity-tracker-shell-v4";

// A private LAN address (192.168.x.x) is categorically unreachable from
// mobile data — there's no route to it at all. Depending on the phone's
// OS/network stack, failing to reach it can still take a long time to
// actually reject rather than erroring immediately, which would make the
// app look hung instead of falling back to the cached shell. Race every
// network attempt against a short timeout so the fallback kicks in fast.
function fetchWithTimeout(request, ms) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error("network timeout"));
    }, ms);
    fetch(request, { signal: controller.signal }).then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

const SHELL_URLS = [
  "/",
  "/login",
  "/static/style.css",
  "/static/app.js",
  "/static/theme-switch.js",
  "/static/localdb.js",
  "/static/sync.js",
  "/static/manifest.json",
  "/static/icons/icon-192.png",
  "/static/icons/icon-512.png",
  "/static/icons/icon-192-maskable.png",
  "/static/icons/icon-512-maskable.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      // addAll fails the whole install if any single URL 404s — fetch
      // individually so one missing file (e.g. icons not yet generated)
      // doesn't take down the entire offline shell.
      Promise.all(
        SHELL_URLS.map((url) =>
          fetch(url)
            .then((res) => (res.ok ? cache.put(url, res) : null))
            .catch(() => null)
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Never intercept API calls (including sync) — those need to hit the
  // real network live, or fail outright so the app's own code can react.
  if (url.pathname.startsWith("/api/")) return;
  // Only handle our own origin's GET requests.
  if (event.request.method !== "GET" || url.origin !== location.origin) return;

  // Page navigations ("/" and "/login") go network-first: they reflect
  // login state, which the server decides, so a stale cached copy could
  // wrongly show a login prompt (or the reverse) while genuinely online.
  // Cache is only the offline fallback here.
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetchWithTimeout(event.request, 4000)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          return res;
        })
        .catch(() =>
          // Exact URL not cached (e.g. a deep link)? Fall back to the
          // app shell itself rather than a browser error page.
          caches.match(event.request).then((cached) => cached || caches.match("/"))
        )
    );
    return;
  }

  // Static assets (CSS/JS/icons/manifest): cache-first for instant loads,
  // refreshing the cache in the background whenever the network works.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
