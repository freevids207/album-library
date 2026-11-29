#!/usr/bin/env node
// scripts/setup-owner.mjs — FIRST-RUN SETUP. Creates the owner account for this
// copy of Album Library.
//
//   npm run setup-owner                          -> local database (this computer)
//   npm run setup-owner -- --remote              -> the live Cloudflare database
//   npm run setup-owner -- --username Ann1234 --password "Mine#2026"
//                                                -> same, without questions
//
// It asks ONE time for:
//   * a username  - 4 to 12 English letters or digits
//   * a password  - 8 to 12 characters, letters/digits and # or @ only
//
// Then it:
//   * stores only a salted HASH of the password (the password itself is never
//     written anywhere),
//   * gives that account level 4 (the owner level, "Super Master"),
//   * every video and every folder in the database already belongs to this
//     account slot, so they all become the new owner's,
//   * switches the site out of setup mode (settings.initialized = 1),
//   * writes owner-private/super-master.json, which `npm run deploy` requires.
//
// The site shows "The site is being initialised" on every page until this has
// been run, and `npm run deploy` refuses to deploy until then as well.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';

const PROJECT = 'album-library';
const ITERATIONS = 100000;
const USERNAME_RE = /^[A-Za-z0-9]{4,12}$/;
const PASSWORD_RE = /^[A-Za-z0-9#@]{8,12}$/;
const RESERVED = new Set([
  'admin', 'admins', 'administrator', 'root', 'supermaster', 'super', 'master',
  'masters', 'moderator', 'mod', 'mods', 'system', 'sysadmin', 'guest', 'guests',
  'anonymous', 'support', 'staff', 'official', 'webmaster', 'owner', 'help',
  'security', 'billing', 'account', 'albumlibrary', 'alblibrary', 'anonymoususer',
  'nobody', 'null', 'undefined', 'testtest',
]);

function fail(msg) {
  console.error(`\nERROR: ${msg}`);
  process.exit(1);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
  return `pbkdf2-sha256$${ITERATIONS}$${salt.toString('base64')}$${dk.toString('base64')}`;
}

function checkPassword(password, hash) {
  const parts = String(hash).split('$');
  if (parts.length !== 4) return false;
  const iterations = Number(parts[1]);
  const salt = Buffer.from(parts[2], 'base64');
  const expected = Buffer.from(parts[3] || '', 'base64');
  if (!iterations || !salt.length) return false;
  const dk = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  return dk.length === expected.length && crypto.timingSafeEqual(dk, expected);
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: Boolean(process.stdin.isTTY),
});
if (process.stdin.isTTY) {
  let muted = false;
  const write = rl._writeToOutput.bind(rl);
  rl._writeToOutput = (s) => {
    if (muted) write(s.includes('\n') || s.includes('\r') ? s : '*');
    else write(s);
  };
  rl.muted = (v) => {
    muted = v;
  };
}

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      console.log(question);
      resolve('');
      return;
    }
    rl.muted(hidden);
    rl.question(question, (answer) => {
      rl.muted(false);
      if (hidden) console.log('');
      resolve(answer);
    });
  });
}

