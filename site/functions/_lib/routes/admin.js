// routes/admin.js - user management, password dashboard, invitations,
// settings, audit and backup export. Everything here is enforced on the
// server: Super Master-only endpoints call ctx.requireSuper().

import { json, apiError, readJson } from '../http.js';
import { ROLE, ROLE_NAME, RATE, rankNameMap, directoryRankSet } from '../config.js';
import {
  validatePassword,
  validatePasswordConfirmation,
  validateInviteRole,
} from '../validate.js';
import {
  canChangePasswordOf,
  canManageUsers,
  canManageMasterPermissions,
  canHandlePasswordRequests,
  canCreateInvitation,
  canRevokeInvitation,
  canSetRegistrationMode,
  canExportBackup,
  canAssignRole,
} from '../perms.js';
import { hashPassword, vaultSeal, vaultOpen, randomToken, sha256Hex, generateOrdinaryPassword } from '../crypto.js';
import { revokeAllSessions, removeAccount } from '../auth.js';
import { consume } from '../ratelimit.js';
import { setSetting, nowIso } from '../db.js';
import { adminUserOut, directoryUserOut, passwordRequestOut, auditOut } from '../serialize.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';
import { POWERS, powersFor, hasPower, parseDelegates, sanitizeDelegates } from '../powers.js';
import { SERVERS } from '../provider.js';

/**
 * Owner-power gate. The Super Master always passes; a Master passes only when
 * the owner delegated that exact power in Settings -> Owner powers. Nothing is
 * cached in the browser: the map is re-read from the settings on every call.
 */
function powerGuard(ctx, power) {
  if (Number(ctx.viewer.role) === ROLE.SUPER_MASTER) return null;
  if (powersFor(ctx.settings, ctx.viewer.user).has(power)) return null;
  return apiError(403, 'forbidden', 'You do not have permission to do that.');
}

function freshUser(ctx, id) {
  return ctx.db
    .prepare(
      `SELECT id, username, normalized_username, role_level, status, ban_until, ban_reason, is_hidden,
              directory_hidden, albums_revoked, album_limit, last_seen_at,
              password_hash, password_vault, must_change_password, must_change_password_reason,
              can_permanently_delete_videos, can_manage_notices, can_handle_password_requests,
              created_at, last_login_at, bio
       FROM users WHERE id = ?`
    )
    .bind(Number(id))
    .first();
}

// ---------------------------------------------------------------------------
// User directory (shared by the directory and the password dashboard)
// ---------------------------------------------------------------------------
const USER_PAGE_SIZE = 25;

/** Parsed ?page= with the same floor-at-1 rule everywhere in this file. */
function pageParam(ctx) {
  return Math.max(1, Number(ctx.query.get('page') || 1) || 1);
}

async function selectUsersPage(ctx) {
  const q = (ctx.query.get('q') || '').trim().slice(0, 40);
  const page = pageParam(ctx);

  const parts = [];
  const params = [];
  // The universal system guest account (migration 0010) is never listed and
  // never counted - it is infrastructure, not a registered user.
  parts.push("normalized_username != 'guest'");
  // Users the Super Master hid from the directory stay hidden for everyone
  // below level 4 (the password dashboard is Super Master-only, so it still
  // sees every row).
  if (Number(ctx.viewer.role) < ROLE.SUPER_MASTER) parts.push('directory_hidden = 0');
  if (q) {
    parts.push('(normalized_username LIKE ? OR username LIKE ?)');
    params.push(`%${q.toLowerCase()}%`, `%${q}%`);
  }
  // Role-based filtering:
  // - Super Master (4) sees everyone
  // - Master (3) sees users below level 4 (no Super Master)
  // - Lower roles see all users (UI restricts what they can do)
  if (ctx.viewer.role < ROLE.SUPER_MASTER) {
    parts.push('role_level < ?');
    params.push(ROLE.SUPER_MASTER);
  }
  const whereSql = parts.length ? `WHERE ${parts.join(' AND ')}` : '';

  const count = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM users ${whereSql}`).bind(...params).first();
  const res = await ctx.db
    .prepare(
      `SELECT id, username, normalized_username, role_level, status, ban_until, ban_reason, is_hidden,
              directory_hidden, password_vault, must_change_password, can_permanently_delete_videos,
              can_manage_notices, can_handle_password_requests, albums_revoked, album_limit,
              created_at, last_login_at, last_seen_at,
              (SELECT a.id FROM albums a WHERE a.owner_id = users.id AND a.is_default = 1 LIMIT 1) AS default_album_id,
              (SELECT a.link_token FROM albums a WHERE a.owner_id = users.id AND a.is_default = 1 LIMIT 1) AS default_album_link
       FROM users ${whereSql}
       ORDER BY (last_seen_at IS NULL), last_seen_at DESC, id DESC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, USER_PAGE_SIZE, (page - 1) * USER_PAGE_SIZE)
    .all();

  return { rows: res.results || [], total: count ? count.n : 0, page };
}

export async function listUsers(ctx) {
  // The directory is for EVERYONE, guests included (owner rule). The Super
  // Master picks in Settings which ranks may see it at all and can hide
  // individual users. Below Master the response is a reduced read-only shape
  // (username, rank, last seen, joined); mutations stay Master+/Super.
  const viewerRank = Number(ctx.viewer.role) || 0;
  if (!directoryRankSet(ctx.settings).has(viewerRank)) {
    return apiError(403, 'directory_closed', 'The user directory is not available for your rank.');
  }
  const rl = await consume(
    ctx.db,
    ctx.viewer.user ? `dir:u${ctx.viewer.user.id}` : `dir:${ctx.ipHash}`,
    RATE.directory
  );
  if (!rl.ok) return apiError(429, 'rate_limited', 'Too many directory requests. Please wait.', { retry_after: rl.retryAfter });
  const { rows, total, page } = await selectUsersPage(ctx);
  const full = viewerRank >= ROLE.MASTER;
  const rankNames = rankNameMap(ctx.settings);
  return json({
    ok: true,
    users: rows.map((u) => (full ? adminUserOut(u, rankNames) : directoryUserOut(u, rankNames))),
    total,
    page,
    page_size: USER_PAGE_SIZE,
  });
}

