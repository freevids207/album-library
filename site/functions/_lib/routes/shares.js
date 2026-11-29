// routes/shares.js - temporary share links.
// The URL token is random (>=128 bits) and only its SHA-256 is stored.
// Expiry and revocation are enforced on EVERY request, and deleting a share
// never deletes a file. Expiry only controls access through this website: the
// provider's direct URLs may keep working (stated in the UI and README).

import { json, apiError, readJson } from '../http.js';
import { ROLE, RATE } from '../config.js';
import { randomToken, sha256Hex, hashPassword, verifyPassword } from '../crypto.js';
import { canCreateShare, canRevokeShare } from '../perms.js';
import { visibleAlbumsSql, visibleVideosSql, ensureGuest } from '../query.js';
import { publicVideo, publicAlbum, shareOut } from '../serialize.js';
import { consume } from '../ratelimit.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';

// (Expiry is decided by the site's share_expiry_days setting - the old
//  client-chosen DURATIONS list is gone; see createShare.)

// One link per upload batch (owner rule): a batch can be a few hundred files,
// so the per-link ceiling had to grow with it. It is still a ceiling - a share
// row costs one insert per item, and 500 is far above any real batch.
const MAX_ITEMS = 500;
const MAX_PASSWORD_ATTEMPTS = 5;

/** The universal system account every anonymous visitor's shares hang off.
 *  Created by migration 0010; can never log in; hidden from all public
 *  queries; the name 'guest' is reserved from registration. */
async function systemGuestUserId(ctx) {
  const row = await ctx.db
    .prepare("SELECT id FROM users WHERE normalized_username = 'guest' AND role_level = 0")
    .first();
  return row ? row.id : null;
}

/** A share folder name: optional, 1-60 characters once trimmed. */
function shareName(raw) {
  const name = String(raw == null ? '' : raw).trim().slice(0, 60);
  return name;
}

/** Only files and folders the sharer may actually share. */
async function filterShareable(ctx, items, { anonId = null } = {}) {
  const videoIds = items.filter((i) => i && i.type === 'video').map((i) => Number(i.id)).filter(Boolean);
  const albumIds = items.filter((i) => i && i.type === 'album').map((i) => Number(i.id)).filter(Boolean);
  const allowedVideoIds = [];
  const allowedAlbumIds = [];

  if (videoIds.length) {
    const ph = videoIds.map(() => '?').join(',');
    // Signed-in accounts share their own files; guests share the files their
    // anonymous session uploaded (owner_id stays NULL on guest uploads).
    const ownership = anonId != null ? '(v.owner_id IS NULL AND v.anon_id = ?)' : 'v.owner_id = ?';
    const ownershipValue = anonId != null ? anonId : ctx.viewer.user.id;
    const rows = await ctx.db
      .prepare(
        `SELECT v.id FROM videos v WHERE v.id IN (${ph}) AND v.status = 'active' AND v.is_hidden = 0
           AND (${ownership} OR ? >= ?)`
      )
      .bind(...videoIds, ownershipValue, ctx.viewer.role, ROLE.MASTER)
      .all();
    for (const r of rows.results || []) allowedVideoIds.push(r.id);
  }
  if (albumIds.length) {
    const vis = visibleAlbumsSql(ctx.viewer, 'al');
    const ph = albumIds.map(() => '?').join(',');
    const rows = await ctx.db
      .prepare(
        `SELECT al.id FROM albums al WHERE al.id IN (${ph}) AND (${vis.sql})`
      )
      .bind(...albumIds, ...vis.params)
      .all();
    for (const r of rows.results || []) allowedAlbumIds.push(r.id);
  }
  return { allowedVideoIds, allowedAlbumIds };
}

