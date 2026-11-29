// routes/notices.js - notice centre + rules modal.
// Notices live in D1 so they survive restarts and redeployments, and their
// permissions are enforced on the server (Super Master always; Masters only
// with can_manage_notices).

import { json, apiError, readJson } from '../http.js';
import { ROLE } from '../config.js';
import { canManageNotices } from '../perms.js';
import { noticeOut } from '../serialize.js';
import { getSetting, setSetting } from '../db.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';

function noticeWhere(ctx) {
  const now = new Date().toISOString();
  const params = [];
  let sql = "n.status = 'published' AND (n.published_at IS NULL OR n.published_at <= ?) AND (n.expires_at IS NULL OR n.expires_at > ?)";
  params.push(now, now);
  if (ctx.viewer.user) {
    sql += ' AND n.visibility IN (\'public\', \'members\')';
  } else {
    sql += " AND n.visibility = 'public'";
  }
  return { sql, params };
}

export async function listNotices(ctx) {
  const w = noticeWhere(ctx);
  const res = await ctx.db
    .prepare(
      `SELECT n.* FROM notices n WHERE ${w.sql}
       ORDER BY n.pinned DESC, COALESCE(n.published_at, n.created_at) DESC LIMIT 50`
    )
    .bind(...w.params)
    .all();
  const rows = res.results || [];

  let ackedIds = new Set();
  if (ctx.viewer.user && rows.length) {
    const ids = rows.map((r) => r.id);
    const ph = ids.map(() => '?').join(',');
    const ack = await ctx.db
      .prepare(`SELECT notice_id FROM notice_acks WHERE user_id = ? AND notice_id IN (${ph})`)
      .bind(ctx.viewer.user.id, ...ids)
      .all();
    ackedIds = new Set((ack.results || []).map((r) => r.notice_id));
  }

  return json({
    ok: true,
    notices: rows.map((n) => ({ ...noticeOut(n), acked: ackedIds.has(n.id) })),
    can_manage: canManageNotices(ctx.viewer.role, ctx.viewer.user ? ctx.viewer.user.flags : {}),
  });
}

function validateNoticeBody(body) {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (!title || title.length > 120) return { error: 'Title must be 1 to 120 characters.' };
  if (!text || text.length > 4000) return { error: 'Notice text must be 1 to 4000 characters.' };
  const visibility = ['public', 'members'].includes(body.visibility) ? body.visibility : 'public';
  const status = ['draft', 'published'].includes(body.status) ? body.status : 'published';
  const pinned = body.pinned ? 1 : 0;
  let expiresAt = null;
  if (body.expires_at) {
    const d = new Date(body.expires_at);
    if (Number.isNaN(d.getTime())) return { error: 'Expiry date is not a valid date.' };
    expiresAt = d.toISOString();
  }
  let publishedAt = status === 'published' ? new Date().toISOString() : null;
  if (body.published_at) {
    const d = new Date(body.published_at);
    if (!Number.isNaN(d.getTime())) publishedAt = d.toISOString();
  }
  return { value: { title, text, visibility, status, pinned, expiresAt, publishedAt } };
}

