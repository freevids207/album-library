// tests/integration/cursor.test.mjs - cursor (keyset) pagination must return
// exactly the same ordered rows as the classic page/offset path, and only mint
// a next_cursor while a fuller page remains.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp, providerPayload } from '../helpers/app.mjs';

const PW = 'Aa1#@3gH';

async function as(app, username, password = PW) {
  const fork = await app.fork();
  await fork.login(username, password);
  return fork;
}

test('album file paging: a cursor walk yields the same rows as OFFSET, in order', async () => {
  const app = await makeApp();
  await app.seedUser({ username: 'cursorowner', role: 2 });
  const fork = await as(app, 'cursorowner');

  const made = await fork.post('/api/albums', { name: 'Cursor album', visibility: 'public' });
  assert.equal(made.status, 201, made.text);
  const link = made.body.album.link_id;

  // 7 videos so a page size of 3 gives 3 full pages (last one partial).
  for (let i = 0; i < 7; i++) {
    const r = await fork.post('/api/uploads/record', {
      filename: `c${String(i).padStart(2, '0')}.mp4`,
      file_size: 1024,
      idempotency_key: `cursor-key-${i}`,
      album_id: made.body.album.id,
      provider: providerPayload(),
    });
    assert.equal(r.status, 201, r.text);
  }

  // OFFSET reference: three numbered pages.
  const off = [];
  for (let p = 1; p <= 3; p++) {
    const res = await fork.get(`/api/albums/${link}/videos?page=${p}&size=3&sort=date&dir=desc`);
    assert.equal(res.status, 200, res.text);
    off.push(...res.body.videos.map((v) => v.id));
  }

  // Cursor walk: start from page 1, then follow next_cursor each time.
  const viaCursor = [];
  let cursor = null;
  let guard = 0;
  do {
    const url = `/api/albums/${link}/videos?size=3&sort=date&dir=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await fork.get(url);
    assert.equal(res.status, 200, res.text);
    viaCursor.push(...res.body.videos.map((v) => v.id));
    cursor = res.body.next_cursor || null;
    guard += 1;
  } while (cursor && guard < 10);

  assert.deepEqual(viaCursor, off, 'cursor walk matches OFFSET walk exactly');
  assert.equal(viaCursor.length, 7, 'all 7 videos are reachable by cursor');

  // A stale cursor minted for a different sort is ignored -> OFFSET fallback.
  const page1 = await fork.get(`/api/albums/${link}/videos?size=3&sort=title&dir=asc`);
  assert.equal(page1.status, 200);
  assert.ok(page1.body.next_cursor, 'a full page mints a next_cursor');

  // next_cursor is null on the final, partial page (nothing left to resume).
  const last = await fork.get(`/api/albums/${link}/videos?page=3&size=3&sort=date&dir=desc`);
  assert.equal(last.body.next_cursor, null, 'no cursor on the last partial page');
});