export async function createShare(ctx) {
  // Share links are for EVERYONE, guests included (owner rule). Signed-in
  // accounts own their shares; guest shares hang off the universal system
  // Guest account (migration 0010_system_guest_user.sql) because
  // shares.owner_id cannot be NULL, and are rate-limited per anon session.
  let ownerId = null;
  let anonId = null;
  if (ctx.viewer.user) {
    if (!canCreateShare(ctx.viewer.role)) {
      return apiError(403, 'forbidden', 'You do not have permission to do that.');
    }
    ownerId = ctx.viewer.user.id;
  } else {
    const anon = await ensureGuest(ctx);
    if (!anon) return apiError(409, 'guest_session', 'Could not start a guest session. Reload the page.');
    anonId = anon.id;
    ownerId = await systemGuestUserId(ctx);
    if (!ownerId) {
      return apiError(503, 'not_ready', 'Guest sharing is not set up on this deployment yet. Please sign in to share.');
    }
  }
  const rl = await consume(ctx.db, anonId != null ? `share:g${anonId}` : `share:u${ownerId}`, RATE.shareCreate);
  if (!rl.ok) return apiError(429, 'rate_limited', 'Too many shares created. Please wait.', { retry_after: rl.retryAfter });

  const body = await readJson(ctx.request);
  // Expiry is a SITE rule now (owner, 2026-10-30): the Super Master sets the
  // window (share_expiry_days, default 60 days) - the client may no longer
  // pick its own lifetime. Successful opens slide it forward (share_expiry_reset).
  const expiryDays = Number(ctx.settings.share_expiry_days) > 0 ? Number(ctx.settings.share_expiry_days) : 60;
  const duration = expiryDays * 86400;
  const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
  // An empty share folder is allowed when it is given a name: files are added
  // to it afterwards, from any album ("add links to a temporary share folder").
  const name = shareName(body.name);
  if (!items.length && !name) {
    return apiError(400, 'items', 'Give the share folder a name or select at least one file or album.');
  }

  const { allowedVideoIds, allowedAlbumIds } = await filterShareable(ctx, items, { anonId });
  if (items.length && !allowedVideoIds.length && !allowedAlbumIds.length) {
    return apiError(403, 'forbidden', anonId != null ? 'You can only share the files you uploaded.' : 'You can only share files and albums you own.');
  }

  const token = randomToken(24); // 192 bits
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + duration * 1000).toISOString();
  let passwordHash = null;
  if (typeof body.password === 'string' && body.password.length > 0) {
    if (body.password.length > 64) return apiError(400, 'password', 'Share password is too long.');
    passwordHash = await hashPassword(body.password);
  }

  const ins = await ctx.db
    .prepare('INSERT INTO shares (owner_id, token_hash, password_hash, expires_at, name) VALUES (?, ?, ?, ?, ?)')
    .bind(ownerId, tokenHash, passwordHash, expiresAt, name || null)
    .run();
  const shareId = ins.meta && ins.meta.last_row_id;

  const stmts = [];
  for (const id of allowedVideoIds) {
    stmts.push(ctx.db.prepare('INSERT OR IGNORE INTO share_items (share_id, item_type, item_id) VALUES (?, ?, ?)').bind(shareId, 'video', id));
  }
  for (const id of allowedAlbumIds) {
    stmts.push(ctx.db.prepare('INSERT OR IGNORE INTO share_items (share_id, item_type, item_id) VALUES (?, ?, ?)').bind(shareId, 'album', id));
  }
  if (stmts.length) await ctx.db.batch(stmts);

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.SHARE_CREATE,
    targetType: 'share',
    targetId: shareId,
    detail: `${allowedVideoIds.length} videos, ${allowedAlbumIds.length} albums`,
  });

  return json(
    {
      ok: true,
      share: {
        id: shareId,
        name: name || null,
        token,
        url_path: `/share.html?t=${encodeURIComponent(token)}`,
        expires_at: expiresAt,
        has_password: Boolean(passwordHash),
        item_count: allowedVideoIds.length + allowedAlbumIds.length,
        active: true,
      },
    },
    201
  );
}

/**
 * POST /api/shares/:id/items - drop more files (or whole folders) into an
 * existing share folder, so one link can carry videos from several albums.
 * The owner adds to it until it expires; nobody else may touch it.
 */
