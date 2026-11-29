// routes/auth.js - registration (both modes), login, logout, own password
// change and password requests. The Super Master is created only by
// scripts/apply-owner-config.mjs - there is no website path to level 4.

import { json, apiError, readJson } from '../http.js';
import { SITE_NAME, ROLE, RATE, SESSION_ABSOLUTE_SECONDS, rankNameMap } from '../config.js';
import {
  validateUsername,
  validatePassword,
  validatePasswordConfirmation,
  normalizeUsername,
} from '../validate.js';
import {
  hashPassword,
  verifyPassword,
  sha256Hex,
  vaultSeal,
  randomHex,
} from '../crypto.js';
import { createSession, revokeAllSessions, clearSessionCookies, removeAccount } from '../auth.js';
import { consume, reset } from '../ratelimit.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';
import { publicUser } from '../serialize.js';

const STAFF_ROLES = new Set([ROLE.NEWBIE, ROLE.MEMBER, ROLE.MASTER]);

export async function postRegister(ctx) {
  const body = await readJson(ctx.request);
  const username = body.username;
  const password = body.password;
  const confirm = body.confirm;
  const inviteCode = typeof body.invite_code === 'string' ? body.invite_code.trim() : '';

  const rl = await consume(ctx.db, `register:${ctx.ipHash}`, RATE.register);
  if (!rl.ok) {
    return apiError(429, 'rate_limited', 'Too many attempts. Please wait a few minutes and try again.', {
      retry_after: rl.retryAfter,
    });
  }

  const u = validateUsername(username);
  if (!u.ok) return apiError(400, 'username', u.message);
  const p = validatePassword(password);
  if (!p.ok) return apiError(400, 'password', p.message);
  const c = validatePasswordConfirmation(password, confirm);
  if (!c.ok) return apiError(400, 'password', c.message);

  if (!ctx.env.PASSWORD_VAULT_KEY) {
    return apiError(503, 'not_configured', 'This server is missing its vault key. Run `npm run owner:apply` first.');
  }

  const mode = ctx.settings.registration_mode === 'public' ? 'public' : 'invite';
  let roleLevel = ROLE.NEWBIE; // public mode: always Newbie, the request never decides
  let inviteRow = null;

  if (mode === 'invite') {
    if (!inviteCode) {
      return apiError(403, 'invite_required', 'An invitation code is required to register.');
    }
    const codeHash = await sha256Hex(inviteCode);
    inviteRow = await ctx.db
      .prepare(
        `SELECT id, role_level, expires_at, max_uses, uses, revoked_at
         FROM invitation_codes WHERE code_hash = ?`
      )
      .bind(codeHash)
      .first();
    if (!inviteRow || inviteRow.revoked_at) {
      return apiError(400, 'invite_invalid', 'That invitation code is not valid.');
    }
    if (inviteRow.expires_at && inviteRow.expires_at <= new Date().toISOString()) {
      return apiError(400, 'invite_expired', 'That invitation code has expired.');
    }
    if (inviteRow.max_uses != null && inviteRow.uses >= inviteRow.max_uses) {
      return apiError(400, 'invite_exhausted', 'That invitation code has already been used.');
    }
    if (![1, 2, 3].includes(Number(inviteRow.role_level))) return apiError(400, 'invite_invalid', 'That invitation code is not valid.');
    roleLevel = Number(inviteRow.role_level);
  }

  // A submitted role of 4 (or anything else) is never read from the request.
  if (Number(body.role) === ROLE.SUPER_MASTER) {
    await audit(ctx, {
      action: AUDIT_ACTIONS.REGISTER_REJECTED,
      outcome: 'denied',
      detail: 'attempt to submit role 4',
    });
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  if (!STAFF_ROLES.has(roleLevel)) roleLevel = ROLE.NEWBIE;

  const normalized = normalizeUsername(username);
  const existing = await ctx.db
    .prepare('SELECT id FROM users WHERE normalized_username = ?')
    .bind(normalized)
    .first();
  if (existing) {
    return apiError(409, 'username_taken', 'That username is already taken.');
  }

  // Atomic invitation redemption: ONE conditional UPDATE is the gate, so two
  // concurrent requests cannot both consume the last use.
  // `uses = ?` is a compare-and-swap on the value read above: the loser of the
  // race matches zero rows. Only meta.changes is read, because D1's run()
  // returns metadata (not rows) - verified against the docs and local D1.
  if (inviteRow) {
    const res = await ctx.db
      .prepare(
        `UPDATE invitation_codes SET uses = uses + 1
         WHERE id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
           AND (max_uses IS NULL OR uses < max_uses)
           AND uses = ?`
      )
      .bind(inviteRow.id, new Date().toISOString(), Number(inviteRow.uses) || 0)
      .run();
    const changed = (res.meta && res.meta.changes) || 0;
    if (!changed) {
      return apiError(400, 'invite_exhausted', 'That invitation code has already been used.');
    }
  }

  const passwordHash = await hashPassword(password);
  const vault = await vaultSeal(password, ctx.env.PASSWORD_VAULT_KEY);

  let userId;
  try {
    const insert = await ctx.db
      .prepare(
        `INSERT INTO users (username, normalized_username, role_level, password_hash, password_vault, invite_code_id, password_updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(username, normalized, roleLevel, passwordHash, vault, inviteRow ? inviteRow.id : null, new Date().toISOString())
      .run();
    userId = insert.meta && insert.meta.last_row_id;
    if (inviteRow) {
      await ctx.db
        .prepare('INSERT INTO invitation_redemptions (code_id, user_id) VALUES (?, ?)')
        .bind(inviteRow.id, userId)
        .run();
    }
  } catch (err) {
    // compensate the pre-incremented counter if the user row failed
    if (inviteRow) {
      await ctx.db.prepare('UPDATE invitation_codes SET uses = MAX(0, uses - 1) WHERE id = ?').bind(inviteRow.id).run();
    }
    if (/UNIQUE|unique/i.test(String(err && err.message))) {
      return apiError(409, 'username_taken', 'That username is already taken.');
    }
    throw err;
  }

  // Every account gets ONE default folder named after it, so an upload always
  // lands somewhere the owner can find it instead of Unorganised.
  const now = new Date().toISOString();
  try {
    await ctx.db
      .prepare(
        `INSERT INTO albums (owner_id, type, name, description, visibility, is_default, link_token, created_at, updated_at)
         VALUES (?, 'personal', ?, 'Default folder - every upload lands here unless another folder is chosen.', 'public', 1, ?, ?, ?)`
      )
      .bind(userId, username, randomHex(10), now, now)
      .run();
  } catch {
    // never block registration on the folder: the upload path tolerates NULL
  }

  await audit(ctx, {
    action: AUDIT_ACTIONS.REGISTER,
    targetType: 'user',
    targetId: userId,
    targetLabel: username,
    detail: inviteRow ? `invite role ${roleLevel}` : 'public mode',
  });
  await reset(ctx.db, `register:${ctx.ipHash}`);

  const user = { id: userId, username };
  const cookies = await createSession(ctx, user);
  const me = await ctx.db
    .prepare('SELECT id, username, normalized_username, role_level, is_hidden, status, must_change_password, bio, created_at FROM users WHERE id = ?')
    .bind(userId)
    .first();
  const res = json({ ok: true, user: publicUser(me, { id: userId }, rankNameMap(ctx.settings)) }, 201);
  for (const line of cookies) res.headers.append('set-cookie', line);
  if (ctx.guestCookieLine) res.headers.append('set-cookie', ctx.guestCookieLine);
  return res;
}

export async function postLogin(ctx) {
  const body = await readJson(ctx.request);
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  const normalized = normalizeUsername(username);
  const user = normalized
    ? await ctx.db
        .prepare(
          `SELECT id, username, normalized_username, password_hash, role_level, status, ban_until,
                  must_change_password, is_hidden, bio, created_at
           FROM users WHERE normalized_username = ?`
        )
        .bind(normalized)
        .first()
    : null;

  const strict = user && Number(user.role_level) === ROLE.SUPER_MASTER;
  const rl = await consume(
    ctx.db,
    `login:${ctx.ipHash}`,
    strict ? RATE.loginStrict : RATE.login
  );
  const rlAccount = await consume(
    ctx.db,
    `login-acct:${normalized || 'none'}`,
    strict ? RATE.loginStrict : RATE.login
  );
  if (!rl.ok || !rlAccount.ok) {
    await audit(ctx, {
      actor: user ? { id: user.id, username: user.username, role_level: user.role_level } : null,
      action: AUDIT_ACTIONS.LOGIN_THROTTLED,
      outcome: 'denied',
      detail: 'rate limit',
    });
    return apiError(429, 'rate_limited', 'Too many attempts. Please wait a few minutes and try again.', {
      retry_after: Math.max(rl.retryAfter || 0, rlAccount.retryAfter || 0),
    });
  }

  // Generic message: never reveals whether the account exists.
  const generic = () => apiError(401, 'bad_credentials', 'Incorrect username or password.');

  if (!user) {
    // spend comparable time so timing does not reveal existence
    await verifyPassword(password || 'x', 'pbkdf2-sha256$10000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
    await audit(ctx, { action: AUDIT_ACTIONS.LOGIN_FAILED, outcome: 'denied', detail: 'unknown user' });
    return generic();
  }

  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    await audit(ctx, {
      actor: { id: user.id, username: user.username, role_level: user.role_level },
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      outcome: 'denied',
      detail: 'bad password',
    });
    return generic();
  }

  if (user.status === 'banned' || user.status === 'suspended' ||
      (user.status === 'temp_banned' && user.ban_until && user.ban_until > new Date().toISOString())) {
    await audit(ctx, {
      actor: { id: user.id, username: user.username, role_level: user.role_level },
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      outcome: 'denied',
      detail: `account_${user.status}`,
    });
    return apiError(403, 'account_suspended', 'This account is suspended. Contact the site administrator.');
  }

  await reset(ctx.db, `login:${ctx.ipHash}`);
  await reset(ctx.db, `login-acct:${normalized}`);
  // One write per sign-in: "last login" and the directory's "last seen" are
  // stamped together (the per-request update was removed from the router).
  const loginIso = new Date().toISOString();
  await ctx.db
    .prepare('UPDATE users SET last_login_at = ?, last_seen_at = ? WHERE id = ?')
    .bind(loginIso, loginIso, user.id)
    .run();

  const cookies = await createSession(ctx, { id: user.id, username: user.username });
  await audit(ctx, {
    actor: { id: user.id, username: user.username, role_level: user.role_level },
    action: AUDIT_ACTIONS.LOGIN_SUCCESS,
    outcome: 'ok',
  });

  const res = json({
    ok: true,
    user: {
      username: user.username,
      role_level: user.role_level,
      must_change_password: Boolean(user.must_change_password),
    },
  });
  for (const line of cookies) res.headers.append('set-cookie', line);
  if (ctx.guestCookieLine) res.headers.append('set-cookie', ctx.guestCookieLine);
  return res;
}

export async function postLogout(ctx) {
  if (ctx.viewer.session) {
    await ctx.db
      .prepare('UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE id = ?')
      .bind(new Date().toISOString(), 'logout', ctx.viewer.session.id)
      .run();
    await audit(ctx, { actor: ctx.viewer.user, action: AUDIT_ACTIONS.LOGOUT });
  }
  const res = json({ ok: true });
  for (const line of clearSessionCookies()) res.headers.append('set-cookie', line);
  return res;
}

/**
 * DELETE /api/account - delete your OWN account.
 * Password and typed username are both required. Nothing at the video
 * provider is touched: the files are rehomed into a folder that stays public,
 * so every existing download link keeps working. The Super Master cannot use
 * this (the site would be left without its only administrator).
 */
export async function deleteOwnAccount(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  if (Number(ctx.viewer.role) >= ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master account cannot be deleted from the website.');
  }

  const body = await readJson(ctx.request);
  const password = typeof body.password === 'string' ? body.password : '';
  const confirm = typeof body.confirm === 'string' ? body.confirm : '';

  const rl = await consume(ctx.db, `selfdel:${ctx.viewer.user.id}`, RATE.selfDelete);
  if (!rl.ok) {
    return apiError(429, 'rate_limited', 'Too many attempts. Please wait and try again.', { retry_after: rl.retryAfter });
  }

  const me = await ctx.db
    .prepare('SELECT id, username, role_level, password_hash FROM users WHERE id = ?')
    .bind(ctx.viewer.user.id)
    .first();
  if (!me || !(await verifyPassword(password, me.password_hash))) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.USER_ACCOUNT_DELETE,
      outcome: 'denied',
      detail: 'self-delete: password not correct',
    });
    return apiError(400, 'bad_password', 'Your password is not correct.');
  }
  if (confirm.trim() !== me.username) {
    return apiError(400, 'confirm', `Type your username "${me.username}" exactly to confirm.`);
  }

  const { revoked, rehomed, opened } = await removeAccount(ctx, me.id);

  await audit(ctx, {
    actor: { id: me.id, username: me.username, role_level: me.role_level },
    action: AUDIT_ACTIONS.USER_ACCOUNT_DELETE,
    targetType: 'user',
    targetId: me.id,
    targetLabel: me.username,
    detail: `self-delete; role ${me.role_level}, ${revoked} session(s), ${rehomed} file(s) rehomed, ${opened} folder(s) made public`,
  });

  const res = json({ ok: true, deleted: true, revoked_sessions: revoked, rehomed_videos: rehomed, opened_albums: opened });
  for (const line of clearSessionCookies()) res.headers.append('set-cookie', line);
  return res;
}

export async function getMe(ctx) {
  if (!ctx.viewer.user) return json({ ok: true, user: null });
  const u = await ctx.db
    .prepare(
      `SELECT id, username, normalized_username, role_level, is_hidden, status, must_change_password,
              bio, created_at, can_permanently_delete_videos, can_manage_notices, can_handle_password_requests
       FROM users WHERE id = ?`
    )
    .bind(ctx.viewer.user.id)
    .first();
  return json({
    ok: true,
    user: u
      ? {
          ...publicUser(u, ctx.viewer.user, rankNameMap(ctx.settings)),
          status: u.status,
          must_change_password: Boolean(u.must_change_password),
          flags: {
            can_permanently_delete_videos: Boolean(u.can_permanently_delete_videos),
            can_manage_notices: Boolean(u.can_manage_notices),
            can_handle_password_requests: Boolean(u.can_handle_password_requests),
          },
        }
      : null,
  });
}

/**
 * GET /api/me/stats - the dashboard summary of the signed-in account:
 * files, folders, storage, how often they were watched/downloaded, active
 * share links and the last few things this account did. Nothing about anyone
 * else is ever included here.
 */
export async function getMyStats(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const me = ctx.viewer.user.id;
  const one = async (sql, ...params) => {
    const row = await ctx.db.prepare(sql).bind(...params).first();
    return row || {};
  };

  const f = await one(
    `SELECT COUNT(*) AS files,
            COALESCE(SUM(v.file_size), 0) AS bytes,
            COALESCE(SUM(v.view_count), 0) AS views,
            COALESCE(SUM(v.download_count), 0) AS downloads
       FROM videos v WHERE v.owner_id = ? AND v.status != 'removed'`,
    me
  );
  const fol = await one(
    "SELECT COUNT(*) AS folders FROM albums WHERE owner_id = ? AND type = 'personal'",
    me
  );
  const un = await one(
    'SELECT COUNT(*) AS n FROM videos WHERE owner_id = ? AND album_id IS NULL AND status != \'removed\'',
    me
  );
  const sh = await one(
    'SELECT COUNT(*) AS n FROM shares WHERE owner_id = ? AND revoked_at IS NULL AND expires_at > ?',
    me,
    new Date().toISOString()
  );
  const activity = await ctx.db
    .prepare(
      `SELECT action, target_type, target_label, detail, outcome, created_at
         FROM audit_log WHERE actor_id = ? ORDER BY created_at DESC, id DESC LIMIT 8`
    )
    .bind(me)
    .all();

  return json({
    ok: true,
    stats: {
      files: Number(f.files) || 0,
      folders: Number(fol.folders) || 0,
      unorganised: Number(un.n) || 0,
      bytes: Number(f.bytes) || 0,
      views: Number(f.views) || 0,
      downloads: Number(f.downloads) || 0,
      active_shares: Number(sh.n) || 0,
      activity: (activity.results || []).map((a) => ({
        action: a.action,
        target_type: a.target_type || null,
        target_label: a.target_label || null,
        detail: a.detail || null,
        outcome: a.outcome,
        created_at: a.created_at,
      })),
    },
  });
}

/** Change your own password: current password required, always. */
export async function postChangeOwnPassword(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;

  const body = await readJson(ctx.request);
  const current = typeof body.current_password === 'string' ? body.current_password : '';
  const next = typeof body.new_password === 'string' ? body.new_password : '';
  const confirm = typeof body.confirm === 'string' ? body.confirm : '';

  const rl = await consume(ctx.db, `chpw:${ctx.viewer.user.id}`, RATE.changePassword);
  if (!rl.ok) return apiError(429, 'rate_limited', 'Too many password changes. Please wait and try again.', { retry_after: rl.retryAfter });

  if (ctx.viewer.user.role_level === ROLE.SUPER_MASTER) {
    return apiError(403, 'forbidden', 'The Super Master password is managed from the owner script.');
  }

  const user = await ctx.db.prepare('SELECT id, password_hash FROM users WHERE id = ?').bind(ctx.viewer.user.id).first();
  if (!user || !(await verifyPassword(current, user.password_hash))) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.PASSWORD_SELF_CHANGE,
      outcome: 'denied',
      detail: 'current password incorrect',
    });
    return apiError(400, 'bad_current', 'Your current password is not correct.');
  }
  const v = validatePassword(next);
  if (!v.ok) return apiError(400, 'password', v.message);
  const c = validatePasswordConfirmation(next, confirm);
  if (!c.ok) return apiError(400, 'password', c.message);
  if (!ctx.env.PASSWORD_VAULT_KEY) {
    return apiError(503, 'not_configured', 'This server is missing its vault key.');
  }

  const hash = await hashPassword(next);
  const vault = await vaultSeal(next, ctx.env.PASSWORD_VAULT_KEY);
  await ctx.db
    .prepare(
      `UPDATE users SET password_hash = ?, password_vault = ?, password_updated_at = ?,
              must_change_password = 0, must_change_password_reason = NULL, updated_at = ?
       WHERE id = ?`
    )
    .bind(hash, vault, new Date().toISOString(), new Date().toISOString(), user.id)
    .run();

  await revokeAllSessions(ctx, user.id, 'password_change');
  await reset(ctx.db, `chpw:${user.id}`);
  await audit(ctx, { actor: ctx.viewer.user, action: AUDIT_ACTIONS.PASSWORD_SELF_CHANGE, outcome: 'ok' });

  const cookies = await createSession(ctx, { id: user.id, username: ctx.viewer.user.username });
  const res = json({ ok: true });
  for (const line of cookies) res.headers.append('set-cookie', line);
  return res;
}

/** An ordinary user asks for a password change/reset. Never grants access. */
export async function postPasswordRequest(ctx) {
  const body = await readJson(ctx.request);
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const message = typeof body.message === 'string' ? body.message.slice(0, 300) : '';
  const kind = body.kind === 'change' ? 'change' : 'reset';
  if (!username) return apiError(400, 'username', 'Username is required.');

  const rl = await consume(ctx.db, `pwreq:${ctx.ipHash}`, RATE.passwordRequest);
  if (!rl.ok) return apiError(429, 'rate_limited', 'Too many requests. Please wait and try again.', { retry_after: rl.retryAfter });

  const user = await ctx.db
    .prepare('SELECT id FROM users WHERE normalized_username = ?')
    .bind(normalizeUsername(username))
    .first();

  await ctx.db
    .prepare('INSERT INTO password_requests (user_id, username, kind, message) VALUES (?, ?, ?, ?)')
    .bind(user ? user.id : null, username.slice(0, 12), kind, message)
    .run();
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.PASSWORD_REQUEST_CREATE,
    targetType: 'user',
    targetId: user ? user.id : null,
    targetLabel: username.slice(0, 12),
    detail: kind,
  });
  return json({ ok: true, status: 'pending' }, 201);
}

export async function getMyPasswordRequests(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const res = await ctx.db
    .prepare(
      `SELECT id, username, kind, message, status, created_at, decided_at, decision_note
       FROM password_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`
    )
    .bind(ctx.viewer.user.id)
    .all();
  return json({
    ok: true,
    requests: (res.results || []).map((r) => ({
      id: r.id,
      kind: r.kind,
      message: r.message,
      status: r.status,
      created_at: r.created_at,
      decided_at: r.decided_at,
      decision_note: r.decision_note,
    })),
  });
}

/** Optional public bio (never shown for hidden accounts). */
export async function postBio(ctx) {
  const guard = ctx.require(ROLE.NEWBIE);
  if (guard) return guard;
  const body = await readJson(ctx.request);
  const bio = typeof body.bio === 'string' ? body.bio.trim().slice(0, 200) : '';
  await ctx.db.prepare('UPDATE users SET bio = ?, updated_at = ? WHERE id = ?').bind(bio, new Date().toISOString(), ctx.viewer.user.id).run();
  return json({ ok: true, bio });
}

/** Invite-code pre-check used by the register page. */
export async function getInviteCheck(ctx) {
  const code = (ctx.params.code || '').trim();
  if (!code) return json({ ok: false, valid: false });
  const hash = await sha256Hex(code);
  const row = await ctx.db
    .prepare('SELECT role_level, expires_at, max_uses, uses, revoked_at FROM invitation_codes WHERE code_hash = ?')
    .bind(hash)
    .first();
  const now = new Date().toISOString();
  const valid = Boolean(
    row && !row.revoked_at && (!row.expires_at || row.expires_at > now) &&
    (row.max_uses == null || row.uses < row.max_uses)
  );
  return json({
    ok: true,
    valid,
    role_level: valid ? Number(row.role_level) : null,
    site_name: SITE_NAME,
  });
}