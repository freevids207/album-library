// tests/integration/popularity.test.mjs - the owner's request: count watch and
// download interactions so search can show the more popular files first.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp, providerPayload } from '../helpers/app.mjs';

const PW = 'Aa1#@3gH';

async function as(app, username, password = PW) {
  const fork = await app.fork();
  await fork.login(username, password);
  return fork;
}

test('watch and download counters feed the most-watched sort', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'counter01', role: 1 });
  const fork = await as(app, 'counter01');

  const album = await fork.post('/api/albums', { name: 'Counters', visibility: 'public' });
  assert.equal(album.status, 201, album.text);
  const albumId = album.body.album.id;

  const make = async (key, title) => {
    const res = await fork.post('/api/uploads/record', {
      filename: `${key}.mp4`,
      file_size: 4096,
      title,
      idempotency_key: `pop-${key}`,
      album_id: albumId,
      provider: providerPayload(),
    });
    assert.equal(res.status, 201, res.text);
    return res.body.video.id;
  };
  const plainId = await make('plain', 'Quiet clip');
  const hotId = await make('hot', 'Loud clip');

  // nobody has counted anything yet
  const before = await app.get('/api/search?q=clip&type=videos&sort=popular');
  assert.equal(before.status, 200, before.text);
  assert.ok(before.body.videos.length >= 2);
  assert.ok(before.body.videos.every((v) => v.view_count === 0), 'counters start at zero');

  // the loud clip gets watched twice and downloaded once
  assert.equal((await fork.post(`/api/videos/${hotId}/track`, { kind: 'watch' })).status, 200);
  assert.equal((await fork.post(`/api/videos/${hotId}/track`, { kind: 'watch' })).status, 200);
  assert.equal((await fork.post(`/api/videos/${hotId}/track`, { kind: 'download' })).status, 200);
  assert.equal((await fork.post(`/api/videos/${plainId}/track`, { kind: 'watch' })).status, 200);

  // the counts come back in the catalogue (opened by its hashed link token)
  const hotLink = (await app.one('SELECT link_token FROM videos WHERE id = ?', hotId)).link_token;
  const detail = await app.get(`/api/videos/${hotLink}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.video.view_count, 2, 'two watches counted');
  assert.equal(detail.body.video.download_count, 1, 'one download counted');

  // ... and "most watched" puts it first, newest first still works
  const popular = await app.get('/api/search?q=clip&type=videos&sort=popular');
  assert.equal(popular.body.videos[0].id, hotId, 'the popular file is listed first');
  const newest = await app.get('/api/search?q=clip&type=videos&sort=newest');
  assert.equal(newest.body.videos[0].id, hotId, 'both were uploaded in the same second');

  // guests can count too (their clicks are rate limited, not blocked)
  const anon = await app.fork();
  assert.equal((await anon.post(`/api/videos/${plainId}/track`, { kind: 'watch' })).status, 200);
  const plainLink = (await app.one('SELECT link_token FROM videos WHERE id = ?', plainId)).link_token;
  const afterGuest = await app.get(`/api/videos/${plainLink}`);
  assert.equal(afterGuest.body.video.view_count, 2, 'a guest view counts as well');

  // a missing video is a 404, not a silent success
  assert.equal((await fork.post('/api/videos/999999/track', { kind: 'watch' })).status, 404);
});