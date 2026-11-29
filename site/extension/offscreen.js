// offscreen.js - INVISIBLE extension document that owns blob: URLs.
//
// WHY THIS EXISTS (download fix v7, 2026-11-03 - owner: "the name is still
// random with no extension and it is opening a tab in the background and then
// closing it"):
//
// A blob: URL can only be minted by a real document, and Chromium's service
// worker has no URL.createObjectURL. The previous build used a real extension
// TAB (save.html) as that document - correct, but it flashed into the owner's
// tab strip on every download and closed itself afterwards. An OFFSCREEN
// document is a real document (createObjectURL works) that is never rendered
// anywhere, so the same job is done with nothing visible:
//
//   service worker -> assembled bytes are staged in IndexedDB (structured
//                     clone, so Blobs survive; runtime messages are
//                     JSON-serialized and would turn a Blob into {})
//   this document  -> turns the staged bytes into a blob: URL and keeps it alive
//   service worker -> chrome.downloads.download({ url, filename })  <-- the
//                     API offscreen documents do NOT have, which is why the
//                     download is started there and not here
//
// Only the URL travels over messaging, never the file. The URL is revoked by
// the service worker once the download reaches a terminal state.

/* global chrome */

const DB_NAME = 'alp-save';
const STORE = 'blobs';
const live = new Set(); // blob: URLs this document is keeping alive

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onerror = () => reject(req.error || new Error('idb open failed'));
    req.onsuccess = () => resolve(req.result);
  });
}

function idbGet(key) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const get = tx.objectStore(STORE).get(key);
      get.onerror = () => { try { db.close(); } catch (_) {} reject(get.error || new Error('idb get failed')); };
      get.onsuccess = () => { const v = get.result; try { db.close(); } catch (_) {} resolve(v); };
    } catch (e) { try { db.close(); } catch (_) {} reject(e); }
  }));
}

function idbDelete(key) {
  return openDb().then((db) => new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => { try { db.close(); } catch (_) {} resolve(); };
      tx.onerror = () => { try { db.close(); } catch (_) {} resolve(); };
      tx.onabort = () => { try { db.close(); } catch (_) {} resolve(); };
    } catch (_) { try { db.close(); } catch (_) {} resolve(); }
  }));
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  // Build handshake: a document left over from an older build answers
  // nothing, and the service worker replaces it instead of losing files.
  if (msg.type === 'offscreen-ping') {
    sendResponse({ ok: true, build: 'v7' });
    return;
  }

  if (msg.type === 'offscreen-revoke') {
    const u = String(msg.url || '');
    if (live.has(u)) {
      live.delete(u);
      try { URL.revokeObjectURL(u); } catch (_) { /* already gone */ }
    }
    sendResponse({ ok: true });
    return;
  }

  if (msg.type !== 'offscreen-blob-url') return;

  (async () => {
    try {
      const blob = await idbGet(msg.storeKey);
      idbDelete(msg.storeKey).catch(() => { /* best effort */ });
      if (!blob) {
        sendResponse({ error: 'staged file not found (the browser cleared it) - please retry' });
        return;
      }
      const url = URL.createObjectURL(blob);
      live.add(url);
      sendResponse({ ok: true, url, size: blob.size });
    } catch (e) {
      sendResponse({ error: String((e && e.message) || e) });
    }
  })();
  return true; // async reply (delivered as the sender's promise resolution)
});
