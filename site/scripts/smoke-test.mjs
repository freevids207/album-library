#!/usr/bin/env node
// scripts/smoke-test.mjs - LIVE smoke test against the deployed Pages site.
// Section 25.5 of PROMPT.md. Uses only temporary test records; it prints the
// cleanup command for the account it created. It never touches the Super
// Master account and never prints a secret.
//
//   npm run smoke                       -> https://album-library.pages.dev
//   npm run smoke -- https://59c0d113.album-library.pages.dev
//
// Exit code 0 = every check passed, 1 = something failed.

const BASE = (process.argv[2] || process.env.BASE_URL || 'https://album-library.pages.dev').replace(/\/+$/, '');

const jar = new Map();
let pass = 0;
let fail = 0;
const created = { username: null, album: null };

function ck(label, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${label}${detail ? ` -> ${detail}` : ''}`);
  }
}

function ckCode(label, res, codes) {
  // API errors look like { ok:false, error:{ code, message } }.
  const code = res.data && res.data.error ? res.data.error.code : res.data && res.data.code;
  ck(label, res.status >= 400 && codes.includes(code), `status=${res.status} code=${code} body=${res.text.slice(0, 200)}`);
}

async function send(method, path, body, { csrf = true, origin = true, redirect = 'manual' } = {}) {
  const headers = {};
  if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (csrf && jar.has('al_csrf')) headers['x-csrf-token'] = jar.get('al_csrf');
  if (origin && method !== 'GET' && method !== 'HEAD') headers.origin = BASE;
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect,
    });
  } catch (err) {
    return { status: 0, headers: new Headers(), text: String(err), data: null };
  }
  for (const line of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
    const pair = line.split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* html or error text */
  }
  return { status: res.status, headers: res.headers, text, data };
}

const randSuffix = () => Math.random().toString(36).slice(2, 8);
const PW = 'Aa1#@3gH7';

async function main() {
  console.log(`\nLive smoke test: ${BASE}\n`);

  // ---- 1. home page -------------------------------------------------------
  const home = await send('GET', '/', undefined, { csrf: false, origin: false });
  ck('home page loads (200)', home.status === 200, `status=${home.status}`);
  ck('home page is the Album Library shell', home.text.includes('Album Library') && home.text.includes('data-page='));

  // ---- 2. security headers ------------------------------------------------
  const h = home.headers;
  const csp = h.get('content-security-policy') || '';
  ck('CSP header present', csp.length > 0);
  ck('CSP frames restricted (frame-ancestors)', csp.includes('frame-ancestors'));
  ck('nosniff header', (h.get('x-content-type-options') || '').toLowerCase() === 'nosniff');
  ck('referrer policy header', Boolean(h.get('referrer-policy')));
  ck('HSTS header', Boolean(h.get('strict-transport-security')));

  // ---- 3. bootstrap endpoints --------------------------------------------
  const health = await send('GET', '/api/health', undefined, { csrf: false, origin: false });
  ck('GET /api/health ok', health.data && health.data.ok === true, health.text.slice(0, 160));

  const cfg = await send('GET', '/api/config', undefined, { csrf: false, origin: false });
  ck('GET /api/config ok', cfg.data && cfg.data.ok === true, cfg.text.slice(0, 160));
  // The owner may rename the site at any time (live: "spankingvids"), so the
  // check is that a name is configured - not that it still says the default.
  ck('site name is set', Boolean(cfg.data && typeof cfg.data.site_name === 'string' && cfg.data.site_name.trim()));
  ck('initialized gate is open', cfg.data && cfg.data.initialized === true);
  const mode = cfg.data ? cfg.data.registration_mode : null;
  ck('registration_mode is invite or public', mode === 'invite' || mode === 'public', String(mode));

  // ---- 4. CSRF is enforced ------------------------------------------------
  const noCsrf = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
      origin: BASE,
    },
    body: JSON.stringify({ username: 'nobodyxx', password: PW }),
  });
  const noCsrfBody = await noCsrf.text();
  ck('POST without CSRF token is rejected', noCsrf.status === 403 && noCsrfBody.includes('"code":"csrf"'), noCsrfBody.slice(0, 160));

  // ---- 5. maintenance gate is not blocking an open site -------------------
  const albums = await send('GET', '/api/albums', undefined, { csrf: false, origin: false });
  ck('maintenance gate is open (no 503)', !(albums.status === 503 && albums.data && albums.data.code === 'maintenance'), albums.text.slice(0, 160));

  // ---- 6. anonymous admin access is blocked -------------------------------
  for (const p of ['/api/admin/settings', '/api/admin/audit']) {
    const r = await send('GET', p, undefined, { csrf: false, origin: false });
    ckCode(`anonymous blocked from ${p}`, r, ['auth', 'forbidden']);
  }
  // The user directory itself is open to guests (owner rule), but only ever
  // in the reduced read-only shape - never with admin fields.
  const anonDir = await send('GET', '/api/admin/users?limit=5', undefined, { csrf: false, origin: false });
  ck(
    'anonymous reads the reduced directory (no admin fields)',
    anonDir.status === 200 && !/("flags"|"status"|"has_vault"|"password_vault"|"ban_reason")/.test(anonDir.text),
    `status=${anonDir.status} body=${anonDir.text.slice(0, 160)}`
  );

  // ---- 7. guests may view and upload by default ---------------------------
  const guestPage = await send('GET', '/guest.html', undefined, { csrf: false, origin: false, redirect: 'follow' });
  ck('guest page still loads (200)', guestPage.status === 200, `status=${guestPage.status}`);
  ck('guest uploads are enabled by default', cfg.data && cfg.data.guest_uploads_enabled === true, JSON.stringify(cfg.data && cfg.data.guest_uploads_enabled));
  ck('guest viewing is enabled by default', cfg.data && cfg.data.guest_viewing_enabled === true, JSON.stringify(cfg.data && cfg.data.guest_viewing_enabled));
  const conc = Number(cfg.data && cfg.data.upload_concurrency);
  ck('upload queue size comes from the server (1-8)', Number.isFinite(conc) && conc >= 1 && conc <= 8, JSON.stringify(cfg.data && cfg.data.upload_concurrency));
  ck('upload URL is the working host', Boolean(cfg.data) && String(cfg.data.provider_upload_url).includes('www.anonmp4api.xyz'), String(cfg.data && cfg.data.provider_upload_url));

  const badFile = await send('POST', '/api/uploads/record', { filename: 'probe.txt', file_size: 10, provider: {} });
  ckCode('anonymous uploads are allowed but still validated', badFile, ['file']);
  const linkBad = await send('POST', '/api/uploads/from-link', { url: 'javascript:alert(1)' });
  ckCode('"add from link" rejects a non-http(s) URL without calling the provider', linkBad, ['remote']);

  // ---- 8. search and lock state ------------------------------------------
  const search = await send('GET', '/api/search?q=test', undefined, { csrf: false, origin: false });
  ck('GET /api/search works', search.data && search.data.ok === true, search.text.slice(0, 160));
  const lib = await send('GET', '/api/library', undefined, { csrf: false, origin: false });
  ck('GET /api/library returns lock state', lib.data && typeof lib.data.shared_library_locked === 'boolean', lib.text.slice(0, 160));

  // ---- 9. no private fields in public responses ---------------------------
  const FORBIDDEN = ['password_hash', 'password_vault', 'provider_delete_secret', 'token_hash', 'idempotency_key', 'delete_url', 'SESSION_SECRET', 'PASSWORD_VAULT_KEY'];
  for (const p of ['/api/videos', '/api/albums', '/api/notices', '/api/rules', '/api/search?q=a', '/api/config']) {
    const r = await send('GET', p, undefined, { csrf: false, origin: false });
    const leak = FORBIDDEN.find((f) => r.text.includes(f));
    ck(`no private field leaks from ${p}`, !leak, leak ? `found "${leak}"` : '');
  }

  // ---- 10. registration ---------------------------------------------------
  if (mode === 'invite') {
    const r = await send('POST', '/api/auth/register', {
      username: 'probeuser1',
      password: PW,
      confirm: PW,
      invite_code: 'deadbeefdeadbeef',
    });
    ckCode('invite mode rejects a fake invitation code', r, ['invite_invalid', 'invite_expired', 'invite_exhausted', 'invite_required']);
    console.log('NOTE  registration_mode is "invite": the public-registration flow is checked when mode is public.');
  } else {
    const u = `smk${randSuffix()}`.slice(0, 12);
    created.username = u;
    const reg = await send('POST', '/api/auth/register', { username: u, password: PW, confirm: PW });
    ck('public registration succeeds', reg.status === 201 && reg.data && reg.data.ok === true, reg.text.slice(0, 200));
    ck('new account is a Newbie (level 1)', reg.data && reg.data.user && Number(reg.data.user.role_level) === 1, reg.text.slice(0, 200));

    const dup = await send('POST', '/api/auth/register', { username: u.toUpperCase(), password: PW, confirm: PW });
    ckCode('duplicate username rejected case-insensitively', dup, ['username_taken']);

    const evil = await send('POST', '/api/auth/register', { username: `probe${randSuffix()}`.slice(0, 12), password: PW, confirm: PW, role: 4 });
    ckCode('submitted role 4 can never be created through registration', evil, ['forbidden']);

    const me = await send('GET', '/api/auth/me', undefined, { csrf: false, origin: false });
    ck('session works after register (me)', me.data && me.data.user && me.data.user.username === u, me.text.slice(0, 200));
    ck('me exposes no password material', !me.text.includes('password_hash') && !me.text.includes('password_vault'));

    const alb = await send('POST', '/api/albums', { name: `Smoke ${u}`, description: 'temporary smoke-test album', visibility: 'private' });
    ck('album creation works', alb.status === 201 || (alb.data && alb.data.ok === true), alb.text.slice(0, 200));
    const albumId = alb.data && alb.data.album && alb.data.album.id;
    const albumLink = alb.data && alb.data.album && alb.data.album.link_id;
    created.album = albumId || null;
    if (albumLink) {
      const read = await send('GET', `/api/albums/${albumLink}`, undefined, { csrf: false, origin: false });
      ck('album readable back by hashed link', read.data && read.data.album && read.data.album.name === `Smoke ${u}`, read.text.slice(0, 200));
      const legacy = await send('GET', `/api/albums/${albumId}`, undefined, { csrf: false, origin: false });
      ck('old numeric id links are dead', legacy.status === 404, legacy.text.slice(0, 200));
    }

    // hierarchy denials (direct API calls must not bypass permissions)
    const dirList = await send('GET', '/api/admin/users?limit=5');
    ck(
      'Newbie sees only the read-only directory',
      dirList.status === 200 && !/("flags"|"status"|"has_vault"|"password_vault"|"ban_reason")/.test(dirList.text),
      `status=${dirList.status} body=${dirList.text.slice(0, 160)}`
    );
    ckCode('Newbie cannot create invitations', await send('POST', '/api/admin/invitations', { role: 1 }), ['forbidden']);
    ckCode('Newbie cannot lock the shared library', await send('POST', '/api/library/lock', {}), ['forbidden']);
    ckCode('Newbie cannot reveal a password', await send('GET', '/api/admin/users/1/password'), ['forbidden', 'not_found']);
    ckCode('Newbie cannot delete videos permanently', await send('POST', '/api/videos/1/permanent-delete', {}), ['forbidden', 'not_found', 'bad_request', 'auth']);

    const logout = await send('POST', '/api/auth/logout', {});
    ck('logout works', logout.data && logout.data.ok === true, logout.text.slice(0, 160));
    const after = await send('GET', '/api/auth/me', undefined, { csrf: false, origin: false });
    ck(
      'session is gone after logout',
      after.data && after.data.ok === true && (after.data.user === null || after.data.user === undefined),
      after.text.slice(0, 160)
    );
  }

  // ---- summary ------------------------------------------------------------
  console.log(`\n${pass} passed, ${fail} failed.`);
  if (created.username) {
    console.log(`\nTemporary account created: ${created.username}${created.album ? ` (album id ${created.album})` : ''}`);
    console.log('Clean it up with:');
    console.log(
      `  npx wrangler d1 execute album-library --remote --command "DELETE FROM users WHERE normalized_username = '${created.username.toLowerCase()}'"`
    );
    console.log(
      `  npx wrangler d1 execute album-library --remote --command "DELETE FROM audit_log WHERE actor_username = ${created.username}"`
    );
  }
  console.log('');
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('smoke-test crashed:', err);
  process.exit(1);
});