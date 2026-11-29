// crypto.js - password hashing, the readable password vault, tokens and AES-GCM.
// Uses WebCrypto only, so the same code runs in Pages Functions, wrangler dev and Node tests.

import { PBKDF2_ITERATIONS, PBKDF2_MAX_ITERATIONS } from './config.js';

const te = new TextEncoder();

export function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToB64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomHex(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', te.encode(String(input)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string comparison (used for CSRF tokens and hashes). */
export function timingSafeEqualStr(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2(password, saltBytes, iterations, bits = 256) {
  const key = await crypto.subtle.importKey('raw', te.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bitsOut = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    key,
    bits
  );
  return new Uint8Array(bitsOut);
}

/**
 * Stored format (identical to setup-owner.mjs):
 *   pbkdf2-sha256$ITERATIONS$SALT_BASE64$HASH_BASE64
 * The iteration count lives inside the string, so old hashes keep verifying
 * and stronger parameters can be adopted later without a flag day.
 */
export async function hashPassword(password, iterations = PBKDF2_ITERATIONS) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const dk = await pbkdf2(password, salt, iterations);
  return `pbkdf2-sha256$${iterations}$${bytesToB64(salt)}$${bytesToB64(dk)}`;
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iterations = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations < 1000 || iterations > PBKDF2_MAX_ITERATIONS) return false;
  let salt, expected;
  try {
    salt = b64ToBytes(parts[2]);
    expected = b64ToBytes(parts[3]);
  } catch {
    return false;
  }
  if (!salt.length || !expected.length) return false;
  const dk = await pbkdf2(password, salt, iterations, expected.length * 8);
  if (dk.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < dk.length; i++) diff |= dk[i] ^ expected[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// AES-256-GCM helpers. Used twice:
//   1. password vault  -> PASSWORD_VAULT_KEY   (reversible copy of ordinary passwords)
//   2. provider secrets -> PROVIDER_SECRET_KEY  (encrypted delete tokens)
// Encoding: v1$BASE64_IV$BASE64_TAG$BASE64_CIPHERTEXT
// ---------------------------------------------------------------------------

async function importAesKey(rawB64, usage) {
  const raw = b64ToBytes(rawB64);
  if (raw.length !== 32) throw new Error('AES key must be 32 bytes (base64)');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
}

export async function aesEncrypt(plaintext, keyB64) {
  const key = await importAesKey(keyB64, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(String(plaintext))));
  const tag = ct.slice(ct.length - 16);
  const body = ct.slice(0, ct.length - 16);
  return `v1$${bytesToB64(iv)}$${bytesToB64(tag)}$${bytesToB64(body)}`;
}

export async function aesDecrypt(payload, keyB64) {
  const parts = String(payload || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('bad ciphertext format');
  const iv = b64ToBytes(parts[1]);
  const tag = b64ToBytes(parts[2]);
  const body = b64ToBytes(parts[3]);
  const key = await importAesKey(keyB64, 'decrypt');
  const joined = new Uint8Array(body.length + tag.length);
  joined.set(body, 0);
  joined.set(tag, body.length);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, joined);
  return new TextDecoder().decode(plain);
}

/**
 * Password vault: the Super Master may view ordinary users' passwords, so the
 * password is stored twice - as a one-way verification hash and as an
 * AES-256-GCM sealed copy under PASSWORD_VAULT_KEY (never in the database).
 */
export async function vaultSeal(password, vaultKey) {
  return aesEncrypt(password, vaultKey);
}

export async function vaultOpen(sealed, vaultKey) {
  return aesDecrypt(sealed, vaultKey);
}

/**
 * Deterministic, non-reversible identifier used for per-IP rate limiting so we
 * never store a raw IP address.
 */
export async function ipHash(ip, secret) {
  const raw = await sha256Hex(`${secret || 'no-secret'}|${ip || 'unknown'}`);
  return raw.slice(0, 32);
}

/** CSPRNG password that satisfies the ordinary rules: 8-12 chars, [A-Za-z0-9#@]. */
export function generateOrdinaryPassword(length = 12) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#@';
  const out = [];
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  for (let i = 0; i < length; i++) out.push(alphabet[buf[i] % alphabet.length]);
  // Guarantee the rules hold regardless of modulo bias concerns.
  const s = out.join('');
  return /^[A-Za-z0-9#@]{8,12}$/.test(s) ? s : 'Aa1#@3gH7kM2';
}