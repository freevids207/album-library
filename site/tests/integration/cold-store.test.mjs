// tests/integration/cold-store.test.mjs
// The garage: a video nobody opens moves to Turso, its direct link keeps
// working from the copy, the owner can bring it back, and a Turso outage only
// affects archived videos.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

import { makeApp } from '../helpers/app.mjs';
import { startTursoFake } from '../helpers/turso-server.mjs';

const SCHEMA = readFileSync(new URL('../../turso/cold-schema.sql', import.meta.url), 'utf8');

const OLD = new Date(Date.now() - 90 * 86400000).toISOString();
const NOW = new Date().toISOString();

async function setup() {
  const app = await makeApp();
  const turso = await startTursoFake();
  turso.exec(SCHEMA);
  app.env.TURSO_DATABASE_URL = turso.url;
  app.env.TURSO_AUTH_TOKEN = turso.token;

  const owner = await app.seedSuperMaster();
  const member = await app.seedUser({ username: 'colduser1', role: 2 });
  const ownerFork = await app.fork();
  await ownerFork.login(owner.username, owner.password);

  const album = await app.db
    .prepare("INSERT INTO albums (owner_id, type, name, visibility, link_token) VALUES (?, 'personal', 'Cold folder', 'public', ?)")
    .bind(member.id, randomBytes(10).toString('hex'))
    .run();

  const insertVideo = async ({ title, createdAt, views = 0 }) => {
    const pid = `cold-${randomBytes(5).toString('hex')}`;
    const token = randomBytes(10).toString('hex');
    const res = await app.db
      .prepare(
        `INSERT INTO videos (provider_video_id, source_kind, owner_id, album_id, title, original_filename,
           file_size, mime_type, watch_url, embed_url, download_url, status, dup_hash, link_token,
           created_at, updated_at, view_count)
         VALUES (?, 'user', ?, ?, ?, 'clip.mp4', 1048576, 'video/mp4', ?, ?, ?, 'active', ?, ?, ?, ?, ?)`
      )
      .bind(
        pid,
        member.id,
        album.meta.last_row_id,
        title,
        `https://provider.test/v/${pid}`,
        `https://provider.test/embed/${pid}`,
        `https://provider.test/d/${pid}`,
        `dup-${pid}`,
        token,
        createdAt,
        createdAt,
        views
      )
      .run();
    return { id: res.meta.last_row_id, token, watch: `https://provider.test/v/${pid}` };
  };

  const cold = await insertVideo({ title: 'Forgotten clip', createdAt: OLD, views: 1 });
  const hot = await insertVideo({ title: 'Fresh clip', createdAt: NOW, views: 40 });

  // one extra server link, to prove mirrors travel with the video
  await app.db
    .prepare(
      `INSERT INTO video_mirrors (video_id, provider, watch_url, file_size, created_at, updated_at)
       VALUES (?, 'gofile', ?, 1048576, ?, ?)`
    )
    .bind(cold.id, 'https://gofile.io/d/abc123', NOW, NOW)
    .run();

  return { app, turso, ownerFork, cold, hot };
}

