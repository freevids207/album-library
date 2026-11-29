// provider.js - the ONE adapter for AnonMP4.
// Everything the site knows about the provider goes through this file, so an
// endpoint can be corrected in one place (public/js/provider.js mirrors it for
// the browser side of the upload).

import { PROVIDER_DEFAULT_UPLOAD_URL, PROVIDER_DEFAULT_DOCS_URL, providerUploadUrl, providerDocsUrl, providerNodeUrl } from './config.js';
import { aesDecrypt } from './crypto.js';

export const providerConfig = {
  uploadUrl: PROVIDER_DEFAULT_UPLOAD_URL,
  docsUrl: PROVIDER_DEFAULT_DOCS_URL,
};

// ---------------------------------------------------------------------------
// Upload servers ("providers"). The site used to be hard-wired to AnonMP4;
// each entry below is a different free file host, with the route its own API
// allows:
//   chunked -> our API hands out a node, the browser streams 2 MB pieces
//              straight to the provider (AnonMP4).
//   direct  -> the browser uploads straight to the provider (its CORS is `*`).
//   relay   -> the provider refuses browser uploads (CORS, size cap, or the
//              provider's API requires credentials), so the file passes
//              through our server (Cloudflare caps one request at 100 MB).
//
// VERIFIED live 2026-11-28:
//   Gofile: OPTIONS/POST answer `Access-Control-Allow-Origin: *`, a guest
//     upload returns {status:'ok', data:{id,name,servers,downloadPage,size}}.
//   FileDitch: a browser POST is refused with "requests from other websites
//     are not allowed" (so direct is impossible), and its API currently says
//     "Uploads closed until further notice." - the relay passes that message on.
// ---------------------------------------------------------------------------
export const SERVERS = [
  {
    id: 'anonmp4',
    name: 'AnonMP4',
    mode: 'chunked',
    // playable: the site's own player can play this server's file directly.
    // Gofile is the only server that cannot: its file links bounce to a web
    // page that refuses to be embedded, so it is a download/link-out copy.
    playable: true,
    max_file_bytes: 20 * 1024 ** 3,
    note: 'The original server. Large files (no fixed size limit), streamed in 2 MB pieces straight from your browser.',
    docs_url: PROVIDER_DEFAULT_DOCS_URL,
  },
  {
    id: 'gofile',
    name: 'Gofile',
    mode: 'direct',
    playable: false,
    max_file_bytes: 20 * 1024 ** 3,
    note: 'Uploads go straight from your browser to Gofile. No account needed. Gofile refuses to be embedded, so its copies open on Gofile\u2019s own site.',
    docs_url: 'https://gofile.io/api',
  },
  {
    id: 'fileditch',
    name: 'FileDitch',
    mode: 'relay',
    playable: true,
    // 90 MB, not more: FileDitch refuses browser uploads, so the file passes
    // through our own Worker, and Cloudflare cuts any request above 100 MB.
    max_file_bytes: 90 * 1024 * 1024,
    note: 'Files pass through our server, so 90 MB is the maximum. FileDitch currently reports that uploads are closed.',
    docs_url: 'https://new.fileditch.com/api.html',
  },
  {
    id: 'catbox',
    name: 'Catbox',
    mode: 'relay',
    playable: true,
    // Catbox itself takes 200 MB, but the file passes through our own Worker
    // and Cloudflare cuts any request above 100 MB, so 90 MB is the ceiling -
    // exactly like FileDitch, which this replaces while its uploads are shut.
    max_file_bytes: 90 * 1024 * 1024,
    note: 'Files pass through our server, so 90 MB is the maximum. The file stays on Catbox (no account needed) and plays right here.',
    docs_url: 'https://catbox.moe/tools.php',
  },
  // ---------------------------------------------------------------------------
  // Mixdrop (ul.mixdrop.ag/api): requires an account + API email+key for every
  // upload, and the upload endpoint (POST multipart/form-data) sends no CORS
  // headers - a browser on our origin cannot call it directly at all. Both of
  // those mean this site MUST hold the credentials and relay every file through
  // itself (exactly like FileDitch / Catbox). Until the owner puts real API
  // credentials into the Mixdrop settings, this server is a documented but
  // disabled option: uploadViaRelay() returns a clear "credentials not
  // configured" message rather than a confusing provider error.
  //
  // Verified from the live API docs (mixdrop.ag/api, fetched 2026-11-28):
  //   - Upload: POST ul.mixdrop.ag/api  (multipart/form-data)
  //     Required params: email, key, file  (folder optional)
  //     Response:  { success:true, result:{ fileref, url, embedurl } }
  //     Embed URL (result.embedurl) is streamable; the file link (result.url)
  //       is a direct download - both host on *.mixdrop.ag / domain.co.
  //     Rate: 10 requests/second max.
  //     Retention: files deleted after 60 days of inactivity.
  //   - Remote upload: GET api.mixdrop.ag/remoteupload?email=&key=&url=&folder=
  //     (same email+key, one-shot, returns the same fileref/url/embedurl).
  //   - File info: GET api.mixdrop.ag/fileinfo2?email=&key=&ref[]=...
  //     Returns size, duration, isvideo, thumbnail, status, url, embedurl.
  //
  // Bulk uploads are NOT allowed: email+key are account-bound, no anonymous
  // uploads endpoint exists, and no public guest credentials are published.
  // ---------------------------------------------------------------------------
  {
    id: 'mixdrop',
    name: 'Mixdrop',
    mode: 'relay',
    playable: true,
    // Mixdrop's own limit is undocumented / effectively unbounded, but the
    // file still passes through THIS server, so Cloudflare's 100 MB cap
    // applies before the file ever leaves us. The real ceiling is whatever
    // the owner sets via upload_servers / max_file_bytes.
    max_file_bytes: 90 * 1024 * 1024,
    note: 'Files pass through our server, so 90 MB is the maximum. Mixdrop requires an account and API email+key to upload - those credentials must be stored by the site owner before this server can be used.',
    docs_url: 'https://mixdrop.ag/api',
  },
  // ---------------------------------------------------------------------------
  // Netu.tv (netu.tv / netu.to): requires registration + a user_token (user_hash)
  // for its API. The upload flow is three server-side steps and the upload
  // server endpoint (file_uploader.php) is on a per-session server
  // (cX.netu.tv/flv/api/actions/file_uploader.php) with no CORS headers - a
  // browser cannot call it from our origin. So this site MUST hold the
  // user_token and relay every file through itself.
  //
  // Verified from the live API docs (netu.tv/view_page.php?pid=10, fetched
  // 2026-11-28):
  //   Step 1 - GET netu.tv/plugins/cb_multiserver/api/get_upload_server.php
  //            ?user_hash=<token>  -> { upload_server, hash, time_hash, userid,
  //            key_hash, upload_server_remote }
  //   Step 2 - POST <upload_server>  (multipart: Filedata + hash + time_hash +
  //            userid + key_hash + upload=1)  -> { success:"yes", file_name }
  //   Step 3 - POST netu.tv/actions/file_uploader.php
  //            (insertVideo=1, title, server, user_hash, file_name)  ->
  //            { successful, vid, videokey, video_link, embed_code }
  //   video_link is a direct file URL on a waaw.to / hqq.tv style host;
  //   embed_code is an inline player - both are streamable.
  //
  // Requirement: user_token from a registered account. No anonymous / guest
  // upload endpoint exists. Files keep until the account deletes them.
  // ---------------------------------------------------------------------------
  {
    id: 'netu',
    name: 'Netu',
    mode: 'relay',
    playable: true,
    // Netu's own limit is undocumented; the file still passes through THIS
    // server, so Cloudflare's 100 MB cap applies first.
    max_file_bytes: 90 * 1024 * 1024,
    note: 'Files pass through our server, so 90 MB is the maximum. Netu requires a registered account and user_token to upload - that token must be stored by the site owner before this server can be used.',
    docs_url: 'https://netu.tv/view_page.php?pid=10',
  },
];

