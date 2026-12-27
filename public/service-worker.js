const CACHE_NAME = "pitchsync-shell-v1";
const SHELL = ["/", "/index.html", "/style.css", "/app.js", "/manifest.webmanifest", "/icon.svg"];

async function markCachedResponse(response) {
  const headers = new Headers(response.headers);
  headers.set("X-PitchSync-Offline", "true");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((key) => key.startsWith("pitchsync-") && key !== CACHE_NAME)
      .map((key) => caches.delete(key)))
  ));
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  if (url.pathname === "/api/matches" || /^\/api\/matches\/[^/]+\/balls$/.test(url.pathname)) {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
      }
      return response;
    }).catch(async () => {
      const cached = await caches.match(request);
      return cached
        ? markCachedResponse(cached)
        : new Response(
          JSON.stringify({ error: "Offline and no cached match data is available." }),
          { status: 503, headers: { "content-type": "application/json; charset=utf-8" } }
        );
    }));
    return;
  }

  if (SHELL.includes(url.pathname) || request.mode === "navigate") {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        void caches.open(CACHE_NAME).then((cache) => cache.put(url.pathname, copy));
      }
      return response;
    }).catch(async () => {
      const cached = await caches.match(request) ||
        (request.mode === "navigate" ? await caches.match("/") : null);
      return cached || new Response("Offline and no cached app shell is available.", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }));
  }
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: "PitchSync Live", body: event.data?.text() || "Match update" };
  }
  event.waitUntil(self.registration.showNotification(payload.title || "PitchSync Live", {
    body: payload.body || "There is a new match update.",
    icon: "/icon.svg",
    badge: "/icon.svg",
    data: { url: payload.url || "/" }
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
    const existing = clients.find((client) => new URL(client.url).origin === self.location.origin);
    if (existing) {
      void existing.navigate(target);
      return existing.focus();
    }
    return self.clients.openWindow(target);
  }));
});
