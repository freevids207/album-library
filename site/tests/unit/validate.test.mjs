// tests/unit/validate.test.mjs - section 8 rules (usernames and passwords)
// and the other pure validators from functions/_lib/validate.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateUsername,
  validatePassword,
  validatePasswordConfirmation,
  normalizeUsername,
  isReservedUsername,
  validateInviteRole,
  validateUploadFile,
  validateReportReason,
  USERNAME_RE,
  PASSWORD_RE,
  REPORT_REASONS,
} from '../../functions/_lib/validate.js';

// --- usernames: 4-12, English letters and digits only ---------------------
test('usernames outside 4-12 alphanumeric characters are rejected', () => {
  const bad = ['abc', 'abcd12345678x', 'ab_cd', 'user name', 'user.name', 'user@x', 'çhars12', '', '    ', 'Ünicode1', 'a1b2c3d4e5f6g'];
  for (const u of bad) {
    const r = validateUsername(u);
    assert.equal(r.ok, false, `expected "${u}" to be rejected`);
  }
});

test('valid usernames are accepted and normalized to lowercase', () => {
  for (const u of ['abcd', 'User123', 'A1b2C3d4E5f6', '0000']) {
    const r = validateUsername(u);
    assert.equal(r.ok, true, `expected "${u}" to be accepted: ${r.message}`);
    assert.equal(r.normalized, u.toLowerCase());
  }
});

test('usernames with leading or trailing spaces are rejected (no silent trimming)', () => {
  assert.equal(validateUsername(' abcde').ok, false);
  assert.equal(validateUsername('abcde ').ok, false);
});

test('reserved / impersonating names are blocked case-insensitively', () => {
  for (const u of ['admin', 'Admin', 'MASTER', 'supermaster', 'system', 'guest', 'moderator', 'support']) {
    assert.equal(isReservedUsername(u), true, `expected "${u}" to be reserved`);
    assert.equal(validateUsername(u).ok, false);
  }
});

test('normalizeUsername lowercases for case-insensitive uniqueness', () => {
  assert.equal(normalizeUsername('User123'), normalizeUsername('USER123'));
});

// --- passwords: 8-12 chars of A-Z a-z 0-9 # @ only ------------------------
test('passwords outside 8-12 characters or with other symbols are rejected', () => {
  const bad = ['abc1234', 'Aa1#@3g', 'Aa1#@3gH7kM2x', 'password!', 'pass word1', 'passwor', 'aaaaaa$a', 'pässwort1', ''];
  for (const p of bad) {
    const r = validatePassword(p);
    assert.equal(r.ok, false, `expected "${p}" to be rejected`);
  }
});

test('ANY password meeting the rules is accepted - no commonness or complexity check', () => {
  const good = ['password', '12345678', 'aaaaaaaa', 'PASSWORD', 'abcd1234', 'Aa1#@3gH', '########', '@@@@@@@@', '00000000'];
  for (const p of good) {
    const r = validatePassword(p);
    assert.equal(r.ok, true, `expected "${p}" to be accepted: ${r.message}`);
  }
});

test('passwords are not silently trimmed', () => {
  assert.equal(validatePassword(' password').ok, false);
  assert.equal(validatePassword('password ').ok, false);
});

test('confirmation must match exactly', () => {
  assert.equal(validatePasswordConfirmation('Aa1#@3gH', 'Aa1#@3gH').ok, true);
  assert.equal(validatePasswordConfirmation('Aa1#@3gH', 'Aa1#@3gI').ok, false);
  assert.equal(validatePasswordConfirmation('Aa1#@3gH', 'Aa1#@3gH ').ok, false);
});

test('regex constants match the documented rules', () => {
  assert.equal(USERNAME_RE.test('User123'), true);
  assert.equal(USERNAME_RE.test('User_123'), false);
  assert.equal(PASSWORD_RE.test('Aa1#@3gH'), true);
  assert.equal(PASSWORD_RE.test('Aa1#@3gH1'), true); // 9 chars
  assert.equal(PASSWORD_RE.test('Aa1#@3gH12'), true); // 10 chars
  assert.equal(PASSWORD_RE.test('Aa1#@3gH123'), true); // 11 chars
  assert.equal(PASSWORD_RE.test('Aa1#@3gH1234'), true); // 12 chars (the maximum)
  assert.equal(PASSWORD_RE.test('Aa1#@3gH12345'), false); // 13 chars - too long
});

// --- other validators -----------------------------------------------------
test('invitation roles are limited to 1, 2 and 3 - never 4', () => {
  assert.equal(validateInviteRole(1).ok, true);
  assert.equal(validateInviteRole(2).ok, true);
  assert.equal(validateInviteRole(3).ok, true);
  assert.equal(validateInviteRole(4).ok, false);
  assert.equal(validateInviteRole(0).ok, false);
  assert.equal(validateInviteRole('4').ok, false);
});

test('upload files are checked against extension and size limits', () => {
  const allowed = 'mp4,webm';
  assert.equal(validateUploadFile({ name: 'clip.mp4', size: 1000, allowed, maxBytes: 100 }).ok, false); // over size
  assert.equal(validateUploadFile({ name: 'clip.mp4', size: 1000, allowed, maxBytes: 0 }).ok, true);
  assert.equal(validateUploadFile({ name: 'clip.exe', size: 1000, allowed, maxBytes: 0 }).ok, false);
  assert.equal(validateUploadFile({ name: 'noext', size: 1000, allowed, maxBytes: 0 }).ok, false);
  assert.equal(validateUploadFile({ name: 'clip.mp4', size: 0, allowed, maxBytes: 0 }).ok, false);
  assert.equal(validateUploadFile({ name: 'big.mp4', size: 21 * 1024 ** 3, allowed, maxBytes: 0 }).ok, false); // provider cap
});

test('report reasons are a closed list', () => {
  for (const r of REPORT_REASONS) assert.equal(validateReportReason(r).ok, true);
  assert.equal(validateReportReason('Because I said so').ok, false);
  assert.equal(validateReportReason('').ok, false);
});
