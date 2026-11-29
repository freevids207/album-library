// tests/integration/account.test.mjs - the owner's third-round requests:
//   * a member may delete their OWN account and every download keeps working,
//   * the People tab is a member directory (online first) and guests never see
//     a rank or a presence,
//   * the Super Master's report carries the last-7/30-day numbers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { makeApp } from '../helpers/app.mjs';

const PW = 'Aa1#@3gH';

let seq = 0;
async function insertVideo(app, { ownerId = null, albumId = null, title = 'Clip' } = {}) {
  const providerId = `v${(seq++).toString().padStart(3, '0')}${randomBytes(4).toString('hex')}`;
  const res = await app.db
    .prepare(
      `INSERT INTO videos (provider_video_id, source_kind, owner_id, album_id, title, original_filename,
         file_size, watch_url, status, dup_hash, link_token)
       VALUES (?, 'user', ?, ?, ?, 'clip.mp4', 1048576, ?, 'active', ?, ?)`
    )
    .bind(providerId, ownerId, albumId, title, `https://provider.test/v/${providerId}`, `dh${seq}`, randomBytes(10).toString('hex'))
    .run();
  return res.meta.last_row_id;
}

// ---------------------------------------------------------------------------
// 1. Delete my own account - files and links survive
// ---------------------------------------------------------------------------
test('a member can delete their own account and every download keeps working', async () => {
  const app = await makeApp();
  const newbie = await app.seedUser({ username: 'newbie01', role: 1 });

  // an unorganised upload of theirs: this is the case that must be rehomed
  const videoId = await insertVideo(app, { ownerId: newbie.id, albumId: null, title: 'Keep me' });

  const fork = await app.fork();
  await fork.login('newbie01', PW);
  const fork2 = await app.fork();
  await fork2.login('newbie01', PW);

  // wrong password is refused, and nothing changes
  const badPw = await fork.del('/api/account', { json: { password: 'Nope1234', confirm: 'newbie01' } });
  assert.equal(badPw.status, 400, badPw.text);
  assert.equal(badPw.body.error.code, 'bad_password');
  assert.ok(await app.one('SELECT id FROM users WHERE id = ?', newbie.id), 'the account still exists');

  // the username must be typed exactly
  const badName = await fork.del('/api/account', { json: { password: PW, confirm: 'newbie' } });
  assert.equal(badName.status, 400);
  assert.equal(badName.body.error.code, 'confirm');

  // guests cannot reach it at all
  const anon = await app.fork();
  assert.equal((await anon.del('/api/account', { json: { password: PW, confirm: 'x' } })).status, 401);

  // now do it for real
  const done = await fork.del('/api/account', { json: { password: PW, confirm: 'newbie01' } });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.deleted, true);
  assert.ok(done.body.rehomed_videos >= 1, 'the unorganised file was rehomed');

  // the account is gone and its sessions are dead
  assert.equal(await app.one('SELECT id FROM users WHERE id = ?', newbie.id), null);
  assert.equal((await fork.get('/api/auth/me')).body.user, null, 'the old session is worthless');
  assert.equal((await fork2.get('/api/auth/me')).body.user, null, 'every session died with the account');

  // ... but the file is still listed publicly, with its links intact
  const video = await app.one('SELECT album_id, status FROM videos WHERE id = ?', videoId);
  assert.equal(video.status, 'active', 'the video was not removed');
  assert.ok(video.album_id, 'it landed in a folder that stays public');
  const listed = await app.get('/api/videos?scope=open');
  assert.ok(
    listed.body.videos.some((v) => v.id === videoId),
    'the file is still publicly listable after the owner is gone'
  );
  const token = (await app.one('SELECT link_token FROM videos WHERE id = ?', videoId)).link_token;
  const detail = await app.get(`/api/videos/${token}`);
  assert.equal(detail.status, 200, 'the watch/download page still resolves');

  // the whole thing is audited without any password
  const rows = await app.sql("SELECT detail FROM audit_log WHERE action = 'user.account_delete'");
  assert.ok(rows.results.length >= 1, 'deleting an account is recorded');
  assert.equal(
    rows.results.some((r) => String(r.detail || '').includes(PW)),
    false,
    'no password in the audit log'
  );
});

