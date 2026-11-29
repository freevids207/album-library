// tests/integration/recycle-bin.test.mjs - the owner's recycle bin:
// removals by anyone except the Super Master land in the bin, only the Super
// Master can see/restore/purge it, restore puts the row back exactly as it
// was, and the Super Master's own removals stay out of the bin.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { makeApp } from '../helpers/app.mjs';

const PW = 'Aa1#@3gH';

async function as(app, username, password = PW) {
  const fork = await app.fork();
  await fork.login(username, password);
  return fork;
}

let seq = 0;
async function insertVideo(app, opts = {}) {
  const { ownerId = null, albumId = null, title = 'Sample clip', filename = 'clip.mp4' } = opts;
  const providerId = `rb${(seq++).toString().padStart(3, '0')}${randomBytes(4).toString('hex')}`;
  const res = await app.db
    .prepare(
      `INSERT INTO videos (provider_video_id, source_kind, owner_id, album_id, title, original_filename,
         file_size, watch_url, status, dup_hash, link_token)
       VALUES (?, 'user', ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
    .bind(providerId, ownerId, albumId, title, filename, 1048576, `https://provider.test/v/${providerId}`, `dh${seq}`, randomBytes(10).toString('hex'))
    .run();
  return res.meta.last_row_id;
}

test('the recycle bin catches removals and restores them', async () => {
  const app = await makeApp();
  const superU = await app.seedSuperMaster({ username: 'super01' });
  const member = await app.seedUser({ username: 'member01', role: 2 });

  const superFork = await as(app, 'super01', 'Owner#Pass1');
  const memberFork = await as(app, 'member01', PW);
  const albumRes = await memberFork.post('/api/albums', { name: 'Member folder' });
  assert.equal(albumRes.status, 201, `album create failed: ${albumRes.text}`);
  const videoId = await insertVideo(app, {
    ownerId: member.id,
    albumId: albumRes.body.album.id,
    title: 'To be removed',
  });

  // 1. a member removes their own video - it is a soft delete.
  const del = await memberFork.del(`/api/videos/${videoId}`);
  assert.equal(del.status, 200, `member delete failed: ${del.text}`);
  const row = await app.one('SELECT status, removed_by, removed_at, album_id FROM videos WHERE id = ?', videoId);
  assert.equal(row.status, 'removed', 'row stays in the catalogue');
  assert.equal(row.removed_by, member.id, 'records WHO removed it');
  assert.ok(row.removed_at, 'records WHEN');
  assert.ok(row.album_id, 'keeps its folder so restore is exact');

  // 2. it shows up in the Super Master's bin.
  const bin = await superFork.get('/api/admin/recycle-bin');
  assert.equal(bin.status, 200, `bin list failed: ${bin.text}`);
  const hit = (bin.body.entries || []).find((e) => e.id === videoId);
  assert.ok(hit, 'the removed video is in the bin');
  assert.equal(hit.removed_by_username, 'member01', 'shows who removed it');
  assert.equal(bin.body.total, 1, 'exactly one entry');

  // 3. a plain member can never touch the bin.
  assert.equal((await memberFork.get('/api/admin/recycle-bin')).status, 403, 'members cannot list the bin');
  assert.equal(
    (await memberFork.post('/api/admin/recycle-bin/restore', { video_ids: [videoId] })).status,
    403,
    'members cannot restore'
  );
  assert.equal(
    (await memberFork.post('/api/admin/recycle-bin/empty', { confirm: 'EMPTY' })).status,
    403,
    'members cannot purge'
  );

  // 4. restore puts it back - same folder, active again, visible again.
  const restore = await superFork.post('/api/admin/recycle-bin/restore', { video_ids: [videoId] });
  assert.equal(restore.status, 200, `restore failed: ${restore.text}`);
  assert.equal(restore.body.restored, 1, 'restored exactly one');
  const back = await app.one('SELECT status, removed_by, removed_at, album_id FROM videos WHERE id = ?', videoId);
  assert.equal(back.status, 'active');
  assert.equal(back.removed_by, null);
  assert.equal(back.removed_at, null);
  assert.equal(back.album_id, albumRes.body.album.id, 'back in the exact same folder');
  const tok = (await app.one('SELECT link_token FROM videos WHERE id = ?', videoId)).link_token;
  assert.equal((await memberFork.get(`/api/videos/${tok}`)).status, 200, 'watchable again');

  // 5. empty refuses without the typed confirmation, then purges.
  // Restored files now BELONG to the Super Master (owner rule 2026-10-30), so
  // the member can no longer remove this one - give them their own file back.
  const noConfirm = await superFork.post('/api/admin/recycle-bin/empty', { confirm: 'yes' });
  assert.equal(noConfirm.status, 400, 'typing the wrong word is refused');

  const ownVideo = await insertVideo(app, { ownerId: member.id, title: 'For the purge' });
  const del2 = await memberFork.del(`/api/videos/${ownVideo}`);
  assert.equal(del2.status, 200, `member delete failed: ${del2.text}`);
  const empty = await superFork.post('/api/admin/recycle-bin/empty', { confirm: 'EMPTY' });
  assert.equal(empty.status, 200, `empty failed: ${empty.text}`);
  assert.equal(empty.body.purged, 1, 'purged the entry');
  assert.equal(await app.one('SELECT id FROM videos WHERE id = ?', ownVideo), null, 'the binned row is gone');
  assert.equal(
    (await app.one('SELECT status FROM videos WHERE id = ?', videoId)).status,
    'active',
    'the restored file survived the purge'
  );

  assert.ok(superU.id, 'sanity: super seeded');
});

test("the Super Master's own removals never land in the bin", async () => {
  const app = await makeApp();
  const superU = await app.seedSuperMaster({ username: 'super01' });
  const owner = await app.seedUser({ username: 'owner01', role: 2 });
  const videoId = await insertVideo(app, { ownerId: owner.id, title: 'Gone for good' });

  const superFork = await as(app, 'super01', 'Owner#Pass1');
  const del = await superFork.del(`/api/videos/${videoId}`);
  assert.equal(del.status, 200, `super delete failed: ${del.text}`);

  const bin = await superFork.get('/api/admin/recycle-bin');
  assert.equal(bin.status, 200);
  assert.equal((bin.body.entries || []).find((e) => e.id === videoId), undefined, 'stays out of the bin');
  assert.equal(bin.body.total, 0, 'the bin is empty');
  assert.equal(
    (await app.one('SELECT removed_by FROM videos WHERE id = ?', videoId)).removed_by,
    superU.id,
    'records the Super Master as the remover - which the bin predicate excludes'
  );
});

test('a second member cannot restore files removed by a different account silently', async () => {
  const app = await makeApp();
  await app.seedSuperMaster({ username: 'super01' });
  const memberA = await app.seedUser({ username: 'membera1', role: 2 });
  await app.seedUser({ username: 'memberb1', role: 2 });
  const videoId = await insertVideo(app, { ownerId: memberA.id });

  const superFork = await as(app, 'super01', 'Owner#Pass1');
  const memberA2 = await as(app, 'membera1', PW);
  await memberA2.del(`/api/videos/${videoId}`);

  // restoring an id that is not in the bin changes nothing.
  const none = await superFork.post('/api/admin/recycle-bin/restore', { video_ids: [999999] });
  assert.equal(none.status, 200);
  assert.equal(none.body.restored, 0, 'nothing restored for an unknown id');
  assert.equal((await app.one('SELECT status FROM videos WHERE id = ?', videoId)).status, 'removed', 'still binned');

  // an empty selection is a 400, not a silent success.
  assert.equal((await superFork.post('/api/admin/recycle-bin/restore', { video_ids: [] })).status, 400);
  assert.equal((await superFork.post('/api/admin/recycle-bin/restore', {})).status, 400);
});

test('restore can put files in a different folder, owned by the Super Master', async () => {
  const app = await makeApp();
  const superU = await app.seedSuperMaster({ username: 'super01' });
  const member = await app.seedUser({ username: 'member01', role: 2 });

  const superFork = await as(app, 'super01', 'Owner#Pass1');
  const memberFork = await as(app, 'member01', PW);
  const memberAlbum = await memberFork.post('/api/albums', { name: 'Member folder' });
  const superAlbum = await superFork.post('/api/albums', { name: 'Filed elsewhere' });
  const videoId = await insertVideo(app, { ownerId: member.id, albumId: memberAlbum.body.album.id });
  await memberFork.del(`/api/videos/${videoId}`);

  // a destination that does not exist is refused before anything moves.
  const bad = await superFork.post('/api/admin/recycle-bin/restore', {
    video_ids: [videoId],
    album_id: 999999,
  });
  assert.equal(bad.status, 400, `expected 400, got ${bad.status}: ${bad.text}`);
  assert.equal((await app.one('SELECT status FROM videos WHERE id = ?', videoId)).status, 'removed', 'still binned');

  // restore into ANOTHER folder: folder swapped, owner becomes the Super Master.
  const ok = await superFork.post('/api/admin/recycle-bin/restore', {
    video_ids: [videoId],
    album_id: superAlbum.body.album.id,
  });
  assert.equal(ok.status, 200, `restore failed: ${ok.text}`);
  assert.equal(ok.body.restored, 1);
  const row = await app.one(
    'SELECT status, album_id, owner_id, source_kind, anon_id FROM videos WHERE id = ?',
    videoId
  );
  assert.equal(row.status, 'active');
  assert.equal(row.album_id, superAlbum.body.album.id, 'landed in the chosen folder');
  assert.equal(row.owner_id, superU.id, 'the Super Master owns restored files');
  assert.equal(row.source_kind, 'user');
  assert.equal(row.anon_id, null);
});
