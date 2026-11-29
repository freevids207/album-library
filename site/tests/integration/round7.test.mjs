// tests/integration/round7.test.mjs - this round's owner requests:
//   * the lock/unlock buttons answer exactly what the UI sends,
//   * a Master may upload into a folder the Super Master created,
//   * folders move inside folders (never into themselves),
//   * search narrows to files / folders, nested / unorganised,
//   * named share folders last a week and take files from several albums,
//   * spent share links are only purged once they are a week old,
//   * the dashboard summary and both Users tabs return real data.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp, providerPayload } from '../helpers/app.mjs';
import { maybeCleanup } from '../../functions/_lib/ratelimit.js';

const PW = 'Aa1#@3gH';

async function as(app, username, password = PW) {
  const fork = await app.fork();
  await fork.login(username, password);
  return fork;
}

let seq = 0;
async function uploadInto(fork, albumId, key) {
  seq += 1;
  return fork.post('/api/uploads/record', {
    filename: `r7-${key}-${seq}.mp4`,
    file_size: 4096,
    idempotency_key: `round7-${key}-${seq}`,
    album_id: albumId,
    provider: providerPayload(),
  });
}

// ---------------------------------------------------------------------------
// 1. The lock button, step for step
// ---------------------------------------------------------------------------
test('lock and unlock answer every call the buttons make', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'newbie01', role: 1 });
  await app.seedUser({ username: 'member01', role: 2 });
  await app.seedUser({ username: 'master01', role: 3 });
  const newbie = await as(app, 'newbie01');
  const member = await as(app, 'member01');
  const master = await as(app, 'master01');
  const owner = await as(app, sup.username, sup.password);

  const made = await newbie.post('/api/albums', { name: 'Lockable', visibility: 'public' });
  assert.equal(made.status, 201, made.text);
  const id = made.body.album.id;
  const link = made.body.album.link_id;

  // the button is rendered from this flag
  let detail = await newbie.get(`/api/albums/${link}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.permissions.can_lock, true, 'the owner is offered the button');

  const lock = await newbie.post(`/api/albums/${id}/lock`, {});
  assert.equal(lock.status, 200, lock.text);
  assert.equal(lock.body.album.locked, true);
  assert.equal(lock.body.album.owner_username, null, 'no owner while locked');

  // the page re-renders after locking: the button must still be there
  detail = await newbie.get(`/api/albums/${link}`);
  assert.equal(detail.status, 200, 'the page still opens after locking');
  assert.equal(detail.body.album.locked, true);
  assert.equal(detail.body.permissions.can_lock, true, 'the parked owner still gets the button');

  const unlock = await newbie.post(`/api/albums/${id}/unlock`, {});
  assert.equal(unlock.status, 200, unlock.text);
  assert.equal(unlock.body.album.locked, false);
  assert.equal(unlock.body.album.owner_username, 'newbie01', 'ownership comes back');

  // staff may lock it; the owner and the Super Master may unlock it again
  assert.equal((await master.post(`/api/albums/${id}/lock`, {})).status, 200);
  assert.equal((await owner.post(`/api/albums/${id}/unlock`, {})).status, 200);
  assert.equal((await owner.post(`/api/albums/${id}/lock`, {})).status, 200);
  assert.equal((await newbie.post(`/api/albums/${id}/unlock`, {})).status, 200, 'the owner always gets it back');

  // a Member on somebody else's folder never does
  assert.equal((await member.post(`/api/albums/${id}/lock`, {})).status, 403);
  // a missing folder is a 404, not a 500
  assert.equal((await newbie.post('/api/albums/999999/lock', {})).status, 404);
});

// ---------------------------------------------------------------------------
// 2. Locked folders are staff's to write into; PRIVATE folders are nobody's
//    but the Super Master's - not to see, not to write to.
// ---------------------------------------------------------------------------
test('a Master may upload into a locked folder but never into a private one', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'master01', role: 3 });
  const owner = await as(app, sup.username, sup.password);
  const master = await as(app, 'master01');

  // seedUser skips registration: give the Master its default folder
  const masterRow = await app.one("SELECT id FROM users WHERE normalized_username = 'master01'");
  await app.sql(
    `INSERT INTO albums (owner_id, type, name, description, visibility, is_default)
     VALUES (?, 'personal', 'master01', 'Default folder', 'public', 1)`,
    masterRow.id
  );

  const priv = await owner.post('/api/albums', { name: 'Owner vault', visibility: 'private' });
  assert.equal(priv.status, 201, priv.text);
  const pub = await owner.post('/api/albums', { name: 'Owner shelf', visibility: 'public' });
  assert.equal(pub.status, 201, pub.text);
  // a public folder the Super Master then locks: staff keep writing to it
  assert.equal((await owner.post(`/api/albums/${pub.body.album.id}/lock`, {})).status, 200, 'the owner locks it');
  assert.equal(
    (await owner.post(`/api/albums/${pub.body.album.id}/lock`, {})).body.already,
    true,
    'locking twice changes nothing'
  );

  // the UPLOAD destination list (owner rule, 2026-10-29): locked folders are
  // NOT offered - they are uploaded into only via "Upload here" on their own
  // page - and private folders are never offered either.
  const dest = await master.get('/api/albums?scope=destinations&size=60');
  assert.equal(dest.status, 200, dest.text);
  const names = (dest.body.albums || []).map((a) => a.name);
  assert.equal(names.includes('Owner shelf'), false, 'a locked folder is not an upload destination');
  assert.equal(names.includes('Owner vault'), false, 'a private folder is never offered to anyone else');
  assert.ok(
    (dest.body.albums || []).some((a) => a.is_default),
    'the default folder stays on the destination list'
  );

  // the MOVE list keeps locked folders: staff may still move files INTO one
  const moveList = await master.get('/api/albums?scope=move&size=60');
  assert.equal(moveList.status, 200, moveList.text);
  assert.ok(
    (moveList.body.albums || []).map((a) => a.name).includes('Owner shelf'),
    'a locked folder stays selectable as a move target'
  );
  assert.equal(
    (moveList.body.albums || []).map((a) => a.name).includes('Owner vault'),
    false,
    'a private folder is never a move target either'
  );

  // a locked folder is still fully VISIBLE in the public lists (owner rule:
  // it is there to watch - only placing files into it is restricted)
  const open = await master.get('/api/albums?scope=open&size=60');
  assert.equal(open.status, 200, open.text);
  assert.ok(
    (open.body.albums || []).map((a) => a.name).includes('Owner shelf'),
    'locked folders stay visible under public albums'
  );

  // writing into the locked folder works - staff override the lock
  const lockedUp = await uploadInto(master, pub.body.album.id, 'master-into-locked');
  assert.equal(lockedUp.status, 201, lockedUp.text);
  assert.equal(lockedUp.body.video.album_id, pub.body.album.id);

  // the private folder cannot be seen, opened, edited or written to
  const refused = await uploadInto(master, priv.body.album.id, 'master-into-vault');
  assert.equal(refused.status, 403, refused.text);
  assert.equal((await master.get(`/api/albums/${priv.body.album.id}`)).status, 404, 'nor can they open it');
  assert.equal((await master.get(`/api/albums/${priv.body.album.id}/videos`)).status, 404, 'nor list its files');

  // an ordinary account is only ever offered its own and public folders
  await app.seedUser({ username: 'newbie01', role: 1 });
  const newbie = await as(app, 'newbie01');
  const newbieDest = await newbie.get('/api/albums?scope=destinations&size=60');
  assert.equal(newbieDest.status, 200);
  assert.equal(
    (newbieDest.body.albums || []).some((a) => a.name === 'Owner vault'),
    false,
    'a Newbie is never offered a private folder'
  );
  const newbieRefused = await uploadInto(newbie, priv.body.album.id, 'newbie-into-vault');
  assert.equal(newbieRefused.status, 403, newbieRefused.text);

  // the Super Master sees, opens and writes to their own private folder
  const ownUp = await uploadInto(owner, priv.body.album.id, 'owner-into-vault');
  assert.equal(ownUp.status, 201, ownUp.text);
  assert.equal((await owner.get(`/api/albums/${priv.body.album.link_id}`)).status, 200);
  assert.equal(
    (await owner.get('/api/albums?scope=destinations&size=60')).text.includes('Owner vault'),
    true,
    'and it stays on their own destination list'
  );
});

// ---------------------------------------------------------------------------
// 3. Folders inside folders
// ---------------------------------------------------------------------------
test('a folder can be moved into another folder, but never into itself', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const owner = await as(app, sup.username, sup.password);

  const top = await owner.post('/api/albums', { name: 'Top shelf', visibility: 'public' });
  const nested = await owner.post('/api/albums', { name: 'Nested box', visibility: 'public' });
  assert.equal(top.status, 201, top.text);
  assert.equal(nested.status, 201, nested.text);

  // move Nested box under Top shelf
  const moved = await owner.patch(`/api/albums/${nested.body.album.id}`, { parent_id: top.body.album.id });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.body.album.parent_id, top.body.album.id, 'it knows its new parent');
  assert.equal(moved.body.album.parent_name, 'Top shelf');
  const inside = await owner.get(`/api/albums?scope=open&parent_id=${top.body.album.id}`);
  assert.deepEqual((inside.body.albums || []).map((a) => a.name), ['Nested box']);

  // moving it back out to the top level
  const out = await owner.patch(`/api/albums/${nested.body.album.id}`, { parent_id: null });
  assert.equal(out.status, 200, out.text);
  assert.equal(out.body.album.parent_id, null);

  // cycles are refused: into itself, and into its own child
  const self = await owner.patch(`/api/albums/${top.body.album.id}`, { parent_id: top.body.album.id });
  assert.equal(self.status, 400, self.text);
  assert.equal(self.body.error.code, 'cycle');
  await owner.patch(`/api/albums/${nested.body.album.id}`, { parent_id: top.body.album.id });
  const child = await owner.patch(`/api/albums/${top.body.album.id}`, { parent_id: nested.body.album.id });
  assert.equal(child.status, 400, child.text);
  assert.equal(child.body.error.code, 'cycle');

  // nesting under a PRIVATE folder makes the child private as well
  const priv = await owner.post('/api/albums', { name: 'Sealed box', visibility: 'private' });
  const kid = await owner.patch(`/api/albums/${nested.body.album.id}`, { parent_id: priv.body.album.id });
  assert.equal(kid.status, 200, kid.text);
  assert.equal(kid.body.album.visibility, 'private', 'privacy follows the parent down');

  // a system folder cannot be moved
  const guest = await app.one("SELECT id FROM albums WHERE type = 'guest'");
  const sys = await owner.patch(`/api/albums/${guest.id}`, { parent_id: top.body.album.id });
  assert.equal(sys.status, 400, sys.text);
});

// ---------------------------------------------------------------------------
// 4. Search: files vs folders, nested vs top level, filed vs unorganised
// ---------------------------------------------------------------------------
test('search can be narrowed by kind and by how deeply things are filed', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'filer01', role: 1 });
  const fork = await as(app, 'filer01');

  const outer = await fork.post('/api/albums', { name: 'Outer clips', visibility: 'public' });
  const inner = await fork.post('/api/albums', {
    name: 'Inner clips',
    visibility: 'public',
    parent_id: outer.body.album.id,
  });
  assert.equal(inner.status, 201, inner.text);

  const filed = await uploadInto(fork, outer.body.album.id, 'filed');
  assert.equal(filed.status, 201, filed.text);
  const loose = await fork.post('/api/uploads/record', {
    filename: 'r7-loose.mp4',
    file_size: 4096,
    idempotency_key: 'round7-loose',
    provider: providerPayload(),
  });
  assert.equal(loose.status, 201, loose.text);

  const search = (q) => fork.get(`/api/search?${q}`);

  const folders = await search('q=clips&type=albums');
  assert.equal(folders.status, 200, folders.text);
  assert.equal((folders.body.albums || []).length, 2, 'both folders match "clips"');
  assert.equal((folders.body.videos || []).length, 0, 'no files in a folder search');

  const top = await search('q=clips&type=albums&nested=top');
  assert.deepEqual((top.body.albums || []).map((a) => a.name), ['Outer clips'], 'only the top level');

  const nested = await search('q=clips&type=albums&nested=nested');
  assert.deepEqual((nested.body.albums || []).map((a) => a.name), ['Inner clips'], 'only the nested one');

  const files = await search('q=r7&type=videos&where=unorganised');
  assert.equal(files.status, 200, files.text);
  assert.deepEqual((files.body.videos || []).map((v) => v.id), [loose.body.video.id]);

  const filedOnly = await search('q=r7&type=videos&where=foldered');
  assert.ok((filedOnly.body.videos || []).some((v) => v.id === filed.body.video.id));
  assert.equal((filedOnly.body.videos || []).some((v) => v.id === loose.body.video.id), false);

  // kind=file / kind=album on an "all" search, and people drop out with it
  const kindFile = await search('q=r7&type=all&kind=file');
  assert.ok((kindFile.body.videos || []).length >= 2);
  assert.equal((kindFile.body.albums || []).length, 0, 'no folders when only files are asked for');
  const kindAlbum = await search('q=clips&type=all&kind=album');
  assert.ok((kindAlbum.body.albums || []).length >= 2);
  assert.equal((kindAlbum.body.videos || []).length, 0, 'no files when only folders are asked for');
});

// ---------------------------------------------------------------------------
// 5. Named share folders, one link for files from several albums
// ---------------------------------------------------------------------------
test('a named share folder takes files from several albums and lives the site window', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'sharer01', role: 1 });
  const fork = await as(app, 'sharer01');

  const a = await fork.post('/api/albums', { name: 'Alpha', visibility: 'public' });
  const b = await fork.post('/api/albums', { name: 'Beta', visibility: 'public' });
  const one = await uploadInto(fork, a.body.album.id, 'share-a');
  const two = await uploadInto(fork, b.body.album.id, 'share-b');
  assert.equal(one.status, 201, one.text);
  assert.equal(two.status, 201, two.text);

  // an empty, named folder first - no expiry is ever chosen any more
  const made = await fork.post('/api/shares', { name: 'Weekend picks' });
  assert.equal(made.status, 201, made.text);
  const shareId = made.body.share.id;
  const token = made.body.share.token;
  assert.equal(made.body.share.name, 'Weekend picks');
  const livedMs = Date.parse(made.body.share.expires_at) - Date.now();
  assert.ok(livedMs > 59 * 86400000 && livedMs < 61 * 86400000,
    `every link lives the site-wide window (60 days), got ${Math.round(livedMs / 86400000)}d`);

  // files from TWO albums go into it afterwards
  const added = await fork.post(`/api/shares/${shareId}/items`, {
    items: [{ type: 'video', id: one.body.video.id }, { type: 'video', id: two.body.video.id }],
  });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.body.added, 2);
  assert.equal(added.body.share.item_count, 2);

  // the link opens both, with the folder name on it
  const anon = await app.fork();
  const view = await anon.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.equal(view.status, 200, view.text);
  assert.equal(view.body.share.name, 'Weekend picks');
  assert.deepEqual(
    (view.body.videos || []).map((v) => v.id).sort(),
    [one.body.video.id, two.body.video.id].sort(),
    'both files, whatever album they live in'
  );

  // the owner sees the folder in their list, with its name
  const mine = await fork.get('/api/shares');
  assert.equal(mine.status, 200, mine.text);
  const row = (mine.body.shares || []).find((s) => s.id === shareId);
  assert.ok(row && row.name === 'Weekend picks');
  assert.equal(row.item_count, 2);

  // somebody else cannot add to it
  await app.seedUser({ username: 'other01', role: 1 });
  const other = await as(app, 'other01');
  const stolen = await other.post(`/api/shares/${shareId}/items`, {
    items: [{ type: 'video', id: one.body.video.id }],
  });
  assert.ok(stolen.status === 403 || stolen.status === 404, `refused with ${stolen.status}`);

  // ... and a share without a name and without files is rejected
  const empty = await fork.post('/api/shares', {});
  assert.equal(empty.status, 400, empty.text);
});

// ---------------------------------------------------------------------------
// 5b. Sliding expiry (owner, 2026-10-30): a successful open resets the
//     expiry, and the Super Master can switch that off.
// ---------------------------------------------------------------------------
test('opening a share resets its expiry until the switch is turned off', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'slider01', role: 1 });
  const fork = await as(app, 'slider01');
  const made = await fork.post('/api/shares', { name: 'Sliding link' });
  assert.equal(made.status, 201, made.text);
  const token = made.body.share.token;

  // pretend the link is about to run out
  const soon = new Date(Date.now() + 3600000).toISOString();
  await app.sql('UPDATE shares SET expires_at = ? WHERE id = ?', soon, made.body.share.id);

  const anon = await app.fork();
  const view = await anon.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.equal(view.status, 200, view.text);

  const row = await app.one('SELECT expires_at FROM shares WHERE id = ?', made.body.share.id);
  const left = Date.parse(row.expires_at) - Date.now();
  assert.ok(left > 59 * 86400000, `expiry slid out to ~60 days (got ${Math.round(left / 86400000)}d)`);

  // Super Master turns the reset off -> opening must NOT move the expiry
  await app.setSetting('share_expiry_reset', '0');
  await app.sql('UPDATE shares SET expires_at = ? WHERE id = ?', soon, made.body.share.id);
  const view2 = await anon.get(`/api/public/shares/${encodeURIComponent(token)}`);
  assert.equal(view2.status, 200, view2.text);
  const row2 = await app.one('SELECT expires_at FROM shares WHERE id = ?', made.body.share.id);
  const left2 = Date.parse(row2.expires_at) - Date.now();
  assert.ok(left2 < 2 * 3600000, `with the reset off the expiry stays put (got ${Math.round(left2 / 60000)}min)`);
  await app.setSetting('share_expiry_reset', '1');
});

// ---------------------------------------------------------------------------
// 5c. Super Master link-expiry controls (owner, 2026-10-30)
// ---------------------------------------------------------------------------
test('the Super Master sets the link window and the reset switch', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'linkowner', password: 'Owner#Pass1' });
  const admin = await app.fork();
  await admin.login(sup.username, sup.password);

  // clamped to 1-365, junk falls back to the 60-day default
  const big = await admin.patch('/api/admin/settings', { share_expiry_days: 999 });
  assert.equal(big.status, 200, big.text);
  let row = await app.one("SELECT value FROM settings WHERE key = 'share_expiry_days'");
  assert.equal(row.value, '365');

  const junk = await admin.patch('/api/admin/settings', { share_expiry_days: 'abc' });
  assert.equal(junk.status, 200, junk.text);
  row = await app.one("SELECT value FROM settings WHERE key = 'share_expiry_days'");
  assert.equal(row.value, '60', 'junk falls back to the 60-day default');

  const off = await admin.patch('/api/admin/settings', { share_expiry_reset: false });
  assert.equal(off.status, 200, off.text);
  row = await app.one("SELECT value FROM settings WHERE key = 'share_expiry_reset'");
  assert.equal(row.value, '0');

  // the window really drives new links: 30 days in, 30 days out
  await admin.patch('/api/admin/settings', { share_expiry_days: 30 });
  await app.seedUser({ username: 'window01', role: 1 });
  const user = await app.fork();
  await user.login('window01', 'Aa1#@3gH');
  const made = await user.post('/api/shares', { name: 'Window link' });
  assert.equal(made.status, 201, made.text);
  const livedMs = Date.parse(made.body.share.expires_at) - Date.now();
  assert.ok(livedMs > 29 * 86400000 && livedMs < 31 * 86400000,
    `the Super Master's window is honoured (got ${Math.round(livedMs / 86400000)}d)`);
});

