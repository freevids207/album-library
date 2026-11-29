// routes/moves.js - move AND rename requests ("no authority => ask").
//
// Two refusals exist, and both end in a request instead of a dead button:
//   A) own file, restricted destination (locked / not-directly-placeable):
//      the approval bar is "a level not less than the person who locked it".
//   B) a file the requester may NOT edit at all (not its owner): the FILE's
//      owner - or staff - decides, for both moves and renames.
// The locker's level is recorded on the request when it is created.

import { json, apiError, readJson } from '../http.js';
import { ROLE } from '../config.js';
import { canDecideMoveRequest, canEditVideoOwned, canPlaceDirectly } from '../perms.js';
import { nowIso, roleOf } from '../query.js';
import { OWNER_PSEUDONYM } from '../serialize.js';
import { validateTitle } from '../validate.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';

async function albumRow(ctx, id) {
  return ctx.db
    .prepare(
      `SELECT al.*, u.username AS owner_username, u.role_level AS owner_role
         FROM albums al LEFT JOIN users u ON u.id = al.owner_id WHERE al.id = ?`
    )
    .bind(Number(id))
    .first();
}

/** Who guards this folder: the locker if it is locked, else its owner. */
async function effectiveLocker(ctx, album) {
  const userId = album.locked_by || album.owner_id;
  if (!userId) return { id: null, role: ROLE.SUPER_MASTER }; // system folder
  return { id: userId, role: await roleOf(ctx, userId) };
}

