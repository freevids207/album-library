// tests/integration/upload-servers.test.mjs
// The upload servers, after the 2026-11-27 outage: AnonMP4 was handing out no
// upload slots and FileDitch had closed its uploads, so the site now records a
// Gofile copy (the only server that still accepts files) and its video page
// links out to Gofile instead of pretending it can play it inline.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../helpers/app.mjs';

// Exactly what upload.gofile.io/uploadfile answered to a real probe upload.
function gofilePayload(overrides = {}) {
  return {
    status: 'ok',
    data: {
      id: '795a5ac0-d4e7-42bc-ae59-990659ed26db',
      name: 'clip.mp4',
      size: 1234,
      servers: ['cold-na-phx-6'],
      downloadPage: 'https://gofile.io/d/yZ6HfBGW',
      ...overrides,
    },
  };
}

test('config says which servers the site can play itself', async () => {
  const app = await makeApp();
  const res = await app.get('/api/config');
  assert.equal(res.status, 200);
  const byId = Object.fromEntries((res.body.providers_all || []).map((s) => [s.id, s]));
  assert.equal(byId.anonmp4.playable, true);
  assert.equal(byId.fileditch.playable, true);
  // Gofile answers with a web page that refuses to be embedded, so its copies
  // are link-out only - the player must not feed them to a <video> tag.
  assert.equal(byId.gofile.playable, false);
  assert.equal(byId.fileditch.max_file_bytes, 90 * 1024 * 1024);
  // Catbox took FileDitch's place while its uploads are closed: same relay,
  // same 90 MB ceiling, and its link is the video file itself.
  assert.equal(byId.catbox.playable, true);
  assert.equal(byId.catbox.mode, 'relay');
  assert.equal(byId.catbox.max_file_bytes, 90 * 1024 * 1024);
});

test('a Catbox copy is recorded as a playable video', async () => {
  // Catbox took over from FileDitch (uploads closed) on 2026-11-27: the relay
  // returns the file's own link, and that link must reach the catalogue as a
  // video the player can stream.
  const app = await makeApp();
  await app.seedUser({ username: 'catboxuser', role: 2 });

  const rec = await app.post('/api/uploads/record', {
    filename: 'clip.mp4',
    file_size: 1234,
    mime_type: 'video/mp4',
    idempotency_key: 'catboxtest0123456',
    server: 'catbox',
    provider: {
      video_id: 'cbbxhjw7mp4',
      watch_url: 'https://files.catbox.moe/bxhjw7.mp4',
      download_url: 'https://files.catbox.moe/bxhjw7.mp4',
    },
    mirrors: [],
  });

  assert.equal(rec.status, 201, rec.text);
  assert.equal(rec.body.video.provider, 'catbox');
  assert.match(rec.body.video.watch_url, /^https:\/\/files\.catbox\.moe\//);
});

test('the security policy lets the browser reach every upload server', async () => {
  // Regression (2026-11-27): the site uploads Gofile copies straight from the
  // browser, but the Content-Security-Policy connect-src only listed AnonMP4,
  // so Chrome refused the request ("Refused to connect to
  // https://upload.gofile.io/uploadfile") and EVERY upload failed while
  // AnonMP4 and FileDitch were down. The chunk receivers' new zone and
  // Gofile's own hosts must stay in the list.
  const app = await makeApp();
  const res = await app.get('/api/config');
  const csp = res.headers.get('content-security-policy') || '';
  const connect = (csp.split(';').find((p) => p.trim().startsWith('connect-src')) || '').trim();
  for (const origin of [
    'https://upload.gofile.io',
    'https://*.gofile.io',
    'https://*.kry0.space',
    'https://*.workers.dev',
    'https://anonmp4.to',
    'https://catbox.moe',
    'https://files.catbox.moe',
  ]) {
    assert.ok(connect.includes(origin), `connect-src is missing ${origin}: ${connect}`);
  }
});

test('a Gofile copy is recorded with its own watch link', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'gofileuser', role: 2 });

  const rec = await app.post('/api/uploads/record', {
    filename: 'clip.mp4',
    file_size: 1234,
    mime_type: 'video/mp4',
    idempotency_key: 'gofiletest0123456',
    server: 'gofile',
    provider: gofilePayload(),
    mirrors: [],
  });

  assert.equal(rec.status, 201, rec.text);
  assert.equal(rec.body.video.provider, 'gofile');
  assert.equal(rec.body.video.link_id.length, 20);
  assert.match(rec.body.video.watch_url, /^https:\/\/cold-na-phx-6\.gofile\.io\/download\//);

  // The stored row is what the video page reads back.
  const page = await app.get(`/api/videos/${rec.body.video.link_id}`);
  assert.equal(page.status, 200);
  const primary = page.body.sources[0];
  assert.equal(primary.provider, 'gofile');
  assert.equal(primary.watch_url, rec.body.video.watch_url);
});

test('a Gofile upload with a broken payload is refused, not stored', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'gofileuser2', role: 2 });
  const rec = await app.post('/api/uploads/record', {
    filename: 'clip.mp4',
    file_size: 1234,
    idempotency_key: 'gofiletest7654321',
    server: 'gofile',
    provider: { status: 'ok', data: { id: '' } },
  });
  assert.equal(rec.status, 422, rec.text);
});