// ---------------------------------------------------------------------------
// 6. Purging: only a week-old, dead link is ever removed
// ---------------------------------------------------------------------------
test('spent share links are purged only after their full week', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'purger01', role: 1 });
  const fork = await as(app, 'purger01');

  const old = await fork.post('/api/shares', { name: 'Old link' });
  const fresh = await fork.post('/api/shares', { name: 'Fresh link' });
  assert.equal(old.status, 201, old.text);
  assert.equal(fresh.status, 201, fresh.text);

  // both are expired now, but only one of them has lived its full week
  await app.sql(
    "UPDATE shares SET expires_at = '2020-01-01T00:00:00.000Z', created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
    old.body.share.id
  );
  await app.sql(
    "UPDATE shares SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
    fresh.body.share.id
  );
  await app.setSetting('last_cleanup_at', '1999-01-01T00:00:00.000Z');

  await maybeCleanup(app.db, Date.now());

  const gone = await app.one('SELECT id FROM shares WHERE id = ?', old.body.share.id);
  assert.equal(gone, null, 'the week-old dead link is removed');
  const kept = await app.one('SELECT id FROM shares WHERE id = ?', fresh.body.share.id);
  assert.ok(kept, 'a link younger than 7 days is never touched, however expired');
});

// ---------------------------------------------------------------------------
// 7. The dashboard summary
// ---------------------------------------------------------------------------
test('the dashboard summary counts only this account', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'sum01', role: 1 });
  await app.seedUser({ username: 'sum02', role: 1 });
  const fork = await as(app, 'sum01');
  const other = await as(app, 'sum02');

  const album = await fork.post('/api/albums', { name: 'Summary box', visibility: 'public' });
  const up = await uploadInto(fork, album.body.album.id, 'stats');
  assert.equal(up.status, 201, up.text);
  await fork.post(`/api/videos/${up.body.video.id}/track`, { kind: 'watch' });
  await fork.post('/api/shares', { name: 'Stats link' });

  const stats = await fork.get('/api/me/stats');
  assert.equal(stats.status, 200, stats.text);
  assert.equal(stats.body.stats.files, 1, 'one file');
  assert.equal(stats.body.stats.folders, 1, 'one folder of their own');
  assert.ok(stats.body.stats.bytes >= 4096, 'storage counted');
  assert.equal(stats.body.stats.views, 1, 'one watch');
  assert.ok(stats.body.stats.active_shares >= 1, 'the live share link is counted');
  assert.ok((stats.body.stats.activity || []).length >= 1, 'recent activity comes back');

  const theirs = await other.get('/api/me/stats');
  assert.equal(theirs.body.stats.files, 0, 'another account sees nothing of it');
  assert.equal(
    (theirs.body.stats.activity || []).some((a) => String(a.target_label || '').includes('Summary box')),
    false,
    'and nobody else\u2019s history'
  );

  const guests = await app.fork();
  assert.equal((await guests.get('/api/me/stats')).status, 401, 'guests get nothing');
});

