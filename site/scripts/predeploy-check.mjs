#!/usr/bin/env node
// scripts/predeploy-check.mjs — the gate in front of `npm run deploy`.
//
// This copy of Album Library ships with NO owner account: the database is in
// setup mode. Deploying it before the new owner has picked a username and a
// password would publish a site nobody can sign in to, so `npm run deploy`
// runs this check first and stops with plain instructions until
// scripts/setup-owner.mjs has been run.

import fs from 'node:fs';
import path from 'node:path';

const ownerFile = path.join('owner-private', 'super-master.json');

function stop(lines) {
  console.error('');
  console.error('============================================================');
  console.error('  DEPLOY STOPPED - the owner account is not set up yet');
  console.error('============================================================');
  console.error('');
  for (const line of lines) console.error(line);
  console.error('');
  process.exit(1);
}

if (!fs.existsSync(ownerFile)) {
  stop([
    'This folder has no owner username and no owner password yet, on purpose.',
    'The new owner has to choose them first:',
    '',
    '  1) In this folder (site/) run:   npm run setup-owner',
    '     It asks for a new username and a new password, and it switches the',
    '     site out of setup mode.',
    '',
    '  2) Then run:                     npm run deploy',
    '',
    'If you are deploying to Cloudflare, run the setup against the live',
    'database first:                   npm run setup-owner -- --remote',
  ]);
}

let owner = null;
try {
  owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
} catch {
  stop(['owner-private/super-master.json is damaged. Run: npm run setup-owner']);
}

const hash = String((owner && owner.password_hash) || '');
const username = String((owner && owner.username) || '');

if (!/^pbkdf2-sha256\$[0-9]{4,7}\$/.test(hash)) {
  stop(['The owner account has no usable password yet. Run: npm run setup-owner']);
}

if (!/^[A-Za-z0-9]{4,12}$/.test(username) || username.toLowerCase() === 'owner') {
  stop(['The owner username is not set. Run: npm run setup-owner']);
}

console.log(`Owner account check: OK (username "${username}").`);