/**
 * GET /api/admin/users/passwords - SUPER MASTER ONLY.
 * Returns the readable password of every account on one page, so the owner can
 * see all accounts and their passwords at once instead of searching for each
 * name one by one. Search and paging use the same `q` / `page` parameters as
 * the directory. The passwords are present ONLY in this response; the call is
 * still session + CSRF protected, rate limited on its own bucket, and audited
 * without ever storing a password.
 */
export async function listPasswords(ctx) {
  const guard = powerGuard(ctx, 'passwords');
  if (guard) return guard;
  const rl = await consume(ctx.db, `reveal-bulk:${ctx.viewer.user.id}`, RATE.revealBulk);
  if (!rl.ok) {
    return apiError(429, 'rate_limited', 'Too many password views. Please wait.', { retry_after: rl.retryAfter });
  }
  if (!ctx.env.PASSWORD_VAULT_KEY) {
    return apiError(503, 'not_configured', 'The vault key is not configured on this deployment.');
  }

  const { rows, total, page } = await selectUsersPage(ctx);
  const passwords = [];
  let failed = 0;
  for (const u of rows) {
    let password = null;
    if (u.password_vault) {
      try {
        password = await vaultOpen(u.password_vault, ctx.env.PASSWORD_VAULT_KEY);
      } catch {
        failed += 1;
      }
    }
    passwords.push({
      id: u.id,
      username: u.username,
      role_level: u.role_level,
      status: u.status,
      has_vault: Boolean(u.password_vault),
      password,
    });
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.PASSWORD_REVEAL,
    targetType: 'users',
    targetLabel: `${passwords.length} account(s), page ${page}`,
    outcome: passwords.length && failed === passwords.length ? 'failed' : 'ok',
    detail: failed ? `bulk view, ${failed} decrypt failure(s)` : 'bulk view',
  });

  return json({ ok: true, passwords, total, page, page_size: USER_PAGE_SIZE });
}

// ---------------------------------------------------------------------------
// Password dashboard (Super Master only)
// ---------------------------------------------------------------------------
export async function revealPassword(ctx) {
  const guard = powerGuard(ctx, 'passwords');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');

  const rl = await consume(ctx.db, `reveal:${ctx.viewer.user.id}`, RATE.reveal);
  if (!rl.ok) {
    return apiError(429, 'rate_limited', 'Too many password views. Please wait.', { retry_after: rl.retryAfter });
  }
  if (Number(target.role_level) >= ROLE.SUPER_MASTER && Number(ctx.viewer.role) < ROLE.SUPER_MASTER) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.PASSWORD_REVEAL,
      outcome: 'denied',
      targetType: 'user',
      targetId,
    });
    return apiError(403, 'forbidden', 'The Super Master account is not managed here.');
  }
  if (!target.password_vault) {
    return apiError(404, 'no_vault', 'No readable password is stored for this account.');
  }
  if (!ctx.env.PASSWORD_VAULT_KEY) {
    return apiError(503, 'not_configured', 'The vault key is not configured on this deployment.');
  }

  let password;
  try {
    password = await vaultOpen(target.password_vault, ctx.env.PASSWORD_VAULT_KEY);
  } catch {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.PASSWORD_REVEAL,
      outcome: 'failed',
      targetType: 'user',
      targetId,
      detail: 'decrypt failed',
    });
    return apiError(500, 'decrypt_failed', 'The stored password could not be decrypted.');
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.PASSWORD_REVEAL,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    outcome: 'ok',
    detail: 'password viewed',
  });
  // The password is present ONLY in this response.
  return json({ ok: true, username: target.username, password });
}

export async function resetPassword(ctx) {
  const guard = powerGuard(ctx, 'passwords');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (Number(target.role_level) >= ROLE.SUPER_MASTER && Number(ctx.viewer.role) < ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master account is not managed here.');
  }

  const body = await readJson(ctx.request);
  const next = typeof body.password === 'string' ? body.password : '';
  const confirm = typeof body.confirm === 'string' ? body.confirm : '';
  const v = validatePassword(next);
  if (!v.ok) return apiError(400, 'password', v.message);
  const c = validatePasswordConfirmation(next, confirm);
  if (!c.ok) return apiError(400, 'password', c.message);
  if (!ctx.env.PASSWORD_VAULT_KEY) return apiError(503, 'not_configured', 'The vault key is not configured.');

  const forceChange = body.force_change !== false;
  const hash = await hashPassword(next);
  const vault = await vaultSeal(next, ctx.env.PASSWORD_VAULT_KEY);
  await ctx.db
    .prepare(
      `UPDATE users SET password_hash = ?, password_vault = ?, password_updated_at = ?,
              must_change_password = ?, must_change_password_reason = ?, updated_at = ? WHERE id = ?`
    )
    .bind(hash, vault, new Date().toISOString(), forceChange ? 1 : 0, forceChange ? 'reset_by_admin' : null, new Date().toISOString(), targetId)
    .run();

  const revoked = await revokeAllSessions(ctx, targetId, 'password_reset');
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.PASSWORD_RESET,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: `sessions revoked: ${revoked}${forceChange ? ', must change at next login' : ''}`,
  });
  return json({ ok: true, revoked_sessions: revoked, must_change_password: forceChange });
}

export async function generatePassword(ctx) {
  const guard = powerGuard(ctx, 'passwords');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (Number(target.role_level) >= ROLE.SUPER_MASTER && Number(ctx.viewer.role) < ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master account is not managed here.');
  }
  if (!ctx.env.PASSWORD_VAULT_KEY) return apiError(503, 'not_configured', 'The vault key is not configured.');

  const generated = generateOrdinaryPassword(12);
  const hash = await hashPassword(generated);
  const vault = await vaultSeal(generated, ctx.env.PASSWORD_VAULT_KEY);
  await ctx.db
    .prepare(
      `UPDATE users SET password_hash = ?, password_vault = ?, password_updated_at = ?,
              must_change_password = 1, must_change_password_reason = 'generated_by_admin', updated_at = ? WHERE id = ?`
    )
    .bind(hash, vault, new Date().toISOString(), new Date().toISOString(), targetId)
    .run();
  const revoked = await revokeAllSessions(ctx, targetId, 'password_generated');
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.PASSWORD_GENERATE,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: 'generated; deliver out of band',
  });
  // Returned exactly once, for the administrator to pass on out of band.
  return json({ ok: true, password: generated, revoked_sessions: revoked, must_change_password: true });
}