test('a rarely opened video moves to Turso, opens from there, and comes back', async (t) => {
  const { app, turso, ownerFork, cold, hot } = await setup();
  t.after(() => turso.close());

  // 1. a dry run reports the video but moves nothing
  const dry = await ownerFork.post('/api/admin/archive/sweep', { days: 30, max_views: 5 });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.body.configured, true);
  assert.equal(dry.body.applied, false);
  assert.equal(dry.body.candidates, 1);
  assert.equal(dry.body.moved, 0);
  assert.ok(await app.one('SELECT id FROM videos WHERE id = ?', cold.id), 'still in D1 after a dry run');

  // 2. applying moves exactly the old, unopened one
  const applied = await ownerFork.post('/api/admin/archive/sweep', { days: 30, max_views: 5, apply: true });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.body.moved, 1);
  assert.equal(applied.body.failed, 0);

  assert.equal(await app.one('SELECT id FROM videos WHERE id = ?', cold.id), null, 'left D1');
  assert.equal(await app.one('SELECT id FROM videos WHERE id = ?', hot.id).then((r) => Boolean(r)), true, 'hot stayed');
  const card = await app.one('SELECT * FROM videos_archive WHERE id = ?', cold.id);
  assert.ok(card, 'index card kept');
  assert.equal(card.title, 'Forgotten clip');
  assert.equal(turso.raw.prepare('SELECT COUNT(*) AS n FROM cold_videos').get().n, 1);
  assert.equal(turso.raw.prepare('SELECT COUNT(*) AS n FROM cold_video_mirrors').get().n, 1);

  // 3. the old direct link still works, with its links and its extra server
  const opened = await app.get(`/api/videos/${cold.token}`);
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.body.archived, true);
  assert.equal(opened.body.video.title, 'Forgotten clip');
  assert.equal(opened.body.video.watch_url, cold.watch);
  assert.equal(opened.body.sources.length, 2, 'primary + the other server');
  assert.equal(opened.body.sources[0].primary, true);
  assert.equal(opened.body.sources[1].provider, 'gofile');
  assert.equal(opened.body.permissions.can_edit, false, 'archived videos are read-only');

  // 4. the archive shelf lists the card, hot pages are untouched
  const shelf = await app.get('/api/archive');
  assert.equal(shelf.status, 200, shelf.text);
  assert.equal(shelf.body.total, 1);
  assert.equal(shelf.body.videos[0].link_id, cold.token);

  const hotOpen = await app.get(`/api/videos/${hot.token}`);
  assert.equal(hotOpen.status, 200);
  assert.equal(hotOpen.body.archived, undefined);
  assert.equal((await app.get('/api/videos?scope=open')).status, 200);

  // 5. bring it back: D1 owns it again, Turso is cleaned up
  const restored = await ownerFork.post('/api/admin/archive/restore', { ids: [cold.id] });
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.body.restored, 1);
  assert.equal(restored.body.failed, 0);
  assert.ok(await app.one('SELECT id, watch_url FROM videos WHERE id = ?', cold.id), 'back in D1');
  assert.equal(await app.one('SELECT id FROM videos_archive WHERE id = ?', cold.id), null);
  assert.equal(turso.raw.prepare('SELECT COUNT(*) AS n FROM cold_videos').get().n, 0);
  assert.equal(turso.raw.prepare('SELECT COUNT(*) AS n FROM cold_video_mirrors').get().n, 0);

  const afterRestore = await app.get(`/api/videos/${cold.token}`);
  assert.equal(afterRestore.status, 200);
  assert.equal(afterRestore.body.archived, undefined, 'it is a normal D1 video again');
  assert.equal(afterRestore.body.video.title, 'Forgotten clip');

  // 6. a video that is opened enough is never swept
  await app.db.prepare('UPDATE videos SET view_count = 500').bind().run();
  const quiet = await ownerFork.post('/api/admin/archive/sweep', { days: 30, max_views: 5 });
  assert.equal(quiet.body.candidates, 0);
});

test('a Turso outage breaks only archived videos', async (t) => {
  const { app, turso, ownerFork, cold, hot } = await setup();
  t.after(() => turso.close().catch(() => {}));

  const applied = await ownerFork.post('/api/admin/archive/sweep', { days: 30, max_views: 5, apply: true });
  assert.equal(applied.body.moved, 1);

  await turso.close();

  const archived = await app.get(`/api/videos/${cold.token}`);
  assert.equal(archived.status, 503);
  assert.equal(archived.body.error.code, 'archive_unavailable');

  const stillHot = await app.get(`/api/videos/${hot.token}`);
  assert.equal(stillHot.status, 200);
  assert.equal(stillHot.body.video.title, 'Fresh clip');

  const shelf = await app.get('/api/archive');
  assert.equal(shelf.status, 200, 'the shelf is read from D1 cards and stays up');
  assert.equal(shelf.body.total, 1);

  const unknown = await app.get(`/api/videos/${'0'.repeat(20)}`);
  assert.equal(unknown.status, 404);
});

test('without Turso configured, sweeping does nothing and says so', async (t) => {
  const app = await makeApp();
  const owner = await app.seedSuperMaster();
  const fork = await app.fork();
  await fork.login(owner.username, owner.password);

  const res = await fork.post('/api/admin/archive/sweep', { apply: true });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.configured, false);
  assert.equal(res.body.moved, 0);
  assert.equal((await app.one('SELECT COUNT(*) AS n FROM videos_archive')).n, 0);

  const status = await fork.get('/api/admin/archive');
  assert.equal(status.status, 200);
  assert.equal(status.body.configured, false);
  assert.equal(status.body.archived, 0);
});

test('only the owner may sweep or restore', async (t) => {
  const { app, turso } = await setup();
  t.after(() => turso.close());
  const member = await app.fork();
  await member.login('colduser1', 'Aa1#@3gH');

  const sweep = await member.post('/api/admin/archive/sweep', { apply: true });
  assert.equal(sweep.status, 403);
  const restore = await member.post('/api/admin/archive/restore', { ids: [1] });
  assert.equal(restore.status, 403);
});