function wranglerJson(args) {
  const wranglerJs = path.join('node_modules', 'wrangler', 'bin', 'wrangler.js');
  const useNode = fs.existsSync(wranglerJs);
  const command = useNode ? process.execPath : process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const full = useNode ? [wranglerJs, ...args] : ['wrangler', ...args];
  const res = spawnSync(command, full, {
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  const text = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (res.status !== 0) fail(`The database command failed:\n  ${text.trim().split('\n').slice(-8).join('\n  ')}`);
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return (parsed[0] && parsed[0].results) || null;
  } catch {
    return null;
  }
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function main() {
  const argv = process.argv.slice(2);
  const remote = argv.includes('--remote');
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? '' : String(argv[i + 1] || '');
  };
  let username = flag('--username');
  let password = flag('--password');

  console.log('');
  console.log('============================================================');
  console.log('  Album Library - create the OWNER account (first run)');
  console.log('============================================================');
  console.log('');
  console.log('There is no username and no password in this folder yet - you pick');
  console.log('them now. They will be YOUR login for the site, and every video and');
  console.log('folder in the database becomes yours.');
  console.log('');

  if (!username) {
    username = String(await ask('New owner username (4-12 letters or digits, e.g. Ann1234): ')).trim();
  }
  username = username.trim();

  if (!USERNAME_RE.test(username)) {
    fail('A username must be 4 to 12 characters, English letters and digits only, no spaces.');
  }
  if (RESERVED.has(username.toLowerCase())) {
    fail('That username is reserved by the site. Please pick another one.');
  }

  if (!password) {
    if (!process.stdin.isTTY) {
      fail('No terminal to type in. Run again with --username NAME --password "YourPass#1".');
    }
    password = String(await ask('New owner password (8-12 characters, letters/digits and # or @): ', true)).trim();
    const again = String(await ask('Type the same password again: ', true)).trim();
    if (password !== again) fail('The two passwords do not match. Nothing was changed.');
  }

  if (!PASSWORD_RE.test(password)) {
    fail('A password must be 8 to 12 characters: letters, digits, # and @ only.');
  }

  const target = remote ? '--remote' : '--local';
  const where = remote ? 'the LIVE Cloudflare database' : 'this computer';
  console.log('');
  console.log(`Creating the owner account in ${where}...`);

  const hash = hashPassword(password);
  const normalized = username.toLowerCase();
  const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

  const existing = wranglerJson([
    'd1', 'execute', PROJECT, target, '--json',
    '--command', 'SELECT id, role_level FROM users WHERE role_level = 4 LIMIT 1;',
  ]);
  const ownerRow = existing && existing[0];

  if (ownerRow) {
    wranglerJson([
      'd1', 'execute', PROJECT, target, '--json',
      '--command',
      `UPDATE users SET username = ${sqlQuote(username)}, normalized_username = ${sqlQuote(normalized)}, ` +
        `password_hash = ${sqlQuote(hash)}, password_vault = NULL, password_updated_at = ${now}, ` +
        `must_change_password = 0, must_change_password_reason = NULL, totp_enabled = 0, ` +
        `totp_secret = NULL, totp_recovery_codes = NULL, status = 'active', updated_at = ${now} ` +
        'WHERE role_level = 4;',
    ]);
  } else {
    wranglerJson([
      'd1', 'execute', PROJECT, target, '--json',
      '--command',
      `INSERT INTO users (username, normalized_username, role_level, is_hidden, status, password_hash) ` +
        `VALUES (${sqlQuote(username)}, ${sqlQuote(normalized)}, 4, 1, 'active', ${sqlQuote(hash)});`,
    ]);
  }

  // The setup gate: the site stays on "being initialised" until this flips to 1.
  wranglerJson([
    'd1', 'execute', PROJECT, target, '--json',
    '--command',
    "UPDATE settings SET value = '1' WHERE key = 'initialized';" +
      "INSERT INTO settings (key, value) SELECT 'initialized', '1' " +
      "WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'initialized');",
  ]);

  // Read it back and prove the stored hash really matches what was typed.
  const verify = wranglerJson([
    'd1', 'execute', PROJECT, target, '--json',
    '--command',
    'SELECT u.username, u.normalized_username, u.role_level, u.password_hash, ' +
      "(SELECT value FROM settings WHERE key = 'initialized') AS initialized FROM users u " +
      "WHERE u.role_level = 4 LIMIT 1;",
  ]);
  const row = verify && verify[0];
  if (!row) fail('The account could not be read back. Nothing else was changed.');
  if (row.username !== username) fail('The username did not save correctly. Nothing else was changed.');
  if (!checkPassword(password, row.password_hash)) fail('The password did not save correctly. Try again.');
  if (String(row.initialized) !== '1') fail('The site could not be switched out of setup mode.');

  // The deploy guard reads this file.
  fs.mkdirSync('owner-private', { recursive: true });
  fs.writeFileSync(
    path.join('owner-private', 'super-master.json'),
    `${JSON.stringify({ username, password_hash: hash }, null, 2)}\n`
  );

  console.log('');
  console.log('Done. The owner account is ready.');
  console.log(`  username: ${username}`);
  console.log('  password: (the one you just typed - it is not stored in this folder)');
  console.log('');
  console.log('Write your password down somewhere safe. If you lose it, run:');
  console.log('  npm run setup-owner -- --username ' + username);
  console.log('');
  console.log('Next: start the site with START-SITE-WINDOWS.bat, or deploy it with');
  console.log('npm run deploy (which now allows deploying).');
  rl.close();
}

main().catch((err) => {
  console.error(`\nFAILED: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
