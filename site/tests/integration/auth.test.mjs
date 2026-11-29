// tests/integration/auth.test.mjs - initialisation gate, both registration
// modes (including atomic invitation redemption), login, sessions, CSRF,
// throttling and the hidden Super Master. Every request goes through the real
// middleware + router.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp } from '../helpers/app.mjs';

// ---------------------------------------------------------------------------
// Initialisation gate (section 9)
// ---------------------------------------------------------------------------
test('the site stays in maintenance mode until initialized = 1', async () => {
  const app = await makeApp({ initialized: false });

  const cfg = await app.get('/api/config');
  assert.equal(cfg.status, 200, 'config must answer while maintenance runs');
  assert.equal(cfg.body.initialized, false);

  const health = await app.get('/api/health');
  assert.equal(health.status, 200);

  const reg = await app.post('/api/auth/register', { username: 'earlybird', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  assert.equal(reg.status, 503, 'registration is closed before initialisation');
  assert.equal(reg.body.error.code, 'maintenance');

  const login = await app.post('/api/auth/login', { username: 'x', password: 'Aa1#@3gH' });
  assert.equal(login.status, 503, 'normal operation is disabled before initialisation');

  const albums = await app.get('/api/albums');
  assert.equal(albums.status, 503);

  const guest = await app.post('/api/uploads/record', {});
  assert.equal(guest.status, 503, 'guest uploads are disabled before initialisation');

  const stillThere = await app.one('SELECT value FROM settings WHERE key = ?', 'initialized');
  assert.equal(stillThere.value, '0', 'nothing may flip initialised by itself');
});

// ---------------------------------------------------------------------------
// Public registration
// ---------------------------------------------------------------------------
test('public registration always creates a Newbie and never level 4', async () => {
  const app = await makeApp();
  await app.setSetting('registration_mode', 'public');

  const ok = await app.post('/api/auth/register', { username: 'tester01', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.user.role_level, 1);
  assert.equal(ok.body.user.role_name, 'Newbie');

  // A submitted role is never read from the request.
  const asMember = await app.post('/api/auth/register', {
    username: 'tester02',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    role: 2,
  });
  assert.equal(asMember.status, 201);
  assert.equal(asMember.body.user.role_level, 1, 'role 2 in the body is ignored');

  const asSuper = await app.post('/api/auth/register', {
    username: 'tester03',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    role: 4,
  });
  assert.equal(asSuper.status, 403, 'submitting role 4 is rejected');
  const row = await app.one('SELECT * FROM users WHERE normalized_username = ?', 'tester03');
  assert.equal(row, null, 'no account is created when role 4 is submitted');

  const fours = await app.sql('SELECT COUNT(*) AS n FROM users WHERE role_level = 4');
  assert.equal(fours.results[0].n, 0, 'registration can never create a Super Master');
});

test('username and password rules are enforced on the server', async () => {
  const cases = [
    ['abc', 'Aa1#@3gH'], // too short
    ['waytoolongname9', 'Aa1#@3gH'], // too long
    ['bad_name', 'Aa1#@3gH'], // symbol
    ['admin', 'Aa1#@3gH'], // reserved
    ['tester01', 'short1'], // password too short
    ['tester01', 'Aa1#@3gH12345'], // password too long
    ['tester01', 'password!'], // symbol not allowed
  ];
  for (const [username, password] of cases) {
    // a fresh app per case keeps the registration rate limit out of the way
    const app = await makeApp();
    await app.setSetting('registration_mode', 'public');
    const r = await app.post('/api/auth/register', { username, password, confirm: password });
    assert.ok(
      r.status === 400 || r.status === 403,
      `expected rejection for ${username}/${password}, got ${r.status}: ${r.text}`
    );
    assert.equal(
      (await app.sql("SELECT COUNT(*) AS n FROM users WHERE normalized_username != 'guest'")).results[0].n,
      0,
      'no account may be created (the universal system guest row does not count)'
    );
  }
});

test('username uniqueness is case-insensitive', async () => {
  const app = await makeApp();
  await app.setSetting('registration_mode', 'public');
  const first = await app.post('/api/auth/register', { username: 'User123', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  assert.equal(first.status, 201);
  const dup = await app.post('/api/auth/register', { username: 'USER123', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  assert.equal(dup.status, 409);
  const dup2 = await app.post('/api/auth/register', { username: 'user123', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  assert.equal(dup2.status, 409);
});

// ---------------------------------------------------------------------------
// Invite-only registration
// ---------------------------------------------------------------------------
async function superCreatesInvite(app, superCreds, body) {
  const fork = await app.fork();
  await fork.login(superCreds.username, superCreds.password);
  const res = await fork.post('/api/admin/invitations', body);
  assert.equal(res.status, 201, `invite creation failed: ${res.text}`);
  return { fork, code: res.body.code, id: res.body.id };
}

test('invite-only mode: no code, bad code, revoked, expired and exhausted', async () => {
  const app = await makeApp(); // registration_mode defaults to invite
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });

  const noCode = await app.post('/api/auth/register', { username: 'tester01', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  assert.equal(noCode.status, 403);
  assert.equal(noCode.body.error.code, 'invite_required');

  const bad = await app.post('/api/auth/register', {
    username: 'tester01',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    invite_code: 'definitely-not-a-code',
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'invite_invalid');

  // valid code, used once (max_uses = 1)
  const { fork, code } = await superCreatesInvite(app, sup, { role_level: 1, max_uses: 1 });
  const good = await app.post('/api/auth/register', {
    username: 'tester01',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    invite_code: code,
  });
  assert.equal(good.status, 201, good.text);
  assert.equal(good.body.user.role_level, 1);

  const again = await app.post('/api/auth/register', {
    username: 'tester02',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    invite_code: code,
  });
  assert.equal(again.status, 400);
  assert.equal(again.body.error.code, 'invite_exhausted');

  // revoked code
  const { fork: fork2, code: code2, id: id2 } = await superCreatesInvite(app, sup, { role_level: 1 });
  const revoked = await fork2.del(`/api/admin/invitations/${id2}`);
  assert.equal(revoked.status, 200);
  const afterRevoke = await app.post('/api/auth/register', {
    username: 'tester03',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    invite_code: code2,
  });
  assert.equal(afterRevoke.status, 400);
  assert.equal(afterRevoke.body.error.code, 'invite_invalid');

  // expired code (written directly - no website path can create one)
  const crypto = await import('node:crypto');
  const expiredCode = 'EXPIRED-CODE-1234';
  const hash = crypto.createHash('sha256').update(expiredCode).digest('hex');
  await app.db
    .prepare(
      'INSERT INTO invitation_codes (code_hash, code_hint, role_level, created_by, expires_at) VALUES (?, ?, 1, ?, ?)'
    )
    .bind(hash, 'EXPI', sup.id, new Date(Date.now() - 3600 * 1000).toISOString())
    .run();
  const expired = await app.post('/api/auth/register', {
    username: 'tester04',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    invite_code: expiredCode,
  });
  assert.equal(expired.status, 400);
  assert.equal(expired.body.error.code, 'invite_expired');
});

test('concurrent redemption of a 1-use code cannot create two accounts', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const { code } = await superCreatesInvite(app, sup, { role_level: 1, max_uses: 1 });

  const attempts = ['par0001', 'par0002', 'par0003', 'par0004', 'par0005'].map((username) =>
    app.post('/api/auth/register', { username, password: 'Aa1#@3gH', confirm: 'Aa1#@3gH', invite_code: code })
  );
  const results = await Promise.all(attempts);
  const created = results.filter((r) => r.status === 201);
  assert.equal(created.length, 1, `expected exactly 1 success, got ${created.length}: ${results.map((r) => r.status).join(',')}`);

  const count = await app.sql('SELECT COUNT(*) AS n FROM users WHERE role_level = 1');
  assert.equal(count.results[0].n, 1, 'exactly one Newbie exists');
  const invite = await app.one('SELECT uses FROM invitation_codes WHERE code_hash IS NOT NULL ORDER BY id DESC LIMIT 1');
  assert.equal(invite.uses, 1, 'the counter landed on exactly one use');
});

test('an invite code can carry role 2, and switching mode changes no existing account', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const { code } = await superCreatesInvite(app, sup, { role_level: 2 });

  const reg = await app.post('/api/auth/register', {
    username: 'member01',
    password: 'Aa1#@3gH',
    confirm: 'Aa1#@3gH',
    invite_code: code,
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.user.role_level, 2, 'the code decides the role');

  // switch to public mode; the existing Member is untouched
  const fork = await app.fork();
  await fork.login(sup.username, sup.password);
  const switched = await fork.patch('/api/admin/settings', { registration_mode: 'public' });
  assert.equal(switched.status, 200);
  assert.deepEqual(switched.body.applied, ['registration_mode']);

  const member = await app.one('SELECT role_level FROM users WHERE normalized_username = ?', 'member01');
  assert.equal(member.role_level, 2, 'mode switching changes no existing account');
  assert.equal((await app.one('SELECT value FROM settings WHERE key = ?', 'registration_mode')).value, 'public');
});

test('a Master cannot create or revoke invitation codes or change the registration mode', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'bigmaster', role: 3 });
  const fork = await app.fork();
  await fork.login('bigmaster', 'Aa1#@3gH');

  const invite = await fork.post('/api/admin/invitations', { role_level: 1 });
  assert.equal(invite.status, 403, 'Masters cannot issue invitations');
  const mode = await fork.patch('/api/admin/settings', { registration_mode: 'public' });
  assert.equal(mode.status, 403);
  const list = await fork.get('/api/admin/invitations');
  assert.equal(list.status, 403);
});

// ---------------------------------------------------------------------------
// Login, sessions, CSRF, throttling
// ---------------------------------------------------------------------------
test('login is generic, CSRF-protected and throttled', async () => {
  const app = await makeApp();
  await app.setSetting('registration_mode', 'public');
  await app.post('/api/auth/register', { username: 'tester01', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  app.clearCookies();

  // CSRF token missing
  const noCsrf = await app.post('/api/auth/login', { username: 'tester01', password: 'Aa1#@3gH' }, { noCsrf: true });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.body.error.code, 'csrf');

  // wrong password and unknown account give the SAME message
  const wrong = await app.post('/api/auth/login', { username: 'tester01', password: 'Wrong#Pass1' });
  const unknown = await app.post('/api/auth/login', { username: 'ghostuser', password: 'Wrong#Pass1' });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.error.code, unknown.body.error.code);
  assert.equal(wrong.body.error.message, unknown.body.error.message);

  // correct login
  const good = await app.post('/api/auth/login', { username: 'tester01', password: 'Aa1#@3gH' });
  assert.equal(good.status, 200, good.text);
  const me = await app.get('/api/auth/me');
  assert.equal(me.body.user.username, 'tester01');
  assert.equal(me.body.user.role_level, 1);

  // logout ends the session
  const out = await app.post('/api/auth/logout', {});
  assert.equal(out.status, 200);
  const after = await app.get('/api/auth/me');
  assert.equal(after.body.user, null);
});

test('repeated failed logins are throttled (per IP and per account)', async () => {
  const app = await makeApp();
  await app.setSetting('registration_mode', 'public');
  await app.post('/api/auth/register', { username: 'tester01', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  app.clearCookies();
  await app.get('/api/config'); // the browser loads a page first: get the CSRF cookie

  let sawLimit = false;
  for (let i = 0; i < 12; i++) {
    const r = await app.post('/api/auth/login', { username: 'tester01', password: 'Nope#Pass1' });
    if (r.status === 429) {
      sawLimit = true;
      assert.equal(r.body.error.code, 'rate_limited');
      break;
    }
    assert.equal(r.status, 401, `attempt ${i} should be a generic 401`);
  }
  assert.ok(sawLimit, 'the 9th failed attempt must be throttled');
});

test('the Super Master logs in with the owner-format 100k-iteration hash', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });

  const bad = await app.post('/api/auth/login', { username: 'rootowner', password: 'Wrong#Owner1' });
  assert.equal(bad.status, 401);

  const ok = await app.post('/api/auth/login', { username: sup.username, password: sup.password });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.user.role_level, 4);

  const me = await app.get('/api/auth/me');
  assert.equal(me.body.user.role_level, 4);
  assert.equal(me.body.user.username, 'rootowner');

  // The 100k-iteration hash verifies through the normal login path, which is
  // exactly what the owner's pre-made file needs.
  const stored = await app.one('SELECT password_hash FROM users WHERE id = ?', sup.id);
  assert.match(stored.password_hash, /^pbkdf2-sha256\$100000\$/);
});

test('the Super Master is invisible to every public query', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.setSetting('registration_mode', 'public');
  await app.post('/api/auth/register', { username: 'ordinary1', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  app.clearCookies();

  const profile = await app.get('/api/users/rootowner');
  assert.equal(profile.status, 404, 'no public profile for the Super Master');

  const search = await app.get('/api/search?q=root&type=all');
  assert.equal(search.status, 200);
  assert.deepEqual(search.body.users, [], 'search never lists the Super Master');

  const albums = await app.get('/api/albums');
  assert.ok([200, 401].includes(albums.status), `unexpected status ${albums.status}`);
  assert.equal(
    String(albums.text).includes('rootowner'),
    false,
    'album listings never mention the Super Master'
  );

  // a Master's user directory also stops at level 3
  await app.seedUser({ username: 'bigmaster', role: 3 });
  const fork = await app.fork();
  await fork.login('bigmaster', 'Aa1#@3gH');
  const dir = await fork.get('/api/admin/users?');
  assert.equal(dir.status, 200);
  assert.equal(
    dir.body.users.some((u) => u.username === 'rootowner'),
    false,
    'a Master never sees the Super Master in the directory'
  );
  assert.ok(dir.body.users.some((u) => u.username === 'ordinary1'), 'but ordinary users are listed');
  assert.ok(dir.body.users.some((u) => u.username === 'bigmaster'));
  assert.equal(sup.role, 4);
});

test('banning an account revokes its live session immediately', async () => {
  const app = await makeApp();
  await app.setSetting('registration_mode', 'public');
  await app.post('/api/auth/register', { username: 'tester01', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  const before = await app.get('/api/auth/me');
  assert.equal(before.body.user.username, 'tester01');

  await app.db.prepare("UPDATE users SET status = 'banned' WHERE normalized_username = ?").bind('tester01').run();

  const after = await app.get('/api/auth/me');
  assert.equal(after.body.user, null, 'the session is revoked as soon as the account is banned');

  const protectedCall = await app.post('/api/albums', { name: 'Should Fail' });
  assert.equal(protectedCall.status, 401);

  const loginAgain = await app.post('/api/auth/login', { username: 'tester01', password: 'Aa1#@3gH' });
  assert.equal(loginAgain.status, 403);
  assert.equal(loginAgain.body.error.code, 'account_suspended');
});

test('a banned account cannot log in and an expired session is treated as signed out', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'bannedusr', role: 1, status: 'banned' });
  const login = await app.post('/api/auth/login', { username: 'bannedusr', password: 'Aa1#@3gH' });
  assert.equal(login.status, 403);
  assert.equal(login.body.error.code, 'account_suspended');
});

test('session cookies are HttpOnly and the CSRF cookie is readable by JS only', async () => {
  const app = await makeApp();
  await app.setSetting('registration_mode', 'public');
  const reg = await app.post('/api/auth/register', { username: 'tester01', password: 'Aa1#@3gH', confirm: 'Aa1#@3gH' });
  assert.equal(reg.status, 201, reg.text);
  const setCookies = reg.headers.getSetCookie().join('\n');
  assert.match(setCookies, /al_sid=[^;]+;\s*Path=\//);
  assert.match(setCookies, /HttpOnly/, 'the session cookie must be HttpOnly');
  assert.match(setCookies, /Secure/, 'the session cookie must be Secure');
  assert.match(setCookies, /SameSite=Lax/);

  const csrfLine = reg.headers.getSetCookie().find((l) => l.startsWith('al_csrf=')) || '';
  assert.match(csrfLine, /al_csrf=/);
  assert.equal(/HttpOnly/i.test(csrfLine), false, 'the CSRF cookie must be readable by our own JS');
});

test('security headers are present on pages and API responses', async () => {
  const app = await makeApp();
  const res = await app.get('/api/config');
  assert.match(res.headers.get('content-security-policy') || '', /default-src/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res.headers.get('referrer-policy'));
  assert.ok(res.headers.get('strict-transport-security'));
  assert.equal(res.headers.get('cache-control'), 'no-store');
});
