// provider.js - the browser half of the AnonMP4 adapter.
//
// Uploads are CHUNKED: our API hands out a provider upload node, the browser
// streams 2 MB pieces straight to that node (its CORS is `*`) and only the
// small lookups travel through our server. This replaced the old single-shot
// POST /upload because that endpoint sits behind Cloudflare's 100 MB request
// cap: bigger files got a bare HTML 413 with no CORS headers, which the
// browser can only report as "could not reach the video provider" at ~96%.

import { post, ApiError } from './api.js';

// Chunk size tuned for the provider's receiver: big enough to keep
// the pipe full, small enough that a retry never wastes much network.
// 2 MB pieces - the size the chunked flow was PROVEN with (the 4 MB experiment
// doubled every piece's transfer time and interacted badly with the old fixed
// deadline on slow lines). Small pieces also make the progress bar honest and
// cost nothing extra: chunk traffic goes straight to the provider, not through
// our Cloudflare quota.
const CHUNK_SIZE = 2 * 1024 * 1024;
const MAX_PARALLEL = 6; // legacy ceiling (kept for reference)
// 5 attempts with backoff: a transient drop must not cost the whole file.
const CHUNK_ATTEMPTS = 5;

// Connection-adaptive parallelism: start with a few chunks in flight and add
// more while chunks keep coming back quickly (a fast line gets a big pipe),
// back off when they take long (a slow line is not buried under retries).
const PARALLEL_START = 4;
const PARALLEL_MIN = 1;
// Cap the pipe: with 12 chunks in flight on a slow line each 4 MB piece
// crawls, and a fixed per-chunk deadline is reached by EVERY chunk at once -
// the whole bar falls back and the upload dies. 6 keeps a fast line busy
// without strangling a slow one.
const PARALLEL_MAX = 6;
// A chunk is only given up on when its BYTES stop moving for this long.
// (A fixed time limit punishes slow-but-healthy uploads: on a ~130 KB/s line
// the last of 12 parallel 4 MB chunks needs >5 minutes and would "time out"
// while still transferring fine - the bar visibly drops, retries fail the
// same way, and the file ends in an error.)
const IDLE_LIMIT_MS = 90 * 1000;

// The upload servers the server told us about. AnonMP4 stays the fallback so
// an older cached page still works.
const FALLBACK_SERVERS = [
  { id: 'anonmp4', name: 'AnonMP4', mode: 'chunked', playable: true, max_file_bytes: 20 * 1024 ** 3 },
  { id: 'gofile', name: 'Gofile', mode: 'direct', playable: false, max_file_bytes: 20 * 1024 ** 3 },
  { id: 'fileditch', name: 'FileDitch', mode: 'relay', playable: true, max_file_bytes: 90 * 1024 * 1024 },
  { id: 'catbox', name: 'Catbox', mode: 'relay', playable: true, max_file_bytes: 90 * 1024 * 1024 },
  { id: 'mixdrop', name: 'Mixdrop', mode: 'relay', playable: true, max_file_bytes: 90 * 1024 * 1024 },
  { id: 'netu', name: 'Netu', mode: 'relay', playable: true, max_file_bytes: 90 * 1024 * 1024 },
];

/** The servers the site owner has switched on (an empty list means every
 *  server is off - never silently fall back to all of them). */
export function listServers() {
  const cfg = (window.__AL && window.__AL.config) || {};
  return Array.isArray(cfg.providers) ? cfg.providers : FALLBACK_SERVERS;
}

/** Every server that exists, on or off - used by the owner's Settings page. */
export function allServers() {
  const cfg = (window.__AL && window.__AL.config) || {};
  return Array.isArray(cfg.providers_all) && cfg.providers_all.length
    ? cfg.providers_all
    : FALLBACK_SERVERS;
}

export function serverInfo(id) {
  const wanted = String(id || '').toLowerCase();
  const on = listServers();
  // With every server switched off the list is empty, but pages still name a
  // server (an old video's host), so fall back to the full list - never
  // return undefined, every caller reads `.id`/`.name`.
  const pool = on.length ? on : allServers();
  return pool.find((s) => s.id === wanted) || pool[0];
}

/** The size this server accepts, after the site-wide ceiling. */
function sizeLimitFor(server, siteMax) {
  const own = Number(server.max_file_bytes) || 0;
  return siteMax && own ? Math.min(siteMax, own) : own || siteMax;
}

