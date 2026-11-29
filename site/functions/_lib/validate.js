// validate.js - every ordinary account rule from section 8 lives here.
// These functions are pure so they can be unit-tested in Node without Cloudflare.

import { LIMITS } from './config.js';

export const USERNAME_RE = /^[A-Za-z0-9]{4,12}$/;
export const PASSWORD_RE = /^[A-Za-z0-9#@]{8,12}$/;

// Names that would impersonate the site or its staff. Case-insensitive.
const RESERVED = new Set([
  'admin',
  'admins',
  'administrator',
  'root',
  'supermaster',
  'super',
  'master',
  'masters',
  'moderator',
  'mod',
  'mods',
  'system',
  'sysadmin',
  'guest',
  'guests',
  'anonymous',
  'support',
  'staff',
  'official',
  'webmaster',
  'owner',
  'help',
  'security',
  'billing',
  'account',
  'albumlibrary',
  'alblibrary',
  'anonymoususer',
  'nobody',
  'null',
  'undefined',
  'testtest',
]);

export function normalizeUsername(username) {
  return String(username || '').toLowerCase();
}

export function isReservedUsername(username) {
  return RESERVED.has(normalizeUsername(username));
}

export function validateUsername(username) {
  if (typeof username !== 'string') return { ok: false, message: 'Username is required.' };
  if (username !== username.trim()) return { ok: false, message: 'Username must not start or end with a space.' };
  if (!USERNAME_RE.test(username)) {
    return {
      ok: false,
      message: `Username must be ${LIMITS.username.min} to ${LIMITS.username.max} characters and contain only English letters and digits.`,
    };
  }
  if (isReservedUsername(username)) return { ok: false, message: 'That username is reserved and cannot be used.' };
  return { ok: true, normalized: normalizeUsername(username) };
}

/**
 * Ordinary passwords: 8-12 chars from [A-Za-z0-9#@].
 * Deliberately NO common-password check, NO complexity requirement: if it fits
 * the length and character rules it is accepted.
 */
export function validatePassword(password) {
  if (typeof password !== 'string') return { ok: false, message: 'Password is required.' };
  if (password !== password.trim()) return { ok: false, message: 'Password must not start or end with a space.' };
  if (!PASSWORD_RE.test(password)) {
    return {
      ok: false,
      message: `Password must be ${LIMITS.password.min} to ${LIMITS.password.max} characters and contain only letters, digits, # and @.`,
    };
  }
  return { ok: true };
}

export function validatePasswordConfirmation(password, confirm) {
  if (password !== confirm) return { ok: false, message: 'The two passwords do not match.' };
  return { ok: true };
}

export function validateAlbumName(name) {
  if (typeof name !== 'string') return { ok: false, message: 'Album name is required.' };
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, message: 'Album name cannot be empty.' };
  if (trimmed !== name) return { ok: false, message: 'Album name must not start or end with a space.' };
  if (trimmed.length > LIMITS.albumName.max) {
    return { ok: false, message: `Album name must be at most ${LIMITS.albumName.max} characters.` };
  }
  return { ok: true, value: trimmed };
}

export function validateDescription(description) {
  if (description == null || description === '') return { ok: true, value: '' };
  if (typeof description !== 'string') return { ok: false, message: 'Description must be text.' };
  if (description.length > LIMITS.albumDescription.max) {
    return { ok: false, message: `Description must be at most ${LIMITS.albumDescription.max} characters.` };
  }
  return { ok: true, value: description };
}

export function validateTitle(title) {
  if (typeof title !== 'string') return { ok: false, message: 'Title is required.' };
  const trimmed = title.trim();
  if (!trimmed) return { ok: false, message: 'Title cannot be empty.' };
  if (trimmed.length > LIMITS.title.max) {
    return { ok: false, message: `Title must be at most ${LIMITS.title.max} characters.` };
  }
  return { ok: true, value: trimmed };
}

export function validateVisibility(v) {
  if (['public', 'unlisted', 'private'].includes(v)) return { ok: true, value: v };
  return { ok: false, message: 'Visibility must be public, unlisted or private.' };
}

export function validateNote(note, max = LIMITS.note.max) {
  if (note == null || note === '') return { ok: true, value: '' };
  if (typeof note !== 'string') return { ok: false, message: 'Note must be text.' };
  if (note.length > max) return { ok: false, message: `Note must be at most ${max} characters.` };
  return { ok: true, value: note };
}

export function validateInviteRole(role) {
  const n = Number(role);
  if (![1, 2, 3].includes(n)) {
    return { ok: false, message: 'Invitation codes can only carry Newbie (1), Member (2) or Master (3).' };
  }
  return { ok: true, value: n };
}

/** Client-side and server-side file checks share this list. */
export function fileExtension(filename) {
  const m = /\.([A-Za-z0-9]{1,6})$/.exec(String(filename || ''));
  return m ? m[1].toLowerCase() : '';
}

export function validateUploadFile({ name, size, allowed, maxBytes, allowRemote = false }) {
  const ext = fileExtension(name);
  const list = (allowed || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!ext) return { ok: false, message: 'This file has no extension we recognise.' };
  // `allowRemote` is used for "paste a link" uploads: the file never passes
  // through us, so its size is unknown and the URL may end in no extension we
  // know. The provider still enforces its own 20 GB / video-* rules.
  if (!allowRemote && list.length && !list.includes(ext)) {
    return { ok: false, message: `Only these video types are allowed: ${list.join(', ')}.` };
  }
  if (allowRemote && (!Number.isFinite(size) || size <= 0)) return { ok: true, ext };
  if (!Number.isFinite(size) || size <= 0) return { ok: false, message: 'File size is unknown.' };
  const max = Number(maxBytes) || 0;
  if (max && size > max) {
    return { ok: false, message: `File is larger than the ${formatBytes(max)} limit.` };
  }
  if (size > 20 * 1024 * 1024 * 1024) return { ok: false, message: 'File is larger than the provider limit (20 GB).' };
  return { ok: true, ext };
}

export function formatBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / 1024 / 1024).toFixed(1)} MB`;
  return `${(num / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export const REPORT_REASONS = [
  'Expired or unavailable',
  'Repetitive or duplicate',
  'Wrong album',
  'Other',
];

export function validateReportReason(reason) {
  if (REPORT_REASONS.includes(reason)) return { ok: true, value: reason };
  return { ok: false, message: `Reason must be one of: ${REPORT_REASONS.join(', ')}.` };
}