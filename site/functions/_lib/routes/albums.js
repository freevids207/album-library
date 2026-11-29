// routes/albums.js - albums: personal, shared library, guest system album.
// Reorganising never touches the provider: only database links change.

import { json, apiError, readJson } from '../http.js';
import { ROLE } from '../config.js';
import { validateAlbumName, validateDescription, validateVisibility } from '../validate.js';
import {
  canCreateAlbum,
  canCreateAlbumFor,
  canDeleteAlbum,
  canOrganizeAlbum,
  canLockAlbum,
  canDecideMoveRequest,
  canPlaceDirectly,
  isLibraryLocked,
} from '../perms.js';
import { visibleAlbumsSql, visibleVideosSql, badPage, andPart, where, nowIso, roleOf, decodeCursor, encodeCursor, keysetPart, VIDEO_SORTS } from '../query.js';
import { publicAlbum, publicVideo } from '../serialize.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';
import { randomHex } from '../crypto.js';

// SORTS now lives in query.js (VIDEO_SORTS) so the album page and the global
// video lists can never drift apart.

// ---------------------------------------------------------------------------
// Hashed links (owner, 2026-10-30): a folder is opened by its 20-hex link
// token, never by its row number. The three detail endpoints resolve the
// token and answer 404 to any plain number, so sequential ?id=12 links stop
// working. Internal operations keep using the row id (authenticated API).
// ---------------------------------------------------------------------------
export async function albumIdByToken(ctx, token) {
  const raw = String(token || '');
  if (!/^[0-9a-f]{20}$/.test(raw)) return null;
  const row = await ctx.db.prepare('SELECT id FROM albums WHERE link_token = ?').bind(raw).first();
  return row ? Number(row.id) : null;
}

async function getAlbumRow(ctx, id) {
  return ctx.db
    .prepare(
      `SELECT al.*, u.username AS owner_username, u.role_level AS owner_role,
              p.name AS parent_name, p.link_token AS parent_link_token,
              p.visibility AS parent_visibility,
              lk.role_level AS locked_by_role,
              (SELECT COUNT(*) FROM videos v WHERE v.album_id = al.id AND v.status != 'removed') AS video_count
       FROM albums al
       LEFT JOIN users u ON u.id = al.owner_id
       LEFT JOIN albums p ON p.id = al.parent_id
       LEFT JOIN users lk ON lk.id = al.locked_by
       WHERE al.id = ?`
    )
    .bind(id)
    .first();
}

