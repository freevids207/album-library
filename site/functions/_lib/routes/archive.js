// routes/archive.js - the public archive shelf and the owner's controls for it.
//
// Cold videos are in Turso. These routes never make an ordinary page wait on
// Turso: the listing reads D1 index cards only, and a sweep or a bring-back is
// an explicit owner action that reports exactly what happened.

import { json, apiError, readJson } from '../http.js';
import { badPage } from '../query.js';
import { listArchived, sweepArchive, archiveStatus, restoreVideo } from '../coldstore.js';

/** The listing shape of a cold video: no links, because links live in Turso. */
function cardPayload(card) {
  return {
    id: card.id,
    title: card.title,
    filename: card.original_filename,
    file_size: card.file_size,
    mime_type: card.mime_type || null,
    thumbnail_url: card.thumbnail_url || null,
    album_id: card.album_id,
    album_name: card.album_name || null,
    album_link_id: card.album_link_token || null,
    owner_username: card.owner_username || null,
    min_role_level: Number(card.min_role_level) || 0,
    view_count: Number(card.view_count) || 0,
    download_count: Number(card.download_count) || 0,
    created_at: card.created_at,
    link_id: card.link_token,
    archived: true,
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** GET /api/archive - public list of cold videos (index cards only). */
export async function listArchive(ctx) {
  const { page, size } = badPage(ctx);
  const albumId = ctx.query.get('album_id');
  const { total, rows } = await listArchived(ctx, {
    page,
    size,
    albumId: albumId ? Number(albumId) : null,
  });
  return json({
    ok: true,
    archived: true,
    videos: rows.map(cardPayload),
    total,
    page,
    page_size: size,
  });
}

/** GET /api/admin/archive - how many videos are parked, and the last sweep. */
export async function getArchiveStatus(ctx) {
  const guard = ctx.requireSuper();
  if (guard) return guard;
  return json({ ok: true, ...(await archiveStatus(ctx)) });
}

/**
 * POST /api/admin/archive/sweep - move long-unopened videos to Turso.
 * Body: { days = 30, max_views = 5, limit = 200, apply = false }
 * Without apply:true it only reports what it WOULD move.
 */
export async function runArchiveSweep(ctx) {
  const guard = ctx.requireSuper();
  if (guard) return guard;
  const body = await readJson(ctx.request).catch(() => ({}));
  const report = await sweepArchive(ctx, {
    days: clampInt(body.days, 1, 3650, 30),
    maxViews: clampInt(body.max_views, 0, 1000000, 5),
    limit: clampInt(body.limit, 1, 500, 200),
    apply: body.apply === true,
  });
  return json({ ok: true, ...report });
}

/** POST /api/admin/archive/restore - bring archived videos back to D1. */
export async function restoreArchived(ctx) {
  const guard = ctx.requireSuper();
  if (guard) return guard;
  const body = await readJson(ctx.request).catch(() => ({}));
  const ids = Array.isArray(body.ids)
    ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100)
    : [];
  if (!ids.length) return apiError(400, 'ids', 'Choose at least one archived video.');

  const out = { ok: true, restored: 0, failed: 0, errors: [] };
  for (const id of ids) {
    const res = await restoreVideo(ctx, id);
    if (res.ok) out.restored += 1;
    else {
      out.failed += 1;
      if (out.errors.length < 5) out.errors.push({ id, reason: res.reason, message: res.message });
    }
  }
  return json(out);
}
