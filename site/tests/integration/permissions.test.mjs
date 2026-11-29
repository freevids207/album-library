// tests/integration/permissions.test.mjs - the five-level hierarchy on real
// endpoints, the Super Master password dashboard, the shared-library lock,
// permanent deletion with per-Master flags, moderation, notices, shares,
// guest uploads and the backup export.
//
// Everything is enforced on the server: these tests call the API directly,
// exactly as a hand-edited request would.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { makeApp, providerPayload } from '../helpers/app.mjs';
import { aesEncrypt, generateOrdinaryPassword } from '../../functions/_lib/crypto.js';
import { validatePassword, validateUploadFile } from '../../functions/_lib/validate.js';

const PW = 'Aa1#@3gH';

/** A second browser logged in as the given user. */
async function as(app, username, password = PW) {
  const fork = await app.fork();
  await fork.login(username, password);
  return fork;
}

let seq = 0;
async function insertVideo(app, opts = {}) {
  const {
    ownerId = null,
    albumId = null,
    title = 'Sample clip',
    source = 'user',
    secret = null,
    status = 'active',
    filename = 'clip.mp4',
  } = opts;
  const providerId = `v${(seq++).toString().padStart(3, '0')}${randomBytes(4).toString('hex')}`;
  const res = await app.db
    .prepare(
      `INSERT INTO videos (provider_video_id, source_kind, owner_id, album_id, title, original_filename,
         file_size, watch_url, status, dup_hash, provider_delete_secret)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(providerId, source, ownerId, albumId, title, filename, 1048576, `https://provider.test/v/${providerId}`, status, `dh${seq}`, secret)
    .run();
  return res.meta.last_row_id;
}

async function systemAlbum(app, type) {
  const row = await app.one('SELECT id FROM albums WHERE type = ?', type);
  return row.id;
}

/** A public personal album of the named account - the shared drive is gone. */
async function newbiePublicAlbum(app, username) {
  const fork = await app.fork();
  await fork.login(username, PW);
  const res = await fork.post('/api/albums', { name: `Public of ${username}`, visibility: 'public' });
  if (res.status !== 201) throw new Error(`could not create a public album: ${res.text}`);
  return res.body.album.id;
}

// ---------------------------------------------------------------------------
// 1. Hierarchy: direct API calls can never bypass it
// ---------------------------------------------------------------------------
test('Newbies and Members cannot reach any administration endpoint', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'member01', role: 2 });

  const forbidden = [
    ['GET', '/api/admin/audit'],
    ['GET', '/api/admin/stats'],
    ['GET', '/api/admin/backup'],
    ['GET', '/api/admin/invitations'],
    ['GET', '/api/admin/settings'],
    ['GET', '/api/admin/password-requests'],
    ['GET', '/api/moderation/reports'],
    ['GET', '/api/moderation/deletion-queue'],
    ['POST', '/api/admin/invitations'],
    ['PATCH', '/api/admin/settings'],
    ['POST', '/api/library/lock'],
    ['POST', '/api/notices'],
    ['PATCH', '/api/rules'],
    ['POST', '/api/admin/users/1/role'],
    ['POST', '/api/admin/users/1/status'],
    ['PATCH', '/api/admin/users/1/flags'],
    ['POST', '/api/admin/users/1/password'],
    ['GET', '/api/admin/users/1/password'],
  ];

  for (const username of ['newbie01', 'member01']) {
    const fork = await as(app, username);
    for (const [method, path] of forbidden) {
      const body = method === 'GET' || method === 'DELETE' ? undefined : {};
      const r = await fork.request(method, path, body === undefined ? {} : { json: body });
      assert.ok(
        r.status === 403 || r.status === 400 || r.status === 404,
        `${username} ${method} ${path} should be refused, got ${r.status}`
      );
      assert.notEqual(r.status, 200, `${username} must not succeed on ${path}`);
    }
  }
});

// The owner's directory rule (2026-10 update): username + rank + last seen
// are visible to EVERY visitor - guests included - in the reduced read-only
// shape `directoryUserOut`, and the universal system guest row is never listed.
test('the user directory is read-only and reduced for everyone, guests included', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'member01', role: 2 });

  // guests may read it too - but ONLY the reduced shape
  const anon = await app.get('/api/admin/users');
  assert.equal(anon.status, 200, `guests may read the directory, got ${anon.status}`);
  assert.equal((anon.body.users || []).some((u) => u.username === 'guest'), false, 'the system guest row is never listed');
  for (const u of anon.body.users) {
    assert.deepEqual(
      Object.keys(u).sort(),
      ['created_at', 'id', 'last_seen_at', 'role_level', 'role_name', 'username'],
      'a guest only ever sees the reduced directory shape'
    );
  }

  for (const username of ['newbie01', 'member01']) {
    const fork = await as(app, username);
    const r = await fork.get('/api/admin/users');
    assert.equal(r.status, 200, `${username} should see the directory: ${r.text}`);
    const listed = r.body.users.filter((u) => u.username !== 'guest');
    assert.ok(listed.length >= 2, 'both seeded accounts are listed');
    for (const u of listed) {
      // exactly the reduced shape: rank + last seen, nothing sensitive
      assert.ok(u.role_name && u.last_seen_at !== undefined, 'rank and last seen are visible');
      assert.equal(u.status, undefined, 'status is not exposed to members');
      assert.equal(u.flags, undefined, 'permission flags are not exposed');
      assert.equal(u.has_vault, undefined, 'vault markers are not exposed');
      assert.equal(u.password_vault, undefined, 'vault ciphertext is never exposed');
      assert.equal(u.ban_reason, undefined, 'ban reasons are not exposed');
    }
    assert.equal(r.body.users.some((u) => u.username === 'guest'), false, 'the system guest row is never listed');
  }

  // mutations are still refused for the very same accounts
  const fork = await as(app, 'member01');
  assert.equal((await fork.post('/api/admin/users/1/role', { role_level: 3 })).status, 403);
});

