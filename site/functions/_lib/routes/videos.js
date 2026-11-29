// routes/videos.js - upload registration, catalogue, organisation and the
// permanent-deletion flow. Video bytes never pass through this code: the
// browser uploads straight to the provider and posts back a few hundred bytes.

import { json, apiError, readJson } from '../http.js';
import { ROLE, RATE, dailyUploadLimitFor } from '../config.js';
import { validateTitle, validateUploadFile, fileExtension } from '../validate.js';
import {
  canEditVideoOwned,
  canPlaceDirectly,
  canOrganizeSharedLibrary,
  canPermanentlyDelete,
  isLibraryLocked,
} from '../perms.js';
import { visibleVideosSql, ensureGuest, badPage, andPart, where, nowIso, VIDEO_SORTS } from '../query.js';
import { publicVideo, adminVideo, publicMirror } from '../serialize.js';
import {
  sanitizeProviderPayload,
  deleteRemoteVideo,
  requestRemoteUpload,
  requestUploadNode,
  requestNodeVideoInfo,
  resolveThumbnail,
  normalizeServerId,
  serverById,
  relayUploadToProvider,
  isRelayServer,
  isAllowedProviderUrl,
  enabledServers,
  isServerEnabled,
} from '../provider.js';
import { aesEncrypt, sha256Hex, randomHex } from '../crypto.js';
import { consume } from '../ratelimit.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';
import { findArchived, archivedRow } from '../coldstore.js';

// SORTS now lives in query.js (VIDEO_SORTS) so every video list sorts the same.
const MAX_BULK = 100;

async function getVideoRow(ctx, id) {
  return ctx.db
    .prepare(
      `SELECT v.*, al.name AS album_name, al.type AS album_type, al.visibility AS album_visibility,
              al.link_token AS album_link_token,
              al.owner_id AS album_owner_id, u.username AS owner_username, u.role_level AS owner_role
       FROM videos v
       LEFT JOIN albums al ON al.id = v.album_id
       LEFT JOIN users u ON u.id = v.owner_id
       WHERE v.id = ?`
    )
    .bind(id)
    .first();
}

// Hashed links (owner, 2026-10-30): a file is opened by its 20-hex link
// token, never by its row number - a plain number answers 404.
async function videoIdByToken(ctx, token) {
  const raw = String(token || '');
  if (!/^[0-9a-f]{20}$/.test(raw)) return null;
  const row = await ctx.db.prepare('SELECT id FROM videos WHERE link_token = ?').bind(raw).first();
  return row ? Number(row.id) : null;
}

async function guestAlbumId(ctx) {
  const row = await ctx.db.prepare("SELECT id FROM albums WHERE type = 'guest' LIMIT 1").first();
  return row ? row.id : null;
}

/**
 * A guest's destination: the Guest album itself, or any folder INSIDE it
 * (folders the Super Master made there - owner rule 2026-10-29). Everything
 * else is refused, so a guest can never drop a file into somebody's folder.
 */
async function guestFolderTarget(ctx, rawId) {
  const bad = (status, message) => ({ ok: false, status, code: 'album', message });
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return bad(400, 'That folder does not exist.');
  const root = await guestAlbumId(ctx);
  if (!root) return bad(404, 'That folder does not exist.');
  let cur = await ctx.db
    .prepare('SELECT id, parent_id, locked FROM albums WHERE id = ?')
    .bind(id)
    .first();
  if (!cur) return bad(404, 'That folder does not exist.');
  if (Number(cur.locked) === 1) return bad(403, 'That folder is locked.');
  for (let depth = 0; depth < 8 && cur; depth++) {
    if (Number(cur.id) === Number(root)) return { ok: true, id };
    if (cur.parent_id == null) break;
    cur = await ctx.db
      .prepare('SELECT id, parent_id, locked FROM albums WHERE id = ?')
      .bind(Number(cur.parent_id))
      .first();
    if (cur && Number(cur.locked) === 1) return bad(403, 'That folder is locked.');
  }
  return bad(403, 'Guests can only upload into a folder of the Guest album.');
}

/**
 * Where may this file land?
 *   - your own folder, or any PUBLIC folder that is not locked -> directly,
 *   - anything else (someone's locked or private folder) -> a move request,
 *     approved by a level not below the locker's.
 */
async function resolveTargetAlbum(ctx, albumId) {
  if (albumId == null) return { ok: true, album: null };
  const album = await ctx.db.prepare('SELECT * FROM albums WHERE id = ?').bind(Number(albumId)).first();
  if (!album) return { ok: false, status: 404, code: 'album', message: 'That album does not exist.' };
  if (album.type === 'guest') {
    return { ok: false, status: 403, code: 'album', message: 'Guest uploads always go to the Guest album.' };
  }
  const isOwner = Boolean(ctx.viewer.user && album.owner_id === ctx.viewer.user.id);
  // A default folder belongs to exactly ONE account. Everyone may open and
  // look at it, but nobody else may drop a file inside: the upload path falls
  // back to the uploader's own default folder, and a move is refused outright.
  if (Number(album.is_default) === 1 && !isOwner) {
    return { ok: true, album, foreignDefault: true };
  }
  const allowed = canPlaceDirectly({
    actorRole: ctx.viewer.role,
    isOwner,
    albumType: album.type,
    visibility: album.visibility,
    locked: Number(album.locked) === 1,
  });
  if (!allowed) {
    return {
      ok: false,
      status: 403,
      code: 'approval_required',
      message:
        'That folder does not accept files directly. Send a move request - someone at the locker\u2019s level or above has to approve it.',
    };
  }
  return { ok: true, album };
}

/** Every account except the Super Master has a default folder (name = username). */
async function defaultAlbumId(ctx, userId) {
  const row = await ctx.db
    .prepare('SELECT id FROM albums WHERE owner_id = ? AND is_default = 1 LIMIT 1')
    .bind(userId)
    .first();
  return row ? row.id : null;
}

/** The page addresses a video by its opaque link token; the admin tools still
 *  use the row number. Both are accepted, nothing else. */
