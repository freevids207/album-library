// tests/integration/remote-upload.test.mjs - uploads by level (a Master must
// be able to upload) and the "paste a link" flow added at the owner's request.
// The link endpoint is only exercised on its validation paths here: the success
// path talks to the live provider, so it is checked by hand (see PROGRESS.md).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp, providerPayload } from '../helpers/app.mjs';

const PW = 'Aa1#@3gH';

async function loginAs(app, username, role) {
  await app.seedUser({ username, role });
  const fork = await app.fork();
  await fork.login(username, PW);
  return fork;
}

test('a Master can upload into their own album and into a public folder', async () => {
  const app = await makeApp();
  const master = await loginAs(app, 'master01', 3);

  const alb = await master.post('/api/albums', { name: 'Master clips', visibility: 'private' });
  assert.equal(alb.status, 201, alb.text);

  const own = await master.post('/api/uploads/record', {
    filename: 'clip.mp4',
    file_size: 4096,
    idempotency_key: 'master-key-0001',
    album_id: alb.body.album.id,
    provider: providerPayload(),
  });
  assert.equal(own.status, 201, own.text);
  assert.equal(own.body.video.album_id, alb.body.album.id);

  // the shared drive is gone: the server refuses a new shared folder outright
  const refusedShared = await master.post('/api/albums', { name: 'Shared again', type: 'shared' });
  assert.equal(refusedShared.status, 410, 'the shared drive has been removed');

  const publicAlb = await master.post('/api/albums', { name: 'Public clips', visibility: 'public' });
  assert.equal(publicAlb.status, 201, publicAlb.text);
  assert.equal(publicAlb.body.album.visibility, 'public', 'below level 4 a folder is always public');

  const inShared = await master.post('/api/uploads/record', {
    filename: 'shared-clip.mkv',
    file_size: 2048,
    idempotency_key: 'master-key-0002',
    album_id: publicAlb.body.album.id,
    provider: providerPayload(),
  });
  assert.equal(inShared.status, 201, inShared.text);
  assert.equal(inShared.body.video.album_id, publicAlb.body.album.id);

  // and unorganized uploads work too
  const loose = await master.post('/api/uploads/record', {
    filename: 'loose.mp4',
    file_size: 1024,
    idempotency_key: 'master-key-0003',
    provider: providerPayload(),
  });
  assert.equal(loose.status, 201, loose.text);
});

test('a Newbie can upload the same way (uploads are not level-gated)', async () => {
  const app = await makeApp();
  const newbie = await loginAs(app, 'newbie01', 1);
  const rec = await newbie.post('/api/uploads/record', {
    filename: 'holiday.mov',
    file_size: 2048,
    idempotency_key: 'newbie-key-0001',
    provider: providerPayload(),
  });
  assert.equal(rec.status, 201, rec.text);
  assert.equal(rec.body.video.mine, true);
});

test('link uploads accept guests, but junk URLs never reach the provider', async () => {
  const app = await makeApp();

  // guests may use it while guest uploads are on (the default)
  const anon = await app.fork();
  const guestJunk = await anon.post('/api/uploads/from-link', { url: 'javascript:alert(1)' });
  assert.equal(guestJunk.status, 422, guestJunk.text);
  assert.equal(guestJunk.body.error.code, 'remote');

  // ... and are refused when the Super Master turned guest uploads off
  await app.setSetting('guest_uploads_enabled', '0');
  const anon2 = await app.fork();
  const guestBlocked = await anon2.post('/api/uploads/from-link', { url: 'javascript:alert(1)' });
  assert.equal(guestBlocked.status, 403);
  assert.equal(guestBlocked.body.error.code, 'guest_disabled');
  await app.setSetting('guest_uploads_enabled', '1');

  const user = await loginAs(app, 'newbie01', 1);

  const missing = await user.post('/api/uploads/from-link', {});
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.body.error.code, 'url');

  const js = await user.post('/api/uploads/from-link', { url: 'javascript:alert(1)' });
  assert.equal(js.status, 422, js.text);
  assert.equal(js.body.error.code, 'remote');

  const local = await user.post('/api/uploads/from-link', { url: 'http://localhost/video.mp4' });
  assert.equal(local.status, 422, local.text);

  const badTitle = await user.post('/api/uploads/from-link', { url: 'https://example.com/a.mp4', title: '   ' });
  assert.equal([400, 422].includes(badTitle.status), true, badTitle.text);
});