export async function listAlbums(ctx) {
  const scope = ctx.query.get('scope') || 'open';
  const actorId = ctx.viewer.user ? ctx.viewer.user.id : null;
  const actorRole = ctx.viewer.role;
  const q = (ctx.query.get('q') || '').trim().slice(0, 60);
  const { page, size, offset } = badPage(ctx);

  const parts = [];

  if (scope === 'destinations' || scope === 'move') {
    // Every folder this account may drop a file or another folder into: its
    // own (including the default folder), plus - for staff - every folder of
    // the site LOCKED or not. PRIVATE folders stay off this list for everyone
    // but the Super Master: nobody else sees them at all.
    //
    // `destinations` = what the UPLOAD picker offers: no batch folders and no
    // locked folders (a locked folder is uploaded into only via "Upload here"
    // on its own page). `move` = what the MOVE dialogs offer: identical, but
    // locked folders stay selectable - placing files into a locked folder is
    // still allowed for staff and for the folder's owner.
    if (!ctx.viewer.user) return apiError(401, 'auth', 'Sign in to continue.');
    const staff = ctx.viewer.role >= ROLE.MASTER;
    parts.push(
      staff
        ? andPart("(al.owner_id = ? OR (al.type != 'share' AND al.visibility != 'private'))", [ctx.viewer.user.id])
        : andPart(
            "((al.owner_id = ? OR (al.visibility IN ('public','unlisted') AND al.locked = 0)) AND al.type != 'share')",
            [ctx.viewer.user.id]
          )
    );
    // Everybody's default folder is visible, but only its owner may drop files
    // into it - so it never shows up as a destination for anyone else.
    parts.push(andPart('(al.is_default = 0 OR al.owner_id = ?)', [ctx.viewer.user.id]));
    // Owner rules (2026-10-29): batch/temporary folders and LOCKED folders are
    // never offered as destinations. A locked folder is uploaded into only via
    // "Upload here" on its own page; the current batch folder is added
    // client-side for the duration of that batch.
    parts.push(andPart('al.is_batch = 0', []));
    if (scope === 'destinations') parts.push(andPart('al.locked = 0', []));
  } else {
    const vis = visibleAlbumsSql(ctx.viewer, 'al');
    parts.push(andPart(`(${vis.sql})`, vis.params));
  }

  if (scope === 'mine') {
    if (!ctx.viewer.user) return apiError(401, 'auth', 'Sign in to continue.');
    parts.push(andPart('al.owner_id = ?', [ctx.viewer.user.id]));
  } else if (scope === 'destinations' || scope === 'move') {
    // visibility is handled above for this scope
  } else {
    if (scope === 'shared') {
      parts.push(andPart("al.type = 'shared'", []));
    } else if (scope === 'guest') {
      parts.push(andPart("al.type = 'guest'", []));
    } else if (scope === 'personal') {
      parts.push(andPart("al.type = 'personal'", []));
    }
    // Default folders (one per account) are never listed publicly - they are
    // reached from the member directory, or from "My folders" by their owner.
    parts.push(andPart('al.is_default = 0', []));
    // Batch folders never appear in ANY public listing (owner rule): they live
    // only in "Temporary batch folders" on Browse (scope=mine) and as the
    // transient destination of an active upload batch.
    parts.push(andPart('al.is_batch = 0', []));
  }

  if (q) {
    parts.push(andPart('(al.name LIKE ? OR al.description LIKE ?)', [`%${q}%`, `%${q}%`]));
  }

  // ?top=1 = only folders with no parent (owner rule): the "All albums" page
  // and the public grids never list a folder that lives inside another
  // folder. Paging stays honest because the filter runs server-side.
  if (ctx.query.get('top') === '1') {
    parts.push(andPart('(al.parent_id IS NULL OR al.parent_id = 0)', []));
  }

  // ?parent_id=N lists only the folders inside folder N (folder-inside-a-folder)
  const parentId = ctx.query.get('parent_id');
  if (parentId !== null && parentId !== '') {
    parts.push(andPart('al.parent_id = ?', [Number(parentId)]));
  }

  const w = where(parts);
  const countRow = await ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM albums al ${w.sql}`)
    .bind(...w.params)
    .first();
  const res = await ctx.db          .prepare(
            `SELECT al.*, u.username AS owner_username, u.role_level AS owner_role,
                    p.name AS parent_name, p.link_token AS parent_link_token,
                    (SELECT COUNT(*) FROM videos v WHERE v.album_id = al.id AND v.status != 'removed') AS video_count
             FROM albums al LEFT JOIN users u ON u.id = al.owner_id
             LEFT JOIN albums p ON p.id = al.parent_id
             ${w.sql}
       ORDER BY al.locked DESC, al.type = 'shared' DESC, al.updated_at DESC, al.id DESC
       LIMIT ? OFFSET ?`
    )
    .bind(...w.params, size, offset)
    .all();

  return json({
    ok: true,
    albums: (res.results || []).map((a) => publicAlbum(a, ctx.viewer.user)),
    total: countRow ? countRow.n : 0,
    page,
    page_size: size,
    library_locked: isLibraryLocked(ctx.settings),
  });
}

export async function createAlbum(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const body = await readJson(ctx.request);

  if (!canCreateAlbum(ctx.viewer.role)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }

  // The shared drive has been removed for good (owner's decision).
  if (body.type === 'shared') {
    return apiError(410, 'removed', 'The shared drive has been removed - create your own folder instead.');
  }

  // Super Master powers: revoke folder creation for an account, or cap it.
  const me = await ctx.db
    .prepare('SELECT albums_revoked, album_limit FROM users WHERE id = ?')
    .bind(ctx.viewer.user.id)
    .first();
  const owned = await ctx.db
    .prepare("SELECT COUNT(*) AS n FROM albums WHERE owner_id = ? AND type = 'personal'")
    .bind(ctx.viewer.user.id)
    .first();
  const gate = canCreateAlbumFor({
    role: ctx.viewer.role,
    user: me || {},
    ownedCount: owned ? owned.n : 0,
  });
  if (!gate.ok) return apiError(403, 'album_limit', gate.message);

  const name = validateAlbumName(body.name);
  if (!name.ok) return apiError(400, 'name', name.message);
  const desc = validateDescription(body.description);
  if (!desc.ok) return apiError(400, 'description', desc.message);

  // Below level 4 there is no visibility choice at all - albums are public.
  let visibility = 'public';
  if (ctx.viewer.role >= ROLE.SUPER_MASTER) {
    const vis = validateVisibility(body.visibility || 'public');
    if (!vis.ok) return apiError(400, 'visibility', vis.message);
    if (!['public', 'private'].includes(vis.value)) {
      return apiError(400, 'visibility', 'The Super Master may only choose public or private.');
    }
    visibility = vis.value;
  }

  // An upload-batch folder (owner rule, 2026-10-29): always private and flagged
  // is_batch, so it never turns up in any public album list - it lives in its
  // own "temporary folders" section instead of mixing with real folders.
  const isBatch = body.is_batch === true || body.is_batch === 1;
  if (isBatch) visibility = 'private';

  // A folder may live inside another folder. A child is never more visible
  // than the folder that holds it, so privacy cannot leak downwards.
  let parentId = null;
  if (body.parent_id != null && body.parent_id !== '') {
    const parent = await ctx.db
      .prepare('SELECT id, visibility FROM albums WHERE id = ?')
      .bind(Number(body.parent_id))
      .first();
    if (!parent) return apiError(404, 'parent', 'That parent folder does not exist.');
    parentId = parent.id;
    if (parent.visibility !== 'public') visibility = parent.visibility;
  }

  const dupe = await ctx.db
    .prepare('SELECT id FROM albums WHERE owner_id = ? AND name = ? AND type = ? AND parent_id IS ?')
    .bind(ctx.viewer.user.id, name.value, 'personal', parentId)
    .first();
  if (dupe) return apiError(409, 'duplicate', 'You already have a folder with that name here.');    const res = await ctx.db
      .prepare(
        'INSERT INTO albums (owner_id, type, name, description, visibility, parent_id, is_batch, link_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(ctx.viewer.user.id, 'personal', name.value, desc.value, visibility, parentId, isBatch ? 1 : 0, randomHex(10))
      .run();
  const id = res.meta && res.meta.last_row_id;
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.ALBUM_CREATE,
    targetType: 'album',
    targetId: id,
    targetLabel: name.value,
  });
  const row = await getAlbumRow(ctx, id);
  return json({ ok: true, album: publicAlbum(row, ctx.viewer.user) }, 201);
}

export async function getAlbum(ctx) {
  const id = await albumIdByToken(ctx, ctx.params.id);
  if (!id) return apiError(404, 'not_found', 'That album does not exist.');
  const album = await getAlbumRow(ctx, id);
  if (!album) return apiError(404, 'not_found', 'That album does not exist.');

  const isOwner = Boolean(ctx.viewer.user && album.owner_id === ctx.viewer.user.id);
  // A PRIVATE folder belongs to the Super Master alone - not even a Master may open it.
  const open = album.visibility !== 'private' || isOwner || ctx.viewer.role >= ROLE.SUPER_MASTER;
  if (!open) return apiError(404, 'not_found', 'That album does not exist.');

  return json({
    ok: true,
    album: publicAlbum(album, ctx.viewer.user),
    permissions: {
      can_edit: isOwner || ctx.viewer.role >= ROLE.MASTER,
      can_organize: canOrganizeAlbum({
        actorRole: ctx.viewer.role,
        isOwner,
        albumType: album.type,
        settings: ctx.settings,
      }),
      can_delete: canDeleteAlbum({
        actorRole: ctx.viewer.role,
        isOwner,
        albumType: album.type,
      }),
      // true = files may be placed here directly, false = a move request is needed.
      // A default folder only ever accepts files from its own owner.
      can_place_directly:
        ctx.viewer.user && !(Number(album.is_default) === 1 && !isOwner)
          ? canPlaceDirectly({
              actorRole: ctx.viewer.role,
              isOwner,
              albumType: album.type,
              visibility: album.visibility,
              locked: Number(album.locked) === 1,
            })
          : false,
      can_report: Boolean(ctx.viewer.user && ctx.viewer.role >= ROLE.NEWBIE),
      can_rename: Boolean(ctx.viewer.user && (isOwner || ctx.viewer.role >= ROLE.MASTER)),
      can_move: Boolean(ctx.viewer.user && ctx.viewer.role >= ROLE.NEWBIE),
      can_change_visibility: ctx.viewer.role >= ROLE.SUPER_MASTER,
      // Locking: staff (Master+), the owner while the folder still has one,
      // and - for a locked folder, which has NO owner - whoever locked it or
      // outranks them.
      can_lock:
        canLockAlbum({ actorRole: ctx.viewer.role, isOwner, albumType: album.type }) ||
        (Number(album.locked) === 1 &&
          Boolean(ctx.viewer.user) &&
          (album.locked_by === ctx.viewer.user.id ||
            album.previous_owner_id === ctx.viewer.user.id ||
            canDecideMoveRequest(ctx.viewer.role, Number(album.locked_by_role) || 0))),
    },
    library_locked: isLibraryLocked(ctx.settings),
  });
}

// ---------------------------------------------------------------------------
// Per-folder lock. The locker's level is recorded because moving into a
// locked folder needs an approval from a level not below theirs.
// (roleOf lives in query.js, shared with the move-request guards.)
// ---------------------------------------------------------------------------
async function setAlbumLock(ctx, locked) {
  const id = Number(ctx.params.id);
  const album = await getAlbumRow(ctx, id);
  if (!album) return apiError(404, 'not_found', 'That folder does not exist.');
  const isOwner = Boolean(ctx.viewer.user && album.owner_id === ctx.viewer.user.id);
  if (album.visibility === 'private' && !isOwner && ctx.viewer.role < ROLE.SUPER_MASTER) {
    return apiError(404, 'not_found', 'That folder does not exist.');
  }
  const isLocking = Boolean(locked);
  const lockerRole = album.locked_by ? await roleOf(ctx, album.locked_by) : 0;
  // The parked owner always gets their own folder back, whoever locked it.
  const isParkedOwner =
    !isLocking &&
    Boolean(ctx.viewer.user) &&
    album.previous_owner_id != null &&
    album.previous_owner_id === ctx.viewer.user.id;

  const allowed =
    canLockAlbum({ actorRole: ctx.viewer.role, isOwner, albumType: album.type }) ||
    isParkedOwner ||
    (!isLocking && canDecideMoveRequest(ctx.viewer.role, lockerRole));
  if (!allowed || !ctx.viewer.user) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  // A folder is only ever locked once (and unlocked once): otherwise the
  // owner stored by the first lock would be overwritten by "no owner".
  if (isLocking && Number(album.locked) === 1) {
    return json({ ok: true, album: publicAlbum(album, ctx.viewer.user), already: true });
  }
  if (!isLocking && Number(album.locked) !== 1) {
    return json({ ok: true, album: publicAlbum(album, ctx.viewer.user), already: true });
  }

  const now = nowIso();
  if (isLocking) {
    // A LOCKED folder has no owner: the owner is parked in previous_owner_id
    // and comes back when the folder is unlocked.
    await ctx.db
      .prepare(
        `UPDATE albums
            SET locked = 1, locked_by = ?, locked_at = ?,
                previous_owner_id = owner_id, owner_id = NULL, updated_at = ?
          WHERE id = ?`
      )
      .bind(ctx.viewer.user.id, now, now, id)
      .run();
  } else {
    let restore = album.owner_id != null ? album.owner_id : null;
    const prev = album.previous_owner_id != null ? Number(album.previous_owner_id) : null;
    if (prev && (await roleOf(ctx, prev))) restore = prev; // still a real account
    await ctx.db
      .prepare(
        `UPDATE albums
            SET locked = 0, locked_by = NULL, locked_at = NULL,
                owner_id = ?, previous_owner_id = NULL, updated_at = ?
          WHERE id = ?`
      )
      .bind(restore, now, id)
      .run();
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.ALBUM_UPDATE,
    targetType: 'album',
    targetId: id,
    targetLabel: album.name,
    detail: isLocking ? 'locked (folder left ownerless)' : 'unlocked (ownership restored)',
  });
  const row = await getAlbumRow(ctx, id);
  return json({ ok: true, album: publicAlbum(row, ctx.viewer.user) });
}

export async function lockAlbum(ctx) {
  return setAlbumLock(ctx, true);
}

export async function unlockAlbum(ctx) {
  return setAlbumLock(ctx, false);
}

export async function updateAlbum(ctx) {
  const id = Number(ctx.params.id);
  const album = await getAlbumRow(ctx, id);
  if (!album) return apiError(404, 'not_found', 'That album does not exist.');
  const isOwner = Boolean(ctx.viewer.user && album.owner_id === ctx.viewer.user.id);
  if (album.visibility === 'private' && !isOwner && ctx.viewer.role < ROLE.SUPER_MASTER) {
    return apiError(404, 'not_found', 'That album does not exist.');
  }
  if (!(isOwner || ctx.viewer.role >= ROLE.MASTER)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  if (album.type === 'guest' && ctx.viewer.role < ROLE.MASTER) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }

  const body = await readJson(ctx.request);
  const sets = [];
  const params = [];
  let newVisibility = null;

  if (body.name !== undefined) {
    const name = validateAlbumName(body.name);
    if (!name.ok) return apiError(400, 'name', name.message);
    sets.push('name = ?');
    params.push(name.value);
  }
  if (body.description !== undefined) {
    const desc = validateDescription(body.description);
    if (!desc.ok) return apiError(400, 'description', desc.message);
    sets.push('description = ?');
    params.push(desc.value);
  }
  if (body.visibility !== undefined) {
    // Only the Super Master may flip a folder between public and private.
    if (ctx.viewer.role < ROLE.SUPER_MASTER) {
      return apiError(
        403,
        'visibility',
        'Folders below the Super Master are always public - only the Super Master can change that.'
      );
    }
    const vis = validateVisibility(body.visibility);
    if (!vis.ok) return apiError(400, 'visibility', vis.message);
    if (!['public', 'private'].includes(vis.value)) {
      return apiError(400, 'visibility', 'The Super Master may only choose public or private.');
    }
    if (album.type === 'guest') return apiError(400, 'immutable', 'The Guest folder is always public.');
    sets.push('visibility = ?');
    params.push(vis.value);
    newVisibility = vis.value;
  }
  // "Set as default": every upload lands here until it is changed again.
  // Exactly one default folder per account - this moves the flag over.
  if (body.set_default === true) {
    if (album.type !== 'personal' || album.owner_id !== ctx.viewer.user.id) {
      return apiError(403, 'forbidden', 'Only your own folders can be the default.');
    }
    await ctx.db
      .prepare("UPDATE albums SET is_default = 0 WHERE owner_id = ? AND is_default = 1 AND id != ?")
      .bind(ctx.viewer.user.id, id)
      .run();
    sets.push('is_default = 1');
  }

  // Moving a folder into another folder (album inside album). The subtree
  // travels with it: files stay where they are, the folder keeps everything.
  if (body.parent_id !== undefined) {
    if (album.type !== 'personal') {
      return apiError(400, 'immutable', 'System folders stay at the top level.');
    }
    const targetId = body.parent_id === null || body.parent_id === '' ? null : Number(body.parent_id);
    if (targetId != null) {
      if (targetId === id) return apiError(400, 'cycle', 'A folder cannot live inside itself.');
      const parent = await ctx.db
        .prepare('SELECT id, owner_id, type, visibility, locked FROM albums WHERE id = ?')
        .bind(targetId)
        .first();
      if (!parent) return apiError(404, 'parent', 'That parent folder does not exist.');
      if (parent.type !== 'personal') {
        return apiError(400, 'parent', 'System folders cannot hold other folders.');
      }
      const insideSelf = await ctx.db
        .prepare(
          `WITH RECURSIVE descendants(id) AS (
             SELECT id FROM albums WHERE parent_id = ?
             UNION ALL
             SELECT a.id FROM albums a JOIN descendants d ON a.parent_id = d.id
           )
           SELECT 1 AS ok FROM descendants WHERE id = ?`
        )
        .bind(id, targetId)
        .first();
      if (insideSelf) {
        return apiError(400, 'cycle', 'A folder cannot be moved inside one of its own subfolders.');
      }
      const parentIsOwner = Boolean(ctx.viewer.user && parent.owner_id === ctx.viewer.user.id);
      const place = canPlaceDirectly({
        actorRole: ctx.viewer.role,
        isOwner: parentIsOwner,
        albumType: parent.type,
        visibility: parent.visibility,
        locked: Number(parent.locked) === 1,
      });
      if (!place) {
        return apiError(403, 'approval_required', 'That folder does not accept folders directly.');
      }
      // A child is never more visible than the folder that holds it: pushing
      // this folder down also hides everything inside it.
      if (parent.visibility !== 'public' && album.visibility !== parent.visibility) {
        newVisibility = parent.visibility;
        sets.push('visibility = ?');
        params.push(parent.visibility);
      }
      sets.push('parent_id = ?');
      params.push(targetId);
    } else {
      sets.push('parent_id = NULL');
    }
  }
  if (!sets.length) return apiError(400, 'empty', 'Nothing to update.');

  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(id);
  await ctx.db.prepare(`UPDATE albums SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run();

  // Hiding a folder hides everything inside it as well: push the new
  // visibility down the whole subtree in one recursive statement. (Making a
  // folder public never reveals a child that is already stricter.)
  if (newVisibility && newVisibility !== 'public') {
    await ctx.db
      .prepare(
        `WITH RECURSIVE descendants(id) AS (
           SELECT id FROM albums WHERE parent_id = ?
           UNION ALL
           SELECT a.id FROM albums a JOIN descendants d ON a.parent_id = d.id
         )
         UPDATE albums SET visibility = ?, updated_at = ?
          WHERE id IN (SELECT id FROM descendants)`
      )
      .bind(id, newVisibility, nowIso())
      .run();
  }

  const row = await getAlbumRow(ctx, id);
  return json({ ok: true, album: publicAlbum(row, ctx.viewer.user) });
}