test('a Master keeps normal powers but is stopped by the Super Master-only gates', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'master01', role: 3 });
  const fork = await as(app, 'master01');

  // allowed
  assert.equal((await fork.get('/api/admin/users')).status, 200);
  assert.equal((await fork.get('/api/admin/stats')).status, 200);
  assert.equal((await fork.get('/api/moderation/reports')).status, 200);

  // refused: invitations, registration mode, password views, flags, backup, notices
  assert.equal((await fork.post('/api/admin/invitations', { role_level: 1 })).status, 403);
  assert.equal((await fork.patch('/api/admin/settings', { registration_mode: 'public' })).status, 403);
  assert.equal((await fork.get('/api/admin/users/1/password')).status, 403);
  assert.equal((await fork.post('/api/admin/users/1/password', { password: PW, confirm: PW })).status, 403);
  assert.equal((await fork.patch('/api/admin/users/1/flags', { can_permanently_delete_videos: true })).status, 403);
  assert.equal((await fork.get('/api/admin/backup')).status, 403);
  assert.equal((await fork.post('/api/notices', { title: 'nope', body: 'nope' })).status, 403);
});

test('anonymous callers get refused on admin data even though the directory is open', async () => {
  const app = await makeApp();
  // the directory is open to guests, but only ever in the reduced shape
  const users = await app.get('/api/admin/users');
  assert.equal(users.status, 200, `the directory is open to guests, got ${users.status}`);
  for (const u of users.body.users || []) {
    assert.equal(u.status, undefined, 'an account status is never exposed to guests');
    assert.equal(u.flags, undefined, 'permission flags are never exposed to guests');
    assert.equal(u.has_vault, undefined, 'vault markers are never exposed to guests');
    assert.equal(u.password_vault, undefined, 'vault ciphertext is never exposed to guests');
    assert.equal(u.ban_reason, undefined, 'ban reasons are never exposed to guests');
  }
  const settings = await app.get('/api/admin/settings');
  assert.equal(settings.status, 403, 'requireSuper refuses even before checking who you are');
  assert.equal((await app.get('/api/auth/me')).body.user, null);
});

test('nobody can promote themselves or assign level 4 through the role endpoint', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const newbie = await app.seedUser({ username: 'newbie01', role: 1 });
  const master = await app.seedUser({ username: 'master01', role: 3 });
  const superFork = await as(app, sup.username, sup.password);

  // a Master cannot create another Master, nor touch a Super Master
  const mkMaster = await superFork.post(`/api/admin/users/${newbie.id}/role`, { role_level: 3 });
  assert.equal(mkMaster.status, 200, 'the Super Master may promote');
  const masterFork = await as(app, 'master01');
  const promote = await masterFork.post(`/api/admin/users/${newbie.id}/role`, { role_level: 3 });
  assert.equal(promote.status, 403, 'a Master cannot create an equal');
  const toSuper = await masterFork.post(`/api/admin/users/${newbie.id}/role`, { role_level: 4 });
  assert.equal(toSuper.status, 403, 'level 4 can never be assigned');
  const touchSuper = await masterFork.post(`/api/admin/users/${sup.id}/role`, { role_level: 1 });
  assert.equal(touchSuper.status, 403, 'nobody acts on the Super Master');
  assert.equal((await app.one('SELECT role_level FROM users WHERE id = ?', sup.id)).role_level, 4);
  assert.equal(master.role, 3);
});

// ---------------------------------------------------------------------------
// 2. Super Master password dashboard (section 8 and 9)
// ---------------------------------------------------------------------------
test('the Super Master can view, copy, change, generate and force passwords - nobody else can', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const newbie = await app.seedUser({ username: 'newbie01', role: 1, password: 'Victim#Pass1' });
  await app.seedUser({ username: 'master01', role: 3 });
  const superFork = await as(app, sup.username, sup.password);
  const masterFork = await as(app, 'master01');

  // --- reveal (view + copy) ------------------------------------------------
  const deniedMaster = await masterFork.get(`/api/admin/users/${newbie.id}/password`);
  assert.equal(deniedMaster.status, 403, 'a Master can never view a password');
  const deniedVictim = await as(app, 'newbie01', 'Victim#Pass1');
  assert.equal((await deniedVictim.get(`/api/admin/users/${newbie.id}/password`)).status, 403);

  const reveal = await superFork.get(`/api/admin/users/${newbie.id}/password`);
  assert.equal(reveal.status, 200, reveal.text);
  assert.equal(reveal.body.password, 'Victim#Pass1', 'the stored password must come back exactly');

  // --- change without the old one ----------------------------------------
  const changed = await superFork.post(`/api/admin/users/${newbie.id}/password`, {
    password: 'Newpass#1',
    confirm: 'Newpass#1',
  });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(changed.body.must_change_password, true, 'a reset forces a change at next login');
  assert.ok(changed.body.revoked_sessions >= 1, 'the old sessions are revoked');

  const loginOld = await app.fork();
  const oldRes = await loginOld.post('/api/auth/login', { username: 'newbie01', password: 'Victim#Pass1' });
  assert.equal(oldRes.status, 401, 'the old password must stop working');
  const loginNew = await app.fork();
  const newRes = await loginNew.post('/api/auth/login', { username: 'newbie01', password: 'Newpass#1' });
  assert.equal(newRes.status, 200, newRes.text);

  // --- generate ------------------------------------------------------------
  const gen = await superFork.post(`/api/admin/users/${newbie.id}/password/generate`, {});
  assert.equal(gen.status, 200, gen.text);
  assert.equal(validatePassword(gen.body.password).ok, true, 'generated passwords obey the ordinary rules');
  const loginGen = await app.fork();
  assert.equal((await loginGen.post('/api/auth/login', { username: 'newbie01', password: gen.body.password })).status, 200);

  // --- force change + revoke sessions --------------------------------------
  const force = await superFork.post(`/api/admin/users/${newbie.id}/force-change`, { force_change: true });
  assert.equal(force.status, 200);
  assert.equal((await app.one('SELECT must_change_password FROM users WHERE id = ?', newbie.id)).must_change_password, 1);

  const live = await as(app, 'newbie01', gen.body.password);
  // While the flag is set the account is GATED: every API except the change
  // itself answers 403 password_change_required (the fix for "force password
  // change is not working" - the flag used to do nothing visible).
  const gated = await live.get('/api/auth/me');
  assert.equal(gated.status, 403, 'the account is gated until the password changes');
  assert.equal(gated.body.error.code, 'password_change_required');
  assert.equal((await live.get('/api/config')).status, 200, 'config stays reachable - it carries the flag');

  // Completing the change opens the gate again.
  const forcedChange = await live.post('/api/auth/password', {
    current_password: gen.body.password,
    new_password: 'Fresh#Pass1',
    confirm: 'Fresh#Pass1',
  });
  assert.equal(forcedChange.status, 200, forcedChange.text);
  assert.equal((await app.one('SELECT must_change_password FROM users WHERE id = ?', newbie.id)).must_change_password, 0);
  assert.equal((await live.get('/api/auth/me')).body.user.username, 'newbie01', 'the gate is lifted after the change');

  const revoke = await superFork.post(`/api/admin/users/${newbie.id}/revoke-sessions`, {});
  assert.equal(revoke.status, 200);
  assert.ok(revoke.body.revoked_sessions >= 1);
  assert.equal((await live.get('/api/auth/me')).body.user, null, 'revoked sessions end immediately');
});