export async function forcePasswordChange(ctx) {
  const guard = powerGuard(ctx, 'passwords');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (Number(target.role_level) >= ROLE.SUPER_MASTER && Number(ctx.viewer.role) < ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master account is not managed here.');
  }
  const body = await readJson(ctx.request).catch(() => ({}));
  const on = body.force_change !== false;
  await ctx.db
    .prepare('UPDATE users SET must_change_password = ?, must_change_password_reason = ?, updated_at = ? WHERE id = ?')
    .bind(on ? 1 : 0, on ? 'forced_by_admin' : null, new Date().toISOString(), targetId)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.PASSWORD_FORCE_CHANGE,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: on ? 'required' : 'cleared',
  });
  return json({ ok: true, must_change_password: on });
}

export async function revokeUserSessions(ctx) {
  const guard = powerGuard(ctx, 'passwords');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  const revoked = await revokeAllSessions(ctx, targetId, 'admin_revoke');
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.SESSIONS_REVOKE,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: `${revoked} sessions`,
  });
  return json({ ok: true, revoked_sessions: revoked });
}

// ---------------------------------------------------------------------------
// Status and role (user management, never content, never files)
// ---------------------------------------------------------------------------
export async function setUserStatus(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (!canManageUsers(ctx.viewer.role, target.role_level)) {
    await audit(ctx, { actor: ctx.viewer.user, action: AUDIT_ACTIONS.USER_STATUS, outcome: 'denied', targetId });
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }

  const body = await readJson(ctx.request);
  const action = String(body.action || '');
  if (!['ban', 'unban', 'suspend', 'temp_ban'].includes(action)) {
    return apiError(400, 'action', 'Action must be ban, unban, suspend or temp_ban.');
  }
  const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : null;

  let status = 'active';
  let banUntil = null;
  if (action === 'ban') status = 'banned';
  else if (action === 'suspend') status = 'suspended';
  else if (action === 'temp_ban') {
    status = 'temp_ban';
    const hours = Math.min(720, Math.max(1, Number(body.hours) || 24));
    banUntil = new Date(Date.now() + hours * 3600 * 1000).toISOString();
  }

  await ctx.db
    .prepare('UPDATE users SET status = ?, ban_until = ?, ban_reason = ?, updated_at = ? WHERE id = ?')
    .bind(status, banUntil, reason, new Date().toISOString(), targetId)
    .run();

  let revoked = 0;
  if (status !== 'active') revoked = await revokeAllSessions(ctx, targetId, `status_${status}`);

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: action === 'unban' ? AUDIT_ACTIONS.USER_UNBAN : AUDIT_ACTIONS.USER_BAN,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: `${status}${banUntil ? ` until ${banUntil}` : ''}${reason ? ` - ${reason}` : ''}`,
  });
  return json({ ok: true, status, ban_until: banUntil, revoked_sessions: revoked });
}

// ---------------------------------------------------------------------------
// Album creation powers (Super Master): revoke it for an account, or cap how
// many folders that account may own.
// ---------------------------------------------------------------------------
export async function setAlbumAccess(ctx) {
  const guard = powerGuard(ctx, 'users');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (Number(target.role_level) >= ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master is never limited.');
  }

  const body = await readJson(ctx.request);
  const sets = [];
  const params = [];
  if (body.albums_revoked !== undefined) {
    sets.push('albums_revoked = ?');
    params.push(body.albums_revoked ? 1 : 0);
  }
  if (body.album_limit !== undefined) {
    if (body.album_limit === null || body.album_limit === '') {
      sets.push('album_limit = NULL');
    } else {
      const n = Number(body.album_limit);
      if (!Number.isInteger(n) || n < 0 || n > 1000) {
        return apiError(400, 'album_limit', 'Folder limit must be between 0 and 1000, or empty for no limit.');
      }
      sets.push('album_limit = ?');
      params.push(n);
    }
  }
  if (!sets.length) return apiError(400, 'empty', 'Nothing to update.');
  sets.push('updated_at = ?');
  params.push(new Date().toISOString());
  params.push(targetId);
  await ctx.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run();

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.USER_ALBUM_ACCESS,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: body.albums_revoked !== undefined ? `revoked=${Boolean(body.albums_revoked)}` : `limit=${body.album_limit}`,
  });

  const updated = await freshUser(ctx, targetId);
  return json({ ok: true, user: adminUserOut(updated) });
}

// ---------------------------------------------------------------------------
// Account deletion (Super Master only).
//
// Files are NEVER touched: the catalogue rows stay, the provider keeps the
// bytes, and the account's folders stay online (re-owned, made public so the
// links keep resolving). Only the person behind the account goes away.
// ---------------------------------------------------------------------------
export async function deleteAccount(ctx) {
  const guard = powerGuard(ctx, 'users');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (targetId === ctx.viewer.user.id) {
    return apiError(400, 'self', 'You cannot delete your own account this way.');
  }
  if (Number(target.role_level) >= ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master account cannot be deleted.');
  }

  const body = await readJson(ctx.request);
  if (String(body.confirm || '').trim() !== target.username) {
    return apiError(400, 'confirm', `Type the username "${target.username}" exactly to delete that account.`);
  }

  // Everything below is shared with the "delete my own account" path:
  // rehome the files, open the folders, kill the sessions, drop the row.
  // videos.owner_id / albums.owner_id are ON DELETE SET NULL, so every
  // catalogue row and every download survives untouched.
  const { revoked, rehomed, opened } = await removeAccount(ctx, targetId);

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.USER_ACCOUNT_DELETE,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: `role ${target.role_level}, ${revoked} session(s), ${rehomed} file(s) rehomed, ${opened} folder(s) made public`,
  });

  return json({ ok: true, deleted: true, revoked_sessions: revoked, rehomed_videos: rehomed, opened_albums: opened });
}