test('the Super Master sets the upload queue size once, between 1 and 8', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const superFork = await app.fork();
  await superFork.login(sup.username, sup.password);

  assert.equal((await app.get('/api/config')).body.upload_concurrency, 2, 'default queue size is 2');

  const tooBig = await superFork.patch('/api/admin/settings', { upload_concurrency: 99 });
  assert.equal(tooBig.status, 200, tooBig.text);
  assert.equal((await app.get('/api/config')).body.upload_concurrency, 8, 'clamped to 8');

  await superFork.patch('/api/admin/settings', { upload_concurrency: 0 });
  assert.equal((await app.get('/api/config')).body.upload_concurrency, 1, 'clamped to 1');

  await superFork.patch('/api/admin/settings', { upload_concurrency: '5' });
  assert.equal((await app.get('/api/config')).body.upload_concurrency, 5);

  // only the Super Master may change it
  const newbie = await loginAs(app, 'newbie01', 1);
  assert.equal((await newbie.patch('/api/admin/settings', { upload_concurrency: 8 })).status, 403);
  assert.equal((await app.get('/api/config')).body.upload_concurrency, 5, 'unchanged after the denial');
});

test('a link upload can be recorded with an unknown size, a file upload still cannot', async () => {
  const app = await makeApp();
  const user = await loginAs(app, 'newbie01', 1);

  const remote = await user.post('/api/uploads/record', {
    filename: 'remote-video.mp4',
    file_size: 0,
    remote_link: true,
    idempotency_key: 'link-key-0001',
    provider: providerPayload(),
  });
  assert.equal(remote.status, 201, remote.text);

  const noSize = await user.post('/api/uploads/record', {
    filename: 'x.mp4',
    file_size: 0,
    idempotency_key: 'link-key-0002',
    provider: providerPayload(),
  });
  assert.equal(noSize.status, 400, 'a normal upload still needs a real size');
  assert.equal(noSize.body.error.code, 'file');
});

// ---------------------------------------------------------------------------
// Chunked uploads: /uploads/node hands out a receiver, /uploads/node-info
// returns the finished video. The provider side is stubbed here; the real
// chain was verified against the live provider (200 MB, see PROGRESS.md).
// ---------------------------------------------------------------------------
function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

const NODE_URL = 'https://anonmp4-egde-9991.example.workers.dev/upload/recever/abc123';

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('the upload-node hand-out follows the guest switch, the type list and the provider', async () => {
  const app = await makeApp();
  let calls = [];
  const restore = stubFetch(async (url) => {
    calls.push(String(url));
    return jsonRes({ status: true, node_id: 'node12345', upload_url: NODE_URL, node_token: 'tok-abc-DEF_123' });
  });
  try {
    // guests may start an upload while guest uploads are on
    const anon = await app.fork();
    const ok = await anon.post('/api/uploads/node', { filename: 'clip.mp4' });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.node.node_id, 'node12345');
    assert.equal(ok.body.node.upload_url, NODE_URL);
    assert.match(calls[0], /\/get-upload-node$/);

    // ... but not once the Super Master turned them off
    await app.setSetting('guest_uploads_enabled', '0');
    const anon2 = await app.fork();
    const blocked = await anon2.post('/api/uploads/node', { filename: 'clip.mp4' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'guest_disabled');
    await app.setSetting('guest_uploads_enabled', '1');

    // file-type rule applies before any provider call
    const user = await loginAs(app, 'newbie01', 1);
    const before = calls.length;
    const badExt = await user.post('/api/uploads/node', { filename: 'notes.txt' });
    assert.equal(badExt.status, 400, badExt.text);
    assert.equal(calls.length, before, 'the provider is never called for a rejected file');

    const noName = await user.post('/api/uploads/node', {});
    assert.equal(noName.status, 400);

    // a receiver that is not https must never reach a browser
    restore();
    const restore2 = stubFetch(async () => jsonRes({ status: true, node_id: 'n1', upload_url: 'http://evil.test/x', node_token: 't' }));
    try {
      const evil = await user.post('/api/uploads/node', { filename: 'clip.mp4' });
      assert.equal(evil.status, 502, evil.text);
    } finally {
      restore2();
    }

    // provider failure surfaces as 502 with its message
    const restore3 = stubFetch(async () => jsonRes({ status: 'error', message: 'No slots left.' }, 503));
    try {
      const down = await user.post('/api/uploads/node', { filename: 'clip.mp4' });
      assert.equal(down.status, 502);
      assert.match(down.body.error.message, /No slots left/);
    } finally {
      restore3();
    }
  } finally {
    restore();
  }
});