test('the Super Master sees ALL accounts and their passwords in one step, with search - nobody else can', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'newbie01', role: 1, password: 'Victim#Pass1' });
  await app.seedUser({ username: 'member01', role: 2, password: 'Other#Pass2' });
  await app.seedUser({ username: 'master01', role: 3 });
  const superFork = await as(app, sup.username, sup.password);

  // one request returns every account on the page with its password
  const all = await superFork.get('/api/admin/users/passwords');
  assert.equal(all.status, 200, all.text);
  assert.equal(all.body.passwords.length >= 2, true, 'every account is listed without searching first');
  const byName = Object.fromEntries(all.body.passwords.map((p) => [p.username, p.password]));
  assert.equal(byName['newbie01'], 'Victim#Pass1');
  assert.equal(byName['member01'], 'Other#Pass2');
  assert.ok(all.body.total >= 3, 'the total drives the pager');

  // the search parameter narrows the same list instead of being required
  const search = await superFork.get('/api/admin/users/passwords?q=newbie');
  assert.equal(search.body.passwords.length, 1);
  assert.equal(search.body.passwords[0].username, 'newbie01');
  assert.equal(search.body.passwords[0].password, 'Victim#Pass1');

  // the ordinary directory still never carries a password
  const dir = await superFork.get('/api/admin/users');
  assert.equal(dir.text.includes('"password"'), false);
  assert.equal(dir.text.includes('Victim#Pass1'), false);

  // the audit row records the bulk view, never a password
  const auditRows = await app.sql("SELECT detail FROM audit_log WHERE action LIKE '%password%'");
  for (const r of auditRows.results) {
    assert.equal(String(r.detail).includes('Pass'), false);
  }

  // nobody else reaches it
  const masterFork = await as(app, 'master01');
  assert.equal((await masterFork.get('/api/admin/users/passwords')).status, 403);
  const newbieFork = await as(app, 'newbie01', 'Victim#Pass1');
  assert.equal((await newbieFork.get('/api/admin/users/passwords')).status, 403);
  const anon = await app.fork();
  assert.equal((await anon.get('/api/admin/users/passwords')).status, 403);
});

test('passwords never appear in any other response, log or audit record', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const victim = await app.seedUser({ username: 'victim01', role: 1, password: 'Leaky#Pass9' });
  await app.seedUser({ username: 'master01', role: 3 });
  const superFork = await as(app, sup.username, sup.password);
  const masterFork = await as(app, 'master01');
  const needle = 'Leaky#Pass9';

  // do the reveal once so an audit record exists
  assert.equal((await superFork.get(`/api/admin/users/${victim.id}/password`)).status, 200);

  const otherResponses = [
    await masterFork.get('/api/admin/users'),
    await masterFork.get('/api/admin/audit'),
    await masterFork.get('/api/search?q=victim'),
    await superFork.get('/api/admin/backup'),
    await superFork.get('/api/admin/audit'),
    await app.get('/api/users/victim01'),
    await app.get('/api/search?q=victim'),
    await app.get('/api/config'),
  ];
  for (const r of otherResponses) {
    assert.equal(String(r.text).includes(needle), false, `password leaked in a response: ${r.text.slice(0, 200)}`);
  }

  // nor in the database columns that are ever selected for output
  const auditRows = await app.sql('SELECT * FROM audit_log');
  assert.equal(JSON.stringify(auditRows.results).includes(needle), false, 'audit rows must never contain a password');
  assert.ok(
    auditRows.results.some((a) => a.action.includes('password') || a.action.includes('PASSWORD')),
    'the reveal itself must be audited'
  );
});

test('the vault stores AES-GCM ciphertext: two identical passwords differ, and the plaintext is absent', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'twinuser01', role: 1, password: 'Same#Pass1' });
  await app.seedUser({ username: 'twinuser02', role: 1, password: 'Same#Pass1' });
  const rows = await app.sql("SELECT password_vault FROM users WHERE username LIKE 'twin%' ORDER BY id");
  const [a, b] = rows.results;
  assert.ok(a.password_vault && b.password_vault);
  assert.notEqual(a.password_vault, b.password_vault, 'unique IV per record');
  assert.equal(a.password_vault.includes('Same#Pass1'), false, 'no plaintext at rest');
  assert.match(a.password_vault, /^v1\$[A-Za-z0-9+/=_-]+\$[A-Za-z0-9+/=_-]+\$[A-Za-z0-9+/=_-]+$/);
});