export async function setUserRole(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');

  const body = await readJson(ctx.request);
  const newRole = Number(body.role_level);

  // Nobody may assign Level 4 through any endpoint, ever.
  if (!canAssignRole(ctx.viewer.role, newRole)) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.ROLE_CHANGE,
      outcome: 'denied',
      targetType: 'user',
      targetId,
      targetLabel: target.username,
      detail: `requested level ${body.role_level}`,
    });
    return apiError(403, 'forbidden', 'You cannot assign that role.');
  }
  if (!canManageUsers(ctx.viewer.role, target.role_level)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  if (target.role_level === ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master account cannot be changed here.');
  }

  await ctx.db
    .prepare('UPDATE users SET role_level = ?, updated_at = ? WHERE id = ?')
    .bind(newRole, new Date().toISOString(), targetId)
    .run();
  const revoked = await revokeAllSessions(ctx, targetId, 'role_changed');
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.ROLE_CHANGE,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: `${ROLE_NAME[target.role_level]} -> ${ROLE_NAME[newRole]}, sessions rotated: ${revoked}`,
  });
  return json({ ok: true, role_level: newRole, revoked_sessions: revoked });
}

// ---------------------------------------------------------------------------
// Directory visibility: hide ONE user from the directory (Super Master only).
// Granular power revocation lives on PATCH /admin/users/:id/flags, which
// toggles each Master permission individually (the owner's all-or-nothing
// request was replaced by per-flag control).
// ---------------------------------------------------------------------------
export async function setUserDirectoryHide(ctx) {
  const guard = powerGuard(ctx, 'users');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (Number(target.role_level) >= ROLE.SUPER_MASTER) {
    return apiError(400, 'not_allowed', 'The Super Master always stays in the directory settings.');
  }
  const body = await readJson(ctx.request);
  const hidden = body.hidden === true || body.hidden === 1 || body.hidden === '1';
  await ctx.db
    .prepare('UPDATE users SET directory_hidden = ?, updated_at = ? WHERE id = ?')
    .bind(hidden ? 1 : 0, new Date().toISOString(), targetId)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.DIRECTORY_VISIBILITY,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: hidden ? 'hidden from directory' : 'shown in directory',
  });
  const updated = await freshUser(ctx, targetId);
  return json({ ok: true, directory_hidden: Boolean(updated && updated.directory_hidden) });
}

// ---------------------------------------------------------------------------
// Recycle bin (Super Master only): everything removed by anyone EXCEPT the
// Super Master. Restore puts the row straight back (status='active', the
// album link was never touched); Empty purges catalogue rows for good - the
// provider's file is never touched by either action.
// ---------------------------------------------------------------------------
const BIN_PAGE_SIZE = 25;
// The list query aliases `videos AS v` and LEFT JOINs albums + users (users has
// its own `status` column), so a bare `status` there is ambiguous and a
// `videos.` prefix is invalid once the table is aliased - it needs `v.`.
// COUNT and DELETE run against plain `videos` and use the bare form.
const BIN_WHERE = "status = 'removed' AND (removed_by IS NULL OR removed_by != ?)";
const BIN_WHERE_V = "v.status = 'removed' AND (v.removed_by IS NULL OR v.removed_by != ?)";

export async function listRecycleBin(ctx) {
  const guard = ctx.requireSuper();
  if (guard) return guard;
  const page = pageParam(ctx);
  const count = await ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM videos WHERE ${BIN_WHERE}`)
    .bind(ctx.viewer.user.id)
    .first();
  const res = await ctx.db
    .prepare(
      `SELECT v.id, v.title, v.original_filename, v.file_size, v.album_id, v.removed_at,
              al.name AS album_name, u.username AS removed_by_username
       FROM videos v
       LEFT JOIN albums al ON al.id = v.album_id
       LEFT JOIN users u ON u.id = v.removed_by
       WHERE ${BIN_WHERE_V}
       ORDER BY (v.removed_at IS NULL), v.removed_at DESC, v.id DESC
       LIMIT ? OFFSET ?`
    )
    .bind(ctx.viewer.user.id, BIN_PAGE_SIZE, (page - 1) * BIN_PAGE_SIZE)
    .all();
  return json({
    ok: true,
    entries: (res.results || []).map((r) => ({
      id: r.id,
      title: r.title || r.original_filename,
      original_filename: r.original_filename,
      file_size: Number(r.file_size) || 0,
      album_id: r.album_id,
      album_name: r.album_name || 'Unorganised',
      removed_at: r.removed_at || null,
      removed_by_username: r.removed_by_username || null,
    })),
    total: count ? count.n : 0,
    page,
    page_size: BIN_PAGE_SIZE,
  });
}

export async function restoreFromBin(ctx) {
  const guard = ctx.requireSuper();
  if (guard) return guard;
  const body = await readJson(ctx.request);
  const ids = Array.isArray(body.video_ids) ? body.video_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) return apiError(400, 'ids', 'Select at least one file to restore.');
  if (ids.length > 100) return apiError(400, 'ids', 'At most 100 files per restore.');
  // Optional: put the files somewhere other than where they came from
  // (owner request 2026-10-30). No album_id = original folder.
  let albumId = null;
  if (body.album_id != null && body.album_id !== '') {
    albumId = Number(body.album_id);
    if (!Number.isInteger(albumId) || albumId <= 0) {
      return apiError(400, 'album', 'That destination folder does not exist.');
    }
    const dest = await ctx.db
      .prepare(`SELECT id FROM albums WHERE id = ?`)
      .bind(albumId)
      .first();
    if (!dest) return apiError(400, 'album', 'That destination folder does not exist.');
  }
  const ph = ids.map(() => '?').join(',');
  // Restored files belong to the Super Master who restored them (owner rule
  // 2026-10-30) - an original owner may no longer exist or may be hidden.
  const res = await ctx.db
    .prepare(
      `UPDATE videos SET status = 'active', removed_by = NULL, removed_at = NULL,
              owner_id = ?, source_kind = 'user', anon_id = NULL,
              ${albumId != null ? 'album_id = ?,' : ''} updated_at = ?
       WHERE id IN (${ph}) AND status = 'removed' AND (removed_by IS NULL OR removed_by != ?)`
    )
    .bind(
      ...(albumId != null ? [ctx.viewer.user.id, albumId] : [ctx.viewer.user.id]),
      nowIso(),
      ...ids,
      ctx.viewer.user.id
    )
    .run();
  const restored = (res.meta && res.meta.changes) || 0;
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.BIN_RESTORE,
    targetType: 'video',
    targetLabel: `${restored} file(s)`,
    detail: `restored from recycle bin${albumId != null ? ` into album ${albumId}` : ''}: ${ids.join(',').slice(0, 120)}`,
  });
  return json({ ok: true, restored });
}

export async function emptyBin(ctx) {
  const guard = ctx.requireSuper();
  if (guard) return guard;
  const body = await readJson(ctx.request);
  if (String(body.confirm || '').trim().toUpperCase() !== 'EMPTY') {
    return apiError(400, 'confirm', 'Type EMPTY to purge the recycle bin.');
  }
  const before = await ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM videos WHERE ${BIN_WHERE}`)
    .bind(ctx.viewer.user.id)
    .first();
  const res = await ctx.db
    .prepare(`DELETE FROM videos WHERE ${BIN_WHERE}`)
    .bind(ctx.viewer.user.id)
    .run();
  const purged = (res.meta && res.meta.changes) || 0;
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.BIN_EMPTY,
    targetType: 'video',
    targetLabel: `${purged} file(s)`,
    detail: 'recycle bin emptied; provider files untouched',
  });
  return json({ ok: true, purged, had: before ? before.n : 0, remote_file_remains: true });
}

