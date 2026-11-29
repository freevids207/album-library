// tests/helpers/app.mjs
// A test harness that runs the REAL middleware and router against an in-memory
// SQLite database, so every test goes through the same code path as
// production: security headers -> init gate -> CSRF -> session -> route map.
//
// The D1 object below is a small shim that mimics Cloudflare's D1 surface
// (prepare().bind().first()/all()/run(), batch()) backed by node:sqlite.

import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { onRequest as middleware } from '../../functions/_middleware.js';
import { route } from '../../functions/_lib/router.js';
import { hashPassword, vaultSeal } from '../../functions/_lib/crypto.js';
import { CSRF_COOKIE, SESSION_COOKIE, GUEST_COOKIE } from '../../functions/_lib/config.js';
// The 30 s quota caches (D1 rows-read fix, 2026-10-31) are module-global and
// would outlive one in-memory app: the harness clears them before EVERY
// request so tests always observe writes immediately.
import { clearSettingsCache } from '../../functions/_lib/db.js';
import { clearPublicResponseCache } from '../../functions/_middleware.js';
import { clearAlbumCountCache } from '../../functions/_lib/routes/albums.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function normalize(params) {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (p instanceof Date) return p.toISOString();
    return p;
  });
}

class Stmt {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...args) {
    return new Stmt(this.db, this.sql, args);
  }
  _exec() {
    const sql = this.sql;
    const params = normalize(this.params);
    const upper = sql.toUpperCase();
    if (/^\s*SELECT/.test(upper)) {
      const rows = this.db.raw.prepare(sql).all(...params);
      return { results: rows, meta: { changes: 0, last_row_id: 0 } };
    }
    if (upper.includes('RETURNING')) {
      const rows = this.db.raw.prepare(sql).all(...params);
      return { results: rows, meta: { changes: rows.length, last_row_id: 0 } };
    }
    const info = this.db.raw.prepare(sql).run(...params);
    return {
      results: [],
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
    };
  }
  async first() {
    const row = this.db.raw.prepare(this.sql).get(...normalize(this.params));
    return row === undefined ? null : row;
  }
  async all() {
    const { results } = this._exec();
    return { results, success: true, meta: { duration: 0 } };
  }
  async run() {
    const { results, meta } = this._exec();
    return { results, success: true, meta: { duration: 0, ...meta } };
  }
}

function makeD1(raw) {
  const db = { raw };
  db.prepare = (sql) => new Stmt(db, sql);
  db.batch = async (stmts) => {
    const out = [];
    raw.exec('BEGIN');
    try {
      for (const s of stmts) out.push(await s.run());
      raw.exec('COMMIT');
    } catch (err) {
      try {
        raw.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
    return out;
  };
  db.exec = (sql) => raw.exec(sql);
  return db;
}

export function loadMigrations() {
  const dir = path.join(ROOT, 'migrations');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ name: f, sql: readFileSync(path.join(dir, f), 'utf8') }));
}

const BASE = 'https://album-library.test';

