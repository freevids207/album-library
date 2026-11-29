// tests/unit/record-upload-body.test.mjs
// Regression (2026-11-27): recordSingleUpload() built the upload's details and
// then called post('/uploads/record') with NO body. The server only accepts a
// JSON body, so it answered 415 and EVERY finished upload failed with
// "Upload failed." - even when the file had uploaded fine. The upload looked
// broken on every server while the real fault was this one missing argument.

import test from 'node:test';
import assert from 'node:assert/strict';

function installBrowserShims() {
  globalThis.window = globalThis.window || {};
  globalThis.document = { cookie: 'al_csrf=testtoken123' };
}

test('a finished upload sends its details to /api/uploads/record', async () => {
  installBrowserShims();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, video: { id: 7, link_id: 'abcdefghij1234567890' } }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const { recordSingleUpload } = await import('../../public/js/provider.js');
    const file = new File([new Uint8Array(8)], 'clip.mp4', { type: 'video/mp4' });
    const out = await recordSingleUpload({
      server: 'gofile',
      provider: { status: 'ok', data: { id: '795a5ac0-d4e7-42bc-ae59-990659ed26db' } },
      file,
      idempotencyKey: 'a'.repeat(32),
      albumId: 12,
      mirrors: [],
    });

    assert.equal(out.video.id, 7);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/api/uploads/record');
    const init = seen[0].init;
    assert.equal(init.method, 'POST');
    assert.match(String(init.headers['content-type'] || ''), /application\/json/);
    assert.ok(init.body, 'the request must carry a body - an empty one is rejected with HTTP 415');

    const body = JSON.parse(init.body);
    assert.equal(body.filename, 'clip.mp4');
    assert.equal(body.file_size, 8);
    assert.equal(body.server, 'gofile');
    assert.equal(body.album_id, 12);
    assert.equal(body.idempotency_key, 'a'.repeat(32));
    assert.equal(body.provider.data.id, '795a5ac0-d4e7-42bc-ae59-990659ed26db');
    // The chunked flow sends the node instead of the provider payload.
    assert.equal(body.node_id, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the chunked flow records the upload node, not a provider payload', async () => {
  installBrowserShims();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, video: { id: 8 } }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const { recordSingleUpload } = await import('../../public/js/provider.js');
    const file = new File([new Uint8Array(4)], 'clip2.mp4', { type: 'video/mp4' });
    await recordSingleUpload({
      server: 'anonmp4',
      provider: { node_id: 'node-1', node_token: 'tok-1', upload_url: 'https://node.example/u' },
      file,
      idempotencyKey: 'b'.repeat(32),
      albumId: null,
      mirrors: [{ server: 'gofile', provider: { status: 'ok', data: { id: 'x' } } }],
    });

    const body = JSON.parse(seen[0].init.body);
    assert.equal(body.node_id, 'node-1');
    assert.equal(body.node_token, 'tok-1');
    assert.equal(body.provider, undefined);
    assert.equal(body.mirrors.length, 1);
    assert.equal(body.mirrors[0].server, 'gofile');
  } finally {
    globalThis.fetch = realFetch;
  }
});