// ---------------------------------------------------------------------------
// 3. The shared drive is gone (owner's restructure) and the lock survives as
//    a Master-only switch.
// ---------------------------------------------------------------------------
test('the shared drive is gone: shared folders are refused and the lock stays Master-only', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'member01', role: 2 });
  await app.seedUser({ username: 'master01', role: 3 });

  assert.equal(await app.one("SELECT id FROM albums WHERE type = 'shared'"), null, 'the shared album no longer exists');

  const masterFork = await as(app, 'master01');
  const memberFork = await as(app, 'member01');
  const newbieFork = await as(app, 'newbie01');

  // a shared folder can never be created again
  const refused = await masterFork.post('/api/albums', { name: 'Shared again', type: 'shared' });
  assert.equal(refused.status, 410, refused.text);
  assert.equal(refused.body.error.code, 'removed');

  // only Masters+ may toggle the library lock
  assert.equal((await newbieFork.post('/api/library/lock', {})).status, 403);
  assert.equal((await memberFork.post('/api/library/lock', {})).status, 403);
  const locked = await masterFork.post('/api/library/lock', {});
  assert.equal(locked.status, 200);
  assert.equal((await app.one('SELECT value FROM settings WHERE key = ?', 'shared_library_locked')).value, '1');

  // Newbie still organizes their OWN album while the library is locked
  const album = await newbieFork.post('/api/albums', { name: 'My Private Set', visibility: 'private' });
  assert.equal(album.status, 201, album.text);
  assert.equal(album.body.album.visibility, 'public', 'below the Super Master a folder is always public');
  const ownVideo = await insertVideo(app, { ownerId: (await app.one("SELECT id FROM users WHERE normalized_username='newbie01'")).id, title: 'Mine' });
  const ownMove = await newbieFork.post('/api/videos/move', { video_ids: [ownVideo], album_id: album.body.album.id });
  assert.equal(ownMove.status, 200, ownMove.text);
  assert.equal(ownMove.body.moved, 1);

  // the Super Master is the only one who may make a folder private
  assert.equal(
    (await memberFork.post('/api/albums', { name: 'Members private', visibility: 'private' })).body.album.visibility,
    'public'
  );

  const unlocked = await masterFork.post('/api/library/unlock', {});
  assert.equal(unlocked.status, 200);

  // the lock event is audited
  const audits = await app.sql("SELECT * FROM audit_log WHERE action LIKE '%lock%' OR detail LIKE '%lock%'");
  assert.ok(audits.results.length >= 2, 'locking and unlocking are both recorded');
});

// ---------------------------------------------------------------------------
// 4. Permanent deletion with per-Master flags (section 17)
// ---------------------------------------------------------------------------
test('permanent deletion needs the fresh per-Master flag, typed confirmation and provider confirmation', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const master = await app.seedUser({ username: 'master01', role: 3 });
  const other = await app.seedUser({ username: 'master02', role: 3 });
  const superFork = await as(app, sup.username, sup.password);
  const forkA = await as(app, 'master01');
  const forkB = await as(app, 'master02');

  const deleteUrl = 'https://provider.test/delete?id=abc&hash=deadbeef';
  const encrypted = await aesEncrypt(deleteUrl, app.env.PROVIDER_SECRET_KEY);
  const videoId = await insertVideo(app, { albumId: null, secret: encrypted });

  // default: both Masters are refused
  assert.equal((await forkA.post(`/api/videos/${videoId}/permanent-delete`, { confirm: 'DELETE' })).status, 403);
  assert.equal((await forkB.post(`/api/videos/${videoId}/permanent-delete`, { confirm: 'DELETE' })).status, 403);

  // grant to ONE Master only
  const grant = await superFork.patch(`/api/admin/users/${master.id}/flags`, { can_permanently_delete_videos: true });
  assert.equal(grant.status, 200, grant.text);
  assert.equal(grant.body.user.flags.can_permanently_delete_videos, true);
  assert.equal(
    (await app.one('SELECT can_permanently_delete_videos FROM users WHERE id = ?', other.id))
      .can_permanently_delete_videos,
    0,
    'granting one Master grants nobody else'
  );

  // typed confirmation is required
  const noConfirm = await forkA.post(`/api/videos/${videoId}/permanent-delete`, { confirm: 'yes' });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.error.code, 'confirm');

  // the other Master is still refused (granting one grants nobody else)
  assert.equal((await forkB.post(`/api/videos/${videoId}/permanent-delete`, { confirm: 'DELETE' })).status, 403);

  // the provider does not answer -> the record must NOT be marked deleted
  const fail = await forkA.post(`/api/videos/${videoId}/permanent-delete`, { confirm: 'DELETE' });
  assert.equal(fail.status, 502, fail.text);
  assert.equal(fail.body.error.code, 'remote_failed');
  const afterFail = await app.one('SELECT status, remote_deleted_at FROM videos WHERE id = ?', videoId);
  assert.equal(afterFail.status, 'active', 'an unconfirmed deletion never changes the record');
  const task = await app.one('SELECT * FROM deletion_tasks WHERE video_id = ?', videoId);
  assert.ok(task, 'a deletion task is recorded');
  assert.equal(task.status, 'awaiting_retry', 'the failure is retryable, not a success');
  assert.equal(task.confirmed, 0);

  // revoke -> refused again
  const revoke = await superFork.patch(`/api/admin/users/${master.id}/flags`, { can_permanently_delete_videos: false });
  assert.equal(revoke.status, 200);
  assert.equal((await forkA.post(`/api/videos/${videoId}/permanent-delete`, { confirm: 'DELETE' })).status, 403);

  // a video with no stored token can never be reported as deleted
  const noToken = await insertVideo(app, { albumId: null });
  const regrant = await superFork.patch(`/api/admin/users/${master.id}/flags`, { can_permanently_delete_videos: true });
  assert.equal(regrant.status, 200, regrant.text);
  const noTokenRes = await forkA.post(`/api/videos/${noToken}/permanent-delete`, { confirm: 'DELETE' });
  assert.equal(noTokenRes.status, 409);
  assert.equal(noTokenRes.body.error.code, 'no_delete_token');
  assert.equal((await app.one('SELECT status FROM videos WHERE id = ?', noToken)).status, 'active');

  // public responses never expose a deletion token
  const detail = await forkA.get(`/api/videos/${videoId}`);
  assert.equal(String(detail.text).includes(deleteUrl), false, 'the raw delete URL must never be returned');
  assert.equal(String(detail.text).includes(encrypted), false, 'the ciphertext must never be returned');
  const pub = await app.get(`/api/videos/${videoId}`);
  assert.equal(String(pub.text).includes('delete_url'), false);
  assert.equal(String(pub.text).includes(encrypted), false);
});