/** Per-Master flags: default false, changeable any time, checked fresh. */
export async function setMasterFlags(ctx) {
  const guard = powerGuard(ctx, 'users');
  if (guard) return guard;
  const targetId = Number(ctx.params.id);
  const target = await freshUser(ctx, targetId);
  if (!target) return apiError(404, 'not_found', 'That account does not exist.');
  if (target.role_level !== ROLE.MASTER) {
    return apiError(400, 'not_master', 'Permission flags only apply to Master accounts.');
  }

  const body = await readJson(ctx.request);
  const keys = ['can_permanently_delete_videos', 'can_manage_notices', 'can_handle_password_requests'];
  const sets = [];
  const params = [];
  for (const k of keys) {
    if (body[k] !== undefined) {
      sets.push(`${k} = ?`);
      params.push(body[k] ? 1 : 0);
    }
  }
  if (!sets.length) return apiError(400, 'empty', 'No permission flags supplied.');
  sets.push('updated_at = ?');
  params.push(new Date().toISOString(), targetId);
  await ctx.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run();

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.MASTER_FLAG,
    targetType: 'user',
    targetId,
    targetLabel: target.username,
    detail: keys.filter((k) => body[k] !== undefined).map((k) => `${k}=${body[k] ? 'granted' : 'revoked'}`).join(', '),
  });
  const updated = await freshUser(ctx, targetId);
  return json({ ok: true, user: adminUserOut(updated) });
}

// ---------------------------------------------------------------------------
// Password requests
// ---------------------------------------------------------------------------
export async function listPasswordRequests(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!hasPower(ctx, 'passwords') && !canHandlePasswordRequests(ctx.viewer.role, ctx.viewer.user.flags)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  const status = ctx.query.get('status') || 'pending';
  const params = status === 'all' ? [] : [status];
  const whereSql = status === 'all' ? '' : 'WHERE pr.status = ?';
  const res = await ctx.db
    .prepare(
      `SELECT pr.*, u.role_level AS role_level
         FROM password_requests pr LEFT JOIN users u ON u.id = pr.user_id
         ${whereSql} ORDER BY pr.created_at DESC LIMIT 100`
    )
    .bind(...params)
    .all();
  return json({ ok: true, requests: (res.results || []).map((r) => passwordRequestOut(r)) });
}

export async function decidePasswordRequest(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  if (!hasPower(ctx, 'passwords') && !canHandlePasswordRequests(ctx.viewer.role, ctx.viewer.user.flags)) {
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  const id = Number(ctx.params.id);
  const row = await ctx.db.prepare('SELECT * FROM password_requests WHERE id = ?').bind(id).first();
  if (!row) return apiError(404, 'not_found', 'That request does not exist.');

  const body = await readJson(ctx.request);
  const action = String(body.action || '');
  if (!['approve', 'reject', 'complete'].includes(action)) {
    return apiError(400, 'action', 'Action must be approve, reject or complete.');
  }
  if (action === 'complete' && ctx.viewer.role < ROLE.SUPER_MASTER && !hasPower(ctx, 'passwords')) {
    return apiError(403, 'forbidden', 'Only the Super Master can complete a password reset.');
  }
  const status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'completed';
  const note = typeof body.note === 'string' ? body.note.slice(0, 300) : null;
  await ctx.db
    .prepare('UPDATE password_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?')
    .bind(status, ctx.viewer.user.id, new Date().toISOString(), note, id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.PASSWORD_REQUEST_DECIDE,
    targetType: 'user',
    targetId: row.user_id,
    targetLabel: row.username,
    detail: `${action}${note ? ` - ${note}` : ''}`,
  });
  const updated = await ctx.db
    .prepare(
      `SELECT pr.*, u.role_level AS role_level
         FROM password_requests pr LEFT JOIN users u ON u.id = pr.user_id
        WHERE pr.id = ?`
    )
    .bind(id)
    .first();
  return json({ ok: true, request: passwordRequestOut(updated) });
}

