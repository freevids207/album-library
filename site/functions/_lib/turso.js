// turso.js - a tiny Turso (libSQL) client shaped like Cloudflare D1.
// No dependency: Workers already have fetch, and Turso's /v2/pipeline endpoint
// takes plain JSON. Only what this project uses:
//   db.prepare(sql).bind(...).first() / .all() / .run()   and   db.batch([])
// The split store (coldstore.js) needs exactly that surface, so the archived
// half of the catalogue runs the same SQL as the D1 half.

const DEFAULT_TIMEOUT_MS = 3500;

/** libsql://name.turso.io -> https://name.turso.io (the HTTP API). */
export function httpUrlFor(url) {
  return String(url || '')
    .trim()
    .replace(/^libsql:\/\//i, 'https://')
    .replace(/^wss:\/\//i, 'https://')
    .replace(/\/+$/, '');
}

function encodeArg(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'integer', value: value ? '1' : '0' };
  if (typeof value === 'bigint') return { type: 'integer', value: value.toString() };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { type: 'integer', value: String(value) }
      : { type: 'float', value: String(value) };
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return { type: 'blob', value: btoa(bin) };
  }
  return { type: 'text', value: String(value) };
}

function decodeValue(cell) {
  if (!cell || cell.type === 'null') return null;
  switch (cell.type) {
    case 'integer':
    case 'float':
      return Number(cell.value);
    case 'text':
      return cell.value == null ? null : String(cell.value);
    case 'blob': {
      const bin = atob(cell.value || '');
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out.buffer;
    }
    default:
      return null;
  }
}

function decodeResult(result) {
  const cols = (result && result.cols ? result.cols : []).map((c) => c.name);
  const rows = (result && result.rows ? result.rows : []).map((cells) => {
    const row = {};
    cells.forEach((cell, i) => {
      row[cols[i] === undefined ? `c${i}` : cols[i]] = decodeValue(cell);
    });
    return row;
  });
  return {
    rows,
    meta: {
      changes: Number((result && result.affected_row_count) || 0),
      last_row_id:
        result && result.last_insert_rowid != null ? Number(result.last_insert_rowid) : 0,
      duration: 0,
    },
  };
}

class TursoStatement {
  constructor(client, sql, args = []) {
    this.client = client;
    this.sql = sql;
    this.args = args;
  }

  bind(...args) {
    return new TursoStatement(this.client, this.sql, args);
  }

  async all() {
    const { rows, meta } = await this.client.runSql(this.sql, this.args);
    return { results: rows, success: true, meta };
  }

  async first(column) {
    const { rows } = await this.client.runSql(this.sql, this.args);
    const row = rows[0] || null;
    if (column === undefined) return row;
    return row && row[column] !== undefined ? row[column] : null;
  }

  async run() {
    const { rows, meta } = await this.client.runSql(this.sql, this.args);
    return { results: rows, success: true, meta };
  }
}

export class TursoClient {
  constructor({ url, token, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl }) {
    this.url = httpUrlFor(url);
    this.token = String(token || '');
    const asked = Number(timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.timeoutMs = Math.max(500, Math.min(5000, asked));
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  prepare(sql) {
    return new TursoStatement(this, sql, []);
  }

  async _post(requests) {
    if (!this.url) throw new Error('turso_error: no database URL');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetchImpl(`${this.url}/v2/pipeline`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({ requests }),
        signal: controller.signal,
      });
    } catch (err) {
      const why = err && err.name === 'AbortError' ? 'timed out' : err && err.message;
      throw new Error(`turso_unreachable: ${why || 'network error'}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`turso_http_${res.status}`);

    let payload = null;
    try {
      payload = await res.json();
    } catch {
      throw new Error('turso_unexpected_reply');
    }
    const results = (payload && payload.results) || [];
    const failed = results.find((r) => r && r.type === 'error');
    if (failed) {
      const message = (failed.error && failed.error.message) || 'query failed';
      throw new Error(`turso_error: ${message}`);
    }
    return results;
  }

  async runSql(sql, args = []) {
    const [first] = await this._post([
      { type: 'execute', stmt: { sql, args: args.map(encodeArg) } },
      { type: 'close' },
    ]);
    if (!first || first.type !== 'ok' || !first.response) throw new Error('turso_unexpected_reply');
    return decodeResult(first.response.result || {});
  }

  async batch(statements) {
    const list = Array.isArray(statements) ? statements : [];
    if (!list.length) return [];
    const requests = list.map((s) => ({
      type: 'execute',
      stmt: { sql: s.sql, args: (s.args || []).map(encodeArg) },
    }));
    const results = await this._post([...requests, { type: 'close' }]);
    return results.slice(0, list.length).map((r) => {
      if (!r || r.type !== 'ok' || !r.response) throw new Error('turso_unexpected_reply');
      const { rows, meta } = decodeResult(r.response.result || {});
      return { results: rows, success: true, meta };
    });
  }
}

export function createTursoClient(options) {
  return new TursoClient(options || {});
}