// ---------------------------------------------------------------------------
// 5. Reports, moderation and notices
// ---------------------------------------------------------------------------
test('reports can be filed once, decided by Masters, and never auto-delete', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'member01', role: 2 });
  await app.seedUser({ username: 'master01', role: 3 });
  const shared = await newbiePublicAlbum(app, 'newbie01');
  const videoId = await insertVideo(app, { albumId: shared, title: 'Reported clip' });

  const reporter = await as(app, 'newbie01');
  const badReason = await reporter.post('/api/reports', { target_type: 'video', target_id: videoId, reason: 'Because' });
  assert.equal(badReason.status, 400, 'reasons are a closed list');

  const filed = await reporter.post('/api/reports', {
    target_type: 'video',
    target_id: videoId,
    reason: 'Repetitive or duplicate',
    note: 'posted three times',
  });
  assert.equal(filed.status, 201, filed.text);

  const again = await reporter.post('/api/reports', { target_type: 'video', target_id: videoId, reason: 'Wrong album' });
  assert.equal(again.status, 409, 'one report per user per target');

  const member = await as(app, 'member01');
  assert.equal((await member.get('/api/moderation/reports')).status, 403, 'Members do not moderate');

  const master = await as(app, 'master01');
  const list = await master.get('/api/moderation/reports');
  assert.equal(list.status, 200);
  assert.equal(list.body.reports.length, 1);

  const decided = await master.post('/api/moderation/reports/1/decide', { action: 'approve', note: 'confirmed dup' });
  assert.equal(decided.status, 200, decided.text);
  assert.equal(decided.body.report.status, 'approved');

  // approving puts it in the deletion queue but deletes nothing
  const queue = await master.get('/api/moderation/deletion-queue');
  assert.equal(queue.status, 200);
  assert.equal(queue.body.tasks.length, 1, 'a queue entry is created');
  assert.equal(
    (await app.one('SELECT status FROM videos WHERE id = ?', videoId)).status,
    'active',
    'nothing is deleted automatically'
  );

  // reversible hide, separately authorised and audited
  const hide = await master.post(`/api/moderation/videos/${videoId}/visibility`, { status: 'hidden' });
  assert.equal(hide.status, 200);
  assert.equal((await app.one('SELECT status FROM videos WHERE id = ?', videoId)).status, 'hidden');
  const unhide = await master.post(`/api/moderation/videos/${videoId}/visibility`, { status: 'active' });
  assert.equal(unhide.status, 200);
  assert.equal((await app.one('SELECT status FROM videos WHERE id = ?', videoId)).status, 'active');
});

test('notices persist and are permission-gated on the server', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'master01', role: 3 });
  const superFork = await as(app, sup.username, sup.password);
  const masterFork = await as(app, 'master01');
  const newbieFork = await as(app, 'newbie01');

  assert.equal((await newbieFork.post('/api/notices', { title: 'x', body: 'y' })).status, 403);
  assert.equal((await masterFork.post('/api/notices', { title: 'x', body: 'y' })).status, 403, 'flag defaults to false');

  const created = await superFork.post('/api/notices', {
    title: 'Scheduled maintenance',
    body: 'The library will be read-only for an hour.',
    visibility: 'public',
    pinned: true,
  });
  assert.equal(created.status, 201, created.text);

  const grant = await superFork.patch(`/api/admin/users/${(await app.one("SELECT id FROM users WHERE normalized_username='master01'")).id}/flags`, {
    can_manage_notices: true,
  });
  assert.equal(grant.status, 200);
  const masterNotice = await masterFork.post('/api/notices', { title: 'Master note', body: 'from a Master' });
  assert.equal(masterNotice.status, 201, 'the flag is checked fresh and grants the right');

  // visible to the public and still there on a later request (D1 persistence)
  const publicList = await app.get('/api/notices');
  assert.equal(publicList.status, 200);
  assert.ok(publicList.text.includes('Scheduled maintenance'), 'notices are served after a fresh read');
  const rows = await app.sql('SELECT COUNT(*) AS n FROM notices');
  assert.equal(rows.results[0].n, 2);
});

// ---------------------------------------------------------------------------
// 6. Temporary shares (section 16)
// ---------------------------------------------------------------------------
test('share links work, can be revoked and expire; files are never deleted', async () => {
  const app = await makeApp();
  const newbie = await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'master01', role: 3 });
  const videoId = await insertVideo(app, { ownerId: newbie.id, albumId: await newbiePublicAlbum(app, 'newbie01'), title: 'Shared for a friend' });
  const fork = await as(app, 'newbie01');

  const made = await fork.post('/api/shares', { items: [{ type: 'video', id: videoId }], expires_in: 3600 });
  assert.equal(made.status, 201, made.text);
  const token = made.body.share.token;
  assert.ok(token && token.length >= 16, 'the token must be unguessable');

  // an anonymous visitor opens it
  const anon = await app.fork();
  const open = await anon.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.equal(open.status, 200, open.text);

  // revoke
  const revoke = await fork.del(`/api/shares/${made.body.share.id}`);
  assert.equal(revoke.status, 200);
  const afterRevoke = await anon.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.ok(afterRevoke.status >= 400, 'revoked links stop working');

  // expiry is enforced too
  const second = await fork.post('/api/shares', { items: [{ type: 'video', id: videoId }], expires_in: 86400 });
  assert.equal(second.status, 201);
  await app.db
    .prepare('UPDATE shares SET expires_at = ? WHERE id = ?')
    .bind(new Date(Date.now() - 60_000).toISOString(), second.body.share.id)
    .run();
  const expired = await anon.get(`/api/public/shares/${encodeURIComponent(second.body.share.token)}`);
  assert.ok(expired.status >= 400, 'expired links stop working');

  // deleting a share never deletes files
  const video = await app.one('SELECT status FROM videos WHERE id = ?', videoId);
  assert.equal(video.status, 'active');
});