async function paramVideoId(ctx, raw) {
  const value = String(raw || '');
  if (/^[0-9a-f]{20}$/.test(value)) return videoIdByToken(ctx, value);
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Every server address one video can be watched from, primary copy first.
 * One extra read, only when a video's own page is opened.
 */
async function loadSources(ctx, videoId, row) {
  const mirrors = await ctx.db
    .prepare(
      `SELECT id, provider, provider_video_id, watch_url, embed_url, download_url, file_size
       FROM video_mirrors WHERE video_id = ? ORDER BY id`
    )
    .bind(videoId)
    .all();
  const primaryProvider = row.provider || 'anonmp4';
  const out = [
    publicMirror({
      id: null,
      provider: primaryProvider,
      provider_video_id: row.provider_video_id,
      watch_url: row.watch_url,
      embed_url: row.embed_url,
      download_url: row.download_url,
      file_size: row.file_size,
      primary: true,
    }),
  ];
  // One button per server: the unique (video_id, provider) key already keeps
  // one mirror per server, and the primary's server must not appear twice.
  const seen = new Set([String(primaryProvider)]);
  for (const m of mirrors.results || []) {
    const provider = String(m.provider || '');
    if (!provider || seen.has(provider)) continue;
    seen.add(provider);
    out.push(publicMirror(m));
  }
  return out;
}

/** Owner's global upload switch: one setting pauses every upload route. */
function uploadsOff(ctx) {
  if (String(ctx.settings.uploads_enabled) === '0') {
    return apiError(403, 'uploads_disabled', 'Uploads are switched off by the site owner.');
  }
  // Every server can be switched off individually in Settings; with none on
  // there is nowhere to put a new file.
  if (!enabledServers(ctx.settings).length) {
    return apiError(403, 'uploads_disabled', 'No upload server is switched on by the site owner.');
  }
  return null;
}

/** Is this upload server switched on by the owner right now? */
function serverOff(ctx, serverId) {
  if (isServerEnabled(ctx.settings, serverId)) return null;
  return apiError(
    403,
    'server_disabled',
    `${serverById(serverId).name} is switched off by the site owner. Choose another server.`
  );
}

// ---------------------------------------------------------------------------
// POST /api/uploads/from-link - "paste a remote link", the same option the
// provider's own site offers. Only the tiny JSON hand-shake travels through
// this endpoint; the provider downloads the video bytes from the URL itself.
// ---------------------------------------------------------------------------
// Only AnonMP4 offers the "paste a link" remote upload; the other servers do
// not document one, so the endpoint stays bound to the original provider.
export async function uploadFromLink(ctx) {
  const off = uploadsOff(ctx);
  if (off) return off;
  // Guests may use this exactly like a file upload, as long as the Super
  // Master has not turned guest uploads off.
  if (!ctx.viewer.user && ctx.settings.guest_uploads_enabled !== '1') {
    return apiError(403, 'guest_disabled', 'Guest uploads are turned off. Sign in to upload a video.');
  }

  const body = await readJson(ctx.request);
  const url = String(body.url || '').trim();
  if (!url) return apiError(400, 'url', 'Paste a video link first.');

  let title = null;
  if (typeof body.title === 'string' && body.title.trim()) {
    const t = validateTitle(body.title.trim());
    if (!t.ok) return apiError(400, 'title', t.message);
    title = t.value;
  }

  const result = await requestRemoteUpload(url);
  if (!result.ok) return apiError(422, 'remote', result.message);

  // Filename comes from the URL path so the catalogue still reads sensibly.
  const pathPart = url.split('?')[0].split('#')[0];
  let filename = pathPart.split('/').filter(Boolean).pop() || 'remote-video';
  if (!filename.includes('.')) filename = `${filename}.mp4`;
  filename = filename.slice(0, 200);

  return json({
    ok: true,
    provider: result.data,
    filename,
    file_size: Number(result.data.file_size) || 0,
    title,
  });
}

// ---------------------------------------------------------------------------
// Where an upload lands. Guests are forced into the Guest album server-side
// (or a folder inside it), and every account's upload lands in their default
// folder unless they picked one. Shared by the file flow and the FileDitch
// link import so both obey exactly the same rules.
// ---------------------------------------------------------------------------
async function uploadDestination(ctx, ownerId, rawAlbumId) {
  if (ownerId) {
    if (rawAlbumId != null && rawAlbumId !== '') {
      const target = await resolveTargetAlbum(ctx, rawAlbumId);
      if (!target.ok) return target;
      // Somebody ELSE's default folder never receives an upload: the file is
      // reverted into the uploader's own default folder instead.
      return { ok: true, albumId: target.foreignDefault ? await defaultAlbumId(ctx, ownerId) : target.album.id };
    }
    return { ok: true, albumId: await defaultAlbumId(ctx, ownerId) };
  }
  // Guests normally land in the Guest album; the owner also wants them to be
  // able to pick a folder inside it. Everything else is refused server-side.
  if (rawAlbumId != null && rawAlbumId !== '') {
    const target = await guestFolderTarget(ctx, rawAlbumId);
    if (!target.ok) return target;
    return { ok: true, albumId: target.id };
  }
  return { ok: true, albumId: await guestAlbumId(ctx) };
}

// ---------------------------------------------------------------------------
// POST /api/uploads/fileditch-links - add files that are ALREADY on FileDitch.
// People paste one file link or a whole list (one per line, or separated by
// spaces/commas); the server parses the list, keeps only real FileDitch file
// links, drops repeats and writes one catalogue entry per link. No bytes move:
// the file stays where FileDitch put it. One request per batch keeps the free
// request budget happy.
//
// Deliberately NOT gated on the FileDitch upload-server switch: this is not an
// upload (nothing is sent to FileDitch), it only catalogues links the person
// already has. The global upload switch and the guest rules still apply.
// ---------------------------------------------------------------------------
const MAX_LINK_IMPORTS = 50;

/** Split pasted text/array into a de-duplicated list of link strings. */
function parseLinkList(body) {
  const raw = [];
  if (Array.isArray(body.links)) raw.push(...body.links);
  if (typeof body.links === 'string') raw.push(...body.links.split(/[\s,]+/));
  if (typeof body.text === 'string') raw.push(...body.text.split(/[\s,]+/));
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    // trailing punctuation from a copied sentence is not part of the link
    const link = entry.trim().replace(/[<>()\[\]"',;]+$/g, '');
    if (!link || seen.has(link)) continue;
    seen.add(link);
    out.push(link);
  }
  return out;
}

/** The file name FileDitch's link points at (its path, or ?f= for the .me host). */
function fileditchFilename(url) {
  try {
    const u = new URL(url);
    const fromQuery = u.searchParams.get('f');
    const part = fromQuery || u.pathname;
    const segs = part.split('/').filter(Boolean);
    const last = segs.length ? segs[segs.length - 1] : '';
    const decoded = last ? decodeURIComponent(last) : '';
    return decoded.slice(0, 200) || 'fileditch-video.mp4';
  } catch {
    return 'fileditch-video.mp4';
  }
}

export async function importFileditchLinks(ctx) {
  const off = uploadsOff(ctx);
  if (off) return off;
  if (!ctx.viewer.user && ctx.settings.guest_uploads_enabled !== '1') {
    return apiError(403, 'guest_disabled', 'Guest uploads are turned off. Sign in to add videos.');
  }

  const body = await readJson(ctx.request);
  const links = parseLinkList(body);
  if (!links.length) return apiError(400, 'links', 'Paste at least one FileDitch file link.');
  if (links.length > MAX_LINK_IMPORTS) {
    return apiError(400, 'links', `That is ${links.length} links - add up to ${MAX_LINK_IMPORTS} at a time.`);
  }

  const rlKey = ctx.viewer.user ? `link:u${ctx.viewer.user.id}` : `link-ip:${ctx.ipHash}`;
  const blocked = await checkUploadRate(ctx, rlKey);
  if (blocked) return blocked;

  let ownerId = null;
  let anonId = null;
  if (ctx.viewer.user) {
    ownerId = ctx.viewer.user.id;
  } else {
    const anon = await ensureGuest(ctx);
    if (!anon) return apiError(409, 'guest_session', 'Could not start a guest session. Reload the page.');
    anonId = anon.id;
  }

  const dest = await uploadDestination(ctx, ownerId, body.album_id);
  if (!dest.ok) return apiError(dest.status, dest.code || 'album', dest.message);

  const pendingApproval = !ownerId && ctx.settings.guest_uploads_require_approval === '1' ? 1 : 0;
  const results = [];
  let created = 0;

  for (const link of links) {
    // FileDitch's own hosts only (fileditchvids.st / fileditchfiles.me / …):
    // sanitizeProviderPayload checks the host list and builds the provider id.
    const filename = fileditchFilename(link);
    const payload = sanitizeProviderPayload({ url: link, filename }, 'fileditch');
    if (!payload.ok) {
      results.push({ url: link, ok: false, message: 'That is not a FileDitch file link.' });
      continue;
    }

    // "my-clip_01.mp4" reads better as "my clip 01" in the catalogue.
    const titleCheck = validateTitle(filename.replace(/\.[A-Za-z0-9]{1,6}$/, '').replace(/[-_+]+/g, ' ').trim());
    const title = titleCheck.ok ? titleCheck.value : filename.slice(0, 120);

    const record = {
      provider: 'fileditch',
      provider_video_id: payload.data.video_id,
      source_kind: ownerId ? 'user' : 'guest',
      owner_id: ownerId,
      anon_id: anonId,
      album_id: dest.albumId,
      title,
      original_filename: filename.slice(0, 200),
      file_size: 0,
      mime_type: null,
      duration: null,
      watch_url: payload.data.watch_url,
      embed_url: null,
      thumbnail_url: null,
      download_url: null,
      upload_date: nowIso(),
      status: 'active',
      is_hidden: 0,
      pending_approval: pendingApproval,
      idempotency_key: null,
      dup_hash: await sha256Hex(`fileditch|${payload.data.video_id}|${filename.toLowerCase()}`),
      provider_delete_secret: null,
    };

    const written = await writeCatalogueRow(ctx, record, { owner_id: ownerId, anon_id: anonId, payload: {} });
    if (written.status === 201 || written.status === 200) {
      const row = await getVideoRow(ctx, written.videoId);
      const duplicate = written.status === 200;
      if (!duplicate) created += 1;
      results.push({
        url: link,
        ok: true,
        duplicate,
        video: row ? publicVideo(row, ctx.viewer.user) : null,
      });
      if (!duplicate) {
        await audit(ctx, {
          actor: ctx.viewer.user,
          action: AUDIT_ACTIONS.UPLOAD_RECORDED,
          targetType: 'video',
          targetId: written.videoId,
          targetLabel: record.original_filename,
          detail: pendingApproval ? 'fileditch link, guest pending approval' : 'fileditch link',
        });
      }
    } else {
      results.push({ url: link, ok: false, message: written.message || 'That link could not be added.' });
    }
  }

  const res = json({ ok: true, created, results });
  if (ctx.guestCookieLine) res.headers.append('set-cookie', ctx.guestCookieLine);
  return res;
}

// ---------------------------------------------------------------------------
// POST /api/uploads/node - hand out a chunk receiver for one file.
//
// Per-rank upload budget (Super Master setting, 2026-10-30): every rank has
// its own "uploads per hour" number and 0 = unlimited (the owner asked for
// "possibly infinite"). A blank/missing setting falls back to the defaults in
// config.js (200/hour for accounts, 60/hour per IP for guests). The old flat
// 60/h was consumed by BOTH the node call and node-info - only 30 finished
// files per hour - and locked a real uploader out mid-batch with a silent
// 429 (TractorBoy80, 2026-10-30).
// ---------------------------------------------------------------------------
const UPLOAD_RATE_KEYS = {
  4: 'upload_rate_super',
  3: 'upload_rate_master',
  2: 'upload_rate_member',
  1: 'upload_rate_newbie',
};

function uploadRateFor(ctx) {
  const fallback = ctx.viewer.user ? RATE.uploadNode : RATE.uploadNodeGuest;
  const key = ctx.viewer.user ? UPLOAD_RATE_KEYS[ctx.viewer.role] : 'upload_rate_guest';
  const raw = key ? ctx.settings[key] : null;
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return null; // 0 = unlimited
  return { limit: Math.floor(n), window: 3600, block: 600 };
}

/** Consumes one upload start unless this rank is unlimited. Returns either
 *  `null` (allowed) or the ready-made 429 response. */
async function checkUploadRate(ctx, rlKey) {
  const rate = uploadRateFor(ctx);
  if (!rate) return null;
  const rl = await consume(ctx.db, rlKey, rate);
  if (rl.ok) return null;
  return apiError(429, 'rate_limited', 'Too many uploads started. Please wait a moment and try again.', {
    retry_after: rl.retryAfter,
  });
}

export async function uploadNode(ctx) {
  const off = uploadsOff(ctx);
  if (off) return off;
  if (!ctx.viewer.user && ctx.settings.guest_uploads_enabled !== '1') {
    return apiError(403, 'guest_disabled', 'Guest uploads are turned off. Sign in to upload a video.');
  }

  const offServer = serverOff(ctx, 'anonmp4');
  if (offServer) return offServer;

  const body = await readJson(ctx.request);
  // The chunk-receiver flow exists only on AnonMP4.
  const server = normalizeServerId(body.server);
  if (server !== 'anonmp4') {
    return apiError(400, 'server', 'That upload server does not use chunked uploads. Choose AnonMP4 or upload through its own route.');
  }
  const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
  if (!filename) return apiError(400, 'file', 'Send the file name so the provider can name the upload.');

  const ext = fileExtension(filename);
  const list = (ctx.settings.allowed_extensions || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!ext) return apiError(400, 'file', 'This file has no extension we recognise.');
  if (list.length && !list.includes(ext)) {
    return apiError(400, 'file', `Only these video types are allowed: ${list.join(', ')}.`);
  }

  // Consume the budget only AFTER the request is known to be a real upload
  // start - a rejected file must never eat somebody's hourly allowance.
  const rlKey = ctx.viewer.user ? `node:${ctx.viewer.user.id}` : `node-ip:${ctx.ipHash}`;
  const blocked = await checkUploadRate(ctx, rlKey);
  if (blocked) return blocked;

  const node = await requestUploadNode(filename, ctx.env);
  if (!node.ok) return apiError(502, 'provider', node.message);
  return json({ ok: true, node: node.data });
}

// POST /api/uploads/node-info - after the last chunk: the provider's details
// for the finished video, shape-checked exactly like a single-request upload.
export async function uploadNodeInfo(ctx) {
  const off = uploadsOff(ctx);
  if (off) return off;
  if (!ctx.viewer.user && ctx.settings.guest_uploads_enabled !== '1') {
    return apiError(403, 'guest_disabled', 'Guest uploads are turned off. Sign in to upload a video.');
  }

  const rlKey = ctx.viewer.user ? `node:${ctx.viewer.user.id}` : `node-ip:${ctx.ipHash}`;
  const blocked = await checkUploadRate(ctx, rlKey);
  if (blocked) return blocked;

  const body = await readJson(ctx.request);
  const nodeId = typeof body.node_id === 'string' ? body.node_id : '';
  const nodeToken = typeof body.node_token === 'string' ? body.node_token : '';
  const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
  if (!/^[A-Za-z0-9_-]{4,200}$/.test(nodeId)) return apiError(400, 'node', 'That upload session is not valid.');
  if (!/^[A-Za-z0-9._~+/=-]{8,600}$/.test(nodeToken)) {
    return apiError(400, 'node', 'That upload session is not valid.');
  }
  if (!filename) return apiError(400, 'file', 'Send the file name so the video can be titled.');

  const info = await requestNodeVideoInfo({ node_id: nodeId, node_token: nodeToken, filename }, ctx.env);
  if (!info.ok) return apiError(502, 'provider', info.message);
  return json({ ok: true, provider: info.data });
}

// ---------------------------------------------------------------------------
// POST /api/uploads/relay?server=fileditch&filename=... - a provider that
// refuses browser uploads (FileDitch: "requests from other websites are not
// allowed") receives the file through this Worker instead. The body is the
// raw file, so Cloudflare's 100 MB request cap and the server's 90 MB limit
// both apply - checked before a single byte is forwarded.
// ---------------------------------------------------------------------------
export async function uploadRelay(ctx) {
  const off = uploadsOff(ctx);
  if (off) return off;
  if (!ctx.viewer.user && ctx.settings.guest_uploads_enabled !== '1') {
    return apiError(403, 'guest_disabled', 'Guest uploads are turned off. Sign in to upload a video.');
  }
  const url = new URL(ctx.request.url);
  const server = normalizeServerId(url.searchParams.get('server'));
  if (!isRelayServer(server)) {
    return apiError(400, 'server', 'That upload server does not use the relay.');
  }
  const offServer = serverOff(ctx, server);
  if (offServer) return offServer;
  const filename = String(url.searchParams.get('filename') || '').trim().slice(0, 200);
  if (!filename) return apiError(400, 'file', 'Send the file name so the provider can name the upload.');
  const ext = fileExtension(filename);
  const list = (ctx.settings.allowed_extensions || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!ext) return apiError(400, 'file', 'This file has no extension we recognise.');
  if (list.length && !list.includes(ext)) {
    return apiError(400, 'file', `Only these video types are allowed: ${list.join(', ')}.`);
  }

  const rlKey = ctx.viewer.user ? `node:${ctx.viewer.user.id}` : `node-ip:${ctx.ipHash}`;
  const blocked = await checkUploadRate(ctx, rlKey);
  if (blocked) return blocked;

  const result = await relayUploadToProvider(server, ctx.request, filename);
  if (!result.ok) return apiError(result.status || 502, 'provider', result.message);
  return json({ ok: true, server, provider: result.data });
}

// ---------------------------------------------------------------------------
// POST /api/uploads/record - after the provider confirms success.
// ---------------------------------------------------------------------------
export async function recordUpload(ctx) {
  const off = uploadsOff(ctx);
  if (off) return off;
  const body = await readJson(ctx.request);
  // Which upload server this file came from: anonmp4 (default), gofile or
  // fileditch. The payload is parsed with that server's own shape check.
  // Deliberately NOT gated on serverOff(): by now the file really is on the
  // provider, so a server the owner switches off mid-upload must still get its
  // catalogue row - refusing here would throw away a finished upload.
  const server = normalizeServerId(body.server);

  let ownerId = null;
  let anonId = null;
  if (ctx.viewer.user) {
    ownerId = ctx.viewer.user.id;
  } else {
    if (ctx.settings.guest_uploads_enabled !== '1') {
      // Uploading needs an account. Everything else (browse, search, stream,
      // download, profiles, notices, shares) stays anonymous.
      return apiError(403, 'guest_disabled', 'Guest uploads are turned off. Sign in to upload a video.');
    }
    const anon = await ensureGuest(ctx);
    if (!anon) return apiError(409, 'guest_session', 'Could not start a guest session. Reload the page.');
    anonId = anon.id;
  }

  const allowed = ctx.settings.allowed_extensions || '';
  const siteMax = Number(ctx.settings.max_file_bytes || 0);
  const serverMax = serverById(server).max_file_bytes;
  // The upload server's own ceiling always wins; the site setting can only
  // make it stricter.
  const maxBytes = siteMax && serverMax ? Math.min(siteMax, serverMax) : serverMax || siteMax;
  const fileCheck = validateUploadFile({
    name: body.filename,
    size: Number(body.file_size),
    allowed,
    maxBytes,
    // "paste a link" uploads never move bytes through us, so their size is
    // unknown and their filename comes from the URL.
    allowRemote: Boolean(body.remote_link) && Boolean(ctx.viewer.user),
  });
  if (!fileCheck.ok) return apiError(400, 'file', fileCheck.message);

  // Merged flow (quota saving): the browser may skip its separate node-info
  // call and hand us the upload node instead - WE then fetch the finished
  // video from the provider inside this same request. Without a node the
  // client sends the provider payload it already holds (legacy + link flow).
  let payload = sanitizeProviderPayload(body.provider, server);
  if (!payload.ok && server === 'anonmp4' && body.node_id && body.node_token) {
    const info = await requestNodeVideoInfo(
      { node_id: body.node_id, node_token: body.node_token, filename: body.filename },
      ctx.env
    );
    if (!info.ok) return apiError(502, 'provider', info.message);
    payload = { ok: true, data: info.data };
  }
  if (!payload.ok) return apiError(422, 'provider', payload.message);

  const idem =
    typeof body.idempotency_key === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.idempotency_key)
      ? body.idempotency_key
      : null;

  // Idempotency: replaying the metadata call must not create a second row.
  if (idem) {
    const existing = await ctx.db
      .prepare('SELECT id FROM videos WHERE idempotency_key = ?')
      .bind(idem)
      .first();
    if (existing) {
      const row = await getVideoRow(ctx, existing.id);
      return json({ ok: true, duplicate: true, video: publicVideo(row, ctx.viewer.user) });
    }
  }
  const dup = await ctx.db
    .prepare('SELECT id FROM videos WHERE provider_video_id = ? AND provider = ?')
    .bind(payload.data.video_id, server)
    .first();
  if (dup) {
    const row = await getVideoRow(ctx, dup.id);
    return json({ ok: true, duplicate: true, video: publicVideo(row, ctx.viewer.user) });
  }

  // daily upload budget - PER RANK from the settings, 0 = unlimited
  // (owner, 2026-10-31: same shape as the hourly upload_rate_* limits).
  const who = ownerId ? `u${ownerId}` : `g${anonId}`;
  const daily = dailyUploadLimitFor(ctx.settings, ctx.viewer.role, Boolean(ownerId));
  if (daily > 0) {
    const dayKey = `upl:${who}:${new Date().toISOString().slice(0, 10)}`;
    const rl = await consume(ctx.db, dayKey, { limit: daily, window: 86400, block: 86400 });
    if (!rl.ok) {
      return apiError(429, 'daily_limit', `Daily upload limit reached (${daily}). Try again tomorrow.`, {
        retry_after: rl.retryAfter,
      });
    }
  }

  // Album resolution: guests are forced into the Guest album server-side, and
  // every account's uploads land in their default folder unless they picked one.
  const dest = await uploadDestination(ctx, ownerId, body.album_id);
  if (!dest.ok) return apiError(dest.status, dest.code || 'album', dest.message);
  const albumId = dest.albumId;

  const titleCheck = validateTitle(
    typeof body.title === 'string' && body.title.trim()
      ? body.title
      : payload.data.title || body.filename
  );
  const title = titleCheck.ok ? titleCheck.value : String(body.filename).slice(0, 120);

  const pendingApproval = !ownerId && ctx.settings.guest_uploads_require_approval === '1' ? 1 : 0;

  const record = {
    provider: server,
    provider_video_id: payload.data.video_id,
    source_kind: ownerId ? 'user' : 'guest',
    owner_id: ownerId,
    anon_id: anonId,
    album_id: albumId,
    title,
    original_filename: String(body.filename).slice(0, 200),
    file_size: Number(body.file_size) || 0,
    mime_type: typeof body.mime_type === 'string' ? body.mime_type.slice(0, 100) : null,
    duration: payload.data.duration,
    watch_url: payload.data.watch_url,
    embed_url: payload.data.embed_url,
    // A fresh upload usually only has the provider's processing.png poster;
    // ask GET /info/{id} once for the real frame (free, provider-side).
    thumbnail_url: await resolveThumbnail(payload.data.video_id, payload.data.thumbnail, ctx.env, server),
    download_url: payload.data.download_url || null,
    upload_date: payload.data.upload_date,
    status: 'active',
    is_hidden: 0,
    pending_approval: pendingApproval,
    idempotency_key: idem,
    dup_hash: await sha256Hex(
      `${payload.data.video_id}|${record_size(body)}|${String(body.filename).toLowerCase()}`
    ),
    provider_delete_secret: null,
  };
  if (payload.data.delete_url && ctx.env.PROVIDER_SECRET_KEY) {
    record.provider_delete_secret = await aesEncrypt(payload.data.delete_url, ctx.env.PROVIDER_SECRET_KEY);
  }

  const written = await writeCatalogueRow(ctx, record, { owner_id: ownerId, anon_id: anonId, payload: body });
  if (written.status === 201) {
    // Mirrors: the browser uploaded the same file to the other servers at the
    // same time (owner, 2026-11-27). A mirror that cannot be stored never
    // fails the upload - the primary copy is already in the catalogue.
    const mirrors = Array.isArray(body.mirrors) ? body.mirrors.slice(0, 4) : [];
    for (const entry of mirrors) {
      const mirrorServer = normalizeServerId(entry && entry.server);
      if (mirrorServer === server) continue;
      const mirror = sanitizeProviderPayload(entry && entry.provider, mirrorServer);
      if (!mirror.ok) continue;
      try {
        await ctx.db
          .prepare(
            `INSERT INTO video_mirrors (video_id, provider, provider_video_id, watch_url, embed_url,
                 download_url, file_size, added_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(video_id, provider) DO UPDATE SET
               provider_video_id = excluded.provider_video_id, watch_url = excluded.watch_url,
               embed_url = excluded.embed_url, download_url = excluded.download_url,
               file_size = excluded.file_size, updated_at = excluded.updated_at`
          )
          .bind(
            written.videoId,
            mirrorServer,
            mirror.data.video_id,
            mirror.data.watch_url,
            mirror.data.embed_url,
            mirror.data.download_url || null,
            mirror.data.file_size || Number(body.file_size) || 0,
            ownerId,
            nowIso(),
            nowIso()
          )
          .run();
      } catch {
        /* a mirror must never cost a finished upload */
      }
    }
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.UPLOAD_RECORDED,
      targetType: 'video',
      targetId: written.videoId,
      targetLabel: record.original_filename,
      detail: pendingApproval ? 'guest pending approval' : null,
    });
    const row = await getVideoRow(ctx, written.videoId);
    const res = json({ ok: true, video: publicVideo(row, ctx.viewer.user) }, 201);
    if (ctx.guestCookieLine) res.headers.append('set-cookie', ctx.guestCookieLine);
    return res;
  }
  if (written.status === 200) {
    const row = await getVideoRow(ctx, written.videoId);
    return json({ ok: true, duplicate: true, video: publicVideo(row, ctx.viewer.user) });
  }
  return apiError(
    written.status,
    written.code,
    written.message,
    written.extra || {}
  );
}