export async function createNotice(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!canManageNotices(ctx.viewer.role, ctx.viewer.user.flags)) {
    await audit(ctx, { actor: ctx.viewer.user, action: AUDIT_ACTIONS.NOTICE_CREATE, outcome: 'denied' });
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  const body = await readJson(ctx.request);
  const v = validateNoticeBody(body);
  if (v.error) return apiError(400, 'notice', v.error);

  const res = await ctx.db
    .prepare(
      `INSERT INTO notices (title, body, visibility, status, pinned, published_at, expires_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(v.value.title, v.value.text, v.value.visibility, v.value.status, v.value.pinned, v.value.publishedAt, v.value.expiresAt, ctx.viewer.user.id)
    .run();
  const id = res.meta && res.meta.last_row_id;
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.NOTICE_CREATE,
    targetType: 'notice',
    targetId: id,
    targetLabel: v.value.title,
  });
  const row = await ctx.db.prepare('SELECT * FROM notices WHERE id = ?').bind(id).first();
  return json({ ok: true, notice: noticeOut(row) }, 201);
}

export async function updateNotice(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!canManageNotices(ctx.viewer.role, ctx.viewer.user.flags)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  const id = Number(ctx.params.id);
  const existing = await ctx.db.prepare('SELECT * FROM notices WHERE id = ?').bind(id).first();
  if (!existing) return apiError(404, 'not_found', 'That notice does not exist.');

  const body = await readJson(ctx.request);
  const merged = {
    title: body.title !== undefined ? body.title : existing.title,
    body: body.body !== undefined ? body.body : existing.body,
    visibility: body.visibility !== undefined ? body.visibility : existing.visibility,
    status: body.status !== undefined ? body.status : existing.status,
    pinned: body.pinned !== undefined ? body.pinned : Boolean(existing.pinned),
    expires_at: body.expires_at !== undefined ? body.expires_at : existing.expires_at,
    published_at: body.published_at !== undefined ? body.published_at : existing.published_at,
  };
  const v = validateNoticeBody(merged);
  if (v.error) return apiError(400, 'notice', v.error);

  await ctx.db
    .prepare(
      `UPDATE notices SET title = ?, body = ?, visibility = ?, status = ?, pinned = ?,
              published_at = ?, expires_at = ?, updated_at = ? WHERE id = ?`
    )
    .bind(v.value.title, v.value.text, v.value.visibility, v.value.status, v.value.pinned, v.value.publishedAt, v.value.expiresAt, new Date().toISOString(), id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.NOTICE_UPDATE,
    targetType: 'notice',
    targetId: id,
    targetLabel: v.value.title,
  });
  const row = await ctx.db.prepare('SELECT * FROM notices WHERE id = ?').bind(id).first();
  return json({ ok: true, notice: noticeOut(row) });
}

export async function deleteNotice(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!canManageNotices(ctx.viewer.role, ctx.viewer.user.flags)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  const id = Number(ctx.params.id);
  const existing = await ctx.db.prepare('SELECT * FROM notices WHERE id = ?').bind(id).first();
  if (!existing) return apiError(404, 'not_found', 'That notice does not exist.');
  await ctx.db.prepare('DELETE FROM notices WHERE id = ?').bind(id).run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.NOTICE_DELETE,
    targetType: 'notice',
    targetId: id,
    targetLabel: existing.title,
  });
  return json({ ok: true, deleted: true });
}

/** Server-side dismissal for accounts (guests keep their own localStorage flag). */
export async function ackNotice(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const id = Number(ctx.params.id);
  const row = await ctx.db.prepare('SELECT id FROM notices WHERE id = ?').bind(id).first();
  if (!row) return apiError(404, 'not_found', 'That notice does not exist.');
  await ctx.db
    .prepare('INSERT OR IGNORE INTO notice_acks (notice_id, user_id) VALUES (?, ?)')
    .bind(id, ctx.viewer.user.id)
    .run();
  return json({ ok: true, acked: true });
}

export async function getRules(ctx) {
  const version = Number((await getSetting(ctx.db, 'rules_version', '1')) || 1);
  const body = await getSetting(ctx.db, 'rules_body', '');
  let acked = false;
  if (ctx.viewer.user) {
    const row = await ctx.db
      .prepare('SELECT 1 AS ok FROM rules_acks WHERE user_id = ? AND version = ?')
      .bind(ctx.viewer.user.id, version)
      .first();
    acked = Boolean(row);
  }
  return json({ ok: true, version, body, acked });
}

export async function ackRules(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const body = await readJson(ctx.request);
  const version = Number(body.version) || 0;
  if (version > 0) {
    await ctx.db
      .prepare('INSERT OR IGNORE INTO rules_acks (user_id, version) VALUES (?, ?)')
      .bind(ctx.viewer.user.id, version)
      .run();
  }
  return json({ ok: true, acked: true });
}

export async function updateRules(ctx) {
  const guard = ctx.requireSuper();
  if (guard) return guard;
  const body = await readJson(ctx.request);
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (!text || text.length > 8000) return apiError(400, 'rules', 'Rules text must be 1 to 8000 characters.');

  const current = Number((await getSetting(ctx.db, 'rules_version', '1')) || 1);
  const next = current + 1;
  await setSetting(ctx.db, 'rules_body', text);
  await setSetting(ctx.db, 'rules_version', String(next));
  await ctx.db
    .prepare('UPDATE rules_versions SET active = 0')
    .run();
  await ctx.db
    .prepare('INSERT INTO rules_versions (version, body, active, created_by) VALUES (?, ?, 1, ?)')
    .bind(next, text, ctx.viewer.user.id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.RULES_UPDATE,
    targetType: 'rules',
    targetId: next,
  });
  return json({ ok: true, version: next });
}