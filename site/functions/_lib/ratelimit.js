// ratelimit.js - per-key counters with escalating lockouts, stored in D1.
// Cleanup is lazy (done from the request path, at most once an hour) because
// Pages Functions on the free plan cannot rely on a scheduled handler.

const CLEANUP_KEY = 'last_cleanup_at';
const CLEANUP_EVERY_MS = 60 * 60 * 1000; // 1/hour

function iso(ms) {
  return new Date(ms).toISOString();
}

/**
 * Consumes one attempt from `key`.
 * @returns {{ok: boolean, remaining?: number, retryAfter?: number}}
 */
export async function consume(db, key, { limit, window: windowSec, block: blockSec }) {
  const now = Date.now();
  const row = await db
    .prepare('SELECT count, window_start, expires_at, blocked_until FROM rate_limits WHERE key = ?')
    .bind(key)
    .first();

  if (row && row.blocked_until && row.blocked_until > iso(now)) {
    const retryAfter = Math.max(1, Math.ceil((Date.parse(row.blocked_until) - now) / 1000));
    return { ok: false, retryAfter, blocked: true };
  }

  const windowStart = row && row.expires_at > iso(now) ? Date.parse(row.window_start) : now;
  const expiresAt = windowStart + windowSec * 1000;
  const count = row && row.expires_at > iso(now) ? row.count + 1 : 1;

  if (count > limit) {
    const blockedUntil = iso(now + blockSec * 1000);
    await db
      .prepare(
        `INSERT INTO rate_limits (key, count, window_start, expires_at, blocked_until)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET count = ?, window_start = ?, expires_at = ?, blocked_until = ?`
      )
      .bind(key, count, iso(windowStart), iso(expiresAt), blockedUntil, count, iso(windowStart), iso(expiresAt), blockedUntil)
      .run();
    return { ok: false, retryAfter: blockSec, blocked: true, count };
  }

  await db
    .prepare(
      `INSERT INTO rate_limits (key, count, window_start, expires_at, blocked_until)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(key) DO UPDATE SET count = ?, window_start = ?, expires_at = ?, blocked_until = NULL`
    )
    .bind(key, count, iso(windowStart), iso(expiresAt), count, iso(windowStart), iso(expiresAt))
    .run();

  await maybeCleanup(db, now);
  return { ok: true, remaining: Math.max(0, limit - count) };
}

/** Clears a key after a successful action (e.g. a login that worked). */
export async function reset(db, key) {
  await db.prepare('DELETE FROM rate_limits WHERE key = ?').bind(key).run();
}

export async function peek(db, key) {
  const row = await db
    .prepare('SELECT count, blocked_until FROM rate_limits WHERE key = ?')
    .bind(key)
    .first();
  if (!row) return { count: 0, blocked: false };
  const blocked = Boolean(row.blocked_until && row.blocked_until > new Date().toISOString());
  return { count: row.count, blocked };
}

/**
 * Lazy maintenance: expired rate-limit rows, idle sessions and idle guest
 * sessions. Runs at most once an hour and never throws into the request path.
 */
export async function maybeCleanup(db, now = Date.now()) {
  try {
    const marker = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(CLEANUP_KEY).first();
    const last = marker ? Date.parse(marker.value) : 0;
    if (now - last < CLEANUP_EVERY_MS) return;
    await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(CLEANUP_KEY, iso(now)).run();

    const nowIso = iso(now);
    // Share links are dropped only once they have lived their FULL week and
    // are expired or revoked - nothing younger than 7 days is ever touched.
    const weekOld = iso(now - 7 * 86400000);
    const deadShare =
      'created_at < ? AND (expires_at < ? OR revoked_at IS NOT NULL)';
    await db.batch([
      db.prepare('DELETE FROM rate_limits WHERE expires_at < ?').bind(nowIso),
      db.prepare('DELETE FROM sessions WHERE idle_expires_at < ?').bind(nowIso),
      db.prepare('DELETE FROM anon_sessions WHERE idle_expires_at < ?').bind(nowIso),
      // completed recovery rows older than 30 days
      db.prepare("DELETE FROM upload_recovery WHERE status = 'recorded' AND updated_at < datetime('now', '-30 days')"),
      // spent share links, items first, oldest at the bottom of the pile
      db.prepare(`DELETE FROM share_items WHERE share_id IN (SELECT id FROM shares WHERE ${deadShare})`).bind(weekOld, nowIso),
      db.prepare(`DELETE FROM shares WHERE ${deadShare}`).bind(weekOld, nowIso),
    ]);
  } catch {
    // cleanup must never break a request
  }
}