function record_size(body) {
  return Number(body.file_size) || 0;
}

/**
 * Writes the catalogue row. On a provider-id conflict it returns the existing
 * row (idempotent); on any other failure it parks the payload in
 * upload_recovery so the browser can retry the metadata call only.
 */
async function writeCatalogueRow(ctx, record, extra) {
  try {
    const res = await ctx.db
      .prepare(
        `INSERT INTO videos (provider, provider_video_id, source_kind, owner_id, anon_id, album_id, title,
             original_filename, file_size, mime_type, duration, watch_url, embed_url, thumbnail_url,
             download_url, upload_date, status, is_hidden, pending_approval, idempotency_key, dup_hash,
             provider_delete_secret, link_token, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        record.provider || 'anonmp4',
        record.provider_video_id,
        record.source_kind,
        record.owner_id,
        record.anon_id,
        record.album_id,
        record.title,
        record.original_filename,
        record.file_size,
        record.mime_type,
        record.duration,
        record.watch_url,
        record.embed_url,
        record.thumbnail_url,
        record.download_url,
        record.upload_date,
        record.status,
        record.is_hidden,
        record.pending_approval,
        record.idempotency_key,
        record.dup_hash,
        record.provider_delete_secret,
        randomHex(10),
        nowIso(),
        nowIso()
      )
      .run();
    const videoId = res.meta && res.meta.last_row_id;
    if (extra && extra.payload && extra.payload.__recoveryId) {
      await ctx.db
        .prepare("UPDATE upload_recovery SET status = 'recorded', updated_at = ? WHERE id = ?")
        .bind(nowIso(), extra.payload.__recoveryId)
        .run();
    }
    return { status: 201, videoId };
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/UNIQUE constraint failed: videos.provider_video_id/i.test(msg)) {
      const existing = await ctx.db
        .prepare('SELECT id FROM videos WHERE provider_video_id = ? AND provider = ?')
        .bind(record.provider_video_id, record.provider || 'anonmp4')
        .first();
      if (existing) return { status: 200, videoId: existing.id };
    }
    if (/UNIQUE constraint failed: videos.idempotency_key/i.test(msg)) {
      const existing = await ctx.db
        .prepare('SELECT id FROM videos WHERE idempotency_key = ?')
        .bind(record.idempotency_key)
        .first();
      if (existing) return { status: 200, videoId: existing.id };
    }
    // Park it: "uploaded to provider, not yet listed".
    try {
      const payloadJson = JSON.stringify({
        record,
        owner_id: extra && extra.owner_id,
        anon_id: extra && extra.anon_id,
        client: extra && extra.payload ? { filename: extra.payload.filename } : null,
      });
      const recoveryId = (extra && extra.payload && extra.payload.__recoveryId) || null;
      if (recoveryId) {
        await ctx.db
          .prepare(
            "UPDATE upload_recovery SET payload = ?, status = 'pending', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?"
          )
          .bind(payloadJson, msg.slice(0, 300), nowIso(), recoveryId)
          .run();
      } else {
        const ins = await ctx.db
          .prepare(
            `INSERT INTO upload_recovery (idempotency_key, owner_id, anon_id, payload, status, attempts, last_error)
             VALUES (?, ?, ?, ?, 'pending', 1, ?)
             ON CONFLICT(idempotency_key) DO UPDATE SET payload = excluded.payload, status = 'pending',
               attempts = upload_recovery.attempts + 1, last_error = excluded.last_error, updated_at = ?`
          )
          .bind(
            record.idempotency_key || `auto-${record.provider_video_id}`,
            record.owner_id,
            record.anon_id,
            payloadJson,
            msg.slice(0, 300),
            nowIso()
          )
          .run();
        return {
          status: 202,
          code: 'pending_listing',
          message: 'Uploaded to provider, not yet listed. The catalogue write failed - upload it again.',
          extra: { recovery_id: ins.meta && ins.meta.last_row_id },
        };
      }
      return {
        status: 202,
        code: 'pending_listing',
        message: 'Uploaded to provider, not yet listed. Upload it again to record it.',
        extra: { recovery_id: recoveryId },
      };
    } catch (parkErr) {
      console.error('recovery_park_failed', parkErr && parkErr.message);
      return {
        status: 500,
        code: 'catalogue_failed',
        message: 'The upload reached the provider but the catalogue write failed. Check your recovery list.',
      };
    }
  }
}

export async function listRecovery(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const res = await ctx.db
    .prepare(
      `SELECT id, status, attempts, last_error, created_at, updated_at, payload
       FROM upload_recovery WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 50`
    )
    .bind(ctx.viewer.user.id)
    .all();
  const items = (res.results || []).map((r) => {
    let parsed = {};
    try {
      parsed = JSON.parse(r.payload);
    } catch {
      parsed = {};
    }
    return {
      id: r.id,
      status: r.status,
      attempts: r.attempts,
      last_error: r.last_error,
      created_at: r.created_at,
      updated_at: r.updated_at,
      filename: (parsed.record && parsed.record.original_filename) || null,
      title: (parsed.record && parsed.record.title) || null,
      provider_video_id: (parsed.record && parsed.record.provider_video_id) || null,
      record: r.status !== 'recorded' ? parsed.record : null,
    };
  });
  return json({ ok: true, items });
}

/** Retry ONLY the metadata write - the file is never uploaded twice. */
export async function retryRecovery(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const id = Number(ctx.params.id);
  const row = await ctx.db
    .prepare('SELECT * FROM upload_recovery WHERE id = ? AND owner_id = ?')
    .bind(id, ctx.viewer.user.id)
    .first();
  if (!row) return apiError(404, 'not_found', 'That recovery record does not exist.');
  if (row.status === 'recorded') return json({ ok: true, already: true });

  let parsed;
  try {
    parsed = JSON.parse(row.payload);
  } catch {
    return apiError(500, 'bad_recovery', 'That recovery record is unreadable.');
  }
  const record = parsed.record;
  if (!record) return apiError(500, 'bad_recovery', 'That recovery record is unreadable.');

  const written = await writeCatalogueRow(ctx, record, {
    owner_id: row.owner_id,
    anon_id: row.anon_id,
    payload: { ...parsed.client, __recoveryId: row.id },
  });
  if (written.status === 201 || written.status === 200) {
    await ctx.db
      .prepare("UPDATE upload_recovery SET status = 'recorded', updated_at = ? WHERE id = ?")
      .bind(nowIso(), row.id)
      .run();
    const video = await getVideoRow(ctx, written.videoId);
    return json({ ok: true, video: publicVideo(video, ctx.viewer.user) });
  }
  return apiError(written.status, written.code || 'retry_failed', written.message);
}

export async function listVideos(ctx) {
  const scope = ctx.query.get('scope') || 'open';
  const q = (ctx.query.get('q') || '').trim().slice(0, 80);
  const sortKey = VIDEO_SORTS[ctx.query.get('sort')] || 'v.created_at';
  const dir = (ctx.query.get('dir') || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const { page, size, offset } = badPage(ctx);

  const parts = [];
  const vis = visibleVideosSql(ctx.viewer, 'v');
  parts.push(andPart(`(${vis.sql})`, vis.params));

  if (scope === 'mine') {
    if (!ctx.viewer.user) return apiError(401, 'auth', 'Sign in to continue.');
    parts.push(andPart('v.owner_id = ?', [ctx.viewer.user.id]));
  } else if (scope === 'unorganized') {
    if (!ctx.viewer.user) return apiError(401, 'auth', 'Sign in to continue.');
    parts.push(andPart('v.album_id IS NULL AND (v.owner_id = ? OR ? >= ?)', [ctx.viewer.user.id, ctx.viewer.role, ROLE.MASTER]));
  } else if (scope === 'guest') {
    parts.push(andPart("v.source_kind = 'guest'", []));
  }

  const albumId = ctx.query.get('album_id');
  if (albumId) parts.push(andPart('v.album_id = ?', [Number(albumId)]));
  if (q) parts.push(andPart('(v.title LIKE ? OR v.original_filename LIKE ?)', [`%${q}%`, `%${q}%`]));

  // Tag filter: videos can have comma-separated tags
  const tagFilter = ctx.query.get('tag');
  if (tagFilter) {
    const tag = String(tagFilter).trim();
    if (tag) {
      // Match videos whose tags column contains this tag (comma-separated)
      parts.push(andPart('(v.tags LIKE ? OR v.tags LIKE ? OR v.tags LIKE ?)', [`%,${tag},%`, `%${tag},%`, `%,${tag}`]));
    }
  }

  const w = where(parts);
  const countRow = await ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM videos v LEFT JOIN albums al ON al.id = v.album_id ${w.sql}`)
    .bind(...w.params)
    .first();
  const res = await ctx.db
    .prepare(
      `SELECT v.*, al.name AS album_name, al.visibility AS album_visibility, al.link_token AS album_link_token, u.username AS owner_username, u.role_level AS owner_role
       FROM videos v
       LEFT JOIN albums al ON al.id = v.album_id
       LEFT JOIN users u ON u.id = v.owner_id
       ${w.sql}
       ORDER BY ${sortKey} ${dir}, v.id DESC
       LIMIT ? OFFSET ?`
    )
    .bind(...w.params, size, offset)
    .all();

  return json({
    ok: true,
    videos: (res.results || []).map((v) => publicVideo(v, ctx.viewer.user)),
    total: countRow ? countRow.n : 0,
    page,
    page_size: size,
    library_locked: isLibraryLocked(ctx.settings),
  });
}

/**
 * A video parked in Turso: same response shape as a hot one, read-only, with
 * its links supplied by the archive copy. If Turso cannot answer, only this
 * one video is unavailable - every other page keeps working.
 */
function archivedVideoResponse(ctx, archived) {
  if (archived.unavailable) {
    return apiError(
      503,
      'archive_unavailable',
      'This older video is stored in the archive, which is not reachable right now. Please try again later.'
    );
  }
  const row = archivedRow(archived);
  const primaryProvider = row.provider || 'anonmp4';
  const sources = [
    publicMirror({
      id: null,
      provider: primaryProvider,
      provider_video_id: row.provider_video_id,
      watch_url: row.watch_url,
      embed_url: row.embed_url,
      download_url: row.download_url,
      file_size: row.file_size,
      primary: true,
    }),
  ];
  const seen = new Set([String(primaryProvider)]);
  for (const m of archived.mirrors || []) {
    const provider = String(m.provider || '');
    if (!provider || seen.has(provider)) continue;
    seen.add(provider);
    sources.push(publicMirror(m));
  }
  return json({
    ok: true,
    archived: true,
    video: publicVideo(row, null),
    sources,
    admin: null,
    permissions: { can_edit: false, can_delete_remote: false, can_organize: false, can_report: false },
    library_locked: isLibraryLocked(ctx.settings),
  });
}

export async function getVideo(ctx) {
  const id = await videoIdByToken(ctx, ctx.params.id);
  if (!id) {
    // Not in D1: it may be parked in the archive - one card read, then Turso.
    const archived = await findArchived(ctx, ctx.params.id);
    if (archived) return archivedVideoResponse(ctx, archived);
    return apiError(404, 'not_found', 'That video does not exist.');
  }
  const row = await getVideoRow(ctx, id);
  if (!row) return apiError(404, 'not_found', 'That video does not exist.');
  const vis = visibleVideosSql(ctx.viewer, 'v');
  const allowed = await ctx.db
    .prepare(`SELECT 1 AS ok FROM videos v LEFT JOIN albums al ON al.id = v.album_id WHERE v.id = ? AND (${vis.sql})`)
    .bind(id, ...vis.params)
    .first();
  if (!allowed) return apiError(404, 'not_found', 'That video does not exist.');

  const isAdmin = ctx.viewer.role >= ROLE.MASTER;
  return json({
    ok: true,
    video: publicVideo(row, ctx.viewer.user),
    // Every server this video can be watched from (primary first).
    sources: await loadSources(ctx, id, row),
    admin: isAdmin ? adminVideo(row) : null,
    permissions: {
      can_edit: canEditVideoOwned({
        actorRole: ctx.viewer.role,
        video: row,
        viewer: ctx.viewer.user,
        settings: ctx.settings,
        allowSharedOrganize: true,
      }),
      can_delete_remote: canPermanentlyDelete(ctx.viewer.role, ctx.viewer.user ? ctx.viewer.user.flags : {}),
      can_organize: canOrganizeSharedLibrary(ctx.viewer.role, ctx.settings),
      can_report: Boolean(ctx.viewer.user && ctx.viewer.role >= ROLE.NEWBIE),
    },
    library_locked: isLibraryLocked(ctx.settings),
  });
}

// ---------------------------------------------------------------------------
// A video's links on other servers (owner, 2026-11-27): old files can have a
// link added, replaced or removed by whoever may already edit that video
// (its owner, a Master, or the Super Master).
// ---------------------------------------------------------------------------
function linksEditable(ctx, row) {
  return canEditVideoOwned({
    actorRole: ctx.viewer.role,
    video: row,
    viewer: ctx.viewer.user,
    settings: ctx.settings,
    allowSharedOrganize: true,
  });
}

export async function addMirror(ctx) {
  const id = await paramVideoId(ctx, ctx.params.id);
  const row = id ? await getVideoRow(ctx, id) : null;
  if (!row) return apiError(404, 'not_found', 'That video does not exist.');
  if (!linksEditable(ctx, row)) {
    return apiError(403, 'forbidden', 'You do not have permission to change this video\u2019s links.');
  }

  const body = await readJson(ctx.request);
  const server = normalizeServerId(body.server);
  const watch = String(body.watch_url || body.url || '').trim();
  if (!isAllowedProviderUrl(server, watch)) {
    return apiError(400, 'provider_link', `That link is not on ${serverById(server).name}'s own addresses.`);
  }

  const primaryServer = row.provider || 'anonmp4';
  if (server === primaryServer) {
    // The video's own server: this replaces the PRIMARY address.
    // A new watch address means a different file: keeping the old player or
    // download address would point at the video that was replaced.
    const replaced = watch !== String(row.watch_url || '');
    const embed =
      body.embed_url !== undefined
        ? String(body.embed_url || '').trim() || null
        : replaced
          ? null
          : row.embed_url || null;
    const download =
      body.download_url !== undefined
        ? String(body.download_url || '').trim() || null
        : replaced
          ? null
          : row.download_url || null;
    if (embed && !isAllowedProviderUrl(server, embed)) {
      return apiError(400, 'provider_link', 'That player link is not on the server\u2019s own addresses.');
    }
    if (download && !isAllowedProviderUrl(server, download)) {
      return apiError(400, 'provider_link', 'That download link is not on the server\u2019s own addresses.');
    }
    await ctx.db
      .prepare('UPDATE videos SET watch_url = ?, embed_url = ?, download_url = ?, updated_at = ? WHERE id = ?')
      .bind(watch, embed, download, nowIso(), id)
      .run();
  } else {
    await ctx.db
      .prepare(
        `INSERT INTO video_mirrors (video_id, provider, provider_video_id, watch_url, embed_url,
             download_url, file_size, added_by, created_at, updated_at)
         VALUES (?, ?, NULL, ?, NULL, NULL, ?, ?, ?, ?)
         ON CONFLICT(video_id, provider) DO UPDATE SET
           watch_url = excluded.watch_url, updated_at = excluded.updated_at`
      )
      .bind(
        id,
        server,
        watch,
        Number(row.file_size) || 0,
        ctx.viewer.user ? ctx.viewer.user.id : null,
        nowIso(),
        nowIso()
      )
      .run();
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.VIDEO_UPDATE,
    targetType: 'video',
    targetId: id,
    targetLabel: `${row.original_filename || row.title} (${serverById(server).name} link)`,
  });
  return json({ ok: true, sources: await loadSources(ctx, id, await getVideoRow(ctx, id)) });
}

