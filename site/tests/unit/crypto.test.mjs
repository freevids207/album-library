// tests/unit/crypto.test.mjs - the stored hash format (including the owner's
// pre-made hash from setup-owner.mjs), the readable password vault, AES-GCM
// and the CSPRNG password generator.
//
// The setup-owner test runs the REAL setup-owner.mjs in a throwaway scratch
// directory with a dummy owner-private/ folder - never the real one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

import {
  hashPassword,
  verifyPassword,
  vaultSeal,
  vaultOpen,
  aesEncrypt,
  aesDecrypt,
  generateOrdinaryPassword,
  sha256Hex,
  timingSafeEqualStr,
} from '../../functions/_lib/crypto.js';
import { validatePassword } from '../../functions/_lib/validate.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SETUP = path.join(ROOT, 'setup-owner.mjs');

test('a hash produced by setup-owner.mjs verifies correctly (scratch dir, dummy data)', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'owner-dummy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const password = 'Dummy#Owner1';
  const res = spawnSync(process.execPath, [SETUP], {
    cwd: dir,
    input: `testowner\n${password}\n${password}\n`,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `setup-owner.mjs failed: ${res.stderr || res.stdout}`);

  const file = path.join(dir, 'owner-private', 'super-master.json');
  assert.ok(existsSync(file), 'owner-private/super-master.json was created in the scratch dir');
  const owner = JSON.parse(readFileSync(file, 'utf8'));

  // The exact stored format from section 2: pbkdf2-sha256$ITERATIONS$SALT$HASH
  const parts = owner.password_hash.split('$');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'pbkdf2-sha256');
  assert.ok(Number.parseInt(parts[1], 10) >= 1000);

  // Our verifier accepts it even though ordinary accounts use other parameters.
  return verifyPassword(password, owner.password_hash).then((ok) => {
    assert.equal(ok, true, 'the pre-made owner hash must verify');
    return verifyPassword('Wrong#Owner1', owner.password_hash).then((bad) => {
      assert.equal(bad, false, 'a wrong password must not verify');
      // The password itself is never stored.
      const raw = readFileSync(file, 'utf8');
      assert.equal(raw.includes(password), false, 'the password must not be written to disk');
    });
  });
});

test('the secrets file holds three random base64 keys and nothing readable', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'owner-dummy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = spawnSync(process.execPath, [SETUP], {
    cwd: dir,
    input: 'testowner\nDummy#Owner1\nDummy#Owner1\n',
    encoding: 'utf8',
  });
  assert.equal(res.status, 0);
  const secrets = JSON.parse(readFileSync(path.join(dir, 'owner-private', 'secrets.json'), 'utf8'));
  for (const key of ['PASSWORD_VAULT_KEY', 'SESSION_SECRET', 'PROVIDER_SECRET_KEY']) {
    assert.ok(secrets[key], `${key} present`);
    assert.equal(Buffer.from(secrets[key], 'base64').length, 32, `${key} is 32 random bytes`);
  }
});

test('our own hashes round-trip and accept any iteration count stored in the string', async () => {
  const stored = await hashPassword('Aa1#@3gH', 1000);
  assert.match(stored, /^pbkdf2-sha256\$1000\$/);
  assert.equal(await verifyPassword('Aa1#@3gH', stored), true);
  assert.equal(await verifyPassword('Aa1#@3gI', stored), false);

  // A different (stronger or weaker) parameter set in the string is honoured.
  const strong = await hashPassword('Aa1#@3gH', 5000);
  assert.match(strong, /^pbkdf2-sha256\$5000\$/);
  assert.equal(await verifyPassword('Aa1#@3gH', strong), true);
});

test('malformed stored hashes are rejected rather than throwing', async () => {
  for (const bad of [null, undefined, '', 'plaintext', 'pbkdf2-sha256$x$y$z', 'pbkdf2-sha256$999$AA==$AA==', 'sha1$1$a$b']) {
    assert.equal(await verifyPassword('Aa1#@3gH', bad), false, `should reject ${String(bad)}`);
  }
});

test('the vault seals each record with a unique IV - ciphertext differs per record', async () => {
  const key = crypto.randomBytes(32).toString('base64');
  const password = 'Same#Pass1';
  const a = await vaultSeal(password, key);
  const b = await vaultSeal(password, key);
  assert.notEqual(a, b, 'two seals of the same password must differ (unique IV)');
  assert.equal(a.includes(password), false, 'plaintext must never appear in the ciphertext');
  assert.equal(await vaultOpen(a, key), password);
  assert.equal(await vaultOpen(b, key), password);

  const otherKey = crypto.randomBytes(32).toString('base64');
  await assert.rejects(() => vaultOpen(a, otherKey), 'a different key must not decrypt');
});

test('AES-GCM tamper detection', async () => {
  const key = crypto.randomBytes(32).toString('base64');
  const sealed = await aesEncrypt('hello', key);
  const parts = sealed.split('$');
  const body = Buffer.from(parts[3], 'base64');
  body[0] ^= 0xff;
  const tampered = `v1$${parts[1]}$${parts[2]}$${body.toString('base64')}`;
  await assert.rejects(() => aesDecrypt(tampered, key));
  assert.equal(await aesDecrypt(sealed, key), 'hello');
});

test('generated replacement passwords satisfy the ordinary rules', () => {
  for (let i = 0; i < 200; i++) {
    const p = generateOrdinaryPassword(12);
    assert.equal(validatePassword(p).ok, true, `generated password rejected: ${p}`);
    const p8 = generateOrdinaryPassword(8);
    assert.equal(validatePassword(p8).ok, true, `generated password rejected: ${p8}`);
  }
});

test('hashing helpers behave (sha256, constant-time compare)', async () => {
  assert.equal((await sha256Hex('abc')).length, 64);
  assert.equal(await sha256Hex('abc'), await sha256Hex('abc'));
  assert.equal(timingSafeEqualStr('abcd', 'abcd'), true);
  assert.equal(timingSafeEqualStr('abcd', 'abce'), false);
  assert.equal(timingSafeEqualStr('abcd', 'abc'), false);
  assert.equal(timingSafeEqualStr('', ''), true);
});