test('the Super Master cannot delete their own account from the website', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const fork = await app.fork();
  await fork.login(sup.username, sup.password);

  const res = await fork.del('/api/account', { json: { password: sup.password, confirm: sup.username } });
  assert.equal(res.status, 403, res.text);
  assert.ok(await app.one('SELECT id FROM users WHERE id = ?', sup.id), 'still there');
});

// ---------------------------------------------------------------------------
// 2. The member directory: online first, no presence for guests
// ---------------------------------------------------------------------------
test('the People directory lists everybody, online first, and hides it from guests', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'alice001', role: 1 });
  await app.seedUser({ username: 'bob0001', role: 2 });
  // simulate "Bob was here a moment ago, Alice last week"
  const bob = await app.one("SELECT id FROM users WHERE normalized_username = 'bob0001'");
  const alice = await app.one("SELECT id FROM users WHERE normalized_username = 'alice001'");
  await app.sql('UPDATE users SET last_seen_at = ? WHERE id = ?', new Date().toISOString(), bob.id);
  await app.sql(
    'UPDATE users SET last_seen_at = ? WHERE id = ?',
    new Date(Date.now() - 7 * 86400000).toISOString(),
    alice.id
  );

  // a guest gets the list but never a rank, a last-seen or an online flag
  const anon = await app.fork();
  const guest = await anon.get('/api/search?type=users&sort=online');
  assert.equal(guest.status, 200, guest.text);
  assert.ok(guest.body.users.length >= 2, 'the directory lists the members');
  const guestBob = guest.body.users.find((u) => u.username === 'bob0001');
  assert.equal(guestBob.role_level, undefined, 'guests never see a rank');
  assert.equal(guestBob.role_name, undefined);
  assert.equal(guestBob.last_seen_at, undefined, 'guests never see presence');
  assert.equal(guestBob.online, undefined);

  // a signed-in member sees rank, presence, and who is online first
  const member = await app.fork();
  await member.login('bob0001', PW);
  const dir = await member.get('/api/search?type=users&sort=online');
  assert.equal(dir.status, 200, dir.text);
  const me = dir.body.users.find((u) => u.username === 'bob0001');
  assert.ok(me.role_name, 'signed-in members see the rank');
  assert.equal(me.online, true, 'seen seconds ago = online now');
  assert.equal(dir.body.users[0].username, 'bob0001', 'the online member comes first');

  // searching by name still works and carries the same information
  const searched = await member.get('/api/search?q=alice&type=users');
  assert.equal(searched.body.users.length, 1);
  assert.equal(searched.body.users[0].online, false, 'last week is not online');
});

// ---------------------------------------------------------------------------
// 3. The Super Master's report numbers
// ---------------------------------------------------------------------------
test('the report tab has the last 7 and 30 days of activity', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'newbie01', role: 1 });

  const fork = await app.fork();
  await fork.login(sup.username, sup.password);

  const stats = await fork.get('/api/admin/stats');
  assert.equal(stats.status, 200, stats.text);
  const s = stats.body.stats;
  for (const key of ['users', 'videos', 'albums']) {
    assert.ok(Number.isFinite(s[key]), `${key} total is a number`);
  }
  for (const period of ['last_7_days', 'last_30_days']) {
    assert.ok(s[period], `${period} exists`);
    for (const key of ['new_accounts', 'uploads', 'new_albums', 'reports', 'active_viewers']) {
      assert.ok(Number.isFinite(s[period][key]), `${period}.${key} is a number`);
    }
  }
  assert.ok(s.last_30_days.new_accounts >= 1, 'the seeded account is counted');
  assert.ok(s.last_30_days.active_viewers >= 1, 'a signed-in account counts as a viewer');

  // the report is staff-only
  const anon = await app.fork();
  assert.equal((await anon.get('/api/admin/stats')).status, 401);
  await app.seedUser({ username: 'member01', role: 2 });
  const member = await app.fork();
  await member.login('member01', PW);
  assert.equal((await member.get('/api/admin/stats')).status, 403);
});