// ---------------------------------------------------------------------------
// Invitation codes
// ---------------------------------------------------------------------------
export async function listInvitations(ctx) {
  const guard = powerGuard(ctx, 'invites');
  if (guard) return guard;
  const res = await ctx.db
    .prepare(
      `SELECT i.id, i.code_hint, i.role_level, i.uses, i.max_uses, i.expires_at, i.revoked_at,
              i.created_at, i.note, u.username AS created_by_name
       FROM invitation_codes i LEFT JOIN users u ON u.id = i.created_by
       ORDER BY i.created_at DESC LIMIT 100`
    )
    .all();
  return json({ ok: true, invitations: res.results || [] });
}

export async function createInvitation(ctx) {
  const guard = powerGuard(ctx, 'invites');
  if (guard) return guard;

  const body = await readJson(ctx.request);
  const role = validateInviteRole(body.role_level);
  if (!role.ok) return apiError(400, 'role_level', role.message);

  let expiresAt = null;
  if (body.expires_in_days) {
    const days = Math.min(365, Math.max(1, Number(body.expires_in_days) || 0));
    if (days) expiresAt = new Date(Date.now() + days * 86400 * 1000).toISOString();
  }
  let maxUses = null;
  if (body.max_uses !== undefined && body.max_uses !== null && body.max_uses !== '') {
    const n = Math.min(1000, Math.max(1, Number(body.max_uses) || 0));
    if (!n) return apiError(400, 'max_uses', 'Max uses must be at least 1.');
    maxUses = n;
  }
  const note = typeof body.note === 'string' ? body.note.slice(0, 120) : null;

  // CSPRNG code, at least 128 bits, stored hashed.
  const code = randomToken(16);
  const hash = await sha256Hex(code);
  const res = await ctx.db
    .prepare(
      'INSERT INTO invitation_codes (code_hash, code_hint, role_level, created_by, expires_at, max_uses, note) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(hash, code.slice(0, 4), role.value, ctx.viewer.user.id, expiresAt, maxUses, note)
    .run();
  const id = res.meta && res.meta.last_row_id;
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.INVITE_CREATE,
    targetType: 'invitation',
    targetId: id,
    targetLabel: code.slice(0, 4),
    detail: `role ${role.value}, uses ${maxUses || 'unlimited'}`,
  });
  // The full code is shown exactly once (it cannot be recovered later).
  return json({ ok: true, id, code, role_level: role.value, expires_at: expiresAt, max_uses: maxUses }, 201);
}

export async function revokeInvitation(ctx) {
  const guard = powerGuard(ctx, 'invites');
  if (guard) return guard;
  const id = Number(ctx.params.id);
  const row = await ctx.db.prepare('SELECT * FROM invitation_codes WHERE id = ?').bind(id).first();
  if (!row) return apiError(404, 'not_found', 'That invitation does not exist.');
  await ctx.db
    .prepare('UPDATE invitation_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(new Date().toISOString(), id)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.INVITE_REVOKE,
    targetType: 'invitation',
    targetId: id,
    targetLabel: row.code_hint,
  });
  return json({ ok: true, revoked: true });
}

// ---------------------------------------------------------------------------
// Global settings
// ---------------------------------------------------------------------------
const EDITABLE_SETTINGS = [
  'registration_mode',
  'guest_uploads_enabled',
  'guest_viewing_enabled',
  'guest_uploads_require_approval',
  'guest_daily_uploads',
  'user_daily_uploads',
  'upload_concurrency',
  'max_file_bytes',
  'allowed_extensions',
  'maintenance_message',
  'maintenance_mode',
  'site_name',
  'site_announcement',
  'uploads_enabled',
  // Which upload servers new files are copied to (comma-separated ids; empty
  // means every server). The owner can switch one off without a deploy.
  'upload_servers',
  'rank_names',
  'directory_view_ranks',
  'share_expiry_days',
  'share_expiry_reset',
  // per-rank upload budget (0 = unlimited, blank = default)
  'upload_rate_super',
  'upload_rate_master',
  'upload_rate_member',
  'upload_rate_newbie',
  'upload_rate_guest',
  'upload_daily_super',
  'upload_daily_master',
  'upload_daily_member',
  'upload_daily_newbie',
  'upload_daily_guest',
];

export async function getAdminSettings(ctx) {
  const guard = powerGuard(ctx, 'settings');
  if (guard) return guard;
  // ONE query for every setting (it used to be one query per key, ~30 D1
  // round trips per page open on a screen that is opened repeatedly).
  const placeholders = EDITABLE_SETTINGS.map(() => '?').join(',');
  const res = await ctx.db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .bind(...EDITABLE_SETTINGS)
    .all();
  const out = {};
  for (const key of EDITABLE_SETTINGS) out[key] = null;
  for (const row of res.results || []) out[row.key] = row.value;
  out.initialized = ctx.settings.initialized;
  out.shared_library_locked = ctx.settings.shared_library_locked;
  out.rules_version = ctx.settings.rules_version;

  // Who currently holds delegated owner powers (Masters only).
  const map = parseDelegates(out.owner_delegates);
  const candidates = await ctx.db
    .prepare(`SELECT id, username, role_level, status FROM users WHERE role_level = ? ORDER BY username LIMIT 50`)
    .bind(ROLE.MASTER)
    .all();

  return json({
    ok: true,
    settings: out,
    powers: POWERS,
    my_powers: [...powersFor(ctx.settings, ctx.viewer.user)],
    delegates: (candidates.results || []).map((u) => ({
      id: Number(u.id),
      username: u.username,
      role_level: u.role_level,
      status: u.status,
      powers: map[Number(u.id)] || [],
    })),
  });
}