/**
 * Deleting an album never deletes remote videos: the FK sets album_id to NULL
 * and every video falls back to the Unorganised Files view.
 */
export async function deleteAlbum(ctx) {
  const id = Number(ctx.params.id);
  const album = await getAlbumRow(ctx, id);
  if (!album) return apiError(404, 'not_found', 'That album does not exist.');
  const isOwner = Boolean(ctx.viewer.user && album.owner_id === ctx.viewer.user.id);
  if (album.visibility === 'private' && !isOwner && ctx.viewer.role < ROLE.SUPER_MASTER) {
    return apiError(404, 'not_found', 'That album does not exist.');
  }

  const allowed = canDeleteAlbum({
    actorRole: ctx.viewer.role,
    isOwner,
    albumType: album.type,
  });
  if (!allowed) return apiError(403, 'forbidden', 'You do not have permission to do that.');
  if (album.type === 'guest') return apiError(400, 'immutable', 'The Guest album cannot be deleted.');
  if (Number(album.is_default) === 1) {
    return apiError(400, 'default_album', 'The default folder cannot be deleted - every upload needs it.');
  }

  await ctx.db
    .prepare('UPDATE videos SET album_id = NULL, updated_at = ? WHERE album_id = ?')
    .bind(nowIso(), id)
    .run();
  await ctx.db.prepare('DELETE FROM albums WHERE id = ?').bind(id).run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.ALBUM_DELETE,
    targetType: 'album',
    targetId: id,
    targetLabel: album.name,
    detail: 'videos moved to unorganised',
  });
  return json({ ok: true, moved_videos: album.video_count || 0 });
}