// ---------------------------------------------------------------------------
// 7b. The "Set as default" button on the upload page
// ---------------------------------------------------------------------------
test('the default folder can be pointed at any folder of that account', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'def01', role: 1 });
  await app.seedUser({ username: 'def02', role: 1 });
  const fork = await as(app, 'def01');
  const other = await as(app, 'def02');

  const a = await fork.post('/api/albums', { name: 'Landing spot', visibility: 'public' });
  assert.equal(a.status, 201, a.text);
  const b = await fork.post('/api/albums', { name: 'Second spot', visibility: 'public' });
  assert.equal(b.status, 201, b.text);

  const set = await fork.patch(`/api/albums/${a.body.album.id}`, { set_default: true });
  assert.equal(set.status, 200, set.text);
  assert.equal(set.body.album.is_default, true, 'it is the default folder now');

  // exactly one default folder per account: the flag moves, never doubles
  const setB = await fork.patch(`/api/albums/${b.body.album.id}`, { set_default: true });
  assert.equal(setB.status, 200, setB.text);
  const defaults = await app.sql('SELECT id FROM albums WHERE owner_id = ? AND is_default = 1',
    (await app.one("SELECT id FROM users WHERE normalized_username = 'def01'")).id);
  assert.equal(defaults.results.length, 1, 'only one default folder exists');
  assert.equal(defaults.results[0].id, b.body.album.id, 'and it is the one just chosen');

  // the upload page picks it up automatically
  const cfg = await fork.get('/api/config');
  assert.equal(cfg.status, 200, cfg.text);
  assert.equal(cfg.body.viewer.default_album_id, b.body.album.id);

  // no account can point its default at somebody else's folder
  const theirs = await other.post('/api/albums', { name: 'Not yours', visibility: 'public' });
  assert.equal(theirs.status, 201, theirs.text);
  const steal = await fork.patch(`/api/albums/${theirs.body.album.id}`, { set_default: true });
  assert.ok(steal.status === 403 || steal.status === 404, `refused with ${steal.status}`);
});

