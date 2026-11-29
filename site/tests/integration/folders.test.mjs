// tests/integration/folders.test.mjs - the owner's fourth-round requests:
//   * a folder can be locked so nobody below Master can upload or move into it,
//   * a LOCKED folder has no owner (and gets its owner back when unlocked),
//   * Masters may lock/unlock and upload into locked folders,
//   * the Super Master's username never appears in a response.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp, providerPayload } from '../helpers/app.mjs';
import { OWNER_PSEUDONYM } from '../../functions/_lib/serialize.js';

const PW = 'Aa1#@3gH';

async function as(app, username, password = PW) {
  const fork = await app.fork();
  await fork.login(username, password);
  return fork;
}

let seq = 0;
async function uploadInto(app, fork, albumId, key) {
  seq += 1;
  return fork.post('/api/uploads/record', {
    filename: `file${seq}.mp4`,
    file_size: 2048,
    idempotency_key: `folder-key-${key}`,
    album_id: albumId,
    provider: providerPayload(),
  });
}

// ---------------------------------------------------------------------------
// 1. Locking: ownerless while locked, staff override, owner gets it back
// ---------------------------------------------------------------------------
test('a locked folder has no owner, refuses ordinary uploads, and Masters may override it', async () => {
  const app = await makeApp();
  const newbie = await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'member01', role: 2 });
  await app.seedUser({ username: 'master01', role: 3 });

  const newbieFork = await as(app, 'newbie01');
  const member = await as(app, 'member01');
  const master = await as(app, 'master01');

  const made = await newbieFork.post('/api/albums', { name: 'My locked set', visibility: 'public' });
  assert.equal(made.status, 201, made.text);
  const albumId = made.body.album.id;
  const albumLink = made.body.album.link_id;

  // only the owner (or staff) may lock it
  assert.equal((await member.post(`/api/albums/${albumId}/lock`, {})).status, 403);
  assert.equal((await master.post(`/api/albums/${albumId}/lock`, {})).status, 200, 'a Master may lock any folder');

  // re-locking is a no-op rather than a second ownership change
  assert.equal((await master.post(`/api/albums/${albumId}/lock`, {})).body.already, true);

  // the locked folder has NO owner any more, and nobody is told who had it
  const lockedRow = await app.one('SELECT owner_id, previous_owner_id, locked FROM albums WHERE id = ?', albumId);
  assert.equal(lockedRow.owner_id, null, 'a locked folder is ownerless');
  assert.equal(lockedRow.previous_owner_id, newbie.id, 'the owner is parked, not forgotten');
  assert.equal(lockedRow.locked, 1);

  const asMember = await member.get(`/api/albums/${albumLink}`);
  assert.equal(asMember.status, 200);
  assert.equal(asMember.body.album.owner_username, null, 'no owner is shown while locked');
  assert.equal(asMember.body.album.locked, true);

  // ordinary accounts cannot put anything in it
  const refusedUpload = await uploadInto(app, member, albumId, 'member-in');
  assert.equal(refusedUpload.status, 403, refusedUpload.text);
  assert.equal(refusedUpload.body.error.code, 'approval_required');

  const memberVideo = await app.one(
    "SELECT v.id FROM videos v WHERE v.owner_id = (SELECT id FROM users WHERE normalized_username='member01') LIMIT 1"
  );
  if (memberVideo) {
    const refusedMove = await member.post('/api/videos/move', { video_ids: [memberVideo.id], album_id: albumId });
    assert.equal(refusedMove.status, 403, 'moving in is refused too');
  }

  // ... but a Master can upload into it
  const masterUpload = await uploadInto(app, master, albumId, 'master-in');
  assert.equal(masterUpload.status, 201, masterUpload.text);
  assert.equal(masterUpload.body.video.album_id, albumId);

  // the owner may unlock it again (they locked it / they outrank the record)
  const unlock = await newbieFork.post(`/api/albums/${albumId}/unlock`, {});
  assert.equal(unlock.status, 200, unlock.text);
  const openRow = await app.one('SELECT owner_id, previous_owner_id, locked FROM albums WHERE id = ?', albumId);
  assert.equal(openRow.locked, 0);
  assert.equal(openRow.owner_id, newbie.id, 'ownership comes back on unlock');
  assert.equal(openRow.previous_owner_id, null);

  // and now an ordinary upload works again
  const afterUnlock = await uploadInto(app, member, albumId, 'member-after');
  assert.equal(afterUnlock.status, 201, afterUnlock.text);
});