export async function makeApp({ initialized = true } = {}) {
  const raw = new DatabaseSync(':memory:');
  const db = makeD1(raw);
  for (const m of loadMigrations()) raw.exec(m.sql);
  if (initialized) {
    db.prepare("UPDATE settings SET value = '1' WHERE key = 'initialized'").run();
  }

  const env = {
    DB: db,
    SITE_NAME: 'Album Library',
    SESSION_SECRET: randomBytes(32).toString('base64'),
    PASSWORD_VAULT_KEY: randomBytes(32).toString('base64'),
    PROVIDER_SECRET_KEY: randomBytes(32).toString('base64'),
    PROVIDER_UPLOAD_URL: 'https://provider.test/upload',
    PROVIDER_DOCS_URL: 'https://provider.test/api-docs',
    // Mixdrop relay path reads these from env; the integration tests don't
    // provide real credentials, so leave them empty and allow the relay to
    // return its documented "not configured" message instead of throwing.
    MIXDROP_EMAIL: '',
    MIXDROP_KEY: '',
  };

  const jar = new Map();

  function cookieHeader(extra = {}) {
    const all = { ...Object.fromEntries(jar), ...extra };
    return Object.entries(all)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
  }

  function storeSetCookies(res) {
    const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const line of lines) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const name = pair.slice(0, eq).trim();
      let value = pair.slice(eq + 1).trim();
      try {
        value = decodeURIComponent(value);
      } catch {
        /* keep raw */
      }
      const maxAge = attrs.find((a) => /^\s*max-age\s*=/i.test(a));
      const expired = maxAge && Number(maxAge.split('=')[1]) === 0;
      if (expired || value === '') jar.delete(name);
      else jar.set(name, value);
    }
  }

  async function request(method, pathUrl, opts = {}) {
    clearSettingsCache();
    clearAlbumCountCache();
    clearPublicResponseCache();
    const url = BASE + pathUrl;
    const headers = new Headers();
    const extraCookies = opts.cookies || {};
    const cookie = cookieHeader(extraCookies);
    if (cookie) headers.set('cookie', cookie);

    const merged = { ...Object.fromEntries(jar), ...extraCookies };
    if (!opts.noCsrf && merged[CSRF_COOKIE]) headers.set('x-csrf-token', merged[CSRF_COOKIE]);
    if (opts.origin !== null) headers.set('origin', opts.origin || BASE);
    if (opts.headers) for (const [k, v] of Object.entries(opts.headers)) headers.set(k, v);
    if (opts.json !== undefined) headers.set('content-type', 'application/json');

    const init = { method, headers };
    if (opts.json !== undefined) init.body = JSON.stringify(opts.json);

    const req = new Request(url, init);
    const pending = [];
    const ctx = {
      request: req,
      env,
      data: null,
      waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})),
      next: async () => route(ctx),
    };
    const res = await middleware(ctx);
    storeSetCookies(res);
    await Promise.all(pending);

    const text = await res.text();
    let body = text;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      try {
        body = JSON.parse(text);
      } catch {
        /* keep text */
      }
    }
    return { status: res.status, body, text, headers: res.headers };
  }

  const app = {
    env,
    db,
    raw,
    jar,
    request,
    get: (p, o) => request('GET', p, o),
    post: (p, json, o = {}) => request('POST', p, { ...o, json }),
    patch: (p, json, o = {}) => request('PATCH', p, { ...o, json }),
    del: (p, o) => request('DELETE', p, o),
    setCookie: (name, value) => jar.set(name, value),
    clearCookies: () => jar.clear(),
    async setSetting(key, value) {
      await db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        )
        .bind(key, String(value))
        .run();
    },
    async sql(statement, ...params) {
      return db.prepare(statement).bind(...params).all();
    },
    async one(statement, ...params) {
      return db.prepare(statement).bind(...params).first();
    },
    /**
     * Seeds a user directly (fast hashes unless asked otherwise) and leaves the
     * app logged-in as that user. Returns { id, username, password, role }.
     */
    async seedUser({ username, password = 'Aa1#@3gH', role = 1, flags = {}, status = 'active', isHidden = 0, iterations = 2000 }) {
      const hash = await hashPassword(password, iterations);
      const vault = await vaultSeal(password, env.PASSWORD_VAULT_KEY);
      const res = await db
        .prepare(
          `INSERT INTO users (username, normalized_username, role_level, password_hash, password_vault, status, is_hidden,
             can_permanently_delete_videos, can_manage_notices, can_handle_password_requests)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          username,
          username.toLowerCase(),
          role,
          hash,
          vault,
          status,
          isHidden ? 1 : 0,
          flags.can_permanently_delete_videos ? 1 : 0,
          flags.can_manage_notices ? 1 : 0,
          flags.can_handle_password_requests ? 1 : 0
        )
        .run();
      return { id: res.meta.last_row_id, username, password, role };
    },
    /** Seeds the single Level-4 account with an owner-format (100k) hash. */
    async seedSuperMaster({ username = 'ownertest', password = 'Owner#Pass1' } = {}) {
      const crypto = await import('node:crypto');
      const salt = crypto.randomBytes(16);
      const dk = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 100000, 32, 'sha256');
      const stored = `pbkdf2-sha256$100000$${salt.toString('base64')}$${dk.toString('base64')}`;
      const vault = await vaultSeal(password, env.PASSWORD_VAULT_KEY);
      const res = await db
        .prepare(
          `INSERT INTO users (username, normalized_username, role_level, is_hidden, password_hash, password_vault)
           VALUES (?, ?, 4, 1, ?, ?)`
        )
        .bind(username, username.toLowerCase(), stored, vault)
        .run();
      return { id: res.meta.last_row_id, username, password, role: 4 };
    },
    /** Fresh client (new cookie jar) - used to simulate a second browser. */
    async fork() {
      const other = await makeAppFork(app);
      return other;
    },
    async login(username, password) {
      const r = await app.post('/api/auth/login', { username, password });
      if (r.status !== 200) throw new Error(`login failed: ${r.text}`);
      return r;
    },
  };
  // A browser always loads a page before posting: pick up the CSRF cookie.
  await request('GET', '/api/config');
  return app;
}

/** A second cookie jar sharing the same database/env (a second browser). */
async function makeAppFork(app) {
  const jar = new Map();
  const fork = { jar };
  fork.set = (n, v) => jar.set(n, v);
  fork.clear = () => jar.clear();
  fork.request = async (method, pathUrl, opts = {}) => {
    clearSettingsCache();
    clearAlbumCountCache();
    clearPublicResponseCache();
    const url = BASE + pathUrl;
    const headers = new Headers();
    const merged = { ...Object.fromEntries(jar), ...(opts.cookies || {}) };
    const cookie = Object.entries(merged)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
    if (cookie) headers.set('cookie', cookie);
    if (!opts.noCsrf && merged[CSRF_COOKIE]) headers.set('x-csrf-token', merged[CSRF_COOKIE]);
    if (opts.origin !== null) headers.set('origin', opts.origin || BASE);
    if (opts.json !== undefined) headers.set('content-type', 'application/json');
    const init = { method, headers };
    if (opts.json !== undefined) init.body = JSON.stringify(opts.json);
    const req = new Request(url, init);
    const pending = [];
    const ctx = {
      request: req,
      env: app.env,
      data: null,
      waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})),
      next: async () => route(ctx),
    };
    const res = await middleware(ctx);
    if (typeof res.headers.getSetCookie === 'function') {
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split(';');
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        const name = pair.slice(0, eq).trim();
        let value = pair.slice(eq + 1).trim();
        try {
          value = decodeURIComponent(value);
        } catch {
          /* keep */
        }
        const maxAge = attrs.find((a) => /^\s*max-age\s*=/i.test(a));
        if (maxAge && Number(maxAge.split('=')[1]) === 0) jar.delete(name);
        else jar.set(name, value);
      }
    }
    await Promise.all(pending);
    const text = await res.text();
    let body = text;
    if ((res.headers.get('content-type') || '').includes('application/json')) {
      try {
        body = JSON.parse(text);
      } catch {
        /* keep */
      }
    }
    return { status: res.status, body, text, headers: res.headers };
  };
  fork.get = (p, o) => fork.request('GET', p, o);
  fork.post = (p, json, o = {}) => fork.request('POST', p, { ...o, json });
  fork.patch = (p, json, o = {}) => fork.request('PATCH', p, { ...o, json });
  fork.del = (p, o) => fork.request('DELETE', p, o);
  fork.login = async (u, p) => {
    const r = await fork.post('/api/auth/login', { username: u, password: p });
    if (r.status !== 200) throw new Error(`fork login failed: ${r.text}`);
    return r;
  };
  // prime the CSRF cookie for this second browser too
  await fork.get('/api/config');
  return fork;
}

/** A realistic provider upload response (as verified in PHASE0_REPORT.md). */
export function providerPayload(overrides = {}) {
  return {
    success: true,
    video_id: `vid${randomBytes(6).toString('hex')}`,
    title: 'Sample clip',
    thumbnail: 'https://cdn.provider.test/th.jpg',
    watch_url: `https://provider.test/v/${randomBytes(4).toString('hex')}`,
    embed_url: 'https://provider.test/embed/abc',
    delete_url: `https://provider.test/delete?id=abc&hash=${randomBytes(32).toString('hex')}`,
    upload_date: '2026-10-27 00:00:00',
    message: 'File received and queued for processing',
    ...overrides,
  };
}
