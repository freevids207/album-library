// routes/moderation.js - reports, moderation decisions and the deletion queue.
// Permanent deletion is a SEPARATE flow (see routes/videos.js): many reports
// never delete anything automatically.

import { json, apiError, readJson } from '../http.js';
import { ROLE } from '../config.js';
import { validateReportReason, validateNote } from '../validate.js';
import {
  canReviewReports,
  canRecommendDeletion,
  canHideContent,
  canPermanentlyDelete,
} from '../perms.js';
import { visibleVideosSql, visibleAlbumsSql, andPart, where, nowIso } from '../query.js';
import { reportOut, deletionTaskOut, publicVideo } from '../serialize.js';
import { consume, reset } from '../ratelimit.js';
import { RATE } from '../config.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';

function isModerator(ctx) {
  return Boolean(ctx.viewer.user && canReviewReports(ctx.viewer.role));
}

export async function createReport(ctx) {
  const body = await readJson(ctx.request);
  const targetType = body.target_type === 'album' ? 'album' : 'video';
  const targetId = Number(body.target_id);
  if (!targetId) return apiError(400, 'target', 'Nothing to report.');

  const reason = validateReportReason(body.reason);
  if (!reason.ok) return apiError(400, 'reason', reason.message);
  const note = validateNote(body.note, 300);
  if (!note.ok) return apiError(400, 'note', note.message);

  let reporterId = null;
  let reporterAnon = null;
  if (ctx.viewer.user) {
    reporterId = ctx.viewer.user.id;
  } else if (ctx.viewer.anon) {
    reporterAnon = String(ctx.viewer.anon.id);
  } else {
    return apiError(401, 'auth', 'Reload the page to get a guest session, then try again.');
  }

  const key = `report:${reporterId ? `u${reporterId}` : `g${reporterAnon}`}`;
  const rl = await consume(ctx.db, key, RATE.report);
  if (!rl.ok) return apiError(429, 'rate_limited', 'Too many reports. Please wait.', { retry_after: rl.retryAfter });

  // target must exist and be visible to the reporter
  if (targetType === 'video') {
    const vis = visibleVideosSql(ctx.viewer, 'v');
    const found = await ctx.db
      .prepare(`SELECT 1 AS ok FROM videos v LEFT JOIN albums al ON al.id = v.album_id WHERE v.id = ? AND (${vis.sql})`)
      .bind(targetId, ...vis.params)
      .first();
    if (!found) return apiError(404, 'not_found', 'That video does not exist.');
  } else {
    const vis = visibleAlbumsSql(ctx.viewer, 'al');
    const found = await ctx.db
      .prepare(`SELECT 1 AS ok FROM albums al WHERE al.id = ? AND (${vis.sql})`)
      .bind(targetId, ...vis.params)
      .first();
    if (!found) return apiError(404, 'not_found', 'That album does not exist.');
  }

  try {
    await ctx.db
      .prepare(
        `INSERT INTO reports (target_type, target_id, reporter_id, reporter_anon, reason, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(targetType, targetId, reporterId, reporterAnon, reason.value, note.value)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err && err.message))) {
      return apiError(409, 'already_reported', 'You have already reported this.');
    }
    throw err;
  }
  await reset(ctx.db, key);
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.REPORT_CREATE,
    targetType,
    targetId,
    detail: reason.value,
  });
  return json({ ok: true, status: 'pending' }, 201);
}

export async function listReports(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!canReviewReports(ctx.viewer.role)) return apiError(403, 'forbidden', 'You do not have permission to do that.');

  const status = ctx.query.get('status') || 'pending';
  const params = [];
  let sql = '';
  if (status !== 'all') {
    sql = 'WHERE r.status = ?';
    params.push(status);
  }
  const res = await ctx.db
    .prepare(
      `SELECT r.*, u.username AS reporter_username, u.role_level AS reporter_role,
              CASE r.target_type WHEN 'video' THEN (SELECT title FROM videos WHERE id = r.target_id)
                                 ELSE (SELECT name FROM albums WHERE id = r.target_id) END AS target_title
       FROM reports r LEFT JOIN users u ON u.id = r.reporter_id
       ${sql}
       ORDER BY r.created_at DESC LIMIT 100`
    )
    .bind(...params)
    .all();
  return json({ ok: true, reports: (res.results || []).map((r) => reportOut(r)) });
}

export async function decideReport(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!canReviewReports(ctx.viewer.role)) return apiError(403, 'forbidden', 'You do not have permission to do that.');

  const id = Number(ctx.params.id);
  const report = await ctx.db.prepare('SELECT * FROM reports WHERE id = ?').bind(id).first();
  if (!report) return apiError(404, 'not_found', 'That report does not exist.');

  const body = await readJson(ctx.request);
  const action = String(body.action || '');
  const allowed = ['approve', 'reject', 'dismiss', 'resolve', 'recommend'];
  if (!allowed.includes(action)) return apiError(400, 'action', `Action must be one of: ${allowed.join(', ')}.`);

  if ((action === 'approve' || action === 'recommend') && !canRecommendDeletion(ctx.viewer.role)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  const note = validateNote(body.note, 300);
  if (!note.ok) return apiError(400, 'note', note.message);

  const status =
    action === 'approve' ? 'approved'
      : action === 'reject' ? 'rejected'
        : action === 'dismiss' ? 'dismissed'
          : action === 'resolve' ? 'resolved'
            : 'approved';

  await ctx.db
    .prepare('UPDATE reports SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?')
    .bind(status, ctx.viewer.user.id, nowIso(), note.value, id)
    .run();
  await ctx.db
    .prepare(
      'INSERT INTO moderation_decisions (report_id, target_type, target_id, actor_id, action, note) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(id, report.target_type, report.target_id, ctx.viewer.user.id, action, note.value)
    .run();

  if (report.target_type === 'video' && (action === 'approve' || action === 'recommend')) {
    const distinct = await ctx.db
      .prepare(
        `SELECT COUNT(DISTINCT COALESCE(reporter_id, reporter_anon)) AS n
         FROM reports WHERE target_type = 'video' AND target_id = ?`
      )
      .bind(report.target_id)
      .first();
    const priority = action === 'approve' ? 1 : 0;
    await ctx.db
      .prepare(
        `INSERT INTO deletion_tasks (video_id, requested_by, status, priority_score, reporter_count, reason)
         VALUES (?, ?, 'queued', ?, ?, ?)
         ON CONFLICT(video_id) DO UPDATE SET
           priority_score = MAX(deletion_tasks.priority_score, excluded.priority_score),
           reporter_count = excluded.reporter_count,
           status = CASE WHEN deletion_tasks.status IN ('done','running') THEN deletion_tasks.status ELSE 'queued' END,
           updated_at = excluded.updated_at`
      )
      .bind(report.target_id, ctx.viewer.user.id, priority, distinct ? distinct.n : 0, action === 'approve' ? 'report approved' : 'deletion recommended')
      .run();
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.REPORT_DECIDE,
    targetType: report.target_type,
    targetId: report.target_id,
    targetLabel: `report ${id}`,
    detail: action,
  });

  const updated = await ctx.db.prepare('SELECT * FROM reports WHERE id = ?').bind(id).first();
  return json({ ok: true, report: reportOut(updated) });
}

export async function deletionQueue(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;

  const status = ctx.query.get('status') || 'open';
  const filter =
    status === 'all'
      ? ''
      : status === 'open'
        ? "WHERE dt.status IN ('queued','awaiting_retry','failed','running')"
        : 'WHERE dt.status = ?';

  const params = status === 'all' || status === 'open' ? [] : [status];
  const res = await ctx.db
    .prepare(
      `SELECT dt.*, v.title AS video_title, v.provider_video_id, v.status AS video_status,
              v.link_token AS video_link_token
       FROM deletion_tasks dt JOIN videos v ON v.id = dt.video_id
       ${filter}
       ORDER BY dt.priority_score DESC, dt.reporter_count DESC, dt.created_at ASC
       LIMIT 100`
    )
    .bind(...params)
    .all();

  return json({
    ok: true,
    tasks: (res.results || []).map((t) => deletionTaskOut(t)),
    can_delete_remote: canPermanentlyDelete(ctx.viewer.role, ctx.viewer.user.flags),
  });
}

export async function decideDeletionTask(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  const id = Number(ctx.params.id);
  const task = await ctx.db.prepare('SELECT * FROM deletion_tasks WHERE id = ?').bind(id).first();
  if (!task) return apiError(404, 'not_found', 'That queue entry does not exist.');

  const body = await readJson(ctx.request);
  const action = String(body.action || '');
  if (!['approve', 'reject', 'cancel'].includes(action)) {
    return apiError(400, 'action', 'Action must be approve, reject or cancel.');
  }
  const note = validateNote(body.note, 300);
  if (!note.ok) return apiError(400, 'note', note.message);

  const status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'cancelled';
  await ctx.db
    .prepare('UPDATE deletion_tasks SET status = ?, reason = ?, updated_at = ? WHERE id = ?')
    .bind(status, note.value || task.reason, nowIso(), id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.DELETION_DECIDE,
    targetType: 'video',
    targetId: task.video_id,
    targetLabel: `task ${id}`,
    detail: action,
  });
  const updated = await ctx.db.prepare('SELECT * FROM deletion_tasks WHERE id = ?').bind(id).first();
  return json({ ok: true, task: deletionTaskOut(updated) });
}

/** Reversible hide / unlist while a report is pending - separately audited. */
export async function setVideoVisibility(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!canHideContent(ctx.viewer.role)) return apiError(403, 'forbidden', 'You do not have permission to do that.');

  const id = Number(ctx.params.id);
  const video = await ctx.db.prepare('SELECT * FROM videos WHERE id = ?').bind(id).first();
  if (!video) return apiError(404, 'not_found', 'That video does not exist.');

  const body = await readJson(ctx.request);
  const status = String(body.status || '');
  if (!['active', 'hidden', 'unlisted'].includes(status)) {
    return apiError(400, 'status', 'Status must be active, hidden or unlisted.');
  }
  await ctx.db
    .prepare('UPDATE videos SET status = ?, is_hidden = ?, updated_at = ? WHERE id = ?')
    .bind(status, status === 'hidden' ? 1 : 0, nowIso(), id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.VIDEO_UPDATE,
    targetType: 'video',
    targetId: id,
    targetLabel: video.original_filename,
    detail: `visibility ${status}`,
  });
  const updated = await ctx.db
    .prepare(
      `SELECT v.*, al.name AS album_name, al.visibility AS album_visibility, al.link_token AS album_link_token, u.username AS owner_username, u.role_level AS owner_role
       FROM videos v LEFT JOIN albums al ON al.id = v.album_id LEFT JOIN users u ON u.id = v.owner_id WHERE v.id = ?`
    )
    .bind(id)
    .first();
  return json({ ok: true, video: publicVideo(updated, ctx.viewer.user) });
}

/** Guest uploads waiting for approval (when guest_uploads_require_approval is on). */
export async function pendingUploads(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  const res = await ctx.db
    .prepare(
      `SELECT v.*, al.name AS album_name, al.visibility AS album_visibility, al.link_token AS album_link_token, NULL AS owner_username
       FROM videos v LEFT JOIN albums al ON al.id = v.album_id
       WHERE v.pending_approval = 1 ORDER BY v.created_at ASC LIMIT 100`
    )
    .all();
  return json({ ok: true, videos: (res.results || []).map((v) => publicVideo(v, ctx.viewer.user)) });
}

/** Approve or reject a pending guest upload. */
export async function decideGuestUpload(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  const id = Number(ctx.params.id);
  const video = await ctx.db.prepare('SELECT * FROM videos WHERE id = ?').bind(id).first();
  if (!video) return apiError(404, 'not_found', 'That upload does not exist.');

  const body = await readJson(ctx.request).catch(() => ({}));
  const action = String(body.action || 'approve');
  if (!['approve', 'reject'].includes(action)) return apiError(400, 'action', 'Action must be approve or reject.');

  if (action === 'approve') {
    await ctx.db
      .prepare('UPDATE videos SET pending_approval = 0, updated_at = ? WHERE id = ?')
      .bind(nowIso(), id)
      .run();
  } else {
    await ctx.db
      .prepare("UPDATE videos SET pending_approval = 0, status = 'hidden', is_hidden = 1, updated_at = ? WHERE id = ?")
      .bind(nowIso(), id)
      .run();
  }
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.REPORT_DECIDE,
    targetType: 'video',
    targetId: id,
    targetLabel: video.original_filename,
    detail: `guest upload ${action}d`,
  });
  return json({ ok: true, action });
}