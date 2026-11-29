// tests/integration/fileditch-links.test.mjs - "add files that are already on
// FileDitch" (owner, 2026-11-29). The list is parsed server-side, only
// FileDitch's own file hosts are accepted, repeats are ignored and one
// catalogue entry is written per link. No provider call is made here, so the
// whole flow (not just its validation) runs offline.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp } from '../helpers/app.mjs';

const PW = 'Aa1#@3gH';

async function loginAs(app, username, role) {
  await app.seedUser({ username, role });
  const fork = await app.fork();
  await fork.login(username, PW);
  return fork;
}

const linkA = 'https://fileditchvids.st/alpha27/a3f9c1b2d4e5f6071829/first-clip.mp4';
const linkB = 'https://fileditchvids.st/alpha27/b4e0d2c3f5a6172839401/second%20clip.mkv';

test('a pasted list of FileDitch links becomes one catalogue entry per link', async () => {
  const app = await makeApp();
  const user = await loginAs(app, 'linkuser01', 2);

  const alb = await user.post('/api/albums', { name: 'Pasted clips' });
  assert.equal(alb.status, 201, alb.text);

  const res = await user.post('/api/uploads/fileditch-links', {
    // one textarea: newlines, a comma and a repeat - the server sorts it out
    links: `${linkA}\n${linkB}, ${linkA}\n`,
    album_id: alb.body.album.id,
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.created, 2);
  assert.equal(res.body.results.length, 2, 'the repeated link is only handled once');
  assert.ok(res.body.results.every((r) => r.ok), JSON.stringify(res.body.results));

  const first = res.body.results[0].video;
  assert.equal(first.provider, 'fileditch');
  assert.equal(first.title, 'first clip', 'the file name becomes the title');
  assert.equal(first.album_id, alb.body.album.id, 'the chosen folder is used');

  // Both are in the catalogue and playable from their FileDitch link.
  // Albums are opened by their opaque link token, not the row id.
  const listed = await user.get(`/api/albums/${alb.body.album.link_id}/videos`);
  assert.equal(listed.status, 200, listed.text);
  const titles = listed.body.videos.map((v) => v.title).sort();
  assert.deepEqual(titles, ['first clip', 'second clip']);

  // Pasting the same list again changes nothing: every link is a duplicate.
  const again = await user.post('/api/uploads/fileditch-links', { links: [linkA, linkB] });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.created, 0);
  assert.ok(again.body.results.every((r) => r.ok && r.duplicate));
});

test('links that are not FileDitch files are reported, not added', async () => {
  const app = await makeApp();
  const user = await loginAs(app, 'linkuser02', 2);

  const res = await user.post('/api/uploads/fileditch-links', {
    links: [
      'https://example.com/not-fileditch.mp4',
      'http://fileditchvids.st/alpha27/c5f1e3d4a6b7283940513/insecure.mp4',
      'javascript:alert(1)',
      linkA,
    ],
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.created, 1);
  const bad = res.body.results.filter((r) => !r.ok);
  assert.equal(bad.length, 3, JSON.stringify(res.body.results));
  assert.ok(bad.every((r) => /FileDitch/.test(r.message)));
});

test('an empty paste is refused before anything is written', async () => {
  const app = await makeApp();
  const user = await loginAs(app, 'linkuser03', 2);

  const empty = await user.post('/api/uploads/fileditch-links', { links: '   ,, \n' });
  assert.equal(empty.status, 400, empty.text);

  const none = await user.post('/api/uploads/fileditch-links', {});
  assert.equal(none.status, 400, none.text);
});

test('guests may add links when guest uploads are on, and are refused when they are off', async () => {
  const app = await makeApp();
  const anon = await app.fork();

  const allowed = await anon.post('/api/uploads/fileditch-links', { links: [linkA] });
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(allowed.body.created, 1, 'a guest link import follows the guest upload rules');

  await app.setSetting('guest_uploads_enabled', '0');
  const anon2 = await app.fork();
  const refused = await anon2.post('/api/uploads/fileditch-links', { links: [linkB] });
  assert.equal(refused.status, 403, 'the same switch that pauses guest files pauses guest links');
});
