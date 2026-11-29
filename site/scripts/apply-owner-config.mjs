#!/usr/bin/env node
// scripts/apply-owner-config.mjs
//
// Reads owner-private/*.json PROGRAMMATICALLY and never prints a secret, a
// hash or a key. It prints only: the Super Master username, success/failure
// and boolean checks.
//
//   npm run owner:apply -- --local     apply to the local D1 + write .dev.vars
//   npm run owner:apply -- --remote    apply to the remote D1, write .dev.vars
//                                      and upload the three Pages secrets
//   npm run owner:apply -- --remote --replace-super-master
//                                      overwrite an existing Super Master
//                                      (requires typing the confirmation)
//
// Safety rules honoured here:
//   * only creates a Level 4 user if none exists (idempotent)
//   * never overwrites an existing Super Master without --replace-super-master
//   * sets initialized = 1 only after reading the row back and verifying it
//   * secrets travel through a git-ignored file, never on a command line

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline';

const OWNER_DIR = 'owner-private';
const PROJECT = 'album-library';
const DEV_VARS = '.dev.vars';
const SECRET_NAMES = ['PASSWORD_VAULT_KEY', 'SESSION_SECRET', 'PROVIDER_SECRET_KEY'];

function fail(message) {
  console.error(`\nERROR: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { local: false, remote: false, replace: false };
  for (const a of argv) {
    if (a === '--local') args.local = true;
    else if (a === '--remote') args.remote = true;
    else if (a === '--replace-super-master') args.replace = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else fail(`Unknown argument: ${a}`);
  }
  if (args.help) {
    console.log('\nUsage: npm run owner:apply -- --local | --remote [--replace-super-master]\n');
    process.exit(0);
  }
  if (args.local === args.remote) {
    fail('Choose exactly one target: --local or --remote.');
  }
  return args;
}

function readOwnerFiles() {
  const smPath = path.join(OWNER_DIR, 'super-master.json');
  const secretsPath = path.join(OWNER_DIR, 'secrets.json');
  if (!fs.existsSync(smPath) || !fs.existsSync(secretsPath)) {
    fail(
      `Missing ${OWNER_DIR}/ - run "node setup-owner.mjs" first, then re-run this command.\n` +
        'Nothing was changed.'
    );
  }
  let superMaster;
  let secrets;
  try {
    superMaster = JSON.parse(fs.readFileSync(smPath, 'utf8'));
    secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
  } catch {
    fail(`${OWNER_DIR} contains unreadable JSON. Re-run "node setup-owner.mjs".`);
  }
  if (!superMaster.username || typeof superMaster.password_hash !== 'string') {
    fail('owner-private/super-master.json is missing the username or the password hash.');
  }
  if (superMaster.username !== superMaster.username.trim() || !superMaster.username.length) {
    fail('The stored Super Master username looks invalid (leading or trailing space).');
  }
  if (!/^pbkdf2-sha256\$[0-9]{4,7}\$[A-Za-z0-9+/]{16,}={0,2}\$[A-Za-z0-9+/]{16,}={0,2}$/.test(superMaster.password_hash)) {
    // format: pbkdf2-sha256$ITERATIONS$SALT_BASE64$HASH_BASE64
    fail('The stored password hash does not look like the expected format.');
  }
  const iterations = Number(superMaster.password_hash.split('$')[1]);
  if (!Number.isFinite(iterations) || iterations < 1000 || iterations > 100000) {
    fail('The stored PBKDF2 iteration count is outside the supported range (1000 - 100000).');
  }
  for (const name of SECRET_NAMES) {
    const value = secrets[name];
    if (typeof value !== 'string' || !value.length) fail(`owner-private/secrets.json is missing ${name}.`);
    let decoded;
    try {
      decoded = Buffer.from(value, 'base64');
    } catch {
      decoded = Buffer.alloc(0);
    }
    if (decoded.length !== 32) fail(`${name} must be 32 random bytes encoded as base64.`);
  }
  return { superMaster, secrets };
}

function writeDevVars(secrets) {
  const lines = SECRET_NAMES.map((name) => `${name}=${secrets[name]}`);
  fs.writeFileSync(DEV_VARS, `${lines.join('\n')}\n`, { mode: 0o600 });
  return path.resolve(DEV_VARS);
}

function wranglerEntry() {
  const candidates = [
    path.join('node_modules', 'wrangler', 'bin', 'wrangler.js'),
    path.join('node_modules', '.bin', 'wrangler'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && c.endsWith('.js')) return c;
  }
  return null;
}

function runWrangler(args, { allowFailure = false } = {}) {
  const entry = wranglerEntry();
  const command = entry ? process.execPath : process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const argv = entry ? [entry, ...args] : ['wrangler', ...args];
  const res = spawnSync(command, argv, {
    encoding: 'utf8',
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  if (res.status !== 0 && !allowFailure) {
    const tail = `${stdout}\n${stderr}`.trim().split('\n').slice(-8).join('\n  ');
    throw new Error(`wrangler ${args.slice(0, 2).join(' ')} failed:\n  ${tail}`);
  }
  return { ok: res.status === 0, stdout, stderr, status: res.status };
}

function parseJsonOutput(text) {
  if (!text) return null;
  const cleaned = text.replace(/^[^[{]*/m, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = Math.min(...['[', '{'].map((c) => (text.indexOf(c) === -1 ? Infinity : text.indexOf(c))));
    if (!Number.isFinite(start)) return null;
    const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
    if (end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function withTempSql(sql, fn) {
  const file = path.join(os.tmpdir(), `album-library-owner-${crypto.randomBytes(8).toString('hex')}.sql`);
  fs.writeFileSync(file, sql, { mode: 0o600 });
  try {
    return fn(file);
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Read-only SELECT via --command.
 *
 * NOTE: `wrangler d1 execute --file --json` does NOT return the selected rows -
 * its `results` array contains a summary object ("Total queries executed", ...)
 * instead. Only `--command` returns real rows, so every read-back check uses
 * --command. Read statements are constant SQL (never a secret, never a hash),
 * so putting them on the argv of a child process is safe; wrangler is spawned
 * WITHOUT a shell, so the text cannot be interpreted as extra commands.
 */
function d1Select(sql, target) {
  const args = ['d1', 'execute', PROJECT, target === 'remote' ? '--remote' : '--local', '--command', sql, '--json'];
  const res = runWrangler(args, { allowFailure: true });
  if (!res.ok) {
    throw new Error(`D1 select failed: ${(res.stderr || res.stdout).trim().split('\n').slice(-6).join('\n  ')}`);
  }
  const parsed = parseJsonOutput(res.stdout);
  if (!parsed) return [];
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return (first && first.results) || [];
}

/** Every write statement goes through a temp file: nothing lands on a command line. */
function d1Sql(sql, target) {
  return withTempSql(sql, (file) => {
    const args = ['d1', 'execute', PROJECT, target === 'remote' ? '--remote' : '--local', '--file', file, '--json'];
    const res = runWrangler(args, { allowFailure: true });
    if (!res.ok) {
      throw new Error(`D1 failed: ${(res.stderr || res.stdout).trim().split('\n').slice(-6).join('\n  ')}`);
    }
    const parsed = parseJsonOutput(res.stdout);
    if (!parsed) return [];
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    return (first && first.results) || [];
  });
}

function d1ApplySql(sql, target) {
  d1Sql(sql, target);
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function typedConfirmation(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(prompt, resolve));
  rl.close();
  return String(answer || '').trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = args.remote ? 'remote' : 'local';
  const { superMaster, secrets } = readOwnerFiles();

  console.log(`\nApplying owner configuration (${target}).`);
  console.log(`Super Master username: ${superMaster.username}`);
  console.log('(no secret, hash or key is ever printed by this script)\n');

  // 1. .dev.vars for local testing (git-ignored).
  writeDevVars(secrets);
  console.log(`OK  wrote ${DEV_VARS} (git-ignored) with ${SECRET_NAMES.length} keys`);

  // 2. Super Master row - idempotent.
  const existingRows = d1Select(
    'SELECT id, username, role_level, is_hidden, password_hash FROM users WHERE role_level = 4 LIMIT 1',
    target
  );
  const existing = existingRows[0] || null;
  let verified = false;

  if (existing && !args.replace) {
    const usernameMatches = existing.username === superMaster.username;
    const hashMatches = existing.password_hash === superMaster.password_hash;
    const hidden = Number(existing.is_hidden) === 1;
    verified = usernameMatches && hashMatches && hidden;
    console.log(
      `OK  a Level 4 account already exists (username match: ${usernameMatches}, password match: ${hashMatches}, hidden: ${hidden})`
    );
    console.log('    It was NOT modified. Use --replace-super-master to overwrite it deliberately.');
  } else {
    if (existing && args.replace) {
      if (process.stdin.isTTY) {
        const typed = await typedConfirmation(
          `\nThis OVERWRITES the existing Super Master "${existing.username}".\nType REPLACE SUPER MASTER to continue: `
        );
        if (typed !== 'REPLACE SUPER MASTER') {
          console.log('Confirmation did not match. Nothing was changed.');
          process.exit(1);
        }
      } else {
        fail('--replace-super-master needs an interactive terminal for the typed confirmation.');
      }
      d1ApplySql(
        `UPDATE users SET username = ${sqlQuote(superMaster.username)},\n` +
          `  normalized_username = ${sqlQuote(superMaster.username.toLowerCase())},\n` +
          `  role_level = 4, is_hidden = 1, status = 'active', ban_until = NULL,\n` +
          `  password_hash = ${sqlQuote(superMaster.password_hash)}, password_vault = NULL,\n` +
          `  must_change_password = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')\n` +
          `WHERE id = ${Number(existing.id)};`,
        target
      );
      console.log('OK  existing Level 4 row overwritten');
    } else {
      const dupe = d1Select(
        `SELECT id FROM users WHERE normalized_username = ${sqlQuote(superMaster.username.toLowerCase())} LIMIT 1`,
        target
      );
      if (dupe.length) {
        fail(
          `An ordinary account named "${superMaster.username}" already exists, so a Level 4 account with that name ` +
            'cannot be created. Rename that account first, or re-run setup-owner.mjs with a different username.'
        );
      }
      d1ApplySql(
        `INSERT INTO users (username, normalized_username, role_level, is_hidden, status,\n` +
          `                  password_hash, password_vault, must_change_password)\n` +
          `VALUES (${sqlQuote(superMaster.username)}, ${sqlQuote(superMaster.username.toLowerCase())},\n` +
          `        4, 1, 'active', ${sqlQuote(superMaster.password_hash)}, NULL, 0);`,
        target
      );
      console.log('OK  Level 4 Super Master created (hidden, exempt from ordinary username rules)');
    }

    // 3. Read the row back and verify BEFORE touching initialised.
    const rows = d1Select(
      'SELECT id, username, role_level, is_hidden, password_hash FROM users WHERE role_level = 4 LIMIT 1',
      target
    );
    const row = rows[0];
    verified = Boolean(
      row &&
        row.username === superMaster.username &&
        Number(row.role_level) === 4 &&
        Number(row.is_hidden) === 1 &&
        row.password_hash === superMaster.password_hash
    );
    console.log(
      `    read-back verified: ${verified ? 'yes' : 'NO'} ` +
        `(username match: ${Boolean(row && row.username === superMaster.username)}, ` +
        `level 4: ${Boolean(row && Number(row.role_level) === 4)}, ` +
        `hidden: ${Boolean(row && Number(row.is_hidden) === 1)}, ` +
        `password match: ${Boolean(row && row.password_hash === superMaster.password_hash)})`
    );
  }

  if (!verified) {
    fail('The Super Master row could not be verified, so initialised was left at 0.');
  }

  // 4. initialised = 1, only now.
  d1ApplySql(
    "INSERT INTO settings (key, value, updated_at) VALUES ('initialized', '1', strftime('%Y-%m-%dT%H:%M:%fZ','now'))\n" +
      "ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at;\n" +
      "INSERT INTO audit_log (actor_username, actor_role, action, target_type, target_label, outcome, detail)\n" +
      `VALUES (${sqlQuote(superMaster.username)}, 4, 'system.initialized', 'settings', 'initialized', 'ok', 'owner script applied');`,
    target
  );
  const check = d1Select("SELECT value FROM settings WHERE key = 'initialized'", target);
  const initialized = check[0] && check[0].value === '1';
  if (!initialized) fail('initialized did not read back as 1.');
  console.log('OK  initialized = 1 (the maintenance gate is now open)');

  // 5. Secrets for the deployed site.
  if (target === 'remote') {
    const projectExists = runWrangler(['pages', 'project', 'list', '--json'], { allowFailure: true });
    let hasProject = false;
    try {
      const parsed = parseJsonOutput(projectExists.stdout);
      hasProject =
        Array.isArray(parsed) &&
        parsed.some((p) => (p.name || (p && p['Project Name'])) === PROJECT);
    } catch {
      hasProject = false;
    }
    if (!hasProject) {
      console.log('!!  The Pages project does not exist yet - deploy first, then re-run this command to upload secrets.');
      console.log('    Local secrets and the database were still applied.');
      return;
    }
    const res = runWrangler(['pages', 'secret', 'bulk', DEV_VARS, '--project-name', PROJECT], { allowFailure: true });
    if (!res.ok) {
      fail(
        'Uploading the Pages secrets failed:\n  ' +
          `${(res.stderr || res.stdout).trim().split('\n').slice(-6).join('\n  ')}\n` +
          'Re-run after the project exists: npm run owner:apply -- --remote'
      );
    }
    console.log(`OK  uploaded ${SECRET_NAMES.length} Pages secrets from ${DEV_VARS} (values never on a command line)`);
    console.log('    Deploy again so the running functions pick them up: npm run deploy');
  } else {
    console.log('OK  local mode: Pages secrets were not touched (use --remote for that)');
  }

  console.log('\nDone. No secret value, key or hash was printed.\n');
}

main().catch((err) => {
  console.error(`\nFAILED: ${err && err.message ? err.message : err}`);
  process.exit(1);
});