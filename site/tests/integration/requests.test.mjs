// tests/integration/requests.test.mjs - "no authority => ask": move and
// rename requests. Whoever cannot move or rename a file themselves gets a
// request option instead of a missing action, and the file's owner (or staff)
// decides. Covers: creation, the direct-path refusal (409 not_needed),
// duplicate protection, who may see/decide, and both decisions applied.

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
  const providerId = `rq${(seq++).toString().padStart(3, '0')}${randomBytes(4).toString('hex')}`;
  const res = await app.db
    .prepare(
      `INSERT INTO videos (provider_video_id, source_kind, owner_id, album_id, title, original_filename,
         file_size, watch_url, status, dup_hash)
       VALUES (?, 'user', ?, ?, ?, ?, ?, ?, 'active', ?)`
    )
    .bind(providerId, ownerId, albumId, title, filename, 1048576, `https://provider.test/v/${providerId}`, `dh${seq}`)
    .run();
  return res.meta.last_row_id;
}

test('a Newbie cannot rename a Member video directly but can request it; the Member decides', async () => {
  const app = await makeApp();
  await app.seedSuperMaster({ username: 'super01' });
  await app.seedUser({ username: 'member01', role: 2 });
  await app.seedUser({ username: 'newbie01', role: 1 });

  const member = await as(app, 'member01');
  const newbie = await as(app, 'newbie01');
  const videoId = await insertVideo(app, { ownerId: (await app.one("SELECT id FROM users WHERE normalized_username = 'member01'")).id, title: 'Original title' });

  // 1. the direct path is closed for the Newbie.
  const direct = await newbie.patch(`/api/videos/${videoId}`, { title: 'Hacked' });
  assert.equal(direct.status, 403, `direct rename must be refused: ${direct.text}`);

  // 2. but the request option exists and works.
  const created = await newbie.post('/api/rename-requests', { video_id: videoId, title: 'Renamed by request', note: 'fits better' });
  assert.equal(created.status, 201, `request must be creatable: ${created.text}`);

  // 3. the row is really pending and shows for the owner + staff, not for strangers.
  const asMember = await member.get('/api/rename-requests');
  assert.equal(asMember.status, 200);
  assert.equal(asMember.body.pending.length, 1, 'the file owner sees the request waiting');
  assert.equal(asMember.body.pending[0].new_title, 'Renamed by request');

  const asSuper = await as(app, 'super01', 'Owner#Pass1').then((f) => f.get('/api/rename-requests'));
  assert.equal(asSuper.body.pending.length, 1, 'staff see it too');

  // 4. the requester may not decide their own request.
  const selfDecide = await newbie.post(`/api/rename-requests/${created.body.id}/decide`, { decision: 'approve' });
  assert.equal(selfDecide.status, 403, 'the requester cannot approve their own request');

  // 5. the owner approves - the title changes.
  const approve = await member.post(`/api/rename-requests/${created.body.id}/decide`, { decision: 'approve' });
  assert.equal(approve.status, 200, approve.text);
  assert.equal((await app.one('SELECT title FROM videos WHERE id = ?', videoId)).title, 'Renamed by request');

  // 6. double-deciding is refused, and the requester's list reflects the result.
  const twice = await member.post(`/api/rename-requests/${created.body.id}/decide`, { decision: 'reject' });
  assert.equal(twice.status, 409, 'already decided');
  const mine = await newbie.get('/api/rename-requests');
  assert.equal(mine.body.mine[0].status, 'approved', 'the requester can follow its state');
});

test('who CAN rename never sees the request path (409 not_needed) and duplicates are blocked', async () => {
  const app = await makeApp();
  await app.seedSuperMaster({ username: 'super01' });
  await app.seedUser({ username: 'member01', role: 2 });
  await app.seedUser({ username: 'newbie01', role: 1 });
  const memberId = (await app.one("SELECT id FROM users WHERE normalized_username = 'member01'")).id;
  const videoId = await insertVideo(app, { ownerId: memberId, title: 'Owner file' });

  const member = await as(app, 'member01');
  const newbie = await as(app, 'newbie01');

  // The owner may rename directly, so the request path refuses politely.
  const ownerReq = await member.post('/api/rename-requests', { video_id: videoId, title: 'No need' });
  assert.equal(ownerReq.status, 409, ownerReq.text);
  assert.equal(ownerReq.body.error.code, 'not_needed');

  // One open request per account+file: the second is a 409.
  assert.equal((await newbie.post('/api/rename-requests', { video_id: videoId, title: 'First ask' })).status, 201);
  const dupe = await newbie.post('/api/rename-requests', { video_id: videoId, title: 'Second ask' });
  assert.equal(dupe.status, 409, 'one pending request per account+file');

  // Bad titles are still validated server-side.
  const bad = await newbie.post('/api/rename-requests', { video_id: videoId, title: '' });
  assert.equal(bad.status, 400, 'empty title refused');

  // Rejecting keeps the original title.
  const pending = (await member.get('/api/rename-requests')).body.pending;
  const rej = await member.post(`/api/rename-requests/${pending[0].id}/decide`, { decision: 'reject' });
  assert.equal(rej.status, 200);
  assert.equal((await app.one('SELECT title FROM videos WHERE id = ?', videoId)).title, 'Owner file', 'reject changes nothing');
});

