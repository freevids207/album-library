// coldstore.js - the garage half of the library.
//
// A video is either HOT (its whole row lives in Cloudflare D1, as always) or
// COLD (the whole row plus its old server links live in Turso, and only a small
// index card stays in D1). Nothing is ever in both places: every move is a
// copy-then-delete, and the delete only happens after the copy is confirmed.
//
// Cold videos keep their direct link working (by their 20-hex token), but they
// are no longer in the normal folder lists and counts. GET /api/archive lists
// the cards; GET /api/videos/:token opens one from Turso.
//
// If Turso is not configured, or does not answer, nothing breaks: sweeping is
// skipped, and an archived video answers "temporarily unavailable" while every
// hot page keeps working.

import { setSetting } from './db.js';
import { createTursoClient } from './turso.js';

// The exact column list, in one place, so a migration can never half-copy a row.
export const VIDEO_COLUMNS = [
  'id', 'provider', 'provider_video_id', 'source_kind', 'owner_id', 'anon_id', 'album_id',
  'title', 'original_filename', 'file_size', 'mime_type', 'duration', 'watch_url', 'embed_url',
  'thumbnail_url', 'download_url', 'upload_date', 'status', 'is_hidden', 'pending_approval',
  'idempotency_key', 'dup_hash', 'provider_delete_secret', 'remote_deleted_at', 'created_at',
  'updated_at', 'min_role_level', 'view_count', 'download_count', 'removed_by', 'removed_at',
  'link_token',
];

export const MIRROR_COLUMNS = [
  'id', 'video_id', 'provider', 'provider_video_id', 'watch_url', 'embed_url', 'download_url',
  'file_size', 'added_by', 'created_at', 'updated_at',
];

// What a D1 index card needs to list and open an archived video without Turso.
const CARD_COLUMNS = [
  'id', 'link_token', 'album_id', 'owner_id', 'title', 'original_filename', 'file_size',
  'mime_type', 'thumbnail_url', 'status', 'is_hidden', 'pending_approval', 'min_role_level',
  'view_count', 'download_count', 'created_at',
];

const CARD_SELECT = `
  SELECT c.${CARD_COLUMNS.join(', c.')},
         al.name AS album_name, al.type AS album_type, al.visibility AS album_visibility,
         al.link_token AS album_link_token,
         u.username AS owner_username, u.role_level AS owner_role
  FROM videos_archive c
  LEFT JOIN albums al ON al.id = c.album_id
  LEFT JOIN users u ON u.id = c.owner_id`;

function placeholders(n) {
  return new Array(n).fill('?').join(', ');
}