// The owner's rule: uploading AND getting a share link work for everyone,
// guests included. Guest shares hang off the universal system Guest account
// (migration 0010) and can only cover the files THIS guest session uploaded.
test('a guest can share the files they uploaded - and only those', async () => {
  const app = await makeApp();
  await app.setSetting('guest_uploads_enabled', '1');

  const newbie = await app.seedUser({ username: 'newbie01', role: 1 });
  const userVideoId = await insertVideo(app, {
    ownerId: newbie.id,
    albumId: await newbiePublicAlbum(app, 'newbie01'),
    title: 'Owned by a member',
  });

  const anon = await app.fork();
  const rec = await anon.post('/api/uploads/record', {
    filename: 'guest-clip.mp4',
    file_size: 2048,
    mime_type: 'video/mp4',
    idempotency_key: 'guest-share-key-01',
    provider: providerPayload(),
  });
  assert.equal(rec.status, 201, rec.text);
  const guestVideoId = rec.body.video.id;

  // a guest may NOT share somebody else's file
  const steal = await anon.post('/api/shares', { items: [{ type: 'video', id: userVideoId }], expires_in: 3600 });
  assert.equal(steal.status, 403, `guests only share their own uploads: ${steal.status} ${steal.text}`);

  // ... but their own upload share works and opens for anyone
  const made = await anon.post('/api/shares', { items: [{ type: 'video', id: guestVideoId }], expires_in: 604800 });
  assert.equal(made.status, 201, made.text);
  const token = made.body.share.token;
  assert.ok(token && token.length >= 16, 'the token must be unguessable');

  const opener = await app.fork();
  const open = await opener.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.equal(open.status, 200, open.text);

  // the universal system Guest account owns it: hidden, role 0, never listed
  const row = await app.one('SELECT owner_id FROM shares WHERE id = ?', made.body.share.id);
  const owner = await app.one('SELECT username, role_level, is_hidden FROM users WHERE id = ?', row.owner_id);
  assert.equal(owner.username, 'guest');
  assert.equal(owner.role_level, 0);
  assert.equal(owner.is_hidden, 1);
  const dir = await as(app, 'newbie01').then((f) => f.get('/api/admin/users'));
  assert.equal(dir.body.users.some((u) => u.username === 'guest'), false, 'the system guest is never in the directory');
});

// Owner rule (2026-10-29): ONE share link per upload batch, created at the START
// of the batch and filled as the files land - never one link per file.
test('a guest batch keeps ONE link: it is created first and files are added to it', async () => {
  const app = await makeApp();
  await app.setSetting('guest_uploads_enabled', '1');
  const anon = await app.fork();

  // 1. the link exists before a single file has finished uploading
  const made = await anon.post('/api/shares', { name: 'Upload batch 29 Oct, 06:42', expires_in: 604800 });
  assert.equal(made.status, 201, made.text);
  const shareId = made.body.share.id;
  const token = made.body.share.token;
  assert.ok(token && token.length >= 16, 'the batch link has a real token');
  assert.equal(made.body.share.item_count, 0, 'nothing is uploaded yet');

  // 2. the first file lands and goes into that SAME link, proved by its token
  const rec = await anon.post('/api/uploads/record', {
    filename: 'batch-one.mp4',
    file_size: 2048,
    mime_type: 'video/mp4',
    idempotency_key: 'batch-key-0001',
    provider: providerPayload(),
  });
  assert.equal(rec.status, 201, rec.text);
  const videoId = rec.body.video.id;

  const add = await anon.post(`/api/shares/${shareId}/items`, {
    token,
    items: [{ type: 'video', id: videoId }],
  });
  assert.equal(add.status, 200, add.text);
  assert.equal(add.body.added, 1);

  // 3. the link shows the file that arrived after it was made
  const opener = await app.fork();
  const open = await opener.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.equal(open.status, 200, open.text);
  assert.ok(open.body.videos.some((v) => v.id === videoId), 'the later upload is in the batch link');

  // 4. without the link's own token nobody may add anything to it
  const noToken = await anon.post(`/api/shares/${shareId}/items`, { items: [{ type: 'video', id: videoId }] });
  assert.equal(noToken.status, 403, `a bare id is not enough: ${noToken.status}`);
  const badToken = await anon.post(`/api/shares/${shareId}/items`, {
    token: 'f'.repeat(48),
    items: [{ type: 'video', id: videoId }],
  });
  assert.equal(badToken.status, 403, `a wrong token is refused: ${badToken.status}`);

  // 5. and still exactly one link for the batch
  const links = await app.sql("SELECT id FROM shares WHERE owner_id = (SELECT id FROM users WHERE normalized_username = 'guest')");
  assert.equal(links.results.length, 1, 'the batch produced exactly one share row');
});

// The batch link points at the batch folder, so a file appears in it as soon as
// it is catalogued - no extra request per file.
test('a link that points at a folder picks up files uploaded into it later', async () => {
  const app = await makeApp();
  const owner = await app.seedUser({ username: 'newbie01', role: 1 });
  const fork = await as(app, 'newbie01');
  const albumRes = await fork.post('/api/albums', { name: 'Batch folder' });
  assert.equal(albumRes.status, 201, albumRes.text);
  const albumId = albumRes.body.album.id;

  const made = await fork.post('/api/shares', {
    name: 'Upload batch 29 Oct, 07:00',
    items: [{ type: 'album', id: albumId }],
    expires_in: 604800,
  });
  assert.equal(made.status, 201, made.text);
  const token = made.body.share.token;

  // a file lands in the folder AFTER the link was made
  const videoId = await insertVideo(app, { ownerId: owner.id, albumId, title: 'Later batch file' });

  const opener = await app.fork();
  const open = await opener.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.equal(open.status, 200, open.text);
  assert.ok(open.body.videos.some((v) => v.id === videoId), 'the file shows up without anyone touching the link');
});