/** The server picked in the upload controls (kept in this browser). */
export function currentServer() {
  let saved = '';
  try { saved = localStorage.getItem('al_server') || ''; } catch { saved = ''; }
  return serverInfo(saved).id;
}

export function setCurrentServer(id) {
  const chosen = serverInfo(id).id;
  try { localStorage.setItem('al_server', chosen); } catch { /* private mode */ }
  return chosen;
}

export function providerConfig() {
  const cfg = (window.__AL && window.__AL.config) || {};
  const server = serverInfo(currentServer());
  return {
    uploadUrl: cfg.provider_upload_url || 'https://anonmp4api.xyz/upload',
    docsUrl: cfg.provider_docs_url || 'https://anonmp4.to/api-docs',
    maxBytes: Number(server.max_file_bytes) || Number(cfg.max_file_bytes) || 0,
    siteMaxBytes: Number(cfg.max_file_bytes) || 0,
    server,
    allowed: (cfg.allowed_extensions || '').split(',').filter(Boolean),
  };
}

/**
 * Can this file be uploaded at all? Every server now receives every file
 * (owner, 2026-11-27), so a file passes as long as ONE server accepts it -
 * the servers that cannot take it are simply skipped during the transfer.
 */
export function validateFile(file) {
  const cfg = (window.__AL && window.__AL.config) || {};
  const siteMaxBytes = Number(cfg.max_file_bytes) || 0;
  const allowed = (cfg.allowed_extensions || '').split(',').filter(Boolean);
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!ext || (allowed.length && !allowed.includes(ext))) {
    return { ok: false, message: `Only these types are allowed: ${allowed.join(', ') || 'video files'}.` };
  }
  const fits = listServers().some((s) => {
    const limit = sizeLimitFor(s, siteMaxBytes);
    return !limit || file.size <= limit;
  });
  if (!fits) {
    return { ok: false, message: `This file is ${mb(file.size)} - bigger than every upload server accepts.` };
  }
  return { ok: true, ext };
}