export async function updateAdminSettings(ctx) {
  const guard = powerGuard(ctx, 'settings');
  if (guard) return guard;

  const body = await readJson(ctx.request);
  const applied = [];
  for (const key of EDITABLE_SETTINGS) {
    if (body[key] === undefined) continue;
    let value = String(body[key]);
    if (key === 'registration_mode') {
      if (!['invite', 'public'].includes(value)) return apiError(400, 'registration_mode', 'Mode must be invite or public.');
    }
    if (
      key === 'guest_uploads_enabled' ||
      key === 'guest_uploads_require_approval' ||
      key === 'guest_viewing_enabled' ||
      key === 'share_expiry_reset' ||
      key === 'maintenance_mode' ||
      key === 'uploads_enabled'
    ) {
      value = value === 'true' || value === '1' ? '1' : '0';
    }
    if (key === 'site_name') {
      value = value.replace(/[<>]/g, '').trim().slice(0, 40);
      if (!value) return apiError(400, 'site_name', 'The site name cannot be empty.');
    }
    if (key === 'site_announcement') {
      value = value.replace(/[<>]/g, '').trim().slice(0, 300);
    }
    if (key === 'upload_servers') {
      // Only real server ids, no duplicates, and never an empty list by
      // accident: an empty value keeps the current servers.
      const known = SERVERS.map((s) => s.id);
      const picked = String(value)
        .split(',')
        .map((v) => v.trim().toLowerCase())
        .filter((v) => known.includes(v));
      if (!picked.length) continue;
      value = Array.from(new Set(picked)).join(',');
    }
    if (key === 'share_expiry_days') {
      // Link expiry window (owner, 2026-10-30): 1-365 days, default 60.
      const raw = Number(value);
      value = String(Number.isFinite(raw) && raw >= 1 ? Math.min(365, Math.round(raw)) : 60);
    }
    if (key === 'upload_concurrency') {
      const raw = Number(value);
      const n = Math.min(8, Math.max(1, Math.round(Number.isFinite(raw) ? raw : 2)));
      value = String(n);
    }
    if (key.startsWith('upload_rate_') || key.startsWith('upload_daily_')) {
      // Uploads per HOUR (upload_rate_*) or per DAY (upload_daily_*) for that
      // rank: 0 = unlimited (owner: "option for infinite"), blank = default.
      if (value.trim() === '') {
        value = '';
      } else {
        const n = Number(value);
        value = String(Number.isFinite(n) && n >= 0 ? Math.min(1000000, Math.round(n)) : '');
      }
    }
    if (key === 'guest_daily_uploads' || key === 'user_daily_uploads') {
      // The fallback defaults for the per-rank boxes: 0 = unlimited, no 500
      // cap any more (owner, 2026-10-31: "why limit ... to 500").
      if (value.trim() === '') {
        value = '';
      } else {
        const n = Number(value);
        value = String(Number.isFinite(n) && n >= 0 ? Math.min(1000000, Math.round(n)) : '');
      }
    }
    if (key === 'max_file_bytes') {
      const n = Math.min(20 * 1024 ** 3, Math.max(1024 * 1024, Number(value) || 0));
      value = String(Math.floor(n));
    }
    if (key === 'allowed_extensions') {
      value = value
        .split(',')
        .map((s) => s.trim().toLowerCase().replace(/[^a-z0-9]/g, ''))
        .filter(Boolean)
        .slice(0, 30)
        .join(',');
      if (!value) return apiError(400, 'allowed_extensions', 'At least one extension is required.');
    }
    if (key === 'directory_view_ranks') {
      const ranks = [...new Set(
        String(body[key]).split(',').map((n) => Number(n.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 4)
      )].sort((a, b) => a - b);
      if (!ranks.length) {
        return apiError(400, 'directory_view_ranks', 'Pick at least one rank that may see the directory.');
      }
      value = ranks.join(',');
    }
    if (key === 'rank_names') {
      let parsed = body[key];
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch { parsed = null; }
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return apiError(400, 'rank_names', 'Rank names must map a rank (0-4) to a display name.');
      }
      const clean = {};
      for (const lvl of [0, 1, 2, 3, 4]) {
        const name = parsed[lvl] != null ? String(parsed[lvl]).trim().replace(/\s+/g, ' ').slice(0, 24) : '';
        if (name) clean[lvl] = name;
      }
      value = JSON.stringify(clean);
    }
    if (value.length > 1000) return apiError(400, key, 'Value is too long.');
    await setSetting(ctx.db, key, value);
    applied.push(key);
    if (key === 'registration_mode') {
      await audit(ctx, {
        actor: ctx.viewer.user,
        action: AUDIT_ACTIONS.REGISTRATION_MODE,
        targetType: 'settings',
        targetLabel: 'registration_mode',
        detail: value,
      });
    }
  }
  // Owner powers lent to Master accounts (empty object = revoke everything).
  // Only the owner decides WHO may act in his place - never a delegate.
  if (body.delegates !== undefined && Number(ctx.viewer.role) < ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'Only the Super Master can change delegations.');
  }
  if (body.delegates !== undefined) {
    const requested = body.delegates && typeof body.delegates === 'object' ? body.delegates : {};
    const ids = Object.keys(requested).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const allowed = new Set();
    if (ids.length) {
      const rows = await ctx.db
        .prepare(`SELECT id FROM users WHERE role_level = ? AND id IN (${ids.map(() => '?').join(',')})`)
        .bind(ROLE.MASTER, ...ids)
        .all();
      for (const r of rows.results || []) allowed.add(Number(r.id));
    }
    const clean = sanitizeDelegates(requested, allowed);
    if (!clean.ok) return apiError(400, 'delegates', clean.message);
    await setSetting(ctx.db, 'owner_delegates', JSON.stringify(clean.map));
    applied.push('delegates');
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.MASTER_FLAG,
      targetType: 'settings',
      targetLabel: 'owner_delegates',
      detail: `${Object.keys(clean.map).length} delegate(s)`,
    });
  }

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.MASTER_FLAG,
    targetType: 'settings',
    targetLabel: applied.join(',') || 'none',
    detail: `${applied.length} setting(s) updated`,
  });

  return json({ ok: true, applied });
}