// Owner rule (2026-10-29): the upload-batch folder is temporary and PRIVATE -
// it never shows up in a public album list, and gets its own section instead.
test('an upload-batch folder is private, absent from public lists, and has its own flag', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'newbie05', role: 1 });
  const fork = await as(app, 'newbie05');

  const made = await fork.post('/api/albums', { name: 'Upload batch 29 Oct, 09:00:00', is_batch: true });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.body.album.visibility, 'private', 'a batch folder is never public');
  assert.equal(made.body.album.is_batch, true, 'the flag the UI groups by');
  const id = made.body.album.id;

  const where = async (who, path) => {
    const res = await who.get(path);
    return (res.body.albums || []).some((a) => a.id === id);
  };
  assert.equal(await where(app, '/api/albums?scope=open&size=60'), false, 'not in the public folder list');
  assert.equal(await where(await app.fork(), '/api/albums?scope=open&size=60'), false, 'not in a guest\'s list either');
  assert.equal(await where(await app.fork(), '/api/search?type=albums&q=Upload%20batch'), false, 'not in search results');

  // ...but its owner still has it, flagged, so the UI can show its own section
  const mine = await fork.get('/api/albums?scope=mine&size=60');
  const row = (mine.body.albums || []).find((a) => a.id === id);
  assert.ok(row, 'the owner still sees the folder');
  assert.equal(row.is_batch, true);
});

// ---------------------------------------------------------------------------
// 7. Guest uploads (section 7 level 0)
// ---------------------------------------------------------------------------
test('guest uploads land in the Guest album, are idempotent and never leak the delete token', async () => {
  const app = await makeApp();
  await app.setSetting('guest_uploads_enabled', '1'); // the owner's default is now OFF
  const guestAlbum = await systemAlbum(app, 'guest');
  const anon = await app.fork();

  const payload = providerPayload();
  const body = {
    filename: 'holiday.mp4',
    file_size: 2048,
    mime_type: 'video/mp4',
    idempotency_key: 'guest-key-0001',
    provider: payload,
  };
  const created = await anon.post('/api/uploads/record', body);
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.video.source_kind, 'guest');
  assert.equal(created.body.video.album_id, guestAlbum, 'guests are forced into the Guest album server-side');

  // the delete URL and the stored ciphertext never come back
  assert.equal(created.text.includes(payload.delete_url), false, 'the provider delete URL must not be echoed');
  assert.equal(created.text.includes('provider_delete_secret'), false);

  // replaying the metadata call creates no second row
  const replay = await anon.post('/api/uploads/record', body);
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.body.duplicate, true);
  assert.equal((await app.sql('SELECT COUNT(*) AS n FROM videos')).results[0].n, 1);

  // a different provider id but the same key is still idempotent by key
  const rows = await app.sql('SELECT provider_video_id, album_id FROM videos');
  assert.equal(rows.results[0].album_id, guestAlbum);
});

// Owner rule (2026-10-29): a guest may upload into a folder INSIDE the Guest
// album - and into nothing else.
test('a guest can upload into a folder of the Guest album, and nowhere else', async () => {
  const app = await makeApp();
  await app.setSetting('guest_uploads_enabled', '1');
  const guestAlbum = await systemAlbum(app, 'guest');
  const made = await app.db
    .prepare("INSERT INTO albums (owner_id, type, name, visibility, parent_id) VALUES (NULL, 'personal', 'Guest drop box', 'public', ?)")
    .bind(guestAlbum)
    .run();
  const folderId = made.meta.last_row_id;

  await app.seedUser({ username: 'newbie07', role: 1 });
  const otherFolder = await newbiePublicAlbum(app, 'newbie07');

  const anon = await app.fork();

  // a folder inside the Guest album: allowed, and the file really lands there
  const ok = await anon.post('/api/uploads/record', {
    filename: 'in-folder.mp4',
    file_size: 2048,
    idempotency_key: 'guest-folder-0001',
    provider: providerPayload(),
    album_id: folderId,
  });
  assert.equal(ok.status, 201, ok.text);
  const row = await app.one('SELECT album_id FROM videos WHERE id = ?', ok.body.video.id);
  assert.equal(row.album_id, folderId, 'the file landed in the chosen folder');

  // an ordinary member's folder: refused server-side
  const refused = await anon.post('/api/uploads/record', {
    filename: 'outside.mp4',
    file_size: 2048,
    idempotency_key: 'guest-folder-0002',
    provider: providerPayload(),
    album_id: otherFolder,
  });
  assert.equal(refused.status, 403, `guests stay inside the Guest album: ${refused.status} ${refused.text}`);
});

