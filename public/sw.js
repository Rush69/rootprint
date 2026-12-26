"use strict";
var CACHE = "rootprint-pwa-v9";
var SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icons/favicon-64.png",
  "/icons/apple-touch-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png"
];

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      // Best-effort per file: one missing icon must not fail the whole install.
      return Promise.all(SHELL.map(function (u) {
        return c.add(u).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        return k === CACHE ? null : caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (e) {
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  // API: network-only, never cache (live Pinecone verdicts + ledger).
  if (url.pathname.indexOf("/api/") === 0) {
    e.respondWith(fetch(e.request));
    return;
  }
  if (e.request.method !== "GET") return;
  // App shell: network-first so fixes land immediately, cache as offline fallback.
  e.respondWith(
    fetch(e.request).then(function (r) {
      if (r && r.ok && r.type === "basic") {
        var copy = r.clone();
        caches.open(CACHE).then(function (c) { return c.put(e.request, copy); })
          .catch(function () {});
      }
      return r;
    }).catch(function () {
      return caches.match(e.request).then(function (hit) {
        if (hit) return hit;
        // SPA fallback only for navigations, never for icons/images.
        if (e.request.mode === "navigate") return caches.match("/index.html");
        return Response.error();
      });
    })
  );
});
