// tests/unit/catbox-provider.test.mjs
// Catbox is the replacement for FileDitch while its uploads are closed
// (2026-11-27). Its API answers a single plain-text line - the file's own
// link - so the parser must accept exactly that, refuse any other host, and
// the relay's multipart framing must stay byte-correct.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeProviderPayload,
  catboxMultipartParts,
  isAllowedProviderUrl,
  isRelayServer,
  serverById,
} from '../../functions/_lib/provider.js';

test('a Catbox plain-text link becomes a playable video record', () => {
  const out = sanitizeProviderPayload('https://files.catbox.moe/bxhjw7.mp4', 'catbox');
  assert.equal(out.ok, true);
  assert.equal(out.data.watch_url, 'https://files.catbox.moe/bxhjw7.mp4');
  // The link IS the file, so the player may stream it directly.
  assert.equal(out.data.download_url, 'https://files.catbox.moe/bxhjw7.mp4');
  assert.equal(out.data.video_id, 'cbbxhjw7mp4');
});

test('a Catbox link on any other host is refused', () => {
  const out = sanitizeProviderPayload('https://evil.example/video.mp4', 'catbox');
  assert.equal(out.ok, false);
});

test('Catbox error text never becomes a video', () => {
  const out = sanitizeProviderPayload('Error: file is too large', 'catbox');
  assert.equal(out.ok, false);
  assert.match(out.message, /Catbox rejected/);
});

test('the relayed multipart body is framed the way Catbox expects', () => {
  const { head, tail } = catboxMultipartParts('my clip.mp4', 'BOUND');
  assert.match(head, /^--BOUND\r\n/);
  assert.match(head, /name="reqtype"\r\n\r\nfileupload\r\n/);
  assert.match(head, /name="fileToUpload"; filename="my clip\.mp4"\r\n/);
  assert.match(head, /\r\n\r\n$/);
  assert.equal(tail, '\r\n--BOUND--\r\n');
});

test('Catbox is a relay server with the FileDitch size ceiling', () => {
  assert.equal(isRelayServer('catbox'), true);
  assert.equal(serverById('catbox').playable, true);
  assert.equal(serverById('catbox').max_file_bytes, 90 * 1024 * 1024);
  assert.equal(isAllowedProviderUrl('catbox', 'https://files.catbox.moe/abc.mp4'), true);
  assert.equal(isAllowedProviderUrl('catbox', 'https://files.gofile.io/abc.mp4'), false);
});
