// tests/unit/turso.test.mjs - the HTTP client that talks to Turso.
// It runs against a real HTTP server speaking the same protocol, so encoding,
// decoding, errors and timeouts are all exercised.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTursoClient, httpUrlFor } from '../../functions/_lib/turso.js';
import { startTursoFake } from '../helpers/turso-server.mjs';

test('libsql:// addresses become https:// for the HTTP API', () => {
  assert.equal(httpUrlFor('libsql://demo.turso.io'), 'https://demo.turso.io');
  assert.equal(httpUrlFor('https://demo.turso.io/'), 'https://demo.turso.io');
  assert.equal(httpUrlFor('  '), '');
});

test('statements, binding and row shapes match what D1 returns', async () => {
  const turso = await startTursoFake();
  try {
    const db = createTursoClient({ url: turso.url, token: turso.token });
    await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, score REAL, note TEXT)').run();
    const inserted = await db
      .prepare('INSERT INTO t (name, score, note) VALUES (?, ?, ?)')
      .bind('clip one', 2.5, null)
      .run();
    assert.equal(inserted.success, true);
    assert.equal(inserted.meta.last_row_id, 1);
    assert.equal(inserted.meta.changes, 1);

    const row = await db.prepare('SELECT id, name, score, note FROM t WHERE id = ?').bind(1).first();
    assert.deepEqual(row, { id: 1, name: 'clip one', score: 2.5, note: null });

    const value = await db.prepare('SELECT name FROM t WHERE id = ?').bind(1).first('name');
    assert.equal(value, 'clip one');

    const all = await db.prepare('SELECT * FROM t').all();
    assert.equal(all.results.length, 1);
    assert.equal(all.results[0].name, 'clip one');
  } finally {
    await turso.close();
  }
});

test('a batch sends every statement in one request', async () => {
  const turso = await startTursoFake();
  try {
    const db = createTursoClient({ url: turso.url, token: turso.token });
    await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)').run();
    const before = turso.state.calls;
    const out = await db.batch([
      db.prepare('INSERT INTO t (name) VALUES (?)').bind('a'),
      db.prepare('INSERT INTO t (name) VALUES (?)').bind('b'),
    ]);
    assert.equal(out.length, 2);
    assert.equal(turso.state.calls, before + 1, 'one HTTP call, not two');
    const count = await db.prepare('SELECT COUNT(*) AS n FROM t').first();
    assert.equal(count.n, 2);
  } finally {
    await turso.close();
  }
});

test('a broken query throws a message the caller can log', async () => {
  const turso = await startTursoFake();
  try {
    const db = createTursoClient({ url: turso.url, token: turso.token });
    await assert.rejects(() => db.prepare('SELECT * FROM nope').all(), /turso_error: .*nope/i);
  } finally {
    await turso.close();
  }
});

test('a wrong token is an error, not an empty answer', async () => {
  const turso = await startTursoFake({ token: 'right-token' });
  try {
    const db = createTursoClient({ url: turso.url, token: 'wrong-token' });
    await assert.rejects(() => db.prepare('SELECT 1 AS n').first(), /turso_http_401/);
  } finally {
    await turso.close();
  }
});

test('a slow database times out instead of hanging the page', async () => {
  const turso = await startTursoFake();
  try {
    const db = createTursoClient({ url: turso.url, token: turso.token, timeoutMs: 500 });
    turso.state.delayMs = 900;
    await assert.rejects(() => db.prepare('SELECT 1 AS n').first(), /timed out/);
  } finally {
    turso.state.delayMs = 0;
    await turso.close();
  }
});