function mb(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(n / (1024 * 1024))} MB`;
}

function csrfToken() {
  const m = (document.cookie || '').match(/(?:^|;\s*)al_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

/**
 * Upload one file to the provider.
 * @returns {Promise<object>} the provider's JSON response (video_id, watch_url, ...)
 */
/**
 * Upload one file to the chosen server.
 * @returns {Promise<object>} provider-native JSON (the server shape-checks it)
 */
export function uploadToProvider(file, { onProgress, onAbort, server } = {}) {
  const chosen = serverInfo(server || currentServer());
  if (chosen.mode === 'direct' && chosen.id === 'gofile') {
    return uploadGofile(file, { onProgress, onAbort });
  }
  if (chosen.mode === 'relay') {
    return uploadViaRelay(file, chosen.id, { onProgress, onAbort });
  }
  return uploadChunked(file, { onProgress, onAbort });
}

/**
 * Upload ONE file to EVERY server at the same time (owner, 2026-11-27:
 * "new videos should be uploaded to all these servers simultaneously").
 * A server whose own size limit is below this file is skipped, and a server
 * that fails never sinks the others: the first successful copy becomes the
 * primary, the rest are recorded as mirrors.
 *
 * @returns {Promise<{primary: {server, name, provider}, results: Array}>}
 */
export function uploadEverywhere(file, { onProgress, onAbort } = {}) {
  const siteMax = Number(providerConfig().siteMaxBytes) || 0;
  const targets = listServers().filter((s) => {
    const limit = sizeLimitFor(s, siteMax);
    return !limit || file.size <= limit;
  });
  if (!targets.length) {
    return Promise.reject(new Error('This file is bigger than every upload server accepts.'));
  }

  const progress = new Map();
  const aborters = [];
  const bump = () => {
    if (!onProgress) return;
    const total = targets.reduce((sum, s) => sum + (progress.get(s.id) || 0), 0);
    onProgress(Math.min(0.99, total / targets.length));
  };
  if (onAbort) {
    onAbort(() => {
      for (const stop of aborters) {
        try { stop(); } catch { /* already finished */ }
      }
    });
  }

  const jobs = targets.map((server) =>
    uploadToProvider(file, {
      server: server.id,
      onProgress: (p) => {
        progress.set(server.id, p);
        bump();
      },
      onAbort: (register) => { aborters.push(register); },
    }).then(
      (provider) => {
        progress.set(server.id, 1);
        bump();
        return { server: server.id, name: server.name, ok: true, playable: server.playable !== false, provider };
      },
      (err) => ({
        server: server.id,
        name: server.name,
        ok: false,
        playable: server.playable !== false,
        error: err && err.message ? err.message : 'Upload failed.',
      })
    )
  );

  return Promise.all(jobs).then((results) => {
    // The primary copy must be one the site's own page can PLAY. AnonMP4 stays
    // first when it works (the catalogue, posters and deletion know it best);
    // then any other playable server; only as a last resort a copy that has to
    // be watched on the provider's own site (Gofile) - so a dead video host
    // never leaves the library with a link that cannot play.
    const primary =
      results.find((r) => r.ok && r.playable && r.server === 'anonmp4') ||
      results.find((r) => r.ok && r.playable) ||
      results.find((r) => r.ok);
    if (!primary) {
      const why = results.map((r) => `${r.name}: ${r.error}`).join(' ');
      throw new Error(`No server accepted the file. ${why}`.trim());
    }
    if (onProgress) onProgress(1);
    return { primary, results };
  });
}

// ---------------------------------------------------------------------------
// Gofile: POST upload.gofile.io/uploadfile (multipart, CORS `*`, guest upload).
// The answer {status:'ok', data:{id,name,size,servers,downloadPage}} goes back
// to our API untouched; the server builds the playable link from it.
// ---------------------------------------------------------------------------
function uploadGofile(file, { onProgress, onAbort } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', 'https://upload.gofile.io/uploadfile', true);
    xhr.responseType = 'text';
    xhr.timeout = 0;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.min(0.99, e.loaded / e.total));
    };
    xhr.onerror = () =>
      reject(new Error('Could not reach Gofile. Check your connection and press Retry.'));
    xhr.onabort = () => reject(Object.assign(new Error('Cancelled.'), { cancelled: true }));
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { data = null; }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.status === 'ok' && data.data && data.data.id) {
        if (onProgress) onProgress(1);
        resolve(data);
        return;
      }
      const message =
        (data && (data.message || (data.error && data.error.message))) ||
        `Gofile rejected the upload (HTTP ${xhr.status}).`;
      reject(new Error(message));
    };

    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
    if (onAbort) onAbort(() => xhr.abort());
  });
}

// ---------------------------------------------------------------------------
// Relay (FileDitch): the provider refuses requests from other websites, so the
// browser sends the raw file to our API, which streams it on to the provider.
// Cloudflare caps one request at 100 MB - the server says the real limit.
// ---------------------------------------------------------------------------
function uploadViaRelay(file, serverId, { onProgress, onAbort } = {}) {
  return new Promise((resolve, reject) => {
    const url =
      `/api/uploads/relay?server=${encodeURIComponent(serverId)}&filename=${encodeURIComponent(file.name)}`;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.responseType = 'text';
    xhr.timeout = 0;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-csrf-token', csrfToken());

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.min(0.99, e.loaded / e.total));
    };
    xhr.onerror = () =>
      reject(new Error(`Could not reach the ${serverId} upload route. Check your connection and press Retry.`));
    xhr.onabort = () => reject(Object.assign(new Error('Cancelled.'), { cancelled: true }));
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { data = null; }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.ok && data.provider) {
        if (onProgress) onProgress(1);
        resolve(data.provider);
        return;
      }
      const message =
        (data && data.error && data.error.message) || `The upload server rejected the file (HTTP ${xhr.status}).`;
      reject(new Error(message));
    };

    xhr.send(file);
    if (onAbort) onAbort(() => xhr.abort());
  });
}

async function uploadChunked(file, { onProgress, onAbort }) {
  if (!file.size) throw new Error('That file is empty - nothing to upload.');

  let node = null;
  try {
    const nodeRes = await post('/uploads/node', { filename: file.name, server: 'anonmp4' });
    node = nodeRes && nodeRes.node;
  } catch (err) {
    if (err instanceof ApiError && err.status >= 400 && err.status < 500) throw err;
    // Our API did answer, and its answer was that the provider refused to
    // open an upload slot. The single-request fallback talks to the SAME
    // provider's upload host, so trying it only wastes the uploader's time:
    // report the provider's own reason straight away.
    if (err instanceof ApiError && err.code === 'provider') throw err;
    node = null;
  }
  if (!node || !node.upload_url) {
    // The single-request fallback sits behind Cloudflare's 100 MB request cap:
    // a big file would upload for hours and then die. Fail fast instead - the
    // chunked path is the ONLY route for large files (3-4 GB included).
    if (file.size > 90 * 1024 * 1024) {
      throw new Error(
        'The chunked upload receiver is unavailable right now, and this file is too big for the single-request path. Please press Retry in a moment.'
      );
    }
    return legacyUpload(file, { onProgress, onAbort });
  }

  if (onProgress) onProgress(0);  await sendChunks(file, node, { onProgress, onAbort });

  // Merged catalogue call (AGENTS §6 option 2): the upload NODE goes to
  // /uploads/record and the SERVER fetches the finished video's details in
  // that same request - one Functions round trip (and one rate-limit consume)
  // less per file than a separate /uploads/node-info call. The old separate
  // call made every file cost TWO tokens of the upload rate limit, so a
  // 30-file batch locked the uploader out with a silent 429 (2026-10-30).
  return { node_id: node.node_id, node_token: node.node_token };
}

// ---------------------------------------------------------------------------
// Chunked transfer: `total` pieces, MAX_PARALLEL in flight, each retried
// up to CHUNK_ATTEMPTS times with a short backoff. Progress is byte-true
// (completed chunks + in-flight bytes), so the bar never lies.
// ---------------------------------------------------------------------------
function sendChunks(file, node, { onProgress, onAbort } = {}) {
  const total = Math.ceil(file.size / CHUNK_SIZE);
  return new Promise((resolve, reject) => {
    let nextIndex = 1; // 1-based, like the provider's own site
    let active = 0;
    let base = 0; // bytes in completed chunks
    let settled = false;
    let cancelled = false;
    let parallel = Math.min(PARALLEL_START, PARALLEL_MAX); // grows/shrinks with the line
    const flight = new Map(); // chunk index -> bytes loaded
    const aborters = new Set();
    const chunkTimes = []; // ms each recent chunk took end-to-end

    const finish = (err) => {
      if (settled) return;
      settled = true;
      for (const abort of aborters) {
        try {
          abort();
        } catch {
          /* ignore */
        }
      }
      aborters.clear();
      if (err) reject(err);
      else resolve();
    };

    const report = () => {
      if (!onProgress) return;
      let live = 0;
      for (const bytes of flight.values()) live += bytes;
      onProgress(Math.min(0.99, (base + live) / file.size));
    };

    if (onAbort) {
      onAbort(() => {
        cancelled = true;
        finish(Object.assign(new Error('Cancelled.'), { cancelled: true }));
      });
    }

    const pump = () => {
      while (!settled && !cancelled && active < parallel && nextIndex <= total) {
        sendChunk(nextIndex++, 0);
      }
      if (!settled && !cancelled && active === 0 && nextIndex > total) finish();
    };

    /** Read the last few chunk times and resize the pipe to the connection. */
    const adapt = () => {
      if (chunkTimes.length < 3) return;
      const recent = chunkTimes.slice(-6);
      const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
      if (avg < 2500 && parallel < PARALLEL_MAX && !settled && !cancelled) {
        parallel += 1; // the line is keeping up: give it more at once
        chunkTimes.length = 0;
        pump();
      } else if (avg > 9000 && parallel > PARALLEL_MIN) {
        parallel -= 1; // struggling: fewer pieces in flight
        chunkTimes.length = 0;
      }
    };

    function sendChunk(index, attempt) {
      active += 1;
      flight.set(index, 0);
      const chunkStarted = performance.now();

      const start = (index - 1) * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const blob = file.slice(start, end);

      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      aborters.add(abort);

      const url = new URL(node.upload_url);
      url.search = new URLSearchParams({
        file_id: node.node_token,
        chunkIndex: String(index),
        totalChunks: String(total),
        filename: file.name,
      }).toString();

      // No fixed XHR deadline: the idle timer below is the real watchdog.
      let idleTimer = null;
      let stalled = false;
      const clearIdle = () => {
        if (idleTimer != null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const touchIdle = () => {
        clearIdle();
        idleTimer = setTimeout(() => {
          if (settled || cancelled) return;
          stalled = true;
          try {
            xhr.abort();
          } catch {
            /* ignore */
          }
        }, IDLE_LIMIT_MS);
      };

      try {
        xhr.open('POST', url.toString(), true);
        xhr.responseType = 'text';
        xhr.timeout = 0; // deadline handled by the idle watchdog above
        xhr.setRequestHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.name)}"`);
        xhr.setRequestHeader('Content-Range', `bytes ${start}-${end - 1}/${file.size}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-Uploading-Mode', 'parallel');
      } catch (err) {
        aborters.delete(abort);
        active -= 1;
        flight.delete(index);
        finish(new Error(`Could not start chunk ${index}/${total}: ${err && err.message}`));
        return;
      }

      const retryLater = (message) => {
        clearIdle();
        aborters.delete(abort);
        flight.delete(index);
        active -= 1;
        if (attempt + 1 >= CHUNK_ATTEMPTS) {
          finish(new Error(`${message} (chunk ${index} of ${total})`));
          return;
        }
        setTimeout(() => {
          if (settled || cancelled) return;
          sendChunk(index, attempt + 1);
        }, Math.min(8000, 1000 * 2 ** attempt));
        pump();
      };

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          flight.set(index, e.loaded);
          report();
          touchIdle(); // bytes are moving - the upload is healthy, however slow
        }
      };
      xhr.onerror = () => retryLater('Connection to the upload server dropped');
      xhr.ontimeout = () => retryLater('The upload server stopped answering');
      xhr.onabort = () => {
        clearIdle();
        aborters.delete(abort);
        // Our own idle watchdog fired: the receiver took the bytes but stopped
        // consuming them. Queue the piece again - do NOT fail the file yet.
        if (stalled && !settled && !cancelled) {
          retryLater('The upload stalled (no data moved for a moment)');
        }
        // Otherwise only reached when the queue itself was cancelled
        // (finish() ran first).
      };
      xhr.onload = () => {
        clearIdle();
        aborters.delete(abort);
        if (cancelled) return;
        if (xhr.status >= 200 && xhr.status < 300) {
          flight.delete(index);
          base += end - start;
          active -= 1;
          chunkTimes.push(performance.now() - chunkStarted);
          if (chunkTimes.length > 12) chunkTimes.shift();
          report();
          adapt();
          pump();
          return;
        }
        const text = (xhr.responseText || '').slice(0, 300);
        const message = /<html/i.test(text)
          ? `The upload server answered HTTP ${xhr.status}`
          : `Chunk ${index} was rejected (HTTP ${xhr.status})`;
        retryLater(message);
      };

      xhr.send(blob);
      touchIdle(); // a receiver that accepts nothing at all also counts as stalled
    }

    report();
    pump();
  });
}

// ---------------------------------------------------------------------------
// Legacy single-request upload, kept as a fallback when our own API cannot
// hand out a node (it still works below Cloudflare's 100 MB cap).
// ---------------------------------------------------------------------------
function legacyUpload(file, { onProgress, onAbort } = {}) {
  const { uploadUrl } = providerConfig();
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', uploadUrl, true);
    xhr.responseType = 'text';
    xhr.withCredentials = false;
    xhr.timeout = 30 * 60 * 1000;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress((e.loaded / e.total) * 0.95);
    };
    xhr.onerror = () =>
      reject(new Error(`Could not reach the video provider (${new URL(uploadUrl).host}). Check your connection and press Retry.`));
    xhr.ontimeout = () => reject(new Error('The upload to the provider timed out after 30 minutes. Press Retry to start again.'));
    xhr.onabort = () => reject(Object.assign(new Error('Cancelled.'), { cancelled: true }));
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.success !== false && data.video_id) {
        resolve(data);
        return;
      }
      const message =
        (data && data.error && data.error.message) ||
        (data && data.message) ||
        `The provider rejected the upload (HTTP ${xhr.status}).`;
      reject(new Error(message));
    };

    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
    if (onAbort) onAbort(() => xhr.abort());
  });
}

/** Client-generated idempotency key: retrying the metadata call is safe. */
export function newIdempotencyKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function recordSingleUpload({ provider, file, idempotencyKey, albumId, server, mirrors }) {
  const payload = {
    filename: file.name,
    file_size: file.size,
    mime_type: file.type || null,
    idempotency_key: idempotencyKey,
    album_id: albumId,
    server: serverInfo(server || currentServer()).id,
    // The same file on the other servers (uploaded at the same time).
    mirrors: Array.isArray(mirrors) ? mirrors : [],
  };
  // The chunked flow hands over the upload NODE; the server then asks the
  // provider for the finished video inside this same request (merged - saves
  // a round trip and a rate-limit consume). The legacy single-request
  // fallback still sends the provider payload it already holds.
  if (provider && provider.node_id && provider.node_token) {
    payload.node_id = provider.node_id;
    payload.node_token = provider.node_token;
  } else {
    payload.provider = provider;
  }
  // { video, duplicate? } - a duplicate carries the row already in the
  // catalogue, so the caller shows it instead of an error.
  return (await post('/uploads/record', payload)) || null;
}
