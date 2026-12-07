// Cycle Safe service worker.
// Served from /sw.js by Nginx (not /static/js/sw.js) so its scope is the whole site.
'use strict';

// Change this after changing this file or the app shell list, so browsers install the
// new worker and the old caches are deleted
const CACHE_VERSION = 'v9';
const SHELL_CACHE = `cyclesafe-shell-${CACHE_VERSION}`;
const DATA_CACHE = `cyclesafe-data-${CACHE_VERSION}`;
const KNOWN_CACHES = [SHELL_CACHE, DATA_CACHE];

// Most API responses kept for offline use; the oldest are removed first
const DATA_CACHE_LIMIT = 60;

const OFFLINE_URL = '/offline/';

// App shell: pages, plus static files by their source name. collectstatic adds a hash
// to each file name (style.css -> style.359f9ddd2a30.css), so at install the real names
// are looked up in staticfiles.json, the list collectstatic writes.
const SHELL_PAGES = ['/', OFFLINE_URL];
const SHELL_STATIC = [
    'css/style.css',
    // Map page ES modules: main.js and every file it imports
    'js/main.js',
    'js/api.js',
    'js/utils.js',
    'js/layers.js',
    'js/modes.js',
    'js/stations.js',
    'js/hazards.js',
    'js/offline-queue.js',
    'js/lanes.js',
    'js/areas.js',
    'js/legend.js',
    'js/danger-zones.js',
    'js/search.js',
    'js/filters.js',
    'js/routes.js',
    'js/alerts.js',
    'js/pwa.js',
    'manifest.webmanifest',
    'icons/apple-touch-icon.png',
    'icons/favicon-32.png',
    'icons/icon-192.png',
    'icons/favicon.svg',
    // Self-hosted signage font, so headings keep their look offline
    'fonts/barlow-condensed-latin-600.woff2',
    'fonts/barlow-condensed-latin-700.woff2',
    'vendor/bootstrap-5.3.8/css/bootstrap.min.css',
    'vendor/bootstrap-5.3.8/js/bootstrap.bundle.min.js',
    'vendor/leaflet-1.9.4/leaflet.css',
    'vendor/leaflet-1.9.4/leaflet.js',
    'vendor/leaflet-1.9.4/images/layers.png',
    'vendor/leaflet-1.9.4/images/layers-2x.png',
];
// Files asked for by their plain name: the manifest's icons, and Leaflet's marker
// images (base.html points L.Icon.Default.imagePath at the unhashed folder)
const SHELL_UNHASHED = [
    '/static/icons/icon-192.png',
    '/static/icons/icon-512.png',
    '/static/icons/icon-maskable-512.png',
    '/static/vendor/leaflet-1.9.4/images/marker-icon.png',
    '/static/vendor/leaflet-1.9.4/images/marker-icon-2x.png',
    '/static/vendor/leaflet-1.9.4/images/marker-shadow.png',
];

// Never handled by the worker: login, logout and admin always go to the server
const BYPASS_PREFIXES = ['/admin/', '/accounts/', '/api-auth/'];


// Turns source names into the hashed URLs the pages use.
// Falls back to the plain name if staticfiles.json can't be read.
async function shellUrls() {
    let paths = {};
    try {
        const response = await fetch('/static/staticfiles.json', { cache: 'no-cache' });
        paths = (await response.json()).paths || {};
    } catch (error) {
        console.warn('Service worker: staticfiles.json not available, using plain names');
    }
    const hashed = SHELL_STATIC.map(name => `/static/${paths[name] || name}`);
    return [...SHELL_PAGES, ...hashed, ...SHELL_UNHASHED];
}


// Install: save the app shell. cache: 'reload' skips the browser's HTTP cache,
// so a new version doesn't precache week-old files. If any file fails, the install
// fails and the old worker keeps running.
self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(SHELL_CACHE);
        const urls = await shellUrls();
        await cache.addAll(urls.map(url => new Request(url, { cache: 'reload' })));
        // Take over from the old worker straight away instead of waiting for every tab to close
        await self.skipWaiting();
    })());
});


// Activate: delete caches from older versions, then control open pages without a reload
self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(
            names.filter(name => name.startsWith('cyclesafe-') && !KNOWN_CACHES.includes(name))
                 .map(name => caches.delete(name))
        );
        await self.clients.claim();
    })());
});


// Background Sync: the browser fires this when the connection returns, even if the tab was
// in the background. The worker can't send the reports itself (the CSRF token is read from a
// cookie, which workers can't see), so it asks open pages to run the queue. If no page is
// open, the queue is sent the next time the map loads. Browsers without Background Sync
// never fire this, and offline-queue.js falls back to the "online" event.
self.addEventListener('sync', event => {
    if (event.tag !== 'sync-hazards') return;
    event.waitUntil((async () => {
        const pages = await self.clients.matchAll({ type: 'window' });
        pages.forEach(page => page.postMessage({ type: 'sync-hazards' }));
    })());
});


self.addEventListener('fetch', event => {
    const request = event.request;
    const url = new URL(request.url);

    // Only GETs are cached; POST, PUT, PATCH and DELETE go straight to the server
    if (request.method !== 'GET') return;

    // Other sites (OSM and CyclOSM tiles) are left to the browser: network only.
    // The OSM tile usage policy doesn't allow apps to store tiles for offline use.
    if (url.origin !== self.location.origin) return;

    if (BYPASS_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) return;

    // Requests sent with cache: 'no-store' (ride mode's live hazard checks) go straight to
    // the network: a saved copy would be out of date, and one entry per GPS position
    // would push the map's saved layers out of the data cache
    if (request.cache === 'no-store') return;

    if (url.pathname.startsWith('/api/')) {
        event.respondWith(networkFirst(request));
    } else if (url.pathname.startsWith('/static/')) {
        event.respondWith(cacheFirst(request));
    } else if (request.mode === 'navigate') {
        event.respondWith(pageWithOfflineFallback(request));
    }
});


// API data: network first, so the map shows fresh hazards when online. Each good
// response is saved; offline, the last saved copy is used instead.
async function networkFirst(request) {
    const cache = await caches.open(DATA_CACHE);
    try {
        const response = await fetch(request);
        if (response.ok) {
            await cache.put(request, response.clone());
            trimCache(cache, DATA_CACHE_LIMIT);
        }
        return response;
    } catch (error) {
        const cached = await cache.match(request);
        if (cached) return cached;
        // Same {"error": {code, message, details}} shape as the API, so the page shows the message
        return new Response(
            JSON.stringify({ error: {
                code: 'offline', message: "You're offline and this data hasn't been saved yet.", details: null
            } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
    }
}


// Static files: cache first. Their names include a content hash, so a cached copy is
// never out of date; a changed file gets a new name and is fetched fresh.
async function cacheFirst(request) {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;

    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
}


// Pages: network first. The map page in the cache is updated on each visit so it
// matches the current login. Offline, use the saved copy, otherwise the offline page.
async function pageWithOfflineFallback(request) {
    const cache = await caches.open(SHELL_CACHE);
    try {
        const response = await fetch(request);
        if (response.ok && SHELL_PAGES.includes(new URL(request.url).pathname)) {
            await cache.put(request, response.clone());
        }
        return response;
    } catch (error) {
        return (await cache.match(request, { ignoreSearch: true })) || cache.match(OFFLINE_URL);
    }
}


// Removes the oldest entries (keys come back oldest first) once a cache is over the limit
async function trimCache(cache, limit) {
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - limit)).map(key => cache.delete(key)));
}
