// setup-owner.mjs
// Run ONCE on your own computer, BEFORE starting Freebuff:   node setup-owner.mjs
// It asks for your Super Master username and password, then writes a private
// folder called owner-private/ containing:
//   super-master.json  -> your username and a salted HASH of your password (never the password itself)
//   secrets.json       -> three random secret keys for the website
// Nothing is sent over the network. Your password is never written to disk.

import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';

const DIR = 'owner-private';
const ITERATIONS = 100000; // Cloudflare Workers allows at most 100000 for PBKDF2

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: Boolean(process.stdin.isTTY),
});
const pipedLines = process.stdin.isTTY ? null : rl[Symbol.asyncIterator]();
let muted = false;
if (process.stdin.isTTY) {
  rl._writeToOutput = (s) => {
    if (muted) rl.output.write(s.includes('\n') || s.includes('\r') ? s : '*');
    else rl.output.write(s);
  };
}

async function ask(question, hidden = false) {
  if (pipedLines) {
    process.stdout.write(question + '\n');
    const next = await pipedLines.next();
    return next.done ? '' : next.value;
  }
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      muted = false;
      if (hidden) console.log('');
      resolve(answer);
    });
    muted = hidden;
  });
}

function fail(msg) {
  console.error('\nERROR: ' + msg);
  process.exit(1);
}

async function main() {
  console.log('\nSuper Master setup (runs only on this computer)\n');

  if (fs.existsSync(`${DIR}/super-master.json`)) {
    const again = (await ask('owner-private/ already exists. Overwrite it? Type YES to overwrite: ')).trim();
    if (again !== 'YES') {
      console.log('Nothing changed.');
      return;
    }
  }

  const username = await ask('Super Master username: ');
  const password = await ask('Super Master password (hidden): ', true);
  const confirm = await ask('Repeat the password (hidden): ', true);

  if (!username) fail('Username cannot be empty.');
  if (username !== username.trim()) fail('Username must not start or end with a space.');
  if (!password) fail('Password cannot be empty.');
  if (password !== password.trim()) fail('Password must not start or end with a space.');
  if (password.length < 8) fail('Password must be at least 8 characters.');
  if (password !== confirm) fail('The two passwords do not match.');

  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, ITERATIONS, 32, 'sha256');
  const stored = `pbkdf2-sha256$${ITERATIONS}$${salt.toString('base64')}$${hash.toString('base64')}`;

  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(
    `${DIR}/super-master.json`,
    JSON.stringify({ username, password_hash: stored }, null, 2)
  );
  fs.writeFileSync(
    `${DIR}/secrets.json`,
    JSON.stringify(
      {
        PASSWORD_VAULT_KEY: crypto.randomBytes(32).toString('base64'),
        SESSION_SECRET: crypto.randomBytes(32).toString('base64'),
        PROVIDER_SECRET_KEY: crypto.randomBytes(32).toString('base64'),
      },
      null,
      2
    )
  );

  // Make sure these files can never be committed to git.
  const ignoreLine = 'owner-private/';
  const ignore = fs.existsSync('.gitignore') ? fs.readFileSync('.gitignore', 'utf8') : '';
  if (!ignore.split(/\r?\n/).includes(ignoreLine)) {
    fs.writeFileSync('.gitignore', ignore + (ignore && !ignore.endsWith('\n') ? '\n' : '') + ignoreLine + '\n');
  }

  console.log('\nDone. Created the folder owner-private/ with:');
  console.log('  - super-master.json  (username + password hash)');
  console.log('  - secrets.json       (three random keys)');
  console.log('\nKeep these files private and make a safe copy somewhere (for example a USB stick).');
  console.log('If you lose secrets.json, stored passwords and deletion tokens can no longer be decrypted.');
  console.log('Your password itself was NOT saved anywhere. Remember it.\n');
}

main().then(() => rl.close());