// ---------------------------------------------------------------------------
// 3. Folders inside folders
// ---------------------------------------------------------------------------
test('albums can live inside albums, inherit privacy and survive a parent delete', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const fork = await as(app, sup.username, sup.password);

  const parent = await fork.post('/api/albums', { name: 'Parent folder', visibility: 'public' });
  assert.equal(parent.status, 201, parent.text);
  const parentId = parent.body.album.id;

  const child = await fork.post('/api/albums', {
    name: 'Child folder',
    visibility: 'public',
    parent_id: parentId,
  });
  assert.equal(child.status, 201, child.text);
  assert.equal(child.body.album.parent_id, parentId, 'the child knows its parent');
  assert.equal(child.body.album.parent_name, 'Parent folder', 'and can name it');

  // the child is listed under its parent
  const kids = await fork.get(`/api/albums?scope=open&parent_id=${parentId}`);
  assert.equal(kids.status, 200);
  assert.deepEqual(kids.body.albums.map((a) => a.name), ['Child folder']);

  // top=1 (the "All albums" page): only folders without a parent, and the
  // paging stays honest because the filter runs server-side.
  const tops = await fork.get('/api/albums?scope=open&top=1&size=60');
  assert.equal(tops.status, 200);
  assert.equal(tops.body.albums.some((a) => a.name === 'Child folder'), false, 'top=1 hides nested folders');
  assert.equal(tops.body.albums.some((a) => a.name === 'Parent folder'), true, 'top=1 keeps top-level folders');

  // a folder inside a private folder is created private - no privacy leaks down
  const lockedParent = await fork.post('/api/albums', { name: 'Secret box', visibility: 'private' });
  const secretChild = await fork.post('/api/albums', {
    name: 'Inner secret',
    visibility: 'public', // the request asks for public...
    parent_id: lockedParent.body.album.id,
  });
  assert.equal(secretChild.status, 201, secretChild.text);
  assert.equal(secretChild.body.album.visibility, 'private', '...but the parent decides');

  // hiding the parent hides everything below it
  const hidden = await fork.patch(`/api/albums/${parentId}`, { visibility: 'private' });
  assert.equal(hidden.status, 200, hidden.text);
  const after = await fork.get(`/api/albums/${child.body.album.link_id}`);
  assert.equal(after.status, 200);
  assert.equal(after.body.album.visibility, 'private', 'the child was pushed down the subtree');

  // a guest cannot see any of it
  const anon = await app.fork();
  assert.equal((await anon.get(`/api/albums/${child.body.album.link_id}`)).status, 404);
  assert.equal(
    (await anon.get('/api/albums?scope=open&size=60')).text.includes('Child folder'),
    false
  );

  // deleting the parent keeps the child (as a top-level folder) and its files
  const upload = await fork.post('/api/uploads/record', {
    filename: 'child-clip.mp4',
    file_size: 2048,
    idempotency_key: 'nest-child-01',
    album_id: child.body.album.id,
    provider: providerPayload(),
  });
  assert.equal(upload.status, 201, upload.text);

  const gone = await fork.del(`/api/albums/${parentId}`);
  assert.equal(gone.status, 200, gone.text);
  const orphan = await app.one('SELECT parent_id, visibility FROM albums WHERE id = ?', child.body.album.id);
  assert.equal(orphan.parent_id, null, 'the child becomes top-level');
  const video = await app.one('SELECT album_id, status FROM videos WHERE id = ?', upload.body.video.id);
  assert.equal(video.album_id, child.body.album.id, 'the file stayed in its folder');
  assert.equal(video.status, 'active', 'and is still listed');
});

