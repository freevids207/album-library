// tests/helpers/turso-server.mjs
// A REAL little Turso stand-in: an HTTP server speaking the /v2/pipeline
// protocol, backed by node:sqlite. Tests point TURSO_DATABASE_URL at it, so the
// production client, encoding and error handling are all exercised for real
// (no fetch mocking).

import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

function encodeCell(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'bigint') return { type: 'integer', value: value.toString() };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { type: 'integer', value: String(value) }
      : { type: 'float', value: String(value) };
  }
  if (value instanceof Uint8Array) {
    return { type: 'blob', value: Buffer.from(value).toString('base64') };
  }
  return { type: 'text', value: String(value) };
}

function decodeCell(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer' || cell.type === 'float') return Number(cell.value);
  if (cell.type === 'blob') return new Uint8Array(Buffer.from(cell.value, 'base64'));
  return cell.value;
}

export async function startTursoFake({ token = 'turso-test-token' } = {}) {
  const raw = new DatabaseSync(':memory:');
  const state = { calls: 0, delayMs: 0, lastSql: null };

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/v2/pipeline')) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      state.calls += 1;
      const respond = () => {
        if (res.writableEnded || res.destroyed) return;
        let requests = [];
        try {
          requests = JSON.parse(body).requests || [];
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"bad json"}');
          return;
        }
        const results = requests.map((entry) => {
          if (entry.type === 'close') return { type: 'ok', response: { type: 'close' } };
          const sql = entry.stmt && entry.stmt.sql;
          state.lastSql = sql;
          try {
            const stmt = raw.prepare(sql);
            const args = ((entry.stmt && entry.stmt.args) || []).map(decodeCell);
            if (/^\s*(select|with|pragma)/i.test(sql)) {
              const rows = stmt.all(...args);
              const cols = rows.length ? Object.keys(rows[0]).map((name) => ({ name, decltype: null })) : [];
              return {
                type: 'ok',
                response: {
                  type: 'execute',
                  result: {
                    cols,
                    rows: rows.map((row) => Object.values(row).map(encodeCell)),
                    affected_row_count: 0,
                    last_insert_rowid: null,
                  },
                },
              };
            }
            const info = stmt.run(...args);
            return {
              type: 'ok',
              response: {
                type: 'execute',
                result: {
                  cols: [],
                  rows: [],
                  affected_row_count: Number(info.changes),
                  last_insert_rowid: Number(info.lastInsertRowid),
                },
              },
            };
          } catch (err) {
            return { type: 'error', error: { message: err && err.message ? err.message : 'sql failed' } };
          }
        });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results }));
      };
      if (state.delayMs > 0) setTimeout(respond, state.delayMs);
      else respond();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    raw,
    state,
    exec(sql) {
      raw.exec(sql);
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