// ---------------------------------------------------------------------------
// 8. Both Users tabs
// ---------------------------------------------------------------------------
test('the Users tab returns accounts for the Super Master and for a Master', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  await app.seedUser({ username: 'master01', role: 3 });
  await app.seedUser({ username: 'newbie01', role: 1 });
  const owner = await as(app, sup.username, sup.password);
  const master = await as(app, 'master01');

  const asOwner = await owner.get('/api/admin/users?q=');
  assert.equal(asOwner.status, 200, asOwner.text);
  assert.ok(asOwner.body.users.length >= 3, `the owner sees every account (${asOwner.body.users.length})`);
  assert.ok(
    asOwner.body.users.every((u) => 'default_album_id' in u),
    'every row carries the account\'s default folder id (null when there is none)'
  );
  const found = await owner.get('/api/admin/users?q=newbie');
  assert.ok((found.body.users || []).some((u) => u.username === 'newbie01'), 'search finds the account');
  assert.equal(found.body.total, 1, 'and only that account');

  const asMaster = await master.get('/api/admin/users');
  assert.equal(asMaster.status, 200, asMaster.text);
  assert.ok((asMaster.body.users || []).some((u) => u.username === 'newbie01'), 'a Master manages the accounts below them');
  assert.equal((asMaster.body.users || []).some((u) => u.role_level === 4), false, 'but never the root account');
  assert.ok((asMaster.body.users || []).some((u) => u.username === 'master01'), 'and sees their peers');

  const guests = await app.fork();
  const guestDir = await guests.get('/api/admin/users');
  assert.equal(guestDir.status, 200, 'guests may read the reduced directory');
  assert.equal(
    (guestDir.body.users || []).some(
      (u) => u.status !== undefined || u.flags !== undefined || u.password_vault !== undefined
    ),
    false,
    'but guests never get admin data'
  );
});