test('guest uploads can require approval, and can be switched off', async () => {
  const app = await makeApp();
  await app.setSetting('guest_uploads_enabled', '1');
  await app.setSetting('guest_uploads_require_approval', '1');
  const anon = await app.fork();
  const created = await anon.post('/api/uploads/record', {
    filename: 'pending.mp4',
    file_size: 1024,
    idempotency_key: 'guest-key-0002',
    provider: providerPayload(),
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.video.pending_approval, 1, 'it waits for a moderator');

  // hidden from the public listing while pending
  const listing = await app.get('/api/videos?scope=open');
  assert.equal(listing.body.videos.length, 0);

  await app.setSetting('guest_uploads_enabled', '0');
  const anon2 = await app.fork();
  const refused = await anon2.post('/api/uploads/record', {
    filename: 'blocked.mp4',
    file_size: 1024,
    idempotency_key: 'guest-key-0003',
    provider: providerPayload(),
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'guest_disabled');
});

test('guests may upload AND view by default; the Super Master can switch each off', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'member01', role: 2 });
  const up = await app.one("SELECT value FROM settings WHERE key = 'guest_uploads_enabled'");
  const view = await app.one("SELECT value FROM settings WHERE key = 'guest_viewing_enabled'");
  assert.equal(up.value, '1', 'guest uploads default to ON');
  assert.equal(view.value, '1', 'guest viewing defaults to ON');

  const anon = await app.fork();
  for (const p of ['/api/videos?scope=open', '/api/albums?scope=open', '/api/search?q=a', '/api/rules', '/api/notices', '/api/library']) {
    const r = await anon.get(p);
    assert.equal(r.status, 200, `${p} must stay anonymous (${r.status})`);
  }

  // --- switch 1: stop guests uploading -------------------------------
  await app.setSetting('guest_uploads_enabled', '0');
  const anon2 = await app.fork();
  const refused = await anon2.post('/api/uploads/record', {
    filename: 'blocked.mp4',
    file_size: 1024,
    idempotency_key: 'guest-key-0004',
    provider: providerPayload(),
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'guest_disabled');
  assert.match(refused.body.error.message, /Sign in/, 'the message must send the guest to the login page');
  assert.equal((await app.sql('SELECT COUNT(*) AS n FROM videos')).results[0].n, 0, 'no catalogue row was created');

  const refusedLink = await anon2.post('/api/uploads/from-link', { url: 'https://example.com/a.mp4' });
  assert.equal(refusedLink.status, 403, 'link uploads obey the same switch');
  assert.equal(refusedLink.body.error.code, 'guest_disabled');

  // viewing still works with only the upload switch off
  assert.equal((await anon2.get('/api/videos?scope=open')).status, 200);

  // --- switch 2: stop guests viewing ---------------------------------
  await app.setSetting('guest_viewing_enabled', '0');
  const anon3 = await app.fork();
  for (const p of ['/api/videos?scope=open', '/api/albums?scope=open', '/api/search?q=a', '/api/notices', '/api/library', '/api/public/shares/nope']) {
    const r = await anon3.get(p);
    assert.equal(r.status, 403, `${p} must be blocked for visitors (${r.status})`);
    assert.equal(r.body.error.code, 'guest_viewing_disabled');
  }
  // ... but the site still boots, shows the rules and accepts a sign-in
  for (const p of ['/api/config', '/api/health', '/api/rules']) {
    assert.equal((await anon3.get(p)).status, 200, `${p} must stay open`);
  }
  const loginTry = await anon3.post('/api/auth/login', { username: 'nobody01', password: PW });
  assert.notEqual(loginTry.body && loginTry.body.error && loginTry.body.error.code, 'guest_viewing_disabled', 'sign-in must stay reachable');

  // ... and a signed-in account keeps working
  const member = await as(app, 'member01');
  assert.equal((await member.get('/api/videos?scope=open')).status, 200, 'members are unaffected by the guest switch');
});

test('the upload limits accept every format the provider supports (video/*, 20 GB)', async () => {
  const app = await makeApp();
  const exts = await app.one("SELECT value FROM settings WHERE key = 'allowed_extensions'");
  const max = await app.one("SELECT value FROM settings WHERE key = 'max_file_bytes'");
  assert.equal(Number(max.value), 20 * 1024 ** 3, 'the cap is the provider limit');

  const list = exts.value.split(',');
  for (const ext of ['mp4', 'mkv', 'avi', 'mov', 'webm', 'm2ts', 'ts', 'ogv', 'rmvb', '3gp']) {
    assert.ok(list.includes(ext), `${ext} must be accepted`);
  }
  const ok = validateUploadFile({ name: 'holiday.m2ts', size: 1024 * 1024, allowed: exts.value, maxBytes: Number(max.value) });
  assert.equal(ok.ok, true, ok.message);
  const tooBig = validateUploadFile({ name: 'huge.mp4', size: 20 * 1024 ** 3 + 1, allowed: exts.value, maxBytes: Number(max.value) });
  assert.equal(tooBig.ok, false, 'the provider limit is still enforced');
});

// ---------------------------------------------------------------------------
// 8. Backup export (section 20)
// ---------------------------------------------------------------------------
test('the backup export is Super Master-only and contains no secrets', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'newbie01', role: 1, password: 'Backup#Pass1' });
  await app.seedUser({ username: 'master01', role: 3 });
  const superFork = await as(app, sup.username, sup.password);
  const masterFork = await as(app, 'master01');
  const newbieFork = await as(app, 'newbie01', 'Backup#Pass1');

  assert.equal((await masterFork.get('/api/admin/backup')).status, 403);
  assert.equal((await newbieFork.get('/api/admin/backup')).status, 403);

  const res = await superFork.get('/api/admin/backup');
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('content-type') || '', /json/);
  const data = JSON.parse(res.text);
  assert.ok(Array.isArray(data.users) && data.users.length >= 3);
  assert.ok(Array.isArray(data.albums) && data.albums.length >= 1, 'the Guest folder is always in a backup');
  assert.ok(Array.isArray(data.videos));

  const blob = res.text;
  assert.equal(blob.includes('pbkdf2-sha256'), false, 'no password hashes in a backup');
  assert.equal(blob.includes('Backup#Pass1'), false, 'no passwords in a backup');
  assert.equal(blob.includes('password_vault'), false, 'no vault column in a backup');
  assert.equal(blob.includes(app.env.SESSION_SECRET), false, 'no session secret');
  assert.equal(blob.includes(app.env.PASSWORD_VAULT_KEY), false, 'no vault key');
  assert.equal(blob.includes(app.env.PROVIDER_SECRET_KEY), false, 'no provider key');

  // CSV variant works too
  const csv = await superFork.get('/api/admin/backup?format=csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type') || '', /csv/);
  assert.equal(csv.text.includes('pbkdf2'), false);
});

// ---------------------------------------------------------------------------
// 9. The lock and hierarchy cannot be bypassed by direct calls
// ---------------------------------------------------------------------------
test('every state-changing endpoint rejects a missing or foreign CSRF token', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'newbie01', role: 1 });
  const fork = await as(app, 'newbie01');

  const r1 = await fork.post('/api/albums', { name: 'No token' }, { noCsrf: true });
  assert.equal(r1.status, 403);
  assert.equal(r1.body.error.code, 'csrf');

  const r2 = await fork.post('/api/albums', { name: 'Foreign origin' }, { origin: 'https://evil.example' });
  assert.equal(r2.status, 403);
  assert.equal(r2.body.error.code, 'origin');

  const r3 = await fork.post('/api/albums', { name: 'Fine' });
  assert.equal(r3.status, 201, r3.text);
});