test('node-info answers with a shape-checked provider payload, or a clear failure', async () => {
  const app = await makeApp();
  const user = await loginAs(app, 'newbie01', 1);

  // malformed session ids are rejected without contacting the provider
  const badTok = await user.post('/api/uploads/node-info', {
    node_id: 'node12345',
    node_token: 'no spaces allowed',
    filename: 'clip.mp4',
  });
  assert.equal(badTok.status, 400, badTok.text);
  const badNode = await user.post('/api/uploads/node-info', { node_id: 'x', node_token: 'tok-abc-DEF_123', filename: 'a.mp4' });
  assert.equal(badNode.status, 400);

  const good = providerPayload();
  const restore = stubFetch(async (url) => {
    assert.match(String(url), /\/get-video-node$/);
    return jsonRes({ success: true, ...good });
  });
  try {
    const info = await user.post('/api/uploads/node-info', {
      node_id: 'node12345',
      node_token: 'tok-abc-DEF_123',
      filename: 'clip.mp4',
    });
    assert.equal(info.status, 200, info.text);
    assert.equal(info.body.provider.video_id, good.video_id);
    assert.equal(info.body.provider.watch_url, good.watch_url);
  } finally {
    restore();
  }

  // a payload without a usable video id must not be passed through
  const restore2 = stubFetch(async () => jsonRes({ success: true, watch_url: 'https://provider.test/v/x' }));
  try {
    const noId = await user.post('/api/uploads/node-info', {
      node_id: 'node12345',
      node_token: 'tok-abc-DEF_123',
      filename: 'clip.mp4',
    });
    assert.equal(noId.status, 502, noId.text);
    assert.match(noId.body.error.message, /video id/i);
  } finally {
    restore2();
  }

  // guests lose the endpoint together with guest uploads
  await app.setSetting('guest_uploads_enabled', '0');
  const anon = await app.fork();
  const blocked = await anon.post('/api/uploads/node-info', {
    node_id: 'node12345',
    node_token: 'tok-abc-DEF_123',
    filename: 'clip.mp4',
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'guest_disabled');
});

// ---------------------------------------------------------------------------
// Merged record - the browser's normal path since 2026-10-30: the chunked
// upload hands the upload NODE straight to /uploads/record and the server
// asks the provider for the finished video inside that SAME request. One
// Functions call and one rate-limit consume per file (the separate
// /uploads/node-info call used to burn the hourly budget twice per file -
// 30 finished files per hour - and locked TractorBoy80 out mid-batch).
// ---------------------------------------------------------------------------
test('record accepts the upload node directly (merged node-info + record)', async () => {
  const app = await makeApp();
  const user = await loginAs(app, 'newbie01', 1);
  const good = providerPayload();
  const calls = [];
  const restore = stubFetch(async (url) => {
    calls.push(String(url));
    assert.match(String(url), /\/get-video-node$/);
    return jsonRes({ success: true, ...good });
  });
  try {
    const rec = await user.post('/api/uploads/record', {
      node_id: 'node12345',
      node_token: 'tok-abc-DEF_123',
      filename: 'clip.mp4',
      file_size: 2048,
      idempotency_key: 'merged-node-key-0001',
    });
    assert.equal(rec.status, 201, rec.text);
    assert.ok(calls.some((u) => /\/get-video-node$/.test(u)), 'the server fetched the details from the node');
    assert.equal(rec.body.video.watch_url, good.watch_url);
    assert.equal(rec.body.video.mine, true, 'the file was catalogued for the uploader');
  } finally {
    restore();
  }

  // no node AND no provider payload -> clean 422, never a 500
  const empty = await user.post('/api/uploads/record', {
    filename: 'clip.mp4',
    file_size: 2048,
    idempotency_key: 'merged-node-key-0002',
  });
  assert.equal(empty.status, 422, empty.text);
  assert.equal(empty.body.error.code, 'provider');
});

// ---------------------------------------------------------------------------
// Hourly upload budget: one value PER RANK from the Super Master settings
// (owner, 2026-10-30: "change this limit possibly infinite and different for
// different levels too"). 0 = unlimited, blank = the site default.
// ---------------------------------------------------------------------------
test('the hourly upload budget is per rank, and 0 means unlimited', async () => {
  const app = await makeApp();
  const newbie = await loginAs(app, 'newbie01', 1);
  const restore = stubFetch(async () =>
    jsonRes({ status: true, node_id: 'node12345', upload_url: NODE_URL, node_token: 'tok-abc-DEF_123' })
  );
  try {
    // one start per hour for Newbies -> the second attempt is a clear 429
    await app.setSetting('upload_rate_newbie', '1');
    const first = await newbie.post('/api/uploads/node', { filename: 'clip.mp4' });
    assert.equal(first.status, 200, first.text);
    const second = await newbie.post('/api/uploads/node', { filename: 'clip.mp4' });
    assert.equal(second.status, 429, second.text);
    assert.equal(second.body.error.code, 'rate_limited');
    assert.ok(second.body.error.retry_after > 0, 'the client can show how long to wait');

    // a REJECTED file never burns the allowance (validation runs first)
    await app.setSetting('upload_rate_newbie', '1');
    const badExt = await newbie.post('/api/uploads/node', { filename: 'notes.txt' });
    assert.equal(badExt.status, 400);

    // 0 = unlimited (owner: "possibly infinite")
    await app.setSetting('upload_rate_newbie', '0');
    for (let i = 0; i < 3; i++) {
      const ok = await newbie.post('/api/uploads/node', { filename: 'clip.mp4' });
      assert.equal(ok.status, 200, ok.text);
    }

    // blank/missing = the site default (200/hour for accounts) - checked on a
    // FRESH account so the earlier block's row cannot interfere
    await app.setSetting('upload_rate_newbie', '');
    const newbie2 = await loginAs(app, 'newbie02', 1);
    const fallback = await newbie2.post('/api/uploads/node', { filename: 'clip.mp4' });
    assert.equal(fallback.status, 200, fallback.text);

    // guests have their OWN budget key (per IP)
    await app.setSetting('upload_rate_guest', '1');
    const anon = await app.fork();
    const g1 = await anon.post('/api/uploads/node', { filename: 'clip.mp4' });
    assert.equal(g1.status, 200, g1.text);
    const g2 = await anon.post('/api/uploads/node', { filename: 'clip.mp4' });
    assert.equal(g2.status, 429, g2.text);
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// DAILY upload budget: one value PER RANK (owner, 2026-10-31: "per hour
// different for each rank with option for infinite"), enforced when the file
// is recorded. 0 = unlimited, blank = the legacy guest/user per-day number.
// ---------------------------------------------------------------------------
test('the daily upload budget is per rank, and 0 means unlimited', async () => {
  const app = await makeApp();
  const newbie = await loginAs(app, 'newbie01', 1);

  const record = (fork, n, key) => fork.post('/api/uploads/record', {
    filename: `clip${n}.mp4`,
    file_size: 2048,
    idempotency_key: `daily-key-${key}`,
    provider: providerPayload(),
  });

  // one finished upload per day for Newbies -> the second is a clear 429
  await app.setSetting('upload_daily_newbie', '1');
  const first = await record(newbie, 1, '0001');
  assert.equal(first.status, 201, first.text);
  const second = await record(newbie, 2, '0002');
  assert.equal(second.status, 429, second.text);
  assert.equal(second.body.error.code, 'daily_limit');
  assert.ok(second.body.error.retry_after > 0, 'the client can show how long to wait');

  // 0 = unlimited (owner: "option for infinite")
  await app.setSetting('upload_daily_newbie', '0');
  for (let i = 0; i < 3; i++) {
    const ok = await record(newbie, 10 + i, `inf${i}`);
    assert.equal(ok.status, 201, ok.text);
  }

  // blank falls back to the legacy "account uploads per day" number,
  // checked on a FRESH account so the rows above cannot interfere
  await app.setSetting('upload_daily_newbie', '');
  await app.setSetting('user_daily_uploads', '2');
  const newbie2 = await loginAs(app, 'newbie02', 1);
  assert.equal((await record(newbie2, 1, 'f001')).status, 201);
  assert.equal((await record(newbie2, 2, 'f002')).status, 201);
  const capped = await record(newbie2, 3, 'f003');
  assert.equal(capped.status, 429, capped.text);
  assert.equal(capped.body.error.code, 'daily_limit');

  // guests have their OWN key
  await app.setSetting('upload_daily_guest', '1');
  await app.setSetting('guest_uploads_enabled', '1');
  const anon = await app.fork();
  assert.equal((await record(anon, 1, 'g001')).status, 201);
  const guestHit = await record(anon, 2, 'g002');
  assert.equal(guestHit.status, 429, guestHit.text);
  assert.equal(guestHit.body.error.code, 'daily_limit');
});