// D1 quota fix (2026-10-31): per-isolate TTL cache for the album pager COUNT.
// That COUNT scans the folder's whole video set (~900 rows for the biggest
// folders) and ran again on every page, sort, search refetch and refresh of
// the album page - 1.85M rows read/day, the single largest quota consumer.
// The result depends only on (album, viewer, search term), so identical
// counts are reused for 30 s; a write anywhere makes the number at most 30 s
// old. The test harness clears this before every request.
const countCache = new Map();
const COUNT_TTL_MS = 30000;

export function clearAlbumCountCache() {
  countCache.clear();
}

export async function albumVideos(ctx) {
  const id = await albumIdByToken(ctx, ctx.params.id);
  if (!id) return apiError(404, 'not_found', 'That album does not exist.');
  const album = await getAlbumRow(ctx, id);
  if (!album) return apiError(404, 'not_found', 'That album does not exist.');
  const isOwner = Boolean(ctx.viewer.user && album.owner_id === ctx.viewer.user.id);
  if (album.visibility === 'private' && !isOwner && ctx.viewer.role < ROLE.SUPER_MASTER) {
    return apiError(404, 'not_found', 'That album does not exist.');
  }

  const q = (ctx.query.get('q') || '').trim().slice(0, 80);
  const sortKey = VIDEO_SORTS[ctx.query.get('sort')] || 'v.created_at';
  const dir = (ctx.query.get('dir') || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const { page, size, offset } = badPage(ctx);

  const parts = [andPart('v.album_id = ?', [id])];
  const vis = visibleVideosSql(ctx.viewer, 'v');
  parts.push(andPart(`(${vis.sql})`, vis.params));
  if (q) {
    parts.push(andPart('(v.title LIKE ? OR v.original_filename LIKE ?)', [`%${q}%`, `%${q}%`]));
  }
  const w = where(parts);

  // Cursor paging (optional): when the client resumes from a cursor minted for
  // this exact sort+dir, we keyset straight to that row instead of OFFSET-
  // scanning past every earlier one. Otherwise the classic page/offset path runs.
  const sortName = ctx.query.get('sort') || 'date';
  const cursor = decodeCursor(ctx.query.get('cursor'));
  const cursorActive =
    cursor && cursor.s === sortName && cursor.d === dir.toLowerCase()
      ? keysetPart(sortKey, dir, cursor, 'v.id')
      : null;
  const listW = cursorActive ? where([...parts, cursorActive]) : w;

  const countKey = `${id}|${ctx.viewer.role}|${(ctx.viewer.user && ctx.viewer.user.id) || 0}|${q}`;
  let countN = null;
  const cachedCount = countCache.get(countKey);
  if (cachedCount && Date.now() - cachedCount.at < COUNT_TTL_MS) countN = cachedCount.n;
  if (countN === null) {
    const countRow = await ctx.db
      .prepare(
        `SELECT COUNT(*) AS n FROM videos v LEFT JOIN albums al ON al.id = v.album_id ${w.sql}`
      )
      .bind(...w.params)
      .first();
    countN = countRow ? countRow.n : 0;
    if (countCache.size > 400) countCache.clear();
    countCache.set(countKey, { at: Date.now(), n: countN });
  }
  const res = await ctx.db
    .prepare(
      `SELECT v.*,              al.visibility AS album_visibility,
              al.name AS album_name,
              al.link_token AS album_link_token,
              u.username AS owner_username,
              u.role_level AS owner_role,
              (al.locked = 1) AS album_locked
       FROM videos v
       LEFT JOIN albums al ON al.id = v.album_id
       LEFT JOIN users u ON u.id = v.owner_id
       ${listW.sql}
       ORDER BY ${sortKey} ${dir}, v.id DESC
       LIMIT ?${cursorActive ? '' : ' OFFSET ?'}`
    )
    .bind(...listW.params, size, ...(cursorActive ? [] : [offset]))
    .all();

  // A next_cursor is only minted when this page is full (more rows likely
  // remain) and we know the last row's sort value, so the client can resume
  // without an OFFSET scan. It is opaque and sort/direction-specific.
  const rows = res.results || [];
  const last = rows[rows.length - 1];
  const sortField = sortKey.replace(/^v\./, '');
  const nextCursor =
    rows.length === size && last && last[sortField] != null
      ? encodeCursor({ s: sortName, d: dir.toLowerCase(), v: last[sortField], i: last.id })
      : null;

  return json({
    ok: true,
    album: publicAlbum(album, ctx.viewer.user),
    videos: rows.map((v) => publicVideo(v, ctx.viewer.user)),
    total: countN,
    page,
    page_size: size,
    next_cursor: nextCursor,
    sort: sortName,
    dir: dir.toLowerCase(),
    library_locked: isLibraryLocked(ctx.settings),
  });
}