export async function addShareItems(ctx) {
  const id = Number(ctx.params.id);
  const body = await readJson(ctx.request);
  const row = await ctx.db.prepare('SELECT * FROM shares WHERE id = ?').bind(id).first();
  if (!row) return apiError(404, 'not_found', 'That share does not exist.');
  if (row.revoked_at) return apiError(410, 'revoked', 'That share link has been revoked.');
  if (row.expires_at <= new Date().toISOString()) {
    return apiError(410, 'expired', 'That share link has expired - make a new one.');
  }

  // Signed-in accounts edit their own link; a guest proves it owns the link
  // with the link's own secret token (192 bits, only ever shown to whoever
  // created it, stored hashed). Without this a guest batch would need one new
  // link per file - the owner's rule is ONE link per upload batch.
  let anonId = null;
  if (ctx.viewer.user) {
    if (!canRevokeShare({ actorRole: ctx.viewer.role, ownerId: row.owner_id, viewerId: ctx.viewer.user.id })) {
      return apiError(403, 'forbidden', 'You do not have permission to do that.');
    }
  } else {
    const token = typeof body.token === 'string' ? body.token : '';
    const systemGuest = await systemGuestUserId(ctx);
    if (!token || !systemGuest || Number(row.owner_id) !== Number(systemGuest)) {
      return apiError(403, 'forbidden', 'You do not have permission to do that.');
    }
    if ((await sha256Hex(token)) !== row.token_hash) {
      return apiError(403, 'forbidden', 'That share link is not yours to edit.');
    }
    const anon = await ensureGuest(ctx);
    if (!anon) return apiError(409, 'guest_session', 'Could not start a guest session. Reload the page.');
    anonId = anon.id;
    const rl = await consume(ctx.db, `share:g${anonId}`, RATE.shareCreate);
    if (!rl.ok) return apiError(429, 'rate_limited', 'Too many share changes. Please wait.', { retry_after: rl.retryAfter });
  }

  const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
  if (!items.length) return apiError(400, 'items', 'Select at least one file or album to add.');
  const { allowedVideoIds, allowedAlbumIds } = await filterShareable(ctx, items, { anonId });
  if (!allowedVideoIds.length && !allowedAlbumIds.length) {
    return apiError(403, 'forbidden', 'You can only add files and albums you own.');
  }

  const countRow = await ctx.db
    .prepare('SELECT COUNT(*) AS n FROM share_items WHERE share_id = ?')
    .bind(id)
    .first();
  const used = countRow ? countRow.n : 0;
  if (used >= MAX_ITEMS) {
    return apiError(400, 'full', `A share folder holds at most ${MAX_ITEMS} items.`);
  }

  const stmts = [];
  for (const vid of allowedVideoIds) {
    stmts.push(
      ctx.db.prepare('INSERT OR IGNORE INTO share_items (share_id, item_type, item_id) VALUES (?, ?, ?)').bind(id, 'video', vid)
    );
  }
  for (const alb of allowedAlbumIds) {
    stmts.push(
      ctx.db.prepare('INSERT OR IGNORE INTO share_items (share_id, item_type, item_id) VALUES (?, ?, ?)').bind(id, 'album', alb)
    );
  }
  if (stmts.length) await ctx.db.batch(stmts);

  const totalRow = await ctx.db
    .prepare('SELECT COUNT(*) AS n FROM share_items WHERE share_id = ?')
    .bind(id)
    .first();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.SHARE_CREATE,
    targetType: 'share',
    targetId: id,
    detail: `added ${allowedVideoIds.length} videos, ${allowedAlbumIds.length} albums`,
  });

  return json({
    ok: true,
    added: allowedVideoIds.length + allowedAlbumIds.length,
    share: { ...shareOut({ ...row, id }), item_count: totalRow ? totalRow.n : used },
  });
}

export async function listShares(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const res = await ctx.db
    .prepare(
      `SELECT s.id, s.name, s.token_hash, s.password_hash, s.expires_at, s.revoked_at, s.created_at,
              (SELECT COUNT(*) FROM share_items si WHERE si.share_id = s.id) AS item_count
       FROM shares s WHERE s.owner_id = ? ORDER BY s.created_at DESC LIMIT 50`
    )
    .bind(ctx.viewer.user.id)
    .all();
  return json({ ok: true, shares: (res.results || []).map((s) => shareOut(s)) });
}

export async function revokeShare(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const id = Number(ctx.params.id);
  const row = await ctx.db.prepare('SELECT * FROM shares WHERE id = ?').bind(id).first();
  if (!row) return apiError(404, 'not_found', 'That share does not exist.');
  if (!canRevokeShare({ actorRole: ctx.viewer.role, ownerId: row.owner_id, viewerId: ctx.viewer.user.id })) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  await ctx.db
    .prepare('UPDATE shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(new Date().toISOString(), id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.SHARE_REVOKE,
    targetType: 'share',
    targetId: id,
  });
  return json({ ok: true, revoked: true });
}

async function resolveShare(ctx) {
  const token = (ctx.params.token || '').trim();
  if (!token) return { error: apiError(404, 'not_found', 'That share link does not exist.') };
  const hash = await sha256Hex(token);
  const row = await ctx.db.prepare('SELECT * FROM shares WHERE token_hash = ?').bind(hash).first();
  if (!row) return { error: apiError(404, 'not_found', 'That share link does not exist.') };
  if (row.revoked_at) return { error: apiError(410, 'revoked', 'This share link has been revoked by its owner.') };
  if (row.expires_at <= new Date().toISOString()) {
    return { error: apiError(410, 'expired', 'This share link has expired.') };
  }
  if (row.locked_until && row.locked_until > new Date().toISOString()) {
    return { error: apiError(429, 'locked', 'Too many wrong passwords. Try again later.') };
  }
  return { share: row };
}

