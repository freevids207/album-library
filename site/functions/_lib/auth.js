// auth.js - server-side sessions, guests, CSRF and role gates.
// Nothing from the browser is trusted: role, user id and ownership are always
// re-read from the database here.

import {
  SESSION_COOKIE,
  GUEST_COOKIE,
  CSRF_COOKIE,
  SESSION_IDLE_SECONDS,
  SESSION_ABSOLUTE_SECONDS,
  GUEST_IDLE_SECONDS,
  ROLE,
} from './config.js';
import { randomToken, sha256Hex, timingSafeEqualStr } from './crypto.js';
import { parseCookies, cookieString } from './http.js';

const HOUR = 3600;

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}
function isoPlus(seconds) {
  return new Date((nowSec() + seconds) * 1000).toISOString();
}

export const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Double-submit CSRF plus an Origin check on every state-changing request. */
export function verifyCsrf(request, cookies) {
  if (READ_METHODS.has(request.method.toUpperCase())) return { ok: true };
  const header = request.headers.get('x-csrf-token') || '';
  const cookie = cookies[CSRF_COOKIE] || '';
  if (!header || !cookie || !timingSafeEqualStr(header, cookie)) {
    return { ok: false, code: 'csrf', message: 'Security check failed (missing or invalid CSRF token).' };
  }
  const origin = request.headers.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(request.url).host) {
        return { ok: false, code: 'origin', message: 'Security check failed (blocked origin).' };
      }
    } catch {
      return { ok: false, code: 'origin', message: 'Security check failed (bad origin).' };
    }
  }
  return { ok: true };
}

export function ensureCsrfCookie(cookies) {
  if (cookies[CSRF_COOKIE] && /^[A-Za-z0-9_-]{16,}$/.test(cookies[CSRF_COOKIE])) return null;
  return cookieString(CSRF_COOKIE, randomToken(24), { httpOnly: false, maxAge: 60 * 60 * 24 * 180 });
}

/**
 * Loads the viewer: an authenticated user (session cookie) or an anonymous
 * guest (random cookie, stored hashed). Returns { user, session, anon, role }.
 */
export async function loadViewer(ctx) {
  const { db, request } = ctx;
  const cookies = ctx.cookies || (ctx.cookies = parseCookies(request));
  const out = { user: null, session: null, anon: null, role: ROLE.GUEST, cookies, csrfCookie: null };

  const sid = cookies[SESSION_COOKIE];
  if (sid) {
    const tokenHash = await sha256Hex(sid);
    const row = await db
      .prepare(
        `SELECT s.id AS s_id, s.csrf_token, s.idle_expires_at, s.absolute_expires_at, s.revoked_at, s.user_id,
                u.username, u.normalized_username, u.role_level, u.status, u.is_hidden, u.ban_until,
                u.must_change_password, u.can_permanently_delete_videos, u.can_manage_notices,
                u.can_handle_password_requests, u.totp_enabled, u.bio, u.created_at, u.last_login_at
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`
      )
      .bind(tokenHash)
      .first();

    if (row && !row.revoked_at && row.idle_expires_at > new Date().toISOString() && row.absolute_expires_at > new Date().toISOString()) {
      // Banned or suspended accounts lose their session immediately.
      const banned = row.status === 'banned' || row.status === 'suspended' ||
        (row.status === 'temp_banned' && row.ban_until && row.ban_until > new Date().toISOString());
      if (banned) {
        await db.prepare('UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE id = ?')
          .bind(new Date().toISOString(), `account_${row.status}`, row.s_id).run();
        out.revokedReason = row.status;
      } else {
        out.user = {
          id: row.user_id,
          username: row.username,
          normalized_username: row.normalized_username,
          role_level: row.role_level,
          is_hidden: row.is_hidden,
          status: row.status,
          must_change_password: row.must_change_password,
          flags: {
            can_permanently_delete_videos: row.can_permanently_delete_videos,
            can_manage_notices: row.can_manage_notices,
            can_handle_password_requests: row.can_handle_password_requests,
          },
          totp_enabled: row.totp_enabled,
          bio: row.bio,
        };
        out.session = { id: row.s_id, csrf_token: row.csrf_token };
        out.role = row.role_level;
        // Throttled touch keeps rows-written inside the free budget. The
        // directory's "last seen" rides along in the SAME 5-minute window
        // (it used to be a separate UPDATE on every single API request).
        const lastTouch = Date.parse(row.idle_expires_at) - SESSION_IDLE_SECONDS * 1000;
        if (Date.now() - lastTouch > 5 * 60 * 1000) {
          const touchIso = new Date().toISOString();
          await db.batch([
            db
              .prepare('UPDATE sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ?')
              .bind(touchIso, isoPlus(SESSION_IDLE_SECONDS), row.s_id),
            db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(touchIso, row.user_id),
          ]);
        }
      }
    } else if (row && (row.revoked_at || row.idle_expires_at <= new Date().toISOString() || row.absolute_expires_at <= new Date().toISOString())) {
      out.expiredSession = true;
    }
  }

  // A signed-in request never needs the guest row: skip that second read.
  const guest = out.user ? null : cookies[GUEST_COOKIE];
  if (guest) {
    const gHash = await sha256Hex(guest);
    const grow = await db
      .prepare('SELECT id, idle_expires_at FROM anon_sessions WHERE token_hash = ?')
      .bind(gHash)
      .first();
    if (grow && grow.idle_expires_at > new Date().toISOString()) {
      out.anon = { id: grow.id };
      if (Date.now() - (Date.parse(grow.idle_expires_at) - GUEST_IDLE_SECONDS * 1000) > 10 * 60 * 1000) {
        await db
          .prepare('UPDATE anon_sessions SET idle_expires_at = ?, last_seen_at = ? WHERE id = ?')
          .bind(isoPlus(GUEST_IDLE_SECONDS), new Date().toISOString(), grow.id)
          .run();
      }
    }
  }
  return out;
}

