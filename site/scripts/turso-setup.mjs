// scripts/turso-setup.mjs - `npm run turso:setup`
// Applies turso/cold-schema.sql to the Turso database named by
// TURSO_DATABASE_URL + TURSO_AUTH_TOKEN (or site/.dev.vars).
// It never prints the token and never touches Cloudflare.

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTursoClient, httpUrlFor } from '../functions/_lib/turso.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function readDevVars() {
  const out = {};
  const file = path.join(ROOT, '.dev.vars');
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const local = readDevVars();
const url = process.env.TURSO_DATABASE_URL || local.TURSO_DATABASE_URL;
const token = process.env.TURSO_AUTH_TOKEN || local.TURSO_AUTH_TOKEN;

if (!url || !token) {
  console.log('No Turso database configured yet.');
  console.log('Add these two lines to site/.dev.vars (or set them as Cloudflare secrets):');
  console.log('  TURSO_DATABASE_URL=libsql://your-database.turso.io');
  console.log('  TURSO_AUTH_TOKEN=<the token from the Turso dashboard>');
  console.log('Then run this again. Nothing was changed.');
  process.exit(1);
}

const sqlFile = path.join(ROOT, 'turso', 'cold-schema.sql');
const statements = readFileSync(sqlFile, 'utf8')
  .split(';')
  .map((s) => s.trim())
  .filter((s) => s.length && !s.split(/\r?\n/).every((line) => line.trim().startsWith('--')));

const db = createTursoClient({ url, token });
console.log(`Turso: applying ${statements.length} statement(s) to ${httpUrlFor(url)}`);
for (const sql of statements) {
  await db.prepare(sql).run();
}
console.log('Turso: the cold store tables exist. Nothing in Cloudflare was changed.');