export async function getShare(ctx) {
  const resolved = await resolveShare(ctx);
  if (resolved.error) return resolved.error;
  const share = resolved.share;

  if (share.password_hash) {
    const unlocked = await isUnlocked(ctx, share);
    if (!unlocked) {
      return json({ ok: false, requires_password: true, error: { code: 'password_required', message: 'This share is password protected.' } }, 401);
    }
  }

  // Sliding expiry (owner, 2026-10-30): "whenever someone opens it its
  // expiry resets" - every SUCCESSFUL open pushes the expiry a full window
  // into the future (share_expiry_days, default 60). One small write per
  // open; the Super Master can switch the behaviour off (share_expiry_reset).
  // Expired links never reach this point: they land on the expired page.
  if (ctx.settings.share_expiry_reset !== '0') {
    const days = Number(ctx.settings.share_expiry_days) > 0 ? Number(ctx.settings.share_expiry_days) : 60;
    const next = new Date(Date.now() + days * 86400000).toISOString();
    try {
      await ctx.db.prepare('UPDATE shares SET expires_at = ? WHERE id = ?').bind(next, share.id).run();
    } catch {
      /* never fail an open over the slide */
    }
  }

  const items = await ctx.db
    .prepare('SELECT item_type, item_id FROM share_items WHERE share_id = ?')
    .bind(share.id)
    .all();
  const list = items.results || [];
  const videoIds = list.filter((i) => i.item_type === 'video').map((i) => i.item_id);
  const albumIds = list.filter((i) => i.item_type === 'album').map((i) => i.item_id);

  const videos = [];
  const albums = [];

  if (videoIds.length) {
    const ph = videoIds.map(() => '?').join(',');
    const res = await ctx.db
      .prepare(
        `SELECT v.*, al.name AS album_name, al.visibility AS album_visibility, al.link_token AS album_link_token, u.username AS owner_username, u.role_level AS owner_role
         FROM videos v LEFT JOIN albums al ON al.id = v.album_id LEFT JOIN users u ON u.id = v.owner_id
         WHERE v.id IN (${ph}) AND v.status = 'active' AND v.is_hidden = 0`
      )
      .bind(...videoIds)
      .all();
    for (const r of res.results || []) videos.push(publicVideo(r, ctx.viewer.user));
  }

  if (albumIds.length) {
    const ph = albumIds.map(() => '?').join(',');
    const res = await ctx.db
      .prepare(
        `SELECT al.*, u.username AS owner_username, u.role_level AS owner_role,
                (SELECT COUNT(*) FROM videos v WHERE v.album_id = al.id AND v.status != 'removed') AS video_count
         FROM albums al LEFT JOIN users u ON u.id = al.owner_id WHERE al.id IN (${ph})`
      )
      .bind(...albumIds)
      .all();
    for (const r of res.results || []) {
      if (Number(r.locked) === 1) continue;
      albums.push(publicAlbum(r, ctx.viewer.user));
      const vid = await ctx.db
        .prepare(
          `SELECT v.*, al.name AS album_name, al.visibility AS album_visibility, al.link_token AS album_link_token, u.username AS owner_username, u.role_level AS owner_role
           FROM videos v LEFT JOIN albums al ON al.id = v.album_id LEFT JOIN users u ON u.id = v.owner_id
           WHERE v.album_id = ? AND v.status = 'active' AND v.is_hidden = 0
           ORDER BY v.created_at DESC LIMIT ${MAX_ITEMS}`
        )
        .bind(r.id)
        .all();
      for (const v of vid.results || []) videos.push(publicVideo(v, ctx.viewer.user));
    }
  }

  return json({
    ok: true,
    share: shareOut(share),
    videos,
    albums,
    note: 'Expiry only controls access through this website. Direct provider links may keep working.',
  });
}

async function isUnlocked(ctx, share) {
  const cookies = ctx.cookies || {};
  const val = cookies[`al_share_${share.id}`];
  if (!val || !share.unlock_hash) return false;
  return (await sha256Hex(val)) === share.unlock_hash;
}

export async function unlockShare(ctx) {
  const resolved = await resolveShare(ctx);
  if (resolved.error) return resolved.error;
  const share = resolved.share;
  if (!share.password_hash) return json({ ok: true, unlocked: true });

  const body = await readJson(ctx.request);
  const password = typeof body.password === 'string' ? body.password : '';
  const ok = await verifyPassword(password, share.password_hash);
  if (!ok) {
    const attempts = (share.failed_attempts || 0) + 1;
    const patch = { failed_attempts: attempts };
    if (attempts >= MAX_PASSWORD_ATTEMPTS) {
      patch.locked_until = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      patch.failed_attempts = 0;
    }
    await ctx.db
      .prepare('UPDATE shares SET failed_attempts = ?, locked_until = ? WHERE id = ?')
      .bind(patch.failed_attempts, patch.locked_until || null, share.id)
      .run();
    return apiError(401, 'bad_password', 'That share password is not correct.');
  }
  const token = randomToken(18);
  await ctx.db
    .prepare('UPDATE shares SET failed_attempts = 0, locked_until = NULL, unlock_hash = ? WHERE id = ?')
    .bind(await sha256Hex(token), share.id)
    .run();
  const res = json({ ok: true, unlocked: true });
  res.headers.append(
    'set-cookie',
    `al_share_${share.id}=${encodeURIComponent(token)}; Path=/; Max-Age=3600; SameSite=Lax; Secure`
  );
  return res;
}