/** Creates a guest session row and returns the Set-Cookie line. */
export async function createGuestSession(ctx) {
  const token = randomToken(24);
  const hash = await sha256Hex(token);
  await ctx.db
    .prepare('INSERT INTO anon_sessions (token_hash, idle_expires_at, ip_hash) VALUES (?, ?, ?)')
    .bind(hash, isoPlus(GUEST_IDLE_SECONDS), ctx.ipHash || null)
    .run();
  ctx.guestCookieLine = cookieString(GUEST_COOKIE, token, { maxAge: GUEST_IDLE_SECONDS });
  return token;
}

/** Creates a session for a user; returns the Set-Cookie line. */
export async function createSession(ctx, user) {
  const token = randomToken(32);
  const hash = await sha256Hex(token);
  const csrf = randomToken(24);
  await ctx.db
    .prepare(
      `INSERT INTO sessions (user_id, token_hash, csrf_token, idle_expires_at, absolute_expires_at, ip_hash, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      user.id,
      hash,
      csrf,
      isoPlus(SESSION_IDLE_SECONDS),
      isoPlus(SESSION_ABSOLUTE_SECONDS),
      ctx.ipHash || null,
      String(ctx.request.headers.get('user-agent') || '').slice(0, 200)
    )
    .run();
  // rotate the CSRF cookie on login (session fixation defence)
  const csrfLine = cookieString(CSRF_COOKIE, csrf, { httpOnly: false, maxAge: 60 * 60 * 24 * 180 });
  const sidLine = cookieString(SESSION_COOKIE, token, { maxAge: SESSION_ABSOLUTE_SECONDS });
  return [sidLine, csrfLine];
}

export async function revokeAllSessions(ctx, userId, reason) {
  const res = await ctx.db
    .prepare('UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL')
    .bind(new Date().toISOString(), reason || 'revoked', userId)
    .run();
  return res.meta && res.meta.changes ? res.meta.changes : 0;
}

/**
 * Delete an account WITHOUT touching anything at the video provider:
 *   1. unorganised files are moved into the owner's default folder (or the
 *      Guest folder) so they keep a public home,
 *   2. that account's folders are made public, so nothing hides behind an
 *      owner who no longer exists,
 *   3. every live session is revoked,
 *   4. the user row is deleted - videos and albums keep their rows with a NULL
 *      owner, so every existing download link keeps working.
 * Returns { revoked, rehomed, opened }.
 */
export async function removeAccount(ctx, targetId) {
  const now = new Date().toISOString();
  const def = await ctx.db
    .prepare('SELECT id FROM albums WHERE owner_id = ? AND is_default = 1 LIMIT 1')
    .bind(targetId)
    .first();
  const guest = await ctx.db.prepare("SELECT id FROM albums WHERE type = 'guest' LIMIT 1").first();
  const fallback = def ? def.id : guest ? guest.id : null;

  let rehomed = 0;
  if (fallback) {
    const res = await ctx.db
      .prepare('UPDATE videos SET album_id = ?, updated_at = ? WHERE owner_id = ? AND album_id IS NULL')
      .bind(fallback, now, targetId)
      .run();
    rehomed = (res.meta && res.meta.changes) || 0;
  }

  const vis = await ctx.db
    .prepare("UPDATE albums SET visibility = 'public', updated_at = ? WHERE owner_id = ? AND visibility != 'public'")
    .bind(now, targetId)
    .run();
  const opened = (vis.meta && vis.meta.changes) || 0;

  const revoked = await revokeAllSessions(ctx, targetId, 'account_deleted');
  await ctx.db.prepare('DELETE FROM users WHERE id = ?').bind(targetId).run();
  return { revoked, rehomed, opened };
}

export async function revokeSession(ctx, sessionId, reason) {
  await ctx.db
    .prepare('UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(new Date().toISOString(), reason || 'revoked', sessionId)
    .run();
}

export function clearSessionCookies() {
  return [
    cookieString(SESSION_COOKIE, '', { maxAge: 0 }),
    cookieString(CSRF_COOKIE, randomToken(24), { httpOnly: false, maxAge: 60 * 60 * 24 * 180 }),
  ];
}

/**
 * Role gate used by handlers. Returns null when allowed, or an error Response.
 * The caller always passes the role read from the database, never from the body.
 */
export function requireRole(viewer, minRole) {
  if (!viewer.user) return { ok: false, status: 401, code: 'auth', message: 'Sign in to continue.' };
  if (Number(viewer.role) < Number(minRole)) {
    return { ok: false, status: 403, code: 'forbidden', message: 'You do not have permission to do that.' };
  }
  return { ok: true };
}

export function requireSuperMaster(viewer) {
  if (!viewer.user || Number(viewer.role) !== ROLE.SUPER_MASTER) {
    return { ok: false, status: 403, code: 'forbidden', message: 'You do not have permission to do that.' };
  }
  return { ok: true };
}