export function normalizeServerId(value) {
  const id = String(value || '').trim().toLowerCase();
  return SERVERS.some((s) => s.id === id) ? id : 'anonmp4';
}

export function serverById(value) {
  const id = normalizeServerId(value);
  return SERVERS.find((s) => s.id === id) || SERVERS[0];
}

/** Public description of every server (safe to hand to the browser). */
export function publicServers() {
  return SERVERS.map((s) => ({ ...s }));
}

/**
 * The servers the site owner has switched ON (setting `upload_servers`, a
 * comma-separated list). An empty/missing setting means "every server", so
 * an existing database keeps working untouched. The owner can turn one off
 * to halve the uploader's bandwidth without a deploy.
 */
export function enabledServers(settings) {
  const raw = String((settings && settings.upload_servers) || '').trim();
  if (!raw) return publicServers();
  const wanted = new Set(
    raw.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean)
  );
  return publicServers().filter((s) => wanted.has(s.id));
}

/** May new uploads go to this server right now? */
export function isServerEnabled(settings, serverId) {
  const id = normalizeServerId(serverId);
  return enabledServers(settings).some((s) => s.id === id);
}

/** Hosts a provider may return a link on (nothing else is ever accepted). */
const SERVER_HOST_SUFFIXES = {
  anonmp4: ['.anonmp4.to', '.anonmp4.art', '.anonmp4api.xyz'],
  gofile: ['.gofile.io', 'gofile.io'],
  fileditch: ['.fileditchvids.st', '.fileditchfiles.st', '.itsfileditchfiles.st', '.fileditchfiles.me'],
  catbox: ['.catbox.moe', 'catbox.moe'],
  mixdrop: ['.mixdrop.ag', '.mixdrop.co', '.mixdrop.cc', 'domain.co', 'mixdrop.ag', 'mixdrop.co'],
  netu: ['.netu.tv', '.waaw.to', '.hqq.tv', '.netu.to', 'netu.tv', 'waaw.to', 'hqq.tv'],
};

function safeHttpsUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Is `url` one of this server's own addresses? Used when a person edits an
 * existing video's links (add / replace a mirror): only the server's own
 * pages are accepted, so a typo can never inject a third-party address.
 */
export function isAllowedProviderUrl(serverId, url) {
  const clean = safeHttpsUrl(url);
  return Boolean(clean) && hostAllowed(clean, normalizeServerId(serverId));
}

function hostAllowed(url, serverId) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    const list = SERVER_HOST_SUFFIXES[serverId] || [];
    return list.some((suffix) => host === suffix.replace(/^\./, '') || host.endsWith(suffix));
  } catch {
    return false;
  }
}

/** Fields we accept from the browser after a successful provider upload. */
const ALLOWED_KEYS = new Set([
  'video_id',
  'title',
  'thumbnail',
  'watch_url',
  'embed_url',
  'delete_url',
  'upload_date',
  'message',
  'duration',
  'privacy_type',
  'status',
  'file_size',
]);

/**
 * Shape check on a provider's upload response - never trust the browser
 * blindly. `serverId` picks the parser; AnonMP4 is the default so every old
 * call site keeps working unchanged.
 */
export function sanitizeProviderPayload(raw, serverId = 'anonmp4') {
  const server = normalizeServerId(serverId);
  if (server === 'gofile') return sanitizeGofilePayload(raw);
  if (server === 'fileditch') return sanitizeFileditchPayload(raw);
  if (server === 'catbox') return sanitizeCatboxPayload(raw);
  if (server === 'mixdrop') return sanitizeMixdropPayload(raw);
  if (server === 'netu') return sanitizeNetuPayload(raw);
  return sanitizeAnonmp4Payload(raw);
}