function upsertSql(table, columns, conflict = 'id') {
  const rest = columns.filter((c) => c !== conflict);
  return (
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders(columns.length)}) ` +
    `ON CONFLICT(${conflict}) DO UPDATE SET ${rest.map((c) => `${c} = excluded.${c}`).join(', ')}`
  );
}

/** The Turso client for this request, or null when the owner has not linked one. */
export function tursoFor(env) {
  const url = env && (env.TURSO_DATABASE_URL || env.TURSO_URL);
  const token = env && (env.TURSO_AUTH_TOKEN || env.TURSO_TOKEN);
  if (!url || !token) return null;
  return createTursoClient({ url, token });
}

export function coldStoreConfigured(env) {
  return Boolean(env && (env.TURSO_DATABASE_URL || env.TURSO_URL) && (env.TURSO_AUTH_TOKEN || env.TURSO_TOKEN));
}

/** Archived videos are public only: active, listed, and in a visible folder. */
function cardIsPublic(card, viewer) {
  if (!card) return false;
  if (card.status !== 'active' || Number(card.is_hidden) === 1 || Number(card.pending_approval) === 1) return false;
  const role = Number(viewer && viewer.role) || 0;
  if (Number(card.min_role_level) > role) return false;
  if (viewer && viewer.user && Number(card.owner_id) === Number(viewer.user.id)) return true;
  return card.album_visibility === 'public' || card.album_visibility === 'unlisted';
}

/**
 * One archived video: the D1 card plus the full record and links from Turso.
 * Returns null when no such token exists, and { unavailable: true } when the
 * card exists but Turso cannot answer - never a 500.
 */
export async function findArchived(ctx, token) {
  const raw = String(token || '');
  if (!/^[0-9a-f]{20}$/.test(raw)) return null;
  const card = await ctx.db.prepare(`${CARD_SELECT} WHERE c.link_token = ?`).bind(raw).first();
  if (!card || !cardIsPublic(card, ctx.viewer)) return null;

  const client = tursoFor(ctx.env);
  if (!client) return { card, unavailable: true };
  try {
    const body = await client.prepare('SELECT * FROM cold_videos WHERE link_token = ?').bind(raw).first();
    if (!body) return { card, unavailable: true };
    const mirrors = await client
      .prepare(`SELECT ${MIRROR_COLUMNS.join(', ')} FROM cold_video_mirrors WHERE video_id = ? ORDER BY id`)
      .bind(card.id)
      .all();
    return { card, body, mirrors: mirrors.results || [], unavailable: false };
  } catch (err) {
    console.error('cold_read_failed', raw, err && err.message ? err.message : err);
    return { card, unavailable: true };
  }
}

/** The card row, merged with the Turso record, in the shape publicVideo() wants. */
export function archivedRow(archived) {
  const { card, body } = archived;
  const row = { ...body };
  for (const key of CARD_COLUMNS) if (card[key] !== undefined) row[key] = card[key];
  row.album_name = card.album_name || null;
  row.album_type = card.album_type || null;
  row.album_visibility = card.album_visibility || null;
  row.album_link_token = card.album_link_token || null;
  row.owner_username = card.owner_username || null;
  row.owner_role = card.owner_role || null;
  return row;
}

/** Public archive listing. Reads only index cards - Turso is not touched. */
export async function listArchived(ctx, { page = 1, size = 24, albumId = null } = {}) {
  const offset = (page - 1) * size;
  const parts = [
    "c.status = 'active'",
    'c.is_hidden = 0',
    'c.pending_approval = 0',
    'c.min_role_level <= ?',
    "al.visibility IN ('public','unlisted')",
    "al.type != 'share'",
  ];
  const params = [Number(ctx.viewer.role) || 0];
  if (albumId) {
    parts.push('c.album_id = ?');
    params.push(Number(albumId));
  }
  const where = `WHERE ${parts.join(' AND ')}`;
  const total = await ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM videos_archive c LEFT JOIN albums al ON al.id = c.album_id ${where}`)
    .bind(...params)
    .first();
  const rows = await ctx.db
    .prepare(`${CARD_SELECT} ${where} ORDER BY c.created_at DESC, c.id DESC LIMIT ? OFFSET ?`)
    .bind(...params, size, offset)
    .all();
  return { total: total ? Number(total.n) : 0, rows: rows.results || [] };
}

/**
 * Copy one video (and its mirrors) into Turso, then replace its D1 row with a
 * card. Order matters: nothing leaves D1 until Turso has confirmed the copy.
 */
export async function archiveVideo(ctx, id) {
  const videoId = Number(id);
  if (!Number.isInteger(videoId) || videoId <= 0) return { ok: false, reason: 'bad_id' };
  const client = tursoFor(ctx.env);
  if (!client) return { ok: false, reason: 'not_configured' };

  const row = await ctx.db.prepare('SELECT * FROM videos WHERE id = ?').bind(videoId).first();
  if (!row) return { ok: false, reason: 'missing' };
  const mirrors = await ctx.db
    .prepare(`SELECT ${MIRROR_COLUMNS.join(', ')} FROM video_mirrors WHERE video_id = ?`)
    .bind(videoId)
    .all();
  const mirrorRows = mirrors.results || [];

  try {
    await client
      .prepare(upsertSql('cold_videos', VIDEO_COLUMNS))
      .bind(...VIDEO_COLUMNS.map((c) => row[c]))
      .run();
    for (const m of mirrorRows) {
      await client
        .prepare(upsertSql('cold_video_mirrors', MIRROR_COLUMNS))
        .bind(...MIRROR_COLUMNS.map((c) => m[c]))
        .run();
    }
  } catch (err) {
    return { ok: false, reason: 'turso_failed', message: err && err.message ? err.message : String(err) };
  }

  // The copy is confirmed: swap the heavy row for its index card.
  await ctx.db
    .prepare(upsertSql('videos_archive', CARD_COLUMNS))
    .bind(...CARD_COLUMNS.map((c) => row[c]))
    .run();
  await ctx.db.batch([
    ctx.db.prepare('DELETE FROM video_mirrors WHERE video_id = ?').bind(videoId),
    ctx.db.prepare('DELETE FROM videos WHERE id = ?').bind(videoId),
  ]);
  return { ok: true, id: videoId, title: row.title };
}

/**
 * Bring an archived video back into D1. D1 keeps the record the moment it is
 * inserted; only then are the Turso copies removed, so a failed restore leaves
 * the archive intact.
 */
