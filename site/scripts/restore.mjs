#!/usr/bin/env node
// scripts/restore.mjs - restore a backup produced by scripts/backup.mjs.
//
//   npm run restore -- --local                     newest backup -> local D1
//   npm run restore -- --local --file <base-path>  a specific backup
//   npm run restore -- --local --dir <path>        restore into another
//                                                   persistence dir (used to
//                                                   test on a FRESH local D1)
//   npm run restore -- --remote                    live database - requires
//                                                   typing the confirmation
//
// The schema file is applied first and the data file second. That order is
// required (see scripts/backup.mjs) and was verified on a fresh local D1.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';

const PROJECT = 'album-library';

function fail(msg) {
  console.error(`\nERROR: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { local: false, remote: false, file: null, dir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--local') args.local = true;
    else if (a === '--remote') args.remote = true;
    else if (a === '--file') args.file = argv[++i];
    else if (a === '--dir') args.dir = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log('\nUsage: npm run restore -- (--local | --remote) [--file <path>] [--dir <persist-dir>]\n');
      process.exit(0);
    } else fail(`Unknown argument: ${a}`);
  }
  if (args.local === args.remote) fail('Choose exactly one target: --local or --remote.');
  return args;
}

function newestBackup(target) {
  if (!fs.existsSync('backups')) fail('No backups/ folder. Run `npm run backup:export` first.');
  const prefix = `d1-${target}-`;
  const pairs = fs
    .readdirSync('backups')
    .filter((f) => f.endsWith('-schema.sql') && f.startsWith(prefix))
    .map((f) => f.slice(0, -'-schema.sql'.length))
    .sort();
  if (!pairs.length) fail(`No backup pair for target "${target}" in backups/. Run \`npm run backup:export\` first.`);
  return path.join('backups', pairs[pairs.length - 1]);
}

function wrangler(file, target, persistTo) {
  const wranglerJs = path.join('node_modules', 'wrangler', 'bin', 'wrangler.js');
  const useNode = fs.existsSync(wranglerJs);
  const args = ['d1', 'execute', PROJECT, target === 'remote' ? '--remote' : '--local', '--file', file];
  if (persistTo && target !== 'remote') args.push('--persist-to', persistTo);
  const full = useNode ? [wranglerJs, ...args] : args;
  console.log(`Applying ${file} -> ${target}${persistTo && target !== 'remote' ? ` (${persistTo})` : ''}`);
  const command = useNode ? process.execPath : process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const res = spawnSync(command, useNode ? full : ['wrangler', ...full], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (res.status !== 0 || /\[ERROR\]/.test(out)) {
    fail(`Restore failed while applying ${file}:\n  ${out.trim().split('\n').slice(-8).join('\n  ')}`);
  }
}

function countRows(target, persistTo) {
  const sql =
    "SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table') AS tables," +
    ' (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM albums) AS albums,' +
    " (SELECT value FROM settings WHERE key='initialized') AS initialized," +
    " (SELECT value FROM settings WHERE key='registration_mode') AS registration_mode";
  const wranglerJs = path.join('node_modules', 'wrangler', 'bin', 'wrangler.js');
  const useNode = fs.existsSync(wranglerJs);
  const args = ['d1', 'execute', PROJECT, target === 'remote' ? '--remote' : '--local', '--command', sql, '--json'];
  if (persistTo && target !== 'remote') args.push('--persist-to', persistTo);
  const full = useNode ? [wranglerJs, ...args] : args;
  const command = useNode ? process.execPath : process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const res = spawnSync(command, useNode ? full : ['wrangler', ...full], {
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  const text = `${res.stdout || ''}`;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return (parsed.results && parsed.results[0]) || null;
  } catch {
    return null;
  }
}

async function confirmRemote() {
  if (!process.stdin.isTTY) fail('--remote needs an interactive terminal: it overwrites the LIVE database.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) =>
    rl.question('\nThis OVERWRITES the live database with a backup. Type RESTORE REMOTE to continue: ', resolve)
  );
  rl.close();
  if (String(answer || '').trim() !== 'RESTORE REMOTE') fail('Confirmation did not match. Nothing was changed.');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = args.remote ? 'remote' : 'local';
  let base = args.file || newestBackup(target);
  base = base.replace(/-schema\.sql$/, '').replace(/-data\.sql$/, '');
  const schema = `${base}-schema.sql`;
  const data = `${base}-data.sql`;
  for (const f of [schema, data]) {
    if (!fs.existsSync(f)) fail(`Missing ${f}. A backup is a PAIR of files (-schema.sql and -data.sql).`);
  }

  if (args.remote) await confirmRemote();

  wrangler(schema, target, args.dir);
  wrangler(data, target, args.dir);

  const row = countRows(target, args.dir);
  console.log('\nRestore finished. Read-back check:');
  console.log(row ? `  ${JSON.stringify(row)}` : '  (could not read counts back)');
  console.log(`\nDone: ${target} restored from ${base}.`);
}

main().catch((err) => {
  console.error(`\nFAILED: ${err && err.message ? err : err}`);
  process.exit(1);
});