function sanitizeAnonmp4Payload(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'Provider response was empty.' };
  const out = {};
  for (const key of Object.keys(raw)) {
    if (ALLOWED_KEYS.has(key)) {
      const v = raw[key];
      if (typeof v === 'string') out[key] = v.slice(0, 2048);
      else if (typeof v === 'number') out[key] = v;
    }
  }
  const id = out.video_id;
  if (!id || typeof id !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
    return { ok: false, message: 'Provider did not return a usable video id.' };
  }
  const watch = out.watch_url;
  if (!watch || !/^https:\/\//i.test(watch)) {
    return { ok: false, message: 'Provider did not return a usable watch URL.' };
  }
  let watchUrl;
  try {
    watchUrl = new URL(watch);
  } catch {
    return { ok: false, message: 'Provider returned a malformed watch URL.' };
  }
  // Never allow an arbitrary scheme or a javascript: URL into the catalogue.
  if (watchUrl.protocol !== 'https:') return { ok: false, message: 'Provider URL must be https.' };

  const safeHttps = (value) => {
    if (!value) return null;
    try {
      const u = new URL(value);
      return u.protocol === 'https:' ? u.toString() : null;
    } catch {
      return null;
    }
  };

  return {
    ok: true,
    data: {
      video_id: id,
      title: (out.title || '').slice(0, 200),
      thumbnail: safeHttps(out.thumbnail),
      watch_url: watchUrl.toString(),
      embed_url: safeHttps(out.embed_url),
      delete_url: safeHttps(out.delete_url),
      upload_date: out.upload_date || null,
      duration: out.duration || null,
      message: out.message || null,
      file_size: typeof out.file_size === 'number' && out.file_size > 0 ? Math.floor(out.file_size) : null,
    },
  };
}

/**
 * FileDitch: POST/PUT new.fileditch.com/upload.php answers
 * { success, url, filename, size }. The URL is a direct file link; its path
 * carries a 20-character folder that serves as the provider id.
 */
function sanitizeFileditchPayload(raw) {
  let body = raw && typeof raw === 'object' ? raw : null;
  // The relay hands over its own envelope; accept {provider:{...}} too.
  if (body && body.provider && typeof body.provider === 'object') body = body.provider;
  if (!body) return { ok: false, message: 'FileDitch response was empty.' };
  if (body.success === false) {
    return { ok: false, message: body.error || 'FileDitch rejected the upload.' };
  }
  const url = safeHttpsUrl(body.url);
  if (!url || !hostAllowed(url, 'fileditch')) {
    return { ok: false, message: 'FileDitch did not return a usable file link.' };
  }
  let folder = '';
  try {
    const segs = new URL(url).pathname.split('/').filter(Boolean);
    folder = segs.length >= 2 ? segs[segs.length - 2] : '';
  } catch {
    folder = '';
  }
  let id;
  if (/^[A-Za-z0-9]{6,32}$/.test(folder)) {
    id = `fd${folder}`.slice(0, 64);
  } else {
    let h = 5381;
    for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0;
    id = `fd${h.toString(36)}${url.length.toString(36)}`.slice(0, 64);
  }
  return {
    ok: true,
    data: {
      video_id: id,
      title: String(body.filename || '').slice(0, 200),
      thumbnail: null,
      watch_url: url,
      embed_url: null,
      delete_url: null,
      upload_date: new Date().toISOString(),
      duration: null,
      message: null,
      file_size: Number(body.size) > 0 ? Math.floor(Number(body.size)) : null,
    },
  };
}

/**
 * Gofile: POST upload.gofile.io/uploadfile answers
 * { status:'ok', data:{ id, name, size, servers:[...], downloadPage } }.
 * The playable link is https://<server>.gofile.io/download/<id>/<name>; the
 * download page is kept as the embed/link-out URL.
 */
/**
 * Catbox: POST catbox.moe/user/api.php answers a SINGLE LINE of plain text -
 * the file's own direct link (https://files.catbox.moe/<id>.mp4), or a short
 * error sentence. The relay already has that line; the browser only ever sees
 * the sanitized object below.
 */
function sanitizeCatboxPayload(raw) {
  let body = raw && typeof raw === 'object' ? raw : null;
  // The relay hands over its own envelope; accept {provider:{...}} too.
  if (body && body.provider && typeof body.provider === 'object') body = body.provider;
  const candidate = typeof raw === 'string'
    ? raw
    : (body && (body.url || body.watch_url || body.file_url)) || '';
  const firstLine = String(candidate).trim().split(/\s+/)[0];
  if (!firstLine) return { ok: false, message: 'Catbox response was empty.' };
  if (/^(error|failed|invalid)/i.test(firstLine)) {
    return { ok: false, message: `Catbox rejected the upload: ${firstLine.slice(0, 160)}` };
  }
  const url = safeHttpsUrl(firstLine);
  if (!url || !hostAllowed(url, 'catbox')) {
    return { ok: false, message: 'Catbox did not return a usable file link.' };
  }
  // https://files.catbox.moe/<id>.mp4 - the id names the stored file.
  let id = '';
  try {
    id = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
  } catch {
    id = '';
  }
  const clean = id.replace(/[^A-Za-z0-9]/g, '');
  return {
    ok: true,
    data: {
      video_id: `cb${clean || Date.now().toString(36)}`.slice(0, 64),
      title: String((body && body.filename) || '').slice(0, 200),
      thumbnail: null,
      watch_url: url,
      // A Catbox link IS the file, so the player can stream it directly.
      embed_url: null,
      download_url: url,
      delete_url: null,
      upload_date: new Date().toISOString(),
      duration: null,
      message: null,
      file_size: Number(body && body.size) > 0 ? Math.floor(Number(body.size)) : null,
    },
  };
}

function sanitizeGofilePayload(raw) {
  const body = raw && typeof raw === 'object' ? raw : null;
  if (!body) return { ok: false, message: 'Gofile response was empty.' };
  if (body.status && body.status !== 'ok') {
    return { ok: false, message: body.message || 'Gofile rejected the upload.' };
  }
  const d = body.data && typeof body.data === 'object' ? body.data : body;
  const id = String(d.id || '').trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) {
    return { ok: false, message: 'Gofile did not return a usable file id.' };
  }
  const name = String(d.name || '').trim().slice(0, 200) || 'video.mp4';
  const server = (Array.isArray(d.servers) && d.servers[0]) || '';
  if (!/^[a-z0-9-]{3,40}$/.test(String(server))) {
    return { ok: false, message: 'Gofile did not return a download server.' };
  }
  const watch = safeHttpsUrl(`https://${server}.gofile.io/download/${encodeURIComponent(id)}/${encodeURIComponent(name)}`);
  if (!watch || !hostAllowed(watch, 'gofile')) {
    return { ok: false, message: 'Gofile returned a malformed download link.' };
  }
  const page = safeHttpsUrl(d.downloadPage) || null;
  return {
    ok: true,
    data: {
      video_id: id,
      title: name,
      thumbnail: null,
      watch_url: watch,
      embed_url: page && hostAllowed(page, 'gofile') ? page : null,
      delete_url: null,
      upload_date: new Date().toISOString(),
      duration: null,
      message: null,
      file_size: Number(d.size) > 0 ? Math.floor(Number(d.size)) : null,
    },
  };
}

