// powers.js - DELEGATED OWNER POWERS.
//
// The Super Master (level 4) always has every power. In his absence he can
// lend any of them to a Master (level 3) from Settings -> "Owner powers".
// Delegation is stored as ONE settings row (`owner_delegates`) holding a JSON
// map of userId -> [power, ...]. Nothing is granted by the browser: every
// check re-reads this map on the server, and revoking is instant.
//
// The list is deliberately small and each entry names one screen:
//   settings   - site identity, maintenance, uploads, ranks, registration
//   users      - account status, rank changes, account deletion
//   passwords  - view / reset / generate passwords, kill sessions
//   invites    - invitation links and registration mode
//   backup     - catalogue export
//   audit      - audit-log reading (Master+ already sees its own scope)
//   moderation - reports, deletion queue, pending guest uploads
//
// A delegate can NEVER become the Super Master: no endpoint assigns level 4.

import { ROLE } from './config.js';

export const POWERS = {
  settings: 'Site settings (name, maintenance, uploads, ranks, registration)',
  users: 'Accounts (status, rank, deletion)',
  passwords: 'Account passwords (view, reset, generate, kill sessions)',
  invites: 'Invitations and registration mode',
  backup: 'Catalogue export',
  audit: 'Audit log',
  moderation: 'Reports, deletion queue, pending uploads',
};

export const POWER_KEYS = Object.keys(POWERS);

export const MAX_DELEGATES = 10;

/** Only a Master may receive delegated powers. */
export function canReceivePowers(role) {
  return Number(role) === ROLE.MASTER;
}

/** Parses the stored JSON into { userIdNumber: ['settings', ...] }. */
export function parseDelegates(raw) {
  if (!raw) return {};
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(parsed)) {
    const userId = Number(key);
    if (!Number.isInteger(userId) || userId <= 0) continue;
    const list = Array.isArray(entry) ? entry : entry && Array.isArray(entry.powers) ? entry.powers : [];
    const powers = [...new Set(list.map((p) => String(p)).filter((p) => POWER_KEYS.includes(p)))];
    if (powers.length) out[userId] = powers;
  }
  return out;
}

/** The powers this user currently holds, as a Set. */
export function powersFor(settings, user) {
  if (!user) return new Set();
  if (Number(user.role_level) >= ROLE.SUPER_MASTER) return new Set(POWER_KEYS);
  if (!canReceivePowers(user.role_level)) return new Set();
  const map = parseDelegates(settings && settings.owner_delegates);
  return new Set(map[Number(user.id)] || []);
}

export function hasPower(ctx, power) {
  return powersFor(ctx.settings, ctx.viewer && ctx.viewer.user).has(power);
}

/** 403 response when the power is missing, otherwise null. */
export function requirePower(ctx, power) {
  if (hasPower(ctx, power)) return null;
  return new Response(
    JSON.stringify({
      ok: false,
      error: { code: 'forbidden', message: 'You do not have permission to do that.' },
    }),
    {
      status: 403,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    }
  );
}

/**
 * Cleans a delegate map coming from the owner's settings form.
 * `allowed` is the set of user ids that may hold powers (existing Masters).
 * @returns {{ok: boolean, map?: object, message?: string}}
 */
export function sanitizeDelegates(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: 'Delegates must be an object of user id to powers.' };
  }
  const clean = {};
  let count = 0;
  for (const [key, entry] of Object.entries(input)) {
    const userId = Number(key);
    if (!Number.isInteger(userId) || userId <= 0) continue;
    const list = Array.isArray(entry) ? entry : entry && Array.isArray(entry.powers) ? entry.powers : [];
    const powers = [...new Set(list.map((p) => String(p)).filter((p) => POWER_KEYS.includes(p)))];
    if (!powers.length) continue;
    if (allowed && !allowed.has(userId)) continue; // only a real Master can receive powers
    count += 1;
    if (count > MAX_DELEGATES) return { ok: false, message: `At most ${MAX_DELEGATES} delegates.` };
    clean[userId] = powers;
  }
  return { ok: true, map: clean };
}
