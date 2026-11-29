// query.js - the SQL visibility rules. Every list query uses these clauses so
// "who may see this" is decided in exactly one place.

import { ROLE } from './config.js';
import { createGuestSession } from './auth.js';
import { sha256Hex, bytesToB64 } from './crypto.js';
import { nowIso } from './db.js';

// One definition of the timestamp helper, one of the base64 helper. They used
// to be copy-pasted here and in db.js/crypto.js; both files keep their own
// export, so every existing import path still resolves.
export { nowIso };

/**
 * Videos the viewer may see. Requires a LEFT JOIN albums al ON al.id = v.album_id.
 * Masters see everything except removed rows; everyone else sees their own
 * plus publicly listed items (never private/unlisted albums of others, never
 * unorganised files that are not theirs).
 */
export function visibleVideosSql(viewer, alias = 'v') {
  const role = Number(viewer.role) || 0;
  if (role >= ROLE.SUPER_MASTER) {
    return { sql: `${alias}.status != 'removed'`, params: [] };
  }
  if (role >= ROLE.MASTER) {
    // Masters see everything except PRIVATE folders - those belong to the
    // Super Master alone (every caller joins `albums al`).
    return {
      sql: `${alias}.status != 'removed' AND (al.visibility IS NULL OR al.visibility != 'private')`,
      params: [],
    };
  }
  const me = viewer.user ? viewer.user.id : null;
  const myRole = Number(viewer.role) || 0;
  // Rank visibility: a video may demand a minimum level (0 = everyone).
  const publicBranch =
    `${alias}.status = 'active' AND ${alias}.is_hidden = 0 AND ${alias}.pending_approval = 0 ` +
    `AND ${alias}.album_id IS NOT NULL AND al.visibility IN ('public','unlisted') ` +
    `AND ${alias}.min_role_level <= ?`;
  if (me) {
    return {
      sql: `(${alias}.status != 'removed' AND (${alias}.owner_id = ? OR (${publicBranch})))`,
      params: [me, myRole],
    };
  }
  return { sql: `(${alias}.status != 'removed' AND ${publicBranch})`, params: [myRole] };
}

/**
 * Albums the viewer may see. Requires alias with owner_id/type/visibility.
 * Temporary share collections are only visible to their owner (and Masters).
 */
export function visibleAlbumsSql(viewer, alias = 'al') {
  const role = Number(viewer.role) || 0;
  // NOTE (owner rule, 2026-10-29): `locked` never hides a folder from a
  // viewer - a locked folder stays in the public lists so anybody can WATCH
  // it. Locking only stops members/newbies/guests from placing files in it
  // (canPlaceDirectly) and keeps it out of the upload destination picker.
  if (role >= ROLE.SUPER_MASTER) {
    return { sql: `((${alias}.type != 'share' OR ${alias}.owner_id IS NOT NULL))`, params: [] };
  }
  if (role >= ROLE.MASTER) {
    // Private folders are the Super Master's alone: a Master cannot list them.
    return {
      sql: `((${alias}.type != 'share' OR ${alias}.owner_id IS NOT NULL) AND ${alias}.visibility != 'private')`,
      params: [],
    };
  }
  const me = viewer.user ? viewer.user.id : null;
  const open = `(${alias}.visibility IN ('public','unlisted') AND ${alias}.type != 'share')`;
  if (me) return { sql: `((${open}) OR ${alias}.owner_id = ?)`, params: [me] };
  return { sql: `(${open})`, params: [] };
}

/** Public listing = public visibility and not hidden/pending. */
export function isPubliclyListed(video) {
  return (
    video &&
    video.status === 'active' &&
    !video.is_hidden &&
    !video.pending_approval &&
    video.visibility === 'public'
  );
}

/**
 * The video sort-column map, shared by the album files list, the global video
 * lists and search (it was previously copy-pasted between route files, where
 * editing one copy but not the other made sorting silently diverge).
 */
export const VIDEO_SORTS = {
  filename: 'v.original_filename',
  title: 'v.title',
  date: 'v.created_at',
  size: 'v.file_size',
};

/** Guests get an anonymous session on demand (random cookie, stored hashed). */
export async function ensureGuest(ctx) {
  if (ctx.viewer.anon) return ctx.viewer.anon;
  const token = await createGuestSession(ctx);
  const hash = await sha256Hex(token);
  const row = await ctx.db.prepare('SELECT id FROM anon_sessions WHERE token_hash = ?').bind(hash).first();
  ctx.viewer.anon = row ? { id: row.id } : null;
  return ctx.viewer.anon;
}

/**
 * The stored role level of an account (0 for nobody). Shared by the album
 * lock code and the move-request guards, which used to each keep a byte-
 * identical copy of this lookup.
 */
export async function roleOf(ctx, userId) {
  if (!userId) return 0;
  const row = await ctx.db.prepare('SELECT role_level FROM users WHERE id = ?').bind(userId).first();
  return row ? Number(row.role_level) : 0;
}

export function badPage(ctx) {
  const page = Math.max(1, Number(ctx.query.get('page') || 1) || 1);
  const size = Math.min(60, Math.max(1, Number(ctx.query.get('size') || 24) || 24));
  return { page, size, offset: (page - 1) * size };
}

/** WHERE builder that keeps positional parameters in order. */
export function where(parts) {
  const sql = parts.filter(Boolean).map((p) => p.sql).join(' AND ');
  const params = parts.filter(Boolean).flatMap((p) => p.params || []);
  return { sql: sql ? `WHERE ${sql}` : '', params };
}

export function andPart(sql, params = []) {
  return { sql, params };
}

// ---------------------------------------------------------------------------
// Cursor (keyset) pagination. Deep OFFSET pages make SQLite walk and discard
// every skipped row; a cursor resumes straight from the last row's sort value
// instead. Cursors are strictly OPTIONAL - when absent the caller falls back to
// the classic page/offset path, so numbered "Page N of M" paging keeps working.
// A cursor only encodes the sort column value + row id, never any data.
// ---------------------------------------------------------------------------
export function encodeCursor(obj) {
  return bytesToB64(new TextEncoder().encode(JSON.stringify(obj)));
}

export function decodeCursor(str) {
  try {
    const bin = atob(String(str || ''));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/**
 * Continuation predicate for `ORDER BY <col> <dir>, id DESC` after a cursor row.
 * `lastValue` is the final row's sort-column value, `lastId` its id. Returns null
 * when the cursor is unusable (missing pieces) so the caller can fall back to
 * OFFSET rather than risk skipping rows.
 */
export function keysetPart(col, dir, cursor, idCol = 'id') {
  if (!cursor || cursor.v === undefined || cursor.v === null || !Number.isFinite(Number(cursor.i))) return null;
  const cmp = dir === 'ASC' ? '>' : '<';
  return {
    sql: `(${col} ${cmp} ? OR (${col} = ? AND ${idCol} ${cmp} ?))`,
    params: [cursor.v, cursor.v, Number(cursor.i)],
  };
}