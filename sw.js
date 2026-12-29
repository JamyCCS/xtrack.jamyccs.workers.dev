// TakaTrack BD service worker: makes the app load offline.
// Bump VERSION when you want every phone to drop its old cache.
const VERSION = 'takatrack-v13';
const CORE = ['./', './index.html', './manifest.webmanifest'];              // the app cannot start without these
const EXTRAS = ['./icon-192.png', './icon-512.png', './chart.umd.js'];      // kept when present; a missing one never blocks the install
const CDN = [
  'https://cdn.tailwindcss.com/3.4.17',
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap'
];
const PREFS_CACHE = 'takatrack-prefs'; // the app keeps the reminder wording here; it must survive version changes
// On a weak connection, wait this long for the network before showing the saved copy instead.
const NETWORK_TIMEOUT_MS = 2500;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(CORE);
    await Promise.all(EXTRAS.map(async url => {
      try { const res = await fetch(url); if (res && res.ok) await cache.put(url, res); } catch (e) { /* retried on later visits */ }
    }));
    // Best effort: keep copies of the online libraries so the app also works offline.
    await Promise.all(CDN.map(async url => {
      try { await cache.put(url, await fetch(new Request(url, { mode: 'no-cors' }))); } catch (e) { /* retried on later visits */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== VERSION && k !== PREFS_CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

// Same-origin files: the network if it answers quickly (so updates show up), otherwise the saved copy.
async function networkFirst(event) {
  const req = event.request;
  const fromNetwork = fetch(req).then(res => {
    if (res && res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)).catch(() => {}); }
    return res;
  });
  const quick = await Promise.race([
    fromNetwork.catch(() => null),
    new Promise(resolve => setTimeout(resolve, NETWORK_TIMEOUT_MS, null))
  ]);
  if (quick && (quick.ok || quick.status < 500)) return quick;

  let hit = await caches.match(req, { ignoreSearch: true });
  if (!hit && req.mode === 'navigate') hit = await caches.match('./index.html');
  if (hit) {
    event.waitUntil(fromNetwork.catch(() => {})); // let the update finish in the background
    return hit;
  }
  if (quick) return quick;
  return fromNetwork; // nothing saved yet: wait for the network
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const sameOrigin = new URL(req.url).origin === self.location.origin;
  if (sameOrigin && new URL(req.url).pathname.includes('/api/')) return; // cloud sync must always go to the network

  if (sameOrigin) {
    event.respondWith(networkFirst(event));
  } else {
    // Libraries and fonts: cache first.
    event.respondWith(
      caches.match(req).then(hit => hit || fetch(req).then(res => {
        if (res && (res.ok || res.type === 'opaque')) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
        return res;
      }))
    );
  }
});

// ---- Daily reminder (sent by your server as a push with no content; the words come from the phone) ----
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let title = 'TakaTrack';
    let body = "Time to log today's income and expenses.";
    try {
      const cache = await caches.open(PREFS_CACHE);
      const hit = await cache.match('/__prefs.json');
      if (hit) { const p = await hit.json(); if (p.title) title = p.title; if (p.body) body = p.body; }
    } catch (e) { /* use the defaults */ }
    await self.registration.showNotification(title, {
      body, icon: './icon-192.png', badge: './icon-192.png', tag: 'daily-reminder', data: { url: './?quick=1' }
    });
  })());
});

// Tapping a notification opens the app (straight to Quick add for the reminder)
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if ('focus' in w) {
        try { if ('navigate' in w) await w.navigate(url); } catch (e) { /* ignore */ }
        return w.focus();
      }
    }
    return self.clients.openWindow(url);
  })());
});