export async function deleteMirror(ctx) {
  const id = await paramVideoId(ctx, ctx.params.id);
  const row = id ? await getVideoRow(ctx, id) : null;
  if (!row) return apiError(404, 'not_found', 'That video does not exist.');
  if (!linksEditable(ctx, row)) {
    return apiError(403, 'forbidden', 'You do not have permission to change this video\u2019s links.');
  }
  const mirrorId = Number(ctx.params.mirrorId);
  const mirror = Number.isInteger(mirrorId)
    ? await ctx.db
        .prepare('SELECT id, provider FROM video_mirrors WHERE id = ? AND video_id = ?')
        .bind(mirrorId, id)
        .first()
    : null;
  if (!mirror) return apiError(404, 'not_found', 'That link is not on this video.');
  await ctx.db.prepare('DELETE FROM video_mirrors WHERE id = ?').bind(mirrorId).run();
  return json({ ok: true, sources: await loadSources(ctx, id, row) });
}

export async function updateVideo(ctx) {
  const id = Number(ctx.params.id);
  const row = await getVideoRow(ctx, id);
  if (!row) return apiError(404, 'not_found', 'That video does not exist.');

  const editable = canEditVideoOwned({
    actorRole: ctx.viewer.role,
    video: row,
    viewer: ctx.viewer.user,
    settings: ctx.settings,
    allowSharedOrganize: true,
  });
  if (!editable) {
    // A Member stopped by the global lock gets the explanatory message.
    if (
      row.album_type === 'shared' &&
      Number(ctx.viewer.role) === ROLE.MEMBER &&
      isLibraryLocked(ctx.settings)
    ) {
      return apiError(
        423,
        'library_locked',
        'Shared library organization is temporarily locked by administration.'
      );
    }
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }

  const body = await readJson(ctx.request);
  const sets = [];
  const params = [];

  if (body.title !== undefined) {
    const t = validateTitle(body.title);
    if (!t.ok) return apiError(400, 'title', t.message);
    sets.push('title = ?');
    params.push(t.value);
  }
  if (body.album_id !== undefined) {
    const target = await resolveTargetAlbum(ctx, body.album_id);
    if (!target.ok) return apiError(target.status, target.code || 'album', target.message);
    if (target.foreignDefault) {
      return apiError(403, 'default_folder', 'Only the owner can put files into their own default folder.');
    }
    sets.push('album_id = ?');
    params.push(target.album ? target.album.id : null);
  }
  if (body.min_role_level !== undefined) {
    const level = Number(body.min_role_level);
    if (!Number.isInteger(level) || level < 0 || level > 4) {
      return apiError(400, 'min_role_level', 'Rank visibility must be 0 (everyone) up to 4 (Super Master only).');
    }
    sets.push('min_role_level = ?');
    params.push(level);
  }
  if (body.status !== undefined) {
    if (ctx.viewer.role < ROLE.MASTER) {
      return apiError(403, 'forbidden', 'Only Masters can change visibility status.');
    }
    if (!['active', 'hidden', 'unlisted'].includes(body.status)) {
      return apiError(400, 'status', 'Status must be active, hidden or unlisted.');
    }
    sets.push('status = ?', 'is_hidden = ?');
    params.push(body.status, body.status === 'hidden' ? 1 : 0);
  }
  if (!sets.length) return apiError(400, 'empty', 'Nothing to update.');

  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(id);
  await ctx.db.prepare(`UPDATE videos SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.VIDEO_UPDATE,
    targetType: 'video',
    targetId: id,
    targetLabel: row.original_filename,
  });

  const updated = await getVideoRow(ctx, id);
  return json({ ok: true, video: publicVideo(updated, ctx.viewer.user) });
}

/** Removes a video from the catalogue only. The provider file is untouched. */
export async function removeVideo(ctx) {
  const id = Number(ctx.params.id);
  const row = await getVideoRow(ctx, id);
  if (!row) return apiError(404, 'not_found', 'That video does not exist.');
  const editable = canEditVideoOwned({
    actorRole: ctx.viewer.role,
    video: row,
    viewer: ctx.viewer.user,
    settings: ctx.settings,
  });
  if (!editable) return apiError(403, 'forbidden', 'You do not have permission to do that.');

  // Soft delete: the row keeps its album and owner so the Super Master's
  // recycle bin can restore it in one UPDATE. `removed_by` decides whether it
  // lands in the bin (removals by anyone except the Super Master are
  // reversible; the Super Master's own removals stay out of the bin).
  await ctx.db
    .prepare("UPDATE videos SET status = 'removed', removed_by = ?, removed_at = ?, updated_at = ? WHERE id = ?")
    .bind(ctx.viewer.user ? ctx.viewer.user.id : null, nowIso(), nowIso(), id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.VIDEO_DELETE,
    targetType: 'video',
    targetId: id,
    targetLabel: row.original_filename,
    detail: 'removed from catalogue; provider file untouched',
  });
  return json({ ok: true, remote_file_remains: true });
}

/** Bulk move: only database links change; nothing is re-uploaded. */
export async function moveVideos(ctx) {
  const body = await readJson(ctx.request);
  const ids = Array.isArray(body.video_ids) ? body.video_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) return apiError(400, 'ids', 'No videos selected.');
  if (ids.length > MAX_BULK) return apiError(400, 'ids', `At most ${MAX_BULK} videos per move.`);

  let target = { ok: true, album: null };
  if (body.album_id != null && body.album_id !== '') {
    target = await resolveTargetAlbum(ctx, body.album_id);
    if (!target.ok) return apiError(target.status, target.code || 'album', target.message);
    if (target.foreignDefault) {
      return apiError(403, 'default_folder', 'Only the owner can put files into their own default folder.');
    }
  }

  const placeholders = ids.map(() => '?').join(',');
  const rows = await ctx.db
    .prepare(
      `SELECT v.id, v.owner_id, v.source_kind, v.album_id, al.type AS album_type, al.owner_id AS album_owner_id
       FROM videos v LEFT JOIN albums al ON al.id = v.album_id WHERE v.id IN (${placeholders})`
    )
    .bind(...ids)
    .all();
  const list = rows.results || [];

  let changed = 0;
  const rejected = [];
  for (const row of list) {
    const touchesShared = row.album_type === 'shared' || (target.album && target.album.type === 'shared');
    // The lock is checked FIRST so a Member gets the lock message (423) and a
    // Newbie gets a plain refusal (403) - never a silent no-op.
    if (touchesShared && !canOrganizeSharedLibrary(ctx.viewer.role, ctx.settings)) {
      if (Number(ctx.viewer.role) === ROLE.MEMBER) {
        return apiError(
          423,
          'library_locked',
          'Shared library organization is temporarily locked by administration.'
        );
      }
      return apiError(403, 'forbidden', 'You do not have permission to organize the shared library.');
    }
    const editable = canEditVideoOwned({
      actorRole: ctx.viewer.role,
      video: row,
      viewer: ctx.viewer.user,
      settings: ctx.settings,
      allowSharedOrganize: true,
    });
    if (!editable) {
      rejected.push(row.id);
      continue;
    }
    await ctx.db
      .prepare('UPDATE videos SET album_id = ?, updated_at = ? WHERE id = ?')
      .bind(target.album ? target.album.id : null, nowIso(), row.id)
      .run();
    changed += 1;
  }

  return json({ ok: true, moved: changed, rejected });
}

/** Bulk metadata edit (display titles only). */
export async function bulkUpdateVideos(ctx) {
  const body = await readJson(ctx.request);
  const ids = Array.isArray(body.video_ids) ? body.video_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) return apiError(400, 'ids', 'No videos selected.');
  if (ids.length > MAX_BULK) return apiError(400, 'ids', `At most ${MAX_BULK} videos per change.`);
  if (body.title_prefix === undefined && body.status === undefined) {
    return apiError(400, 'empty', 'Nothing to change.');
  }

  const placeholders = ids.map(() => '?').join(',');
  const rows = await ctx.db
    .prepare(`SELECT v.*, al.type AS album_type FROM videos v LEFT JOIN albums al ON al.id = v.album_id WHERE v.id IN (${placeholders})`)
    .bind(...ids)
    .all();

  let changed = 0;
  for (const row of rows.results || []) {
    const editable = canEditVideoOwned({
      actorRole: ctx.viewer.role,
      video: row,
      viewer: ctx.viewer.user,
      settings: ctx.settings,
      allowSharedOrganize: true,
    });
    if (!editable) continue;
    if (body.status !== undefined) {
      if (ctx.viewer.role < ROLE.MASTER) continue;
      if (!['active', 'hidden', 'unlisted'].includes(body.status)) continue;
      await ctx.db
        .prepare('UPDATE videos SET status = ?, is_hidden = ?, updated_at = ? WHERE id = ?')
        .bind(body.status, body.status === 'hidden' ? 1 : 0, nowIso(), row.id)
        .run();
      changed += 1;
    } else if (body.title_prefix !== undefined) {
      const prefix = String(body.title_prefix).slice(0, 60);
      const next = `${prefix}${row.title}`.slice(0, 120);
      await ctx.db.prepare('UPDATE videos SET title = ?, updated_at = ? WHERE id = ?').bind(next, nowIso(), row.id).run();
      changed += 1;
    }
  }
  return json({ ok: true, updated: changed });
}

// ---------------------------------------------------------------------------
// Permanent deletion - separate from moderation, verified provider call.
// ---------------------------------------------------------------------------
/**
 * POST /api/videos/:id/track - count a watch or a download so search can show
 * the popular files first. One indexed UPDATE, rate limited per viewer, and
 * the counters only ever go up.
 */
export async function trackVideo(ctx) {
  const id = Number(ctx.params.id);
  const row = await getVideoRow(ctx, id);
  if (!row) return apiError(404, 'not_found', 'That video does not exist.');

  const key = ctx.viewer.user ? `track:u${ctx.viewer.user.id}` : `track-ip:${ctx.ipHash}`;
  const rl = await consume(ctx.db, key, RATE.track);
  if (!rl.ok) {
    return apiError(429, 'rate_limited', 'Too many clicks. Please wait a moment.', {
      retry_after: rl.retryAfter,
    });
  }

  const body = await readJson(ctx.request);
  const download = body.kind === 'download';
  // The column name is picked from a fixed pair, never from the request.
  const column = download ? 'download_count' : 'view_count';
  await ctx.db.prepare(`UPDATE videos SET ${column} = ${column} + 1 WHERE id = ?`).bind(id).run();

  return json({ ok: true, kind: download ? 'download' : 'watch' });
}

export async function permanentDelete(ctx) {
  const id = Number(ctx.params.id);
  const row = await getVideoRow(ctx, id);
  if (!row) return apiError(404, 'not_found', 'That video does not exist.');

  // Permission is read FRESH from the database immediately before the action.
  const me = ctx.viewer.user
    ? await ctx.db
        .prepare('SELECT role_level, can_permanently_delete_videos FROM users WHERE id = ?')
        .bind(ctx.viewer.user.id)
        .first()
    : null;
  if (!me) return apiError(401, 'auth', 'Sign in to continue.');
  if (!canPermanentlyDelete(me.role_level, me)) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.DELETION_EXECUTE,
      targetType: 'video',
      targetId: id,
      outcome: 'denied',
      detail: 'permission missing',
    });
    return apiError(403, 'forbidden', 'You do not have permission to permanently delete videos.');
  }

  const body = await readJson(ctx.request).catch(() => ({}));
  if (String(body.confirm || '').trim() !== 'DELETE') {
    return apiError(400, 'confirm', 'Type DELETE to confirm permanent deletion.');
  }

  const task = await ctx.db.prepare('SELECT * FROM deletion_tasks WHERE video_id = ?').bind(id).first();
  if (task && task.status === 'done' && task.confirmed) {
    return json({ ok: true, already_deleted: true });
  }
  if (!row.provider_delete_secret) {
    if (task) {
      await ctx.db
        .prepare("UPDATE deletion_tasks SET status = 'awaiting_retry', last_error = ?, updated_at = ? WHERE id = ?")
        .bind('no stored deletion token', nowIso(), task.id)
        .run();
    }
    return apiError(
      409,
      'no_delete_token',
      'No deletion token is stored for this video, so it cannot be removed from the provider. Use hide or unlist instead - the remote file remains on the provider.'
    );
  }

  // record intent
  if (task) {
    await ctx.db
      .prepare("UPDATE deletion_tasks SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?")
      .bind(nowIso(), task.id)
      .run();
  } else {
    await ctx.db
      .prepare(
        `INSERT INTO deletion_tasks (video_id, requested_by, status, reason, attempts, priority_score)
         VALUES (?, ?, 'running', ?, 1, 0)`
      )
      .bind(id, ctx.viewer.user.id, 'manual permanent deletion')
      .run();
  }

  const result = await deleteRemoteVideo(row.provider_delete_secret, ctx.env);
  const taskId = (await ctx.db.prepare('SELECT id FROM deletion_tasks WHERE video_id = ?').bind(id).first()).id;

  if (result.ok) {
    await ctx.db
      .prepare(
        `UPDATE videos SET status = 'removed', is_hidden = 1, remote_deleted_at = ?, updated_at = ? WHERE id = ?`
      )
      .bind(nowIso(), nowIso(), id)
      .run();
    await ctx.db
      .prepare(
        `UPDATE deletion_tasks SET status = 'done', confirmed = 1, provider_response = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind((result.response || result.message || '').slice(0, 500), nowIso(), nowIso(), taskId)
      .run();
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.DELETION_EXECUTE,
      targetType: 'video',
      targetId: id,
      targetLabel: row.original_filename,
      outcome: 'ok',
      detail: `provider HTTP ${result.status}`,
    });
    return json({ ok: true, deleted: true });
  }

  await ctx.db
    .prepare(
      `UPDATE deletion_tasks SET status = 'awaiting_retry', last_error = ?, provider_response = ?, updated_at = ? WHERE id = ?`
    )
    .bind(
      (result.message || 'provider refused').slice(0, 300),
      (result.response || '').slice(0, 500),
      nowIso(),
      taskId
    )
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.REMOTE_DELETE_FAILED,
    targetType: 'video',
    targetId: id,
    outcome: 'failed',
    detail: result.message || 'provider unreachable',
  });
  return apiError(
    502,
    'remote_failed',
    `The provider did not confirm the deletion (${result.message || 'no answer'}). The record was kept and marked awaiting_retry.`
  );
}