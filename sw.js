/* Quitasol: public, read-only offline snapshots. No owner requests or secrets are cached. */
'use strict';
const ROOT = new URL(self.registration.scope);
const path = (name) => new URL(name, ROOT).href;
const DB = 'quitasol-snapshot-v1';
const MEDIA = 'quitasol-media-v1';
const POINTER = path('_offline/current');
const SOLD = path('vendidas.json');
const MARKER = '<meta name="quitasol-copy" content="">';
const SHELL = path('index.html');
const ICONS = ['manifest.webmanifest', 'catalog-icon-192.png', 'catalog-icon-512.png', 'catalog-icon-180.png'];
const fontHosts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
let pending;

function json(value) {
  return new Response(JSON.stringify(value), {headers: {'Content-Type': 'application/json; charset=utf-8'}});
}
async function snapshot(cache) {
  const r = await cache.match(POINTER);
  return r ? r.json() : null;
}
function fromNetwork(url, signal) {
  return fetch(url, {cache: 'no-cache', credentials: 'omit', redirect: 'error', signal});
}
function sync() {
  if (pending) return pending;
  pending = (async () => {
    const cache = await caches.open(DB);
    const old = await snapshot(cache);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 18000);
    try {
      const [doc, status] = await Promise.all([fromNetwork(SHELL, abort.signal), fromNetwork(SOLD, abort.signal)]);
      if (!doc.ok || !status.ok || !doc.headers.get('content-type')?.includes('text/html')) throw Error('catalog unavailable');
      const list = await status.json();
      if (!Array.isArray(list.vendidas) || !list.vendidas.every(v => typeof v === 'string')) throw Error('invalid status');
      const tag = doc.headers.get('ETag');
      // A timestamp-scoped key keeps the HTML and sold statuses from mismatching during a refresh.
      let revision = old?.revision;
      if (!old || !tag || old.tag !== tag || !(await cache.match(path('_offline/' + revision)))) {
        const html = await doc.text();
        if (!html.includes(MARKER) || !html.includes('id="cd"')) throw Error('catalog not ready');
        const prior = old ? await cache.match(path('_offline/' + revision)) : null;
        const prevHtml = prior ? await prior.text() : '';
        if (!old || prevHtml.replace('<meta name="quitasol-copy" content="' + revision + '">', MARKER) !== html) {
          revision = Date.now().toString(36);
          const page = html.replace(MARKER, '<meta name="quitasol-copy" content="' + revision + '">');
          await cache.put(path('_offline/' + revision), new Response(page, {headers: {'Content-Type': 'text/html; charset=utf-8'}}));
        }
      } else if (doc.body) {
        doc.body.cancel().catch(() => {});
      }
      const current = {revision, tag, vendidas: list.vendidas, savedAt: new Date().toISOString()};
      await cache.put(POINTER, json(current));
      return {online: true, current};
    } catch (_) {
      return {online: false, current: old};
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {pending = null;});
  return pending;
}
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    await Promise.all([sync(), (async () => {
      const media = await caches.open(MEDIA);
      await Promise.allSettled(ICONS.map(name => media.add(new Request(path(name), {cache: 'reload'}))));
    })()]);
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function page() {
  const cache = await caches.open(DB);
  let current = await snapshot(cache);
  if (!current) current = (await sync()).current;
  const saved = current && await cache.match(path('_offline/' + current.revision));
  if (saved) return saved;
  try {return await fetch(SHELL, {cache: 'no-cache'});} catch (_) {
    return new Response('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Quitasol Joyas</title><p>La copia aún no está guardada. Abre el catálogo una vez con internet y espera a que esté listo para ver sin conexión.</p><a href="">Reintentar</a></html>', {headers: {'Content-Type': 'text/html; charset=utf-8'}, status: 503});
  }
}
async function cleanSnapshots() {
  // Keep a prior shell while a navigation may still be reading it. Avoid unbounded copies.
  try {
    const cache = await caches.open(DB);
    const current = await snapshot(cache);
    const prefix = path('_offline/');
    const old = (await cache.keys()).filter(key => key.url.startsWith(prefix) && key.url !== POINTER && key.url !== path('_offline/' + current?.revision));
    old.sort((a,b) => a.url.localeCompare(b.url));
    await Promise.all(old.slice(0, Math.max(0, old.length - 1)).map(key => cache.delete(key)));
  } catch (_) {}
}
async function media(request, external) {
  const cache = await caches.open(MEDIA);
  const key = external ? new Request(request.url, {mode: request.mode, credentials: 'omit'}) : request;
  const stored = await cache.match(key);
  if (stored) return stored;
  const response = await fetch(key);
  if (response.ok || (external && response.type === 'opaque')) {
    try {
      await cache.put(key, response.clone());
      const keys = await cache.keys();
      const extras = keys.filter(item => !ICONS.some(name => item.url === path(name)));
      if (extras.length > 120) await Promise.all(extras.slice(0, extras.length - 120).map(item => cache.delete(item)));
    } catch (_) {}
  }
  return response;
}
self.addEventListener('fetch', event => {
  const {request} = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const scoped = url.origin === ROOT.origin && url.pathname.startsWith(ROOT.pathname);
  if (request.mode === 'navigate' && scoped && (url.pathname === ROOT.pathname || url.pathname === ROOT.pathname + 'index.html')) {
    // A cached shell opens at once. The page asks us to refresh and applies the result.
    event.respondWith(page());
  } else if (scoped && url.pathname === new URL(SOLD).pathname && !url.searchParams.has('live')) {
    event.respondWith((async () => {
      const current = await snapshot(await caches.open(DB));
      return current ? json({vendidas: current.vendidas}) : fetch(request);
    })());
  } else if ((scoped && (ICONS.includes(url.pathname.slice(ROOT.pathname.length)) || request.destination === 'image')) || (fontHosts.has(url.hostname) && ['style', 'font'].includes(request.destination))) {
    event.respondWith(media(request, !scoped));
  }
});
self.addEventListener('message', event => {
  if (!event.ports[0]) return;
  if (event.data === 'quitasol-sync') {
    event.waitUntil(sync().then(result => {
      event.ports[0].postMessage(result);
      return cleanSnapshots();
    }));
  } else if (event.data === 'quitasol-snapshot') {
    event.waitUntil(caches.open(DB).then(snapshot).then(current => event.ports[0].postMessage(current)));
  }
});