/**
 * Mixdrop: POST ul.mixdrop.ag/api answers { success:true, result:{ fileref,
 * url, embedurl } } for a successful upload. `url` is a direct file link
 * (https://domain.co/f/<fileref>); `embedurl` is the playable embed URL
 * (https://domain.co/e/<fileref>). Both are on mixdrop hostnames. The relay
 * wraps the file in multipart/form-data with email + key from settings, so the
 * browser never sees those credentials.
 */
function sanitizeMixdropPayload(raw) {
  let body = raw && typeof raw === 'object' ? raw : null;
  // The relay hands over its own envelope; accept {provider:{...}} too.
  if (body && body.provider && typeof body.provider === 'object') body = body.provider;
  if (!body) return { ok: false, message: 'Mixdrop response was empty.' };
  if (!body.success || body.success !== true) {
    return { ok: false, message: body.message || body.error || 'Mixdrop rejected the upload.' };
  }
  const r = body.result && typeof body.result === 'object' ? body.result : null;
  if (!r) return { ok: false, message: 'Mixdrop returned a malformed result.' };
  const ref = String(r.fileref || '').trim();
  if (!ref) return { ok: false, message: 'Mixdrop did not return a file reference.' };
  // The direct file URL: https://domain.co/f/<fileref> (or whatever r.url says)
  const watchRaw = typeof r.url === 'string' ? r.url.trim() : '';
  const watch = safeHttpsUrl(watchRaw) || safeHttpsUrl(`https://domain.co/f/${encodeURIComponent(ref)}`);
  if (!watch || !hostAllowed(watch, 'mixdrop')) {
    return { ok: false, message: 'Mixdrop did not return a usable file link.' };
  }
  // The playable embed URL: https://domain.co/e/<fileref> (or whatever embedurl says)
  const embedRaw = typeof r.embedurl === 'string' ? r.embedurl.trim() : '';
  const embed = safeHttpsUrl(embedRaw) || safeHttpsUrl(`https://domain.co/e/${encodeURIComponent(ref)}`);
  return {
    ok: true,
    data: {
      video_id: `md${ref}`.slice(0, 64),
      title: String((r.title || r.fileref || '')).slice(0, 200),
      thumbnail: null,
      watch_url: watch,
      // The embed URL is the playable one if it is on a mixdrop host.
      embed_url: hostAllowed(embed || '', 'mixdrop') ? embed : null,
      delete_url: null,
      upload_date: new Date().toISOString(),
      duration: null,
      message: null,
      file_size: Number(r.size) > 0 ? Math.floor(Number(r.size)) : null,
    },
  };
}

/**
 * Netu: three-step server-side upload is performed by uploadViaRelay() below
 * (its netu branch), so the relay function produces the final sanitized payload
 * directly and this function is kept as a backward-compatible shape checker for
 * any stash/stub payloads (e.g. tests or race conditions). A real Netu upload
 * answer looks like:
 *   { successful:true, vid:..., videokey:..., video_link:..., embed_code:... }
 * video_link is the direct file URL (on waaw.to / hqq.tv style hosts) and is
 * the watch URL; embed_code is the HTML player (not stored as a URL).
 */
function sanitizeNetuPayload(raw) {
  let body = raw && typeof raw === 'object' ? raw : null;
  if (body && body.provider && typeof body.provider === 'object') body = body.provider;
  if (!body) return { ok: false, message: 'Netu response was empty.' };
  if (!body.successful || body.successful !== true) {
    return { ok: false, message: body.error || 'Netu rejected the upload.' };
  }
  const vid = String(body.vid || '').trim();
  if (!vid) return { ok: false, message: 'Netu did not return a video id.' };
  const videoLink = typeof body.video_link === 'string' ? body.video_link.trim() : '';
  const watch = safeHttpsUrl(videoLink);
  if (!watch || !hostAllowed(watch, 'netu')) {
    return { ok: false, message: 'Netu did not return a usable video link.' };
  }
  return {
    ok: true,
    data: {
      video_id: String(body.videokey || vid || '').slice(0, 64),
      title: String((body.title || 'Video')).slice(0, 200),
      thumbnail: null,
      watch_url: watch,
      // Netu's embed_code is an HTML snippet, not a URL - store the video link
      // as the playable URL instead.
      embed_url: null,
      delete_url: null,
    },
  };
}

/**
 * Is this a REAL poster frame? The provider hands back a generic
 * `processing.png` until the video is processed (seen live 2026-10-30 on
 * video 378), while GET /info/{id} returns the actual frame - verified with a
 * 720x405 JPEG, HTTP 200. Placeholder URLs must never count as thumbnails.
 */