// ---------------------------------------------------------------------------
// Audit log and dashboard numbers
// ---------------------------------------------------------------------------
export async function listAudit(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  const action = (ctx.query.get('action') || '').trim().slice(0, 60);
  const page = pageParam(ctx);
  const size = 50;
  const params = [];
  let sql = '';
  if (action) {
    sql = 'WHERE action LIKE ?';
    params.push(`%${action}%`);
  }
  const count = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM audit_log ${sql}`).bind(...params).first();
  const res = await ctx.db
    .prepare(`SELECT * FROM audit_log ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .bind(...params, size, (page - 1) * size)
    .all();
  return json({
    ok: true,
    entries: (res.results || []).map((a) => auditOut(a)),
    total: count ? count.n : 0,
    page,
    page_size: size,
  });
}

export async function adminStats(ctx) {
  const guard = ctx.require(ROLE.MASTER);
  if (guard) return guard;
  // Quota fix: this used to be 20 separate COUNT(*) queries. Each block is
  // now ONE row of scalar sub-selects (3 D1 reads for the whole dashboard).
  const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const num = (v) => Number(v) || 0;
  const nowIso = new Date().toISOString();

  const row = await ctx.db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM users WHERE normalized_username != 'guest') AS users,
         (SELECT COUNT(*) FROM videos WHERE status != 'removed') AS videos,
         (SELECT COUNT(*) FROM albums) AS albums,
         (SELECT COUNT(*) FROM reports WHERE status = 'pending') AS pending_reports,
         (SELECT COUNT(*) FROM deletion_tasks WHERE status IN ('queued','awaiting_retry','failed','running')) AS open_deletion_tasks,
         (SELECT COUNT(*) FROM password_requests WHERE status = 'pending') AS pending_password_requests,
         (SELECT COUNT(*) FROM shares WHERE revoked_at IS NULL AND expires_at > ?) AS active_shares,
         (SELECT COUNT(*) FROM upload_recovery WHERE status = 'pending') AS pending_recovery,
         (SELECT COUNT(*) FROM notices WHERE status = 'published') AS published_notices,
         (SELECT COUNT(*) FROM videos WHERE pending_approval = 1) AS pending_guest_uploads`
    )
    .bind(nowIso)
    .first();
  const stats = {
    users: num(row && row.users),
    videos: num(row && row.videos),
    albums: num(row && row.albums),
    pending_reports: num(row && row.pending_reports),
    open_deletion_tasks: num(row && row.open_deletion_tasks),
    pending_password_requests: num(row && row.pending_password_requests),
    active_shares: num(row && row.active_shares),
    pending_recovery: num(row && row.pending_recovery),
    published_notices: num(row && row.published_notices),
    pending_guest_uploads: num(row && row.pending_guest_uploads),
  };

  // The report numbers the owner asked for: what arrived in the last week and
  // the last month, so growth is readable without exporting anything.
  const period = async (days) => {
    const since = ago(days);
    const r = await ctx.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM users WHERE created_at >= ?) AS new_accounts,
           (SELECT COUNT(*) FROM videos WHERE created_at >= ? AND status != 'removed') AS uploads,
           (SELECT COUNT(*) FROM albums WHERE created_at >= ?) AS new_albums,
           (SELECT COUNT(*) FROM reports WHERE created_at >= ?) AS reports,
           (SELECT COUNT(*) FROM users WHERE last_seen_at >= ?) AS active_viewers`
      )
      .bind(since, since, since, since, since)
      .first();
    return {
      new_accounts: num(r && r.new_accounts),
      uploads: num(r && r.uploads),
      new_albums: num(r && r.new_albums),
      reports: num(r && r.reports),
      active_viewers: num(r && r.active_viewers),
    };
  };
  stats.last_7_days = await period(7);
  stats.last_30_days = await period(30);
  stats.report_generated_at = new Date().toISOString();

  return json({ ok: true, stats });
}

// ---------------------------------------------------------------------------
// Catalogue export (metadata only: no hashes, no vault, no tokens)
// ---------------------------------------------------------------------------
export async function exportBackup(ctx) {
  const guard = powerGuard(ctx, 'backup');
  if (guard) return guard;

  const format = ctx.query.get('format') === 'csv' ? 'csv' : 'json';
  const users = await ctx.db
    .prepare('SELECT id, username, role_level, status, is_hidden, created_at, last_login_at FROM users ORDER BY id')
    .all();
  const albums = await ctx.db
    .prepare('SELECT id, owner_id, type, name, description, visibility, created_at FROM albums ORDER BY id')
    .all();
  const videos = await ctx.db
    .prepare(
      `SELECT id, provider_video_id, source_kind, owner_id, album_id, title, original_filename, file_size,
              watch_url, embed_url, thumbnail_url, status, is_hidden, created_at, remote_deleted_at
       FROM videos ORDER BY id`
    )
    .all();

  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.BACKUP_EXPORT,
    targetType: 'backup',
    targetLabel: format,
    detail: 'catalogue export',
  });

  const data = {
    exported_at: new Date().toISOString(),
    site: 'Album Library',
    includes: 'catalogue metadata only - no password hashes, no vault, no session or deletion tokens',
    users: users.results || [],
    albums: albums.results || [],
    videos: videos.results || [],
  };

  if (format === 'csv') {
    const lines = ['type,id,ref,name,status,created_at'];
    for (const u of data.users) lines.push(`user,${u.id},,"${esc(u.username)}",${esc(u.status)},${esc(u.created_at)}`);
    for (const a of data.albums) lines.push(`album,${a.id},${a.owner_id || ''},"${esc(a.name)}",${esc(a.visibility)},${esc(a.created_at)}`);
    for (const v of data.videos) lines.push(`video,${v.id},${esc(v.provider_video_id)},"${esc(v.title)}",${esc(v.status)},${esc(v.created_at)}`);
    return new Response(lines.join('\n'), {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="album-library-catalogue.csv"',
        'cache-control': 'no-store',
      },
    });
  }

  return new Response(JSON.stringify(data, null, 2), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="album-library-catalogue.json"',
      'cache-control': 'no-store',
    },
  });
}

function esc(v) {
  const s = String(v == null ? '' : v);
  return `"${s.replace(/"/g, '""')}"`;
}