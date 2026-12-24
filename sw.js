/* JKW Trial Notebook – service worker: keeps the app itself on the device, and serves
   exhibits (PDFs, images, video) from the device copy when there is one, or streams
   them from Google Drive with the signed-in user's token. */
const VERSION = '73bf096a74';
const SHELL = 'tn-shell-' + VERSION;
const MEDIA = 'tn-media-v1';
const FILES = ['./', './index.html', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png', './pdf.min.js', './pdf.worker.min.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('tn-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function token() {
  return new Promise(res => {
    const r = indexedDB.open('tn', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => res(null);
    r.onsuccess = () => { try { const g = r.result.transaction('kv').objectStore('kv').get('tok'); g.onsuccess = () => res(g.result || null); g.onerror = () => res(null); } catch (e) { res(null); } };
  });
}

/** Answer a Range request from a full saved copy (Safari needs 206 replies to play video). */
async function ranged(req, full) {
  const range = req.headers.get('Range');
  if (!range) return full;
  const blob = await full.blob(), size = blob.size;
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  let start = m && m[1] ? Number(m[1]) : 0, end = m && m[2] ? Number(m[2]) : size - 1;
  if (m && !m[1] && m[2]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  end = Math.min(end, size - 1);
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), { status: 206, headers: {
    'Content-Type': full.headers.get('Content-Type') || 'application/octet-stream',
    'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' } });
}

const SIZES = {};
async function sizeOf(id, auth) {
  if (SIZES[id]) return SIZES[id];
  try { const j = await (await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?fields=size&supportsAllDrives=true', { headers: { Authorization: auth } })).json(); return (SIZES[id] = Number(j.size) || 0); }
  catch (e) { return 0; }
}

async function media(req, id) {
  const saved = await (await caches.open(MEDIA)).match(new URL('media/' + id, self.registration.scope).href);
  if (saved) return ranged(req, saved);
  const t = await token();
  if (!t || t.exp < Date.now()) return new Response('Sign in to the notebook to load this file.', { status: 401 });
  const h = { Authorization: 'Bearer ' + t.t };
  const range = req.headers.get('Range'); if (range) h.Range = range;
  try {
    const r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media&supportsAllDrives=true', { headers: h });
    // Re-wrap so the page sees a same-origin response (the page's security policy allows media from this site only).
    const out = new Headers();
    ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges'].forEach(k => { const v = r.headers.get(k); if (v) out.set(k, v); });
    // Cross-origin replies may hide Content-Range, which Safari and Chrome need to play video; rebuild it from the file size.
    if (r.status === 206 && !out.get('Content-Range')) {
      const size = await sizeOf(id, h.Authorization), m = /bytes=(\d*)-(\d*)/.exec(range || '');
      if (size && m) {
        const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
        const len = Number(r.headers.get('Content-Length')) || 0;
        const end = len ? start + len - 1 : Math.min(m[2] && m[1] ? Number(m[2]) : size - 1, size - 1);
        out.set('Content-Range', `bytes ${start}-${end}/${size}`);
      }
    }
    out.set('Accept-Ranges', 'bytes');
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers: out });
  }
  catch (e) { return new Response('This file is not saved on this device and there is no connection.', { status: 503 }); }
}

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  const m = u.pathname.match(/\/media\/([-\w]+)$/);
  if (m) { e.respondWith(media(e.request, m[1])); return; }
  // The page itself: newest from the network, the saved copy when offline or slow.
  const isApp = /\/(index\.html)?$/.test(u.pathname);
  if (e.request.mode === 'navigate' && !isApp) return;   // other pages (robots.txt and the like) go straight to the network
  if (e.request.mode === 'navigate') {
    e.respondWith((async () => {
      const c = await caches.open(SHELL);
      try {
        const net = fetch(e.request, { cache: 'no-store' }).then(r => { if (r.ok && /text\/html/.test(r.headers.get('Content-Type') || '')) c.put('./index.html', r.clone()); return r; });
        const slow = new Promise(res => setTimeout(() => res(null), 4000));
        return (await Promise.race([net, slow])) || (await c.match('./index.html')) || (await net);
      } catch (err) { return (await c.match('./index.html')) || Response.error(); }
    })());
    return;
  }
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});