// ---------------------------------------------------------------------------
// 2. The Super Master's name never leaves the server
// ---------------------------------------------------------------------------
test("the Super Master's username never appears in a response", async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'hiddenboss', password: 'Owner#Pass1' });

  const fork = await as(app, sup.username, sup.password);
  const album = await fork.post('/api/albums', { name: 'Owner folder', visibility: 'private' });
  assert.equal(album.status, 201, album.text);
  assert.notEqual(album.text, null);

  // the Super Master sees their own list, everyone else never does
  const anon = await app.fork();
  const publicList = await anon.get('/api/albums?scope=open&size=60');
  assert.equal(publicList.status, 200);
  assert.equal(publicList.text.includes('hiddenboss'), false, 'no username in the public album list');

  const detail = await anon.get(`/api/albums/${album.body.album.id}`);
  assert.ok(detail.status === 200 || detail.status === 404, `private folder answers 200 or 404, got ${detail.status}`);
  assert.equal(detail.text.includes('hiddenboss'), false, 'no username in the album detail');

  // the member directory never lists them at all
  const directory = await anon.get('/api/search?type=users&sort=online&size=60');
  assert.equal(
    directory.body.users.some((u) => u.username === 'hiddenboss'),
    false,
    'the Super Master is not in the directory'
  );
  assert.equal(directory.text.includes('hiddenboss'), false);

  // and the account list given to staff uses the pseudonym instead
  await app.seedUser({ username: 'master01', role: 3 });
  const master = await as(app, 'master01');
  const staffList = await master.get('/api/admin/users?size=60');
  assert.equal(staffList.status, 200);
  assert.equal(
    staffList.body.users.some((u) => u.role_level === 4),
    false,
    'staff never see the root account in the directory'
  );

  // if the Super Master files a report, moderators see the pseudonym
  const ownUpload = await fork.post('/api/uploads/record', {
    filename: 'owner-clip.mp4',
    file_size: 4096,
    idempotency_key: 'owner-report-key-01',
    album_id: album.body.album.id,
    provider: providerPayload(),
  });
  assert.equal(ownUpload.status, 201, ownUpload.text);
  const videoId = ownUpload.body.video.id;

  const report = await fork.post('/api/reports', {
    target_type: 'video',
    target_id: videoId,
    reason: 'Wrong album',
  });
  assert.equal(report.status, 201, report.text);
  const queue = await master.get('/api/moderation/reports?status=all');
  assert.equal(queue.status, 200);
  assert.equal(queue.text.includes('hiddenboss'), false, 'no real name in the report queue');
  assert.ok(
    queue.body.reports.some((r) => r.reporter_username === OWNER_PSEUDONYM),
    'the owner shows up as the pseudonym'
  );
});

// ---------------------------------------------------------------------------
// 5. A PRIVATE folder belongs to the Super Master alone - not even a Master
// ---------------------------------------------------------------------------
test('a private folder is visible only to the Super Master, never to a Master', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'master01', role: 3 });
  await app.seedUser({ username: 'newbie01', role: 1 });
  const owner = await as(app, sup.username, sup.password);
  const master = await as(app, 'master01');
  const newbie = await as(app, 'newbie01');

  const priv = await owner.post('/api/albums', { name: 'Owner vault', visibility: 'private' });
  assert.equal(priv.status, 201, priv.text);
  const privId = priv.body.album.id;
  const privLink = priv.body.album.link_id;

  // the owner opens it; a Master and a Newbie get a flat 404, by token or list
  assert.equal((await owner.get(`/api/albums/${privLink}`)).status, 200);
  assert.equal((await master.get(`/api/albums/${privLink}`)).status, 404, 'Masters cannot open private folders');
  assert.equal((await newbie.get(`/api/albums/${privLink}`)).status, 404);
  assert.equal((await master.get(`/api/albums/${privLink}/videos`)).status, 404, 'nor list their files');
  assert.equal(
    (await master.get('/api/albums?scope=open&size=60')).text.includes('Owner vault'),
    false,
    'and they never appear in a Master\u2019s album list'
  );
  assert.ok(
    (await owner.get('/api/albums?scope=open&size=60')).text.includes('Owner vault'),
    'the Super Master still lists them'
  );

  // blind writes are refused the same way
  assert.equal((await master.patch(`/api/albums/${privId}`, { name: 'Renamed' })).status, 404);
  assert.equal((await master.del(`/api/albums/${privId}`, {})).status, 404);
  assert.equal((await master.post(`/api/albums/${privId}/lock`, {})).status, 404);

  // a file inside a private folder is private too
  const up = await owner.post('/api/uploads/record', {
    filename: 'secret-clip.mp4',
    file_size: 2048,
    idempotency_key: 'private-folder-clip-01',
    album_id: privId,
    provider: providerPayload(),
  });
  assert.equal(up.status, 201, up.text);
  assert.equal((await owner.get(`/api/videos/${up.body.video.link_id}`)).status, 200);
  assert.equal((await master.get(`/api/videos/${up.body.video.link_id}`)).status, 404, 'a Master cannot watch it');
  assert.equal(
    (await master.get('/api/videos?scope=open&size=60')).text.includes('secret-clip.mp4'),
    false,
    'nor find it in the public file list'
  );
});