export function isRealThumbnail(url) {
  return (
    typeof url === 'string' &&
    /^https:\/\//i.test(url) &&
    !/processing\.(png|jpe?g|webp)([?#]|$)/i.test(url)
  );
}

/**
 * Prefer the candidate thumbnail; if it is only the processing placeholder,
 * ask GET /info/{id} once for the real frame. Never throws and never blocks a
 * successful upload - the placeholder stays if the provider cannot answer.
 */
export async function resolveThumbnail(videoId, candidate, env, serverId = 'anonmp4') {
  if (isRealThumbnail(candidate)) return candidate;
  // Only AnonMP4 exposes GET /info/{id}; other hosts never had a poster to ask for.
  if (normalizeServerId(serverId) !== 'anonmp4') return candidate || null;
  const info = await fetchInfo(videoId, env);
  if (info && isRealThumbnail(info.thumbnail)) return info.thumbnail;
  return candidate || null;
}

/** Optional re-check against GET /info/{id}. Never required: Phase 0 showed it failing. */
export async function fetchInfo(videoId, env) {
  try {
    const base = new URL(providerUploadUrl(env));
    const infoUrl = `${base.origin}/info/${encodeURIComponent(videoId)}`;
    const res = await fetch(infoUrl, { method: 'GET', headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const body = await res.json();
    if (!body || body.success === false) return null;
    return sanitizeProviderPayload({ ...body, video_id: videoId });
  } catch {
    return null;
  }
}

/**
 * Permanent deletion: decrypt the stored delete URL server-side and call it.
 * Returns { attempted, ok, status, message }. It NEVER claims success without
 * the provider answering.
 *
 * @param {string} encryptedDeleteUrl - the AES-encrypted stored deletion token.
 * @param {object} env - the Worker environment (env vars + bindings).
 */
export async function deleteRemoteVideo(encryptedDeleteUrl, env) {
  if (!encryptedDeleteUrl) {
    return { attempted: false, ok: false, message: 'No provider deletion token is stored for this video.' };
  }
  let deleteUrl;
  try {
    deleteUrl = await aesDecrypt(encryptedDeleteUrl, env.PROVIDER_SECRET_KEY);
  } catch {
    return { attempted: false, ok: false, message: 'Stored deletion token could not be decrypted.' };
  }
  let parsed;
  try {
    parsed = new URL(deleteUrl);
  } catch {
    return { attempted: false, ok: false, message: 'Stored deletion token is not a URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { attempted: false, ok: false, message: 'Stored deletion token is not an https URL.' };
  }
  try {
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      headers: { accept: 'application/json, text/html;q=0.9, */*;q=0.8' },
    });
    const text = await res.text().catch(() => '');
    const snippet = text.slice(0, 500);
    const looksFailed = /"success"\s*:\s*false|"error"|not found|invalid/i.test(snippet);
    const ok = res.ok && !looksFailed;
    return {
      attempted: true,
      ok,
      status: res.status,
      message: ok ? 'Provider accepted the deletion request.' : `Provider answered HTTP ${res.status}.`,
      // Kept only in the deletion_tasks row for retry decisions; never returned
      // to a client and never containing the token itself.
      response: snippet,
    };
  } catch (err) {
    return { attempted: true, ok: false, status: 0, message: `Provider unreachable: ${err && err.message}` };
  }
}

export { providerUploadUrl, providerDocsUrl, providerNodeUrl };

// ---------------------------------------------------------------------------
// Mixdrop relay upload.
//
// The file is streamed through this Worker unchanged; the worker adds the
// account-bound email + key the owner stored in env (from Pages secrets /
// .dev.vars) into a multipart/form-data frame and posts it to ul.mixdrop.ag/api.
// The provider answers JSON {success:true, result:{fileref, url, embedurl}} and
// this function returns the same shape as relayUploadToProvider().
// ---------------------------------------------------------------------------
async function mixdropUpload(request, filename, env) {
  const email = String((env.MIXDROP_EMAIL || '').trim());
  const key = String((env.MIXDROP_KEY || '').trim());
  if (!email || !key) {
    return {
      ok: false,
      status: 503,
      message: 'Mixdrop is not configured yet. The site owner must set the Mixdrop email and API key before this server can be used.',
    };
  }

  const safeName = String(filename || 'video').slice(0, 200);
  const len = Number(request.headers.get('content-length') || 0);
  if (!Number.isFinite(len) || len <= 0) {
    return { ok: false, status: 411, message: 'The file size could not be read. Please try again.' };
  }
  const limit = serverById('mixdrop').max_file_bytes;
  if (limit && len > limit) {
    return {
      ok: false,
      status: 413,
      message: `Mixdrop accepts at most ${Math.round(limit / (1024 * 1024))} MB through this site. Pick another server for a bigger file.`,
    };
  }

  const boundary = '----albumlibraryrelay';
  const parts = catboxMultipartParts(safeName, boundary);

  const headBuf = new TextEncoder().encode(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="email"\r\n\r\n${encodeURIComponent(email)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="key"\r\n\r\n${encodeURIComponent(key)}\r\n` +
    parts.head,
  );

  const tailBuf = new TextEncoder().encode(parts.tail);

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  (async () => {
    await writer.write(headBuf);
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.write(tailBuf);
    await writer.close();
  })().catch(() => {
    writer.abort().catch(() => {});
  });

  const bodyLen = len + headBuf.byteLength + tailBuf.byteLength;

  let res;
  try {
    res = await fetch('https://ul.mixdrop.ag/api', {
      method: 'POST',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(bodyLen),
        accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
        'user-agent': 'Mozilla/5.0 (compatible; AlbumLibrary/1.0)',
      },
      body: readable,
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
  } catch (err) {
    return { ok: false, status: 502, message: `Mixdrop could not be reached (${err && err.name}). Try again.` };
  }

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const raw = text ? text.slice(0, 200) : `HTTP ${res.status}`;
    return { ok: false, status: 502, message: `Mixdrop did not accept the upload (HTTP ${res.status}). Try again.` };
  }

  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  const sanitized = sanitizeMixdropPayload(parsed || text);
  if (!sanitized.ok) {
    return {
      ok: false,
      status: 502,
      message: sanitized.message,
    };
  }
  return { ok: true, data: sanitized.data, raw: { url: sanitized.data.watch_url, filename: safeName, size: len } };
}

// ---------------------------------------------------------------------------
// Relay uploads (FileDitch).
//
// FileDitch answers a browser POST with "requests from other websites are not
// allowed", so its API can only be called by a server. The browser streams the
// file to this Worker and the Worker streams it on, unchanged, with the
// body's real Content-Length. Cloudflare limits one request to 100 MB, so the
// server's own max_file_bytes (90 MB) is enforced BEFORE anything is sent.
// ---------------------------------------------------------------------------
const RELAY_TARGETS = {
  fileditch: { url: 'https://new.fileditch.com/upload.php', label: 'FileDitch', multipart: false },
  // Catbox is the replacement while FileDitch's uploads are closed: permanent,
  // no account, and its link is the video file itself (Content-Type video/mp4,
  // HTTP 206 range, Access-Control-Allow-Origin: *, verified live 2026-11-27).
  // Its API wants a multipart body, so the file is framed on the way through.
  catbox: { url: 'https://catbox.moe/user/api.php', label: 'Catbox', multipart: true },
  // Mixdrop: POST ul.mixdrop.ag/api (multipart/form-data, no CORS from a
  // browser, requires account API email+key). The file passes through our
  // Worker, and the credentials (email, key) are read from settings at relay
  // time. 10 req/sec max on the provider side; files vanish after 60 days of
  // inactivity. The provider answers JSON {"success":true,"result":{"fileref",
  // "url","embedurl"}} - url is a direct file link, embedurl is the playable
  // embed URL; both are on mixdrop hostnames (*.mixdrop.ag / domain.co).
  mixdrop: { url: 'https://ul.mixdrop.ag/api', label: 'Mixdrop', multipart: true },
  netu: { url: 'https://netu.tv/plugins/cb_multiserver/api/get_upload_server.php', label: 'Netu', multipart: false },

};

/** The multipart head/tail wrapped around a relayed file for a server that
 *  only accepts a form upload (Catbox). Exported so a test can pin the framing. */
export function catboxMultipartParts(safeName, boundary) {
  const name = String(safeName || 'video').replace(/["\r\n]/g, '_').slice(0, 200);
  return {
    head:
      `--${boundary}\r\nContent-Disposition: form-data; name="reqtype"\r\n\r\nfileupload\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="fileToUpload"; filename="${name}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
    tail: `\r\n--${boundary}--\r\n`,
  };
}

/** Frame a request body as multipart WITHOUT buffering the file in memory. */
function multipartStream(fileBody, parts) {
  const enc = new TextEncoder();
  const head = enc.encode(parts.head);
  const tail = enc.encode(parts.tail);
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  (async () => {
    await writer.write(head);
    const reader = fileBody.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.write(tail);
    await writer.close();
  })().catch(() => {
    writer.abort().catch(() => {});
  });
  return { stream: readable, extraBytes: head.byteLength + tail.byteLength };
}

export function isRelayServer(serverId) {
  return Boolean(RELAY_TARGETS[normalizeServerId(serverId)]);
}

/**
 * @returns {{ok: true, data: object} | {ok: false, status: number, message: string}}
 */
export async function relayUploadToProvider(serverId, request, filename, env = {}) {
  const server = normalizeServerId(serverId);
  const target = RELAY_TARGETS[server];
  if (!target) {
    return { ok: false, status: 400, message: 'That upload server does not use the relay.' };
  }
  const len = Number(request.headers.get('content-length') || 0);
  if (!Number.isFinite(len) || len <= 0) {
    return { ok: false, status: 411, message: 'The file size could not be read. Please try again.' };
  }
  const limit = serverById(server).max_file_bytes;
  if (limit && len > limit) {
    return {
      ok: false,
      status: 413,
      message: `${target.label} accepts at most ${Math.round(limit / (1024 * 1024))} MB through this site. Pick another server for a bigger file.`,
    };
  }

  const safeName = String(filename || 'video').slice(0, 200);
  // Netu's upload is a 3-step process that needs credentials from env and
  // special handling (per-session upload server, then register). It is called
  // here directly rather than through the simple fetch path below.
  if (server === 'netu') {
    return netuUpload(request, safeName, env);
  }
  if (server === 'mixdrop') {
    return mixdropUpload(request, safeName, env);
  }

  let res;
  try {
    let body = request.body;
    let headers = {
      'content-type': 'application/octet-stream',
      'content-length': String(len),
      accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
    };
    let url = `${target.url}?filename=${encodeURIComponent(safeName)}`;
    if (target.multipart) {
      const boundary = '----albumlibraryrelay';
      const parts = catboxMultipartParts(safeName, boundary);
      const enc = new TextEncoder();
      const framed = multipartStream(request.body, parts);
      body = framed.stream;
      url = target.url;
      headers = {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(len + framed.extraBytes),
        accept: 'text/plain, */*;q=0.8',
        // Catbox and Mixdrop drop a request that arrives without a user agent
        // (verified 2026-11-27 for Catbox; Mixdrop behaves the same).
        'user-agent': 'Mozilla/5.0 (compatible; AlbumLibrary/1.0)',
      };
    }
    res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
  } catch (err) {
    return { ok: false, status: 502, message: `${target.label} could not be reached (${err && err.name}). Try again.` };
  }

  const text = await res.text().catch(() => '');
  // Catbox answers with the file's own link on one plain-text line.
  // Mixdrop answers JSON {success:true, result:{fileref,url,embedurl}}.
  if (target.multipart) {
    const sanitized = sanitizeProviderPayload(res.ok ? text : '', server);
    if (!sanitized.ok) {
      return {
        ok: false,
        status: 502,
        message: res.ok
          ? sanitized.message
          : `${target.label} did not accept the upload (HTTP ${res.status}). Try again.`,
      };
    }
    return {
      ok: true,
      data: sanitized.data,
      raw: { url: sanitized.data.watch_url, filename: safeName, size: len },
    };
  }

  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok || !body || body.success !== true || !body.url) {
    const raw = (body && (body.error || body.message)) || `HTTP ${res.status}`;
    // Their own maintenance message is the most useful thing we can say.
    const friendly = /closed/i.test(String(raw))
      ? `${target.label} says: "${String(raw).slice(0, 160)}" - choose another server, or try again later.`
      : `${target.label} did not accept the upload: ${String(raw).slice(0, 200)}`;
    return { ok: false, status: 502, message: friendly };
  }
  const sanitized = sanitizeProviderPayload(body, server);
  if (!sanitized.ok) return { ok: false, status: 502, message: sanitized.message };
  return { ok: true, data: sanitized.data, raw: body };
}

/**
 * Netu.tv: three-step server-side upload. Unlike the simple relay targets,
 * Netu's upload is a multi-step dance that requires a registered user_token
 * (user_hash) stored in settings as `netu_user_token`.
 *
 * Step 1: GET get_upload_server.php?user_hash=<token>
 *         -> { upload_server, hash, time_hash, userid, key_hash }
 * Step 2: POST <upload_server> multipart (Filedata + hash + time_hash +
 *         userid + key_hash + upload=1) -> { success:"yes", file_name }
 * Step 3: POST netu.tv/actions/file_uploader.php
 *         (insertVideo=1, title, server, user_hash, file_name) ->
 *         { successful, vid, videokey, video_link, embed_code }
 *
 * `video_link` is the direct file URL (on waaw.to / hqq.tv style hosts) and
 * becomes the watch_url. `embed_code` is an HTML player snippet, not stored.
 *
 * @returns {Promise<{ok: true, data: object} | {ok: false, status: number, message: string}>}
 */
export async function netuUpload(request, filename, env) {
  const token = String((env.NETU_USER_TOKEN || '').trim());
  if (!token) {
    return { ok: false, status: 503, message: 'Netu is not configured. The site owner must set a Netu user_token before this server can be used.' };
  }

  // Step 1: get the per-session upload server
  const step1Url = `https://netu.tv/plugins/cb_multiserver/api/get_upload_server.php?user_hash=${encodeURIComponent(token)}`;
  let step1;
  try {
    step1 = await fetch(step1Url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return { ok: false, status: 502, message: `Netu could not be reached for the upload server: ${err && err.name}. Try again.` };
  }
  let step1Body;
  try { step1Body = await step1.json(); } catch { step1Body = null; }
  if (!step1.ok || !step1Body || !step1Body.upload_server) {
    const raw = (step1Body && step1Body.error) || `HTTP ${step1.status}`;
    return { ok: false, status: 502, message: `Netu did not return an upload server: ${String(raw).slice(0, 200)}. Try again.` };
  }

  const uploadServer = String(step1Body.upload_server).trim();
  const hash = String(step1Body.hash || '').trim();
  const timeHash = String(step1Body.time_hash || '').trim();
  const userId = String(step1Body.userid || '').trim();
  const keyHash = String(step1Body.key_hash || '').trim();

  if (!uploadServer || !hash || !timeHash || !userId || !keyHash) {
    return { ok: false, status: 502, message: 'Netu returned an incomplete upload server response. Try again.' };
  }

  const safeName = String(filename || 'video').slice(0, 200);
  const len = Number(request.headers.get('content-length') || 0);
  if (!Number.isFinite(len) || len <= 0) {
    return { ok: false, status: 411, message: 'The file size could not be read. Please try again.' };
  }
  const limit = serverById('netu').max_file_bytes;
  if (limit && len > limit) {
    return {
      ok: false,
      status: 413,
      message: `Netu accepts at most ${Math.round(limit / (1024 * 1024))} MB through this site. Pick another server for a bigger file.`,
    };
  }

  // Step 2: upload the file to the per-session server
  const boundary = '----albumlibrarynetu';
  const safeNameQuoted = safeName.replace(/"/g, '&quot;');
  const head =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="Filedata"; filename="${safeNameQuoted}"\r\n` +
    'Content-Type: application/octet-stream\r\n\r\n';
  const tail = `\r\n--${boundary}--\r\n`;
  const enc = new TextEncoder();
  const headBuf = enc.encode(head);
  const tailBuf = enc.encode(tail);

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  (async () => {
    await writer.write(headBuf);
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.write(tailBuf);
    await writer.close();
  })().catch(() => {
    writer.abort().catch(() => {});
  });

  const step2Headers = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    'content-length': String(len + headBuf.byteLength + tailBuf.byteLength),
    accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
    'user-agent': 'Mozilla/5.0 (compatible; AlbumLibrary/1.0)',
  };

  let step2;
  try {
    step2 = await fetch(uploadServer, {
      method: 'POST',
      headers: step2Headers,
      body: readable,
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
  } catch (err) {
    return { ok: false, status: 502, message: `Netu upload server could not be reached: ${err && err.name}. Try again.` };
  }

  let step2Body;
  try { step2Body = await step2.json(); } catch { step2Body = null; }
  const fileName = step2Body && typeof step2Body.file_name === 'string' ? step2Body.file_name.trim() : '';
  if (!step2.ok || !fileName) {
    const raw = (step2Body && (step2Body.error || step2Body.message)) || `HTTP ${step2.status}`;
    return { ok: false, status: 502, message: `Netu did not accept the file upload: ${String(raw).slice(0, 200)}. Try again.` };
  }

  // Step 3: register the video with Netu
  const step3Url = 'https://netu.tv/actions/file_uploader.php';
  const step3Form = new URLSearchParams();
  step3Form.set('insertVideo', '1');
  step3Form.set('title', safeName);
  step3Form.set('server', uploadServer);
  step3Form.set('user_hash', token);
  step3Form.set('file_name', fileName);

  let step3;
  try {
    step3 = await fetch(step3Url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json, text/plain;q=0.9, */*;q=0.8' },
      body: step3Form.toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return { ok: false, status: 502, message: `Netu video registration could not be reached: ${err && err.name}. Try again.` };
  }

  let step3Body;
  try { step3Body = await step3.json(); } catch { step3Body = null; }
  if (!step3.ok || !step3Body || !step3Body.successful || step3Body.successful !== true) {
    const raw = (step3Body && (step3Body.error || step3Body.message)) || `HTTP ${step3.status}`;
    return { ok: false, status: 502, message: `Netu did not register the video: ${String(raw).slice(0, 200)}. Try again.` };
  }

  // Sanitize and return the final payload
  const sanitized = sanitizeNetuPayload({ ...step3Body, size: len });
  if (!sanitized.ok) {
    return { ok: false, status: 502, message: sanitized.message };
  }
  return { ok: true, data: sanitized.data, raw: step3Body };
}

// ---------------------------------------------------------------------------
// Chunked uploads (the path the provider's own website uses).
//
// Two reasons the browser cannot talk to anonmp4.to directly:
//   1. neither endpoint sends Access-Control-Allow-Origin, and
//   2. the old single-request POST /upload is behind Cloudflare's 100 MB
//      request cap - over that size Cloudflare answers with a bare HTML 413
//      page that the browser refuses to expose, so the upload looks like it
//      died at ~96% with "could not reach the provider".
// So: this server asks for an upload node, the browser streams 2 MB chunks
// straight to that node (its CORS is `*`, verified), then this server asks
// the provider for the finished video's details.
// ---------------------------------------------------------------------------
const CLIENT_TOKEN = 'TXEwQWI1THEwdDM1THEweDc1THEwUTN1NERFNE5hNEUyTWE0VTNOYTRN';

async function postForm(url, form, timeoutMs = 20_000) {
  return fetch(url, {
    method: 'POST',
    body: form,
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Asks the provider for a dedicated chunk receiver for one file.
 * @returns {{ok: true, data: {node_id, node_token, upload_url}} | {ok: false, message}}
 */
export async function requestUploadNode(filename, env) {
  const form = new FormData();
  form.set('client_token', CLIENT_TOKEN);
  form.set('filename', String(filename || 'video').slice(0, 200));

  let res;
  try {
    res = await postForm(`${providerNodeUrl(env)}/get-upload-node`, form);
  } catch (err) {
    return { ok: false, message: `The provider's upload server did not answer (${err && err.name}). Try again.` };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.status === 'error' || body.success === false || !body.upload_url) {
    return { ok: false, message: body.message || `The provider has no upload slot available right now (HTTP ${res.status}).` };
  }

  let uploadUrl;
  try {
    uploadUrl = new URL(String(body.upload_url));
  } catch {
    return { ok: false, message: 'The provider returned a broken upload address.' };
  }
  if (uploadUrl.protocol !== 'https:') return { ok: false, message: 'The provider upload address must be https.' };
  if (!body.node_id || !body.node_token) {
    return { ok: false, message: 'The provider did not return a usable upload slot.' };
  }
  return {
    ok: true,
    data: {
      node_id: String(body.node_id).slice(0, 200),
      node_token: String(body.node_token).slice(0, 512),
      upload_url: uploadUrl.toString(),
    },
  };
}

/**
 * After the last chunk: asks the provider for the finished video's details.
 * The answer goes through the SAME shape check as a single-request upload.
 * @returns {{ok: true, data: object} | {ok: false, message}}
 */
export async function requestNodeVideoInfo({ node_id, node_token, filename }, env) {
  const form = new FormData();
  form.set('node_id', String(node_id));
  form.set('node_token', String(node_token));
  form.set('client_token', CLIENT_TOKEN);
  form.set('filename', String(filename || 'video').slice(0, 200));

  let res;
  try {
    res = await postForm(`${providerNodeUrl(env)}/get-video-node`, form, 30_000);
  } catch (err) {
    return { ok: false, message: `The provider did not answer after the upload (${err && err.name}). Retry listing.` };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.status === 'error' || body.success === false) {
    return { ok: false, message: body.message || `The provider could not finish that upload (HTTP ${res.status}).` };
  }
  const sanitized = sanitizeProviderPayload({ ...body, video_id: body.video_id || body.id });
  if (!sanitized.ok) return { ok: false, message: sanitized.message };
  return { ok: true, data: sanitized.data };
}

// ---------------------------------------------------------------------------
// Remote ("paste a link") uploads.
//
// AnonMP4's own website offers "Remote Upload: paste a direct video URL - we'll
// download & host it for you". It works in two steps that are NOT in their API
// docs (observed from their public page, so they may change at any time):
//   1. POST https://anonmp4.to/get-video-server  (type=remoteserver) -> upload_url
//   2. POST <upload_url>                        (url=...)            -> video JSON
// Neither answers with an Access-Control-Allow-Origin header, so a browser on
// our origin cannot call them directly - this server-side pass-through is the
// only way to offer the feature. Only tiny JSON/form requests travel through
// us; the provider downloads the video bytes from the URL itself.
// ---------------------------------------------------------------------------
const REMOTE_LOOKUP_URL = 'https://anonmp4.to/get-video-server';
// Same public client token the provider ships in its own JavaScript (not a
// secret); it used to be a second copy-pasted literal - now CLIENT_TOKEN
// (defined near the upload-node code above) serves every endpoint.

/** @returns {{ok: true, data: object} | {ok: false, message: string}} */
export async function requestRemoteUpload(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim().slice(0, 2048));
  } catch {
    return { ok: false, message: 'That does not look like a URL.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, message: 'Only http(s) links can be used.' };
  }
  if (!parsed.hostname || parsed.hostname === 'localhost' || parsed.hostname.endsWith('.local')) {
    return { ok: false, message: 'That host cannot be used.' };
  }

  const lookupForm = new FormData();
  lookupForm.set('type', 'remoteserver');
  lookupForm.set('client_token', CLIENT_TOKEN);

  let lookup;
  try {
    lookup = await fetch(REMOTE_LOOKUP_URL, {
      method: 'POST',
      body: lookupForm,
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    return { ok: false, message: `The provider did not answer for its upload server: ${err && err.name}` };
  }
  const lookupBody = await lookup.json().catch(() => ({}));
  if (!lookup.ok || lookupBody.status !== 'success' || !lookupBody.upload_url) {
    return { ok: false, message: lookupBody.message || 'The provider has no remote-upload server available right now.' };
  }

  const uploadForm = new FormData();
  uploadForm.set('url', parsed.toString());
  let res;
  try {
    res = await fetch(String(lookupBody.upload_url), {
      method: 'POST',
      body: uploadForm,
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    return { ok: false, message: `The provider could not fetch that link: ${err && err.name}` };
  }

  const text = await res.text().catch(() => '');
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, message: res.ok ? 'The provider answered in an unexpected format.' : `The provider answered HTTP ${res.status}.` };
  }
  if (!res.ok || body.status === 'error' || body.success === false) {
    return { ok: false, message: body.message || body.error?.message || `The provider rejected that link (HTTP ${res.status}).` };
  }

  // The remote answer must pass the SAME shape check as a file upload.
  const sanitized = sanitizeProviderPayload({ ...body, video_id: body.video_id || body.id });
  if (!sanitized.ok) return { ok: false, message: sanitized.message };
  return { ok: true, data: sanitized.data };
}