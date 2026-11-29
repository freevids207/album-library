#!/usr/bin/env node
// scripts/backup.mjs - full D1 backup (PROMPT.md section 20).
//
//   npm run backup:export              -> the remote (live) database
//   npm run backup:export -- --local   -> the local development database
//
// Writes a timestamped PAIR of SQL files into backups/ (git-ignored):
//   d1-remote-<stamp>-schema.sql   tables, indexes (no data)
//   d1-remote-<stamp>-data.sql     every row
//
// Two files on purpose: a single combined dump cannot be applied in one pass,
// because wrangler exports `users` before `invitation_codes`, and the INSERT
// into users then fails with "no such table: main.invitation_codes" and the
// whole batch rolls back. Applying the schema first and the data second works
// - that is exactly what scripts/restore.mjs does, and it was tested on a
// fresh local D1 (see PROGRESS.md).
//
// The dump holds NO secret: PASSWORD_VAULT_KEY, SESSION_SECRET and
// PROVIDER_SECRET_KEY live in Pages secrets / .dev.vars. Keep those files
// separately - without them the password vault and the stored provider
// deletion tokens cannot be read from a restored backup.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PROJECT = 'album-library';
const local = process.argv.includes('--local');
const target = local ? '--local' : '--remote';
const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 15);
const dir = 'backups';
fs.mkdirSync(dir, { recursive: true });

const wranglerJs = path.join('node_modules', 'wrangler', 'bin', 'wrangler.js');
const useNode = fs.existsSync(wranglerJs);

function exportTo(flag, out) {
  const args = useNode
    ? [wranglerJs, 'd1', 'export', PROJECT, target, flag, '--output', out]
    : ['wrangler', 'd1', 'export', PROJECT, target, flag, '--output', out];
  console.log(`Exporting ${PROJECT} (${local ? 'local' : 'remote'}) ${flag} -> ${out}`);
  const res = spawnSync(useNode ? process.execPath : 'npx', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  const ok = res.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 0;
  if (!ok) {
    const tail = `${res.stdout || ''}\n${res.stderr || ''}`.trim().split('\n').slice(-6).join('\n  ');
    console.error(`\nBackup FAILED for ${out}:\n  ${tail}`);
  }
  return ok;
}

const schema = path.join(dir, `d1-${local ? 'local' : 'remote'}-${stamp}-schema.sql`);
const data = path.join(dir, `d1-${local ? 'local' : 'remote'}-${stamp}-data.sql`);

const okSchema = exportTo('--no-data', schema);
const okData = okSchema ? exportTo('--no-schema', data) : false;

if (!okSchema || !okData) process.exit(1);

const kb = (f) => Math.round(fs.statSync(f).size / 1024);
console.log(`\nBackup OK: ${schema} (${kb(schema)} KB) + ${data} (${kb(data)} KB)`);
console.log('It contains schema + data, but NO secrets. Keep owner-private/ and .dev.vars safe and separate.');
console.log('Restore locally with:  npm run restore -- --local');
console.log('Test a restore regularly - see DEPLOY_CHECKLIST.md.');