export async function restoreVideo(ctx, id) {
  const videoId = Number(id);
  if (!Number.isInteger(videoId) || videoId <= 0) return { ok: false, reason: 'bad_id' };
  const client = tursoFor(ctx.env);
  if (!client) return { ok: false, reason: 'not_configured' };

  const card = await ctx.db.prepare('SELECT id FROM videos_archive WHERE id = ?').bind(videoId).first();
  if (!card) return { ok: false, reason: 'not_archived' };

  let body = null;
  let mirrorRows = [];
  try {
    body = await client.prepare('SELECT * FROM cold_videos WHERE id = ?').bind(videoId).first();
    const mirrors = await client
      .prepare(`SELECT ${MIRROR_COLUMNS.join(', ')} FROM cold_video_mirrors WHERE video_id = ? ORDER BY id`)
      .bind(videoId)
      .all();
    mirrorRows = mirrors.results || [];
  } catch (err) {
    return { ok: false, reason: 'turso_failed', message: err && err.message ? err.message : String(err) };
  }
  if (!body) return { ok: false, reason: 'missing_copy' };

  await ctx.db
    .prepare(upsertSql('videos', VIDEO_COLUMNS))
    .bind(...VIDEO_COLUMNS.map((c) => body[c]))
    .run();
  for (const m of mirrorRows) {
    await ctx.db
      .prepare(upsertSql('video_mirrors', MIRROR_COLUMNS))
      .bind(...MIRROR_COLUMNS.map((c) => m[c]))
      .run();
  }
  await ctx.db.prepare('DELETE FROM videos_archive WHERE id = ?').bind(videoId).run();

  // The D1 copy is safe: drop the Turso copies. A failure here only means the
  // next sweep sees an extra copy, which it overwrites - never lost data.
  try {
    await client.prepare('DELETE FROM cold_video_mirrors WHERE video_id = ?').bind(videoId).run();
    await client.prepare('DELETE FROM cold_videos WHERE id = ?').bind(videoId).run();
  } catch (err) {
    console.error('cold_restore_cleanup_failed', videoId, err && err.message ? err.message : err);
  }
  return { ok: true, id: videoId };
}

/**
 * Move videos that nobody opens into the garage.
 *   - only publicly listed, active, visible videos in public/unlisted folders,
 *     so the archive stays a public shelf;
 *   - `apply: false` (the default) only reports what it would move.
 */
export async function sweepArchive(ctx, { days = 30, maxViews = 5, limit = 200, apply = false } = {}) {
  const report = {
    applied: Boolean(apply),
    days,
    maxViews,
    limit,
    candidates: 0,
    moved: 0,
    failed: 0,
    errors: [],
    configured: coldStoreConfigured(ctx.env),
  };
  if (!report.configured) return report;

  const cutoff = new Date(Date.now() - Number(days) * 86400000).toISOString();
  const rows = await ctx.db
    .prepare(
      `SELECT v.id, v.title, v.created_at, v.view_count
       FROM videos v
       JOIN albums al ON al.id = v.album_id
       WHERE v.status = 'active' AND v.is_hidden = 0 AND v.pending_approval = 0
         AND al.visibility IN ('public','unlisted') AND al.type != 'share'
         AND v.created_at < ? AND v.view_count <= ?
       ORDER BY v.view_count ASC, v.created_at ASC
       LIMIT ?`
    )
    .bind(cutoff, Number(maxViews), Number(limit))
    .all();
  const list = rows.results || [];
  report.candidates = list.length;
  report.sample = list.slice(0, 10).map((r) => ({ id: r.id, title: r.title, view_count: r.view_count }));

  if (!apply) return report;

  for (const item of list) {
    const res = await archiveVideo(ctx, item.id);
    if (res.ok) report.moved += 1;
    else {
      report.failed += 1;
      if (report.errors.length < 5) report.errors.push({ id: item.id, reason: res.reason, message: res.message });
    }
  }
  await setSetting(
    ctx.db,
    'cold_last_report',
    JSON.stringify({
      at: new Date().toISOString(),
      days: Number(days),
      max_views: Number(maxViews),
      moved: report.moved,
      failed: report.failed,
      candidates: report.candidates,
    })
  );
  return report;
}

/** Small status block for the owner panel (no Turso call, so it is always fast). */
export async function archiveStatus(ctx) {
  const total = await ctx.db.prepare('SELECT COUNT(*) AS n FROM videos_archive').first();
  const last = await ctx.db.prepare("SELECT value FROM settings WHERE key = 'cold_last_report'").first();
  let report = null;
  try {
    report = last && last.value ? JSON.parse(last.value) : null;
  } catch {
    report = null;
  }
  return {
    configured: coldStoreConfigured(ctx.env),
    archived: total ? Number(total.n) : 0,
    last_report: report,
  };
}
