// db.js - small D1 helpers and the settings cache.

const cache = new Map(); // key -> { value, at }  (per isolate, short lived)

export async function getSetting(db, key, fallback = null) {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first();
  return row ? row.value : fallback;
}

// D1 quota fix (2026-10-31): multi-key reads are cached per key for 30 s.
// loadCoreSettings runs on EVERY API request (18k runs/day = ~950k rows read
// - roughly a fifth of the 5M/day free budget). setSetting() drops its key
// immediately, so the same isolate sees a change at once; another isolate's
// change is picked up within 30 s. The test harness clears the whole cache
// before every request, so tests always observe writes immediately.
const MULTI_TTL_MS = 30000;

export async function getSettings(db, keys) {
  if (!keys.length) return {};
  const now = Date.now();
  const out = {};
  const missing = [];
  for (const k of keys) {
    const hit = cache.get(`m:${k}`);
    if (hit && now - hit.at < MULTI_TTL_MS) {
      if (!hit.miss) out[k] = hit.value;
    } else {
      missing.push(k);
    }
  }
  if (missing.length) {
    const placeholders = missing.map(() => '?').join(',');
    const stmt = db.prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`);
    const res = await stmt.bind(...missing).all();
    const found = new Set();
    for (const row of res.results || []) {
      out[row.key] = row.value;
      found.add(row.key);
      cache.set(`m:${row.key}`, { value: row.value, at: now });
    }
    for (const k of missing) {
      if (!found.has(k)) cache.set(`m:${k}`, { miss: true, at: now });
    }
  }
  return out;
}

export async function setSetting(db, key, value) {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, String(value))
    .run();
  cache.delete(`s:${key}`);
  cache.delete(`m:${key}`);
}

export function clearSettingsCache() {
  cache.clear();
}

/** Reads a handful of settings in ONE query (cheap on the 5M rows-read free budget). */
export async function loadCoreSettings(db) {
  const keys = [
    'initialized',
    'registration_mode',
    'shared_library_locked',
    'guest_uploads_enabled',
    'guest_uploads_require_approval',
    'guest_viewing_enabled',
    'upload_concurrency',
    'guest_daily_uploads',
    'user_daily_uploads',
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
    'max_file_bytes',
    'allowed_extensions',
    'rules_version',
    'rules_body',
    'rank_names',
    'directory_view_ranks',
    'share_expiry_days',
    'share_expiry_reset',
    // Owner controls (identity, maintenance, global switches, delegation).
    'site_name',
    'site_announcement',
    'maintenance_mode',
    'uploads_enabled',
    'upload_servers',
    'owner_delegates',
  ];
  return getSettings(db, keys);
}

export async function isInitialized(db) {
  return (await getSetting(db, 'initialized', '0')) === '1';
}

export function nowIso() {
  return new Date().toISOString();
}