test('move requests: own file needs one only for a restricted folder, foreign files always', async () => {
  const app = await makeApp();
  await app.seedSuperMaster({ username: 'super01' });
  await app.seedUser({ username: 'member01', role: 2 });
  await app.seedUser({ username: 'newbie01', role: 1 });
  const memberId = (await app.one("SELECT id FROM users WHERE normalized_username = 'member01'")).id;
  const newbieId = (await app.one("SELECT id FROM users WHERE normalized_username = 'newbie01'")).id;

  const member = await as(app, 'member01');
  const newbie = await as(app, 'newbie01');

  // Two public folders: member's (with their file) and newbie's (target).
  const ownFolder = await member.post('/api/albums', { name: 'Member folder', visibility: 'public' });
  assert.equal(ownFolder.status, 201, ownFolder.text);
  const target = await newbie.post('/api/albums', { name: 'Newbie folder', visibility: 'public' });
  assert.equal(target.status, 201, target.text);

  const myFile = await insertVideo(app, { ownerId: memberId, albumId: ownFolder.body.album.id, title: 'Members file' });
  const theirFile = await insertVideo(app, { ownerId: newbieId, albumId: target.body.album.id, title: 'Newbies file' });

  // 1. own file into a plain public folder: no request needed at all.
  const notNeeded = await member.post('/api/move-requests', { video_ids: [myFile], album_id: target.body.album.id });
  assert.equal(notNeeded.status, 409, notNeeded.text);
  assert.equal(notNeeded.body.error.code, 'not_needed');

  // 2. the Newbie cannot move the Member's file directly: the bulk move
  //    answers 200 but reports the row as rejected and moves nothing.
  const directMove = await newbie.post('/api/videos/move', { video_ids: [myFile], album_id: target.body.album.id });
  assert.equal(directMove.status, 200, directMove.text);
  assert.equal(directMove.body.moved, 0, 'nothing moved');
  assert.deepEqual(directMove.body.rejected, [myFile], 'the foreign file is rejected');
  assert.notEqual(
    (await app.one('SELECT album_id FROM videos WHERE id = ?', myFile)).album_id,
    target.body.album.id,
    'the file stayed where it was'
  );

  // 3. ...so the request path is the way.
  const ask = await newbie.post('/api/move-requests', { video_ids: [myFile], album_id: target.body.album.id, note: 'belongs here' });
  assert.equal(ask.status, 200, ask.text); // the endpoint's long-standing status
  assert.equal(ask.body.requested, 1);

  // 4. pending shows for the file's owner; the requester may not decide it.
  const ownerView = await member.get('/api/move-requests');
  assert.equal(ownerView.body.pending.length, 1, 'the file owner decides');
  const selfDecide = await newbie.post(`/api/move-requests/${ownerView.body.pending[0].id}/decide`, { decision: 'approve' });
  assert.equal(selfDecide.status, 403, 'the requester cannot approve their own move');

  // 5. approving actually moves the file.
  const pendingId = (await member.get('/api/move-requests')).body.pending[0].id;
  const ok = await member.post(`/api/move-requests/${pendingId}/decide`, { decision: 'approve' });
  assert.equal(ok.status, 200, ok.text);
  const row = await app.one('SELECT album_id FROM videos WHERE id = ?', myFile);
  assert.equal(row.album_id, target.body.album.id, 'the approved move was applied');

  // 6. case A: the Newbie's OWN file into a LOCKED folder - there the folder's
  //    guard decides (an unlocked public folder needs no request at all).
  assert.equal(
    (await member.post(`/api/albums/${ownFolder.body.album.id}/lock`, {})).status,
    200,
    'the member locks their folder'
  );
  const caseA = await newbie.post('/api/move-requests', { video_ids: [theirFile], album_id: ownFolder.body.album.id });
  assert.equal(caseA.status, 200, caseA.text);
  assert.equal(caseA.body.requested, 1);
  const superFork = await as(app, 'super01', 'Owner#Pass1');
  const superPending = await superFork.get('/api/move-requests');
  assert.ok(
    (superPending.body.pending || []).some((r) => r.video_id === theirFile),
    'staff outrank the locker and see the case-A request'
  );
});