export async function createMoveRequest(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;

  const body = await readJson(ctx.request);
  const ids = Array.isArray(body.video_ids)
    ? body.video_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (!ids.length) return apiError(400, 'ids', 'Select the files you want to move first.');
  if (ids.length > 100) return apiError(400, 'ids', 'At most 100 files per request.');
  if (body.album_id == null || body.album_id === '') {
    return apiError(400, 'album', 'Choose the folder you want to move into.');
  }

  const album = await albumRow(ctx, body.album_id);
  if (!album) return apiError(404, 'album', 'That folder does not exist.');

  const isOwner = Boolean(ctx.viewer.user && album.owner_id === ctx.viewer.user.id);
  const direct = canPlaceDirectly({
    actorRole: ctx.viewer.role,
    isOwner,
    albumType: album.type,
    visibility: album.visibility,
    locked: Number(album.locked) === 1,
  });
  // NOTE: no early return on `direct` any more - whether a request is needed
  // is decided per FILE below (own file + direct => not needed; somebody
  // else's file => always needs one, even into a plain public folder).
  if (album.type === 'share') return apiError(400, 'album', 'That folder does not accept files.');

  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : null;

  // Load the files themselves - the request covers BOTH refusals: a
  // restricted destination (own file) and a file the requester may not edit
  // at all (owner rule: no authority => the request option exists).
  const myId = ctx.viewer.user.id;
  const placeholders = ids.map(() => '?').join(',');
  const rows = await ctx.db
    .prepare(
      `SELECT v.id, v.owner_id, v.album_id, v.status
         FROM videos v WHERE v.id IN (${placeholders}) AND v.status != 'removed'`
    )
    .bind(...ids)
    .all();
  const videos = rows.results || [];
  if (!videos.length) {
    return apiError(404, 'video', 'Those files do not exist.');
  }

  const needs = [];
  let notNeeded = 0;
  for (const video of videos) {
    const own = Number(video.owner_id) === Number(myId);
    if (own && direct) {
      notNeeded += 1; // straight in - no approval required
      continue;
    }
    needs.push(video);
  }
  if (!needs.length) {
    return apiError(409, 'not_needed', 'Files can go straight into that folder - no approval is needed.');
  }

  const folderLocker = await effectiveLocker(ctx, album);
  const created = [];
  let skipped = 0;
  for (const video of needs) {
    // A) own file into a restricted folder -> the folder's guard decides.
    // B) somebody else's file -> the FILE's owner decides (staff on top).
    let guard = folderLocker;
    if (Number(video.owner_id) !== Number(myId)) {
      guard = {
        id: video.owner_id || null,
        role: video.owner_id ? await roleOf(ctx, video.owner_id) : ROLE.SUPER_MASTER,
      };
    }
    try {
      const res = await ctx.db
        .prepare(
          `INSERT INTO move_requests (video_id, from_album_id, to_album_id, requested_by, locker_id, locker_role, note)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(video.id, video.album_id, album.id, myId, guard.id, guard.role, note)
        .run();
      created.push(res.meta.last_row_id);
    } catch {
      skipped += 1; // a pending request for this pair already exists
    }
  }
  if (!created.length) {
    return apiError(409, 'duplicate', 'A request for those files is already waiting on that folder.');
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.MOVE_REQUEST_CREATE,
    targetType: 'album',
    targetId: album.id,
    targetLabel: album.name,
    detail: `${created.length} file(s) requested${skipped ? `, ${skipped} already pending` : ''}${notNeeded ? `, ${notNeeded} needed no request` : ''}`,
  });

  return json({ ok: true, requested: created.length, skipped });
}

export async function listMoveRequests(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;

  // 1. my own requests, newest first
  const mineRes = await ctx.db
    .prepare(
      `SELECT r.*, v.title AS video_title, v.original_filename, v.watch_url, v.thumbnail_url,
              al.name AS to_album_name, al.visibility AS to_album_visibility
         FROM move_requests r
         JOIN videos v ON v.id = r.video_id
         JOIN albums al ON al.id = r.to_album_id
        WHERE r.requested_by = ?
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 100`
    )
    .bind(ctx.viewer.user.id)
    .all();  // 2. pending requests I am allowed to decide: case A by the folder guard's
  // level, case B (somebody else's file) by the FILE's owner or staff.
  const pendingRes = await ctx.db
    .prepare(
      `SELECT r.*, v.title AS video_title, v.original_filename, v.watch_url, v.thumbnail_url,
              v.owner_id AS video_owner_id,
              al.name AS to_album_name, al.visibility AS to_album_visibility,
              u.username AS requester_username, u.role_level AS requester_role
         FROM move_requests r
         JOIN videos v ON v.id = r.video_id
         JOIN albums al ON al.id = r.to_album_id
         LEFT JOIN users u ON u.id = r.requested_by
        WHERE r.status = 'pending'
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT 200`
    )
    .all();

  const myId = ctx.viewer.user.id;
  const pending = (pendingRes.results || [])
    .filter((r) => {
      const caseB = Number(r.requested_by) !== Number(r.video_owner_id);
      if (caseB) {
        return Number(r.video_owner_id) === myId || ctx.viewer.role >= ROLE.MASTER;
      }
      return canDecideMoveRequest(ctx.viewer.role, r.locker_role);
    })
    // The Super Master's name never leaves this server.
    .map((r) => ({
      ...r,
      requester_username: Number(r.requester_role) === 4 ? OWNER_PSEUDONYM : r.requester_username,
    }));

  return json({
    ok: true,
    mine: mineRes.results || [],
    pending,
    can_decide: pending.length > 0,
  });
}

export async function decideMoveRequest(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;

  const id = Number(ctx.params.id);
  const req = await ctx.db
    .prepare(
      `SELECT r.*, v.owner_id AS video_owner_id
         FROM move_requests r JOIN videos v ON v.id = r.video_id WHERE r.id = ?`
    )
    .bind(id)
    .first();
  if (!req) return apiError(404, 'not_found', 'That request does not exist.');
  if (req.status !== 'pending') return apiError(409, 'decided', 'That request has already been decided.');

  // A) own file into a restricted folder -> the folder's guard level decides.
  // B) somebody else's file -> the file's owner (or staff) decides.
  const caseB = Number(req.requested_by) !== Number(req.video_owner_id);
  const allowed = caseB
    ? Number(req.video_owner_id) === Number(ctx.viewer.user.id) || ctx.viewer.role >= ROLE.MASTER
    : canDecideMoveRequest(ctx.viewer.role, req.locker_role);
  if (!allowed) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.MOVE_REQUEST_DECIDE,
      outcome: 'denied',
      targetType: 'move_request',
      targetId: id,
    });
    return apiError(
      403,
      'forbidden',
      caseB
        ? "Only the file's owner or staff may decide this request."
        : 'Only someone at the level of the person who locked that folder (or above) may decide this.'
    );
  }

  const body = await readJson(ctx.request);
  const decision = String(body.decision || '');
  if (!['approve', 'reject'].includes(decision)) {
    return apiError(400, 'decision', 'Decision must be approve or reject.');
  }

  const now = nowIso();
  if (decision === 'approve') {
    await ctx.db.batch([
      ctx.db
        .prepare('UPDATE videos SET album_id = ?, updated_at = ? WHERE id = ?')
        .bind(req.to_album_id, now, req.video_id),
      ctx.db
        .prepare("UPDATE move_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?")
        .bind(ctx.viewer.user.id, now, id),
    ]);
  } else {
    // Rejected: the file stays where it was (the requester's default folder).
    await ctx.db
      .prepare("UPDATE move_requests SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ?")
      .bind(ctx.viewer.user.id, now, id);
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.MOVE_REQUEST_DECIDE,
    targetType: 'move_request',
    targetId: id,
    targetLabel: `video ${req.video_id} -> album ${req.to_album_id}`,
    detail: decision,
  });

  return json({ ok: true, decision, id });
}

// ---------------------------------------------------------------------------
// RENAME REQUESTS - the twin of move requests for the title: whoever cannot
// rename a file themselves asks here, and the file's owner (or staff)
// approves. The direct PATCH /videos/:id stays for everyone who CAN rename.
// ---------------------------------------------------------------------------

export async function createRenameRequest(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;

  const body = await readJson(ctx.request);
  const videoId = Number(body.video_id);
  if (!Number.isInteger(videoId) || videoId <= 0) {
    return apiError(400, 'video', 'Pick the file first.');
  }
  const t = validateTitle(typeof body.title === 'string' ? body.title : '');
  if (!t.ok) return apiError(400, 'title', t.message);
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : null;

  const video = await ctx.db
    .prepare(
      `SELECT v.id, v.owner_id, v.title, v.status, v.source_kind, v.album_id,
              al.type AS album_type
         FROM videos v LEFT JOIN albums al ON al.id = v.album_id
        WHERE v.id = ?`
    )
    .bind(videoId)
    .first();
  if (!video || video.status === 'removed') return apiError(404, 'video', 'That file does not exist.');

  const canDirect = canEditVideoOwned({
    actorRole: ctx.viewer.role,
    video,
    viewer: ctx.viewer.user,
    settings: ctx.settings,
  });
  if (canDirect) {
    return apiError(409, 'not_needed', 'You may rename that file directly - use Rename in its menu.');
  }
  if (video.title === t.value) return apiError(409, 'same', 'The file already has that title.');

  let id;
  try {
    const res = await ctx.db
      .prepare(
        `INSERT INTO rename_requests (video_id, requested_by, new_title, note, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(videoId, ctx.viewer.user.id, t.value, note, nowIso())
      .run();
    id = res.meta.last_row_id;
  } catch {
    return apiError(409, 'duplicate', 'A rename request for that file is already waiting.');
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.RENAME_REQUEST_CREATE,
    targetType: 'video',
    targetId: videoId,
    targetLabel: video.title,
    detail: `rename requested: ${video.title} -> ${t.value}`,
  });
  return json({ ok: true, id }, 201);
}

export async function listRenameRequests(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;

  const myId = ctx.viewer.user.id;
  const mineRes = await ctx.db
    .prepare(
      `SELECT r.*, v.title AS current_title
         FROM rename_requests r JOIN videos v ON v.id = r.video_id
        WHERE r.requested_by = ?
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 100`
    )
    .bind(myId)
    .all();

  const pendingRes = await ctx.db
    .prepare(
      `SELECT r.*, v.title AS current_title, v.owner_id AS video_owner_id,
              u.username AS requester_username, u.role_level AS requester_role
         FROM rename_requests r
         JOIN videos v ON v.id = r.video_id
         LEFT JOIN users u ON u.id = r.requested_by
        WHERE r.status = 'pending'
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT 200`
    )
    .all();

  const pending = (pendingRes.results || [])
    .filter((r) => Number(r.video_owner_id) === myId || ctx.viewer.role >= ROLE.MASTER)
    .map((r) => ({
      ...r,
      requester_username: Number(r.requester_role) === 4 ? OWNER_PSEUDONYM : r.requester_username,
    }));

  return json({ ok: true, mine: mineRes.results || [], pending, can_decide: pending.length > 0 });
}

export async function decideRenameRequest(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;

  const id = Number(ctx.params.id);
  const req = await ctx.db
    .prepare(
      `SELECT r.*, v.owner_id AS video_owner_id, v.title AS current_title, v.status AS video_status
         FROM rename_requests r JOIN videos v ON v.id = r.video_id
        WHERE r.id = ?`
    )
    .bind(id)
    .first();
  if (!req) return apiError(404, 'not_found', 'That request does not exist.');
  if (req.status !== 'pending') return apiError(409, 'decided', 'That request has already been decided.');

  const allowed =
    Number(req.video_owner_id) === Number(ctx.viewer.user.id) || ctx.viewer.role >= ROLE.MASTER;
  if (!allowed) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.RENAME_REQUEST_DECIDE,
      outcome: 'denied',
      targetType: 'rename_request',
      targetId: id,
    });
    return apiError(403, 'forbidden', "Only the file's owner or staff may decide this request.");
  }

  const body = await readJson(ctx.request);
  const decision = String(body.decision || '');
  if (!['approve', 'reject'].includes(decision)) {
    return apiError(400, 'decision', 'Decision must be approve or reject.');
  }

  const now = nowIso();
  if (decision === 'approve') {
    await ctx.db.batch([
      ctx.db
        .prepare("UPDATE videos SET title = ?, updated_at = ? WHERE id = ? AND status != 'removed'")
        .bind(req.new_title, now, req.video_id),
      ctx.db
        .prepare("UPDATE rename_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?")
        .bind(ctx.viewer.user.id, now, id),
    ]);
  } else {
    await ctx.db
      .prepare("UPDATE rename_requests SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ?")
      .bind(ctx.viewer.user.id, now, id);
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.RENAME_REQUEST_DECIDE,
    targetType: 'rename_request',
    targetId: id,
    targetLabel: req.current_title,
    detail: `${decision}: ${req.current_title} -> ${req.new_title}`,
  });

  return json({ ok: true, decision, id });
}