// ---------------------------------------------------------------------------
// 6. Default folders belong to the member directory, not to "Public albums"
// ---------------------------------------------------------------------------
test('default folders stay out of public listings and are reached from the member directory', async () => {
  const app = await makeApp();
  const newbie = await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'member01', role: 2 });

  // seedUser is a shortcut: give both accounts the default folder registration
  // would have created for them.
  await app.sql(
    `INSERT INTO albums (owner_id, type, name, description, visibility, is_default, link_token)
     VALUES (?, 'personal', 'newbie01', 'Default folder', 'public', 1, 'cccccccccccccccccccc')`,
    newbie.id
  );
  const memberId = (await app.one("SELECT id FROM users WHERE normalized_username = 'member01'")).id;
  await app.sql(
    `INSERT INTO albums (owner_id, type, name, description, visibility, is_default, link_token)
     VALUES (?, 'personal', 'member01', 'Default folder', 'public', 1, 'dddddddddddddddddddd')`,
    memberId
  );

  const me = await as(app, 'newbie01');
  const other = await as(app, 'member01');
  const anon = await app.fork();

  // never in the public album lists...
  for (const fork of [me, other, anon]) {
    const list = await fork.get('/api/albums?scope=open&size=60');
    assert.equal(list.status, 200);
    assert.equal(
      (list.body.albums || []).some((a) => a.is_default),
      false,
      'default folders are not public albums'
    );
  }
  const found = await other.get('/api/search?q=newbie01&type=albums');
  assert.equal(
    (found.body.albums || []).some((a) => a.is_default),
    false,
    'nor in an album search'
  );

  // ...but the owner still sees their own
  const mine = await me.get('/api/albums?scope=mine&size=60');
  assert.equal(
    (mine.body.albums || []).some((a) => a.is_default),
    true,
    'the owner keeps their own default folder'
  );

  // and the member directory (whoever is online) hands out a direct link to it
  const directory = await other.get('/api/search?type=users&sort=online&size=60');
  assert.equal(directory.status, 200);
  const chip = (directory.body.users || []).find((u) => u.username === 'newbie01');
  assert.ok(chip, 'the account is in the directory');
  assert.ok(chip.default_album_id, 'the directory knows which folder is theirs');
  assert.ok(chip.default_album_link, 'and hands out its hashed link token');
  assert.ok(chip.id, 'and gives staff the id the promote/demote buttons need');
  assert.equal((await other.get(`/api/albums/${chip.default_album_link}`)).status, 200, 'so anyone can open it');

  // a guest gets the folder link too, but never a rank or a user id
  const guestDir = await anon.get('/api/search?type=users&sort=online&size=60');
  const guestChip = (guestDir.body.users || []).find((u) => u.username === 'newbie01');
  assert.ok(guestChip && guestChip.default_album_id, 'guests may reach the folder as well');
  assert.ok(guestChip.default_album_link, 'via its hashed link, never a row number');
  assert.equal(guestChip.id, undefined, 'but never an account id');
  assert.equal(guestChip.role_level, undefined, 'nor a rank');
});

// ---------------------------------------------------------------------------
// 7. A default folder is public to LOOK at, private to PUT into
// ---------------------------------------------------------------------------
test("an upload aimed at someone else's default folder is reverted to the uploader's own", async () => {
  const app = await makeApp();
  const newbie = await app.seedUser({ username: 'newbie01', role: 1 });
  const member = await app.seedUser({ username: 'member01', role: 2 });
  await app.sql(
    `INSERT INTO albums (owner_id, type, name, description, visibility, is_default, link_token)
     VALUES (?, 'personal', 'newbie01', 'Default folder', 'public', 1, 'aaaaaaaaaaaaaaaaaaaa')`,
    newbie.id
  );
  await app.sql(
    `INSERT INTO albums (owner_id, type, name, description, visibility, is_default, link_token)
     VALUES (?, 'personal', 'member01', 'Default folder', 'public', 1, 'bbbbbbbbbbbbbbbbbbbb')`,
    member.id
  );

  const me = await as(app, 'newbie01');
  const other = await as(app, 'member01');
  const mine = await app.one('SELECT id, link_token FROM albums WHERE owner_id = ? AND is_default = 1', newbie.id);
  const theirs = await app.one('SELECT id, link_token FROM albums WHERE owner_id = ? AND is_default = 1', member.id);

  // 1. anybody may OPEN somebody else's default folder...
  const opened = await me.get(`/api/albums/${theirs.link_token}`);
  assert.equal(opened.status, 200, 'anyone can see a default folder');
  // ...but only its owner is told they may put a file in there
  assert.equal(opened.body.permissions.can_place_directly, false, 'a visitor cannot upload there');
  assert.equal(
    (await other.get(`/api/albums/${theirs.link_token}`)).body.permissions.can_place_directly,
    true,
    'the owner still can'
  );

  // 2. an upload aimed at the other account's default folder comes back home
  const up = await uploadInto(app, me, theirs.id, 'revert');
  assert.equal(up.body.ok, true, up.text);
  assert.equal(up.body.video.album_id, mine.id, "the file landed in the uploader's own default folder");

  // 3. a MOVE into somebody else's default folder is refused outright
  const moved = await me.post('/api/videos/move', { video_ids: [up.body.video.id], album_id: theirs.id });
  assert.equal(moved.status, 403, 'a move into another default folder is refused');
  assert.equal(moved.body.error.code, 'default_folder');

  // 4. and the destination picker never offers that folder in the first place
  const dest = await me.get('/api/albums?scope=destinations&size=60');
  assert.equal(dest.status, 200);
  assert.equal(
    (dest.body.albums || []).some((a) => a.id === theirs.id),
    false,
    "another account's default folder is not a destination"
  );
  assert.equal(
    (dest.body.albums || []).some((a) => a.id === mine.id),
    true,
    'your own default folder still is'
  );
});

// ---------------------------------------------------------------------------
// Hashed URLs (owner, 2026-10-30): "url for any file or folder must be hashed
// so no one can just randomly enters a number and enter a folder".
// ---------------------------------------------------------------------------
test('hashed links: detail endpoints open tokens and refuse plain row numbers', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'newbie01', role: 1 });
  const fork = await as(app, 'newbie01');

  const alb = await fork.post('/api/albums', { name: 'Link test', visibility: 'public' });
  assert.equal(alb.status, 201, alb.text);
  const numeric = alb.body.album.id;
  const token = alb.body.album.link_id;
  assert.ok(token && /^[0-9a-f]{20}$/.test(token), 'albums carry a 20-hex link token');

  // by token the folder opens - its file list with it
  assert.equal((await fork.get(`/api/albums/${token}`)).status, 200);
  assert.equal((await fork.get(`/api/albums/${token}/videos`)).status, 200);
  // by row number nothing opens any more (old ?id=12 links are dead)
  assert.equal((await fork.get(`/api/albums/${numeric}`)).status, 404, 'the row number is dead');
  assert.equal((await fork.get(`/api/albums/${numeric}/videos`)).status, 404, 'and so is its file list');

  const up = await uploadInto(app, fork, numeric, 'hash-1');
  assert.equal(up.status, 201, up.text);
  const vToken = up.body.video.link_id;
  assert.ok(vToken && /^[0-9a-f]{20}$/.test(vToken), 'videos carry a token too');
  assert.equal((await fork.get(`/api/videos/${vToken}`)).status, 200);
  assert.equal(
    (await fork.get(`/api/videos/${up.body.video.id}`)).status,
    404,
    'the row number never opens a file'
  );
});