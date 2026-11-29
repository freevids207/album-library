// routes/config.js - bootstrap + health. The only API reachable before
// initialisation (the maintenance gate in _middleware.js allows /api/config).

import { json } from '../http.js';
import { SITE_NAME, providerUploadUrl, providerDocsUrl, rankNameMap } from '../config.js';
import { publicServers, enabledServers } from '../provider.js';
import { powersFor } from '../powers.js';

export async function getConfig(ctx) {
  const s = ctx.settings;
  // The signed-in account's default folder: uploads land there unless they
  // picked another one. (Indexed lookup, one row.)
  let defaultAlbumId = null;
  // Hashed link token for "My folder" (owner rule: browser links are opaque).
  let defaultAlbumLink = null;
  // Rules acknowledgement travels WITH the config so the browser can skip the
  // separate GET /rules round trip on every page view (quota saving); the
  // body is only fetched when the modal actually has to open.
  let rulesAckedVersion = null;
  if (ctx.viewer.user) {
    const row = await ctx.db
      .prepare('SELECT id, link_token FROM albums WHERE owner_id = ? AND is_default = 1 LIMIT 1')
      .bind(ctx.viewer.user.id)
      .first();
    defaultAlbumId = row ? row.id : null;
    defaultAlbumLink = row ? row.link_token : null;
    const ack = await ctx.db
      .prepare('SELECT MAX(version) AS v FROM rules_acks WHERE user_id = ?')
      .bind(ctx.viewer.user.id)
      .first();
    rulesAckedVersion = ack && ack.v != null ? Number(ack.v) : 0;
  }
  return json({
    ok: true,
    // Owner-renamed in Settings (falls back to the built-in name).
    site_name: (s.site_name || '').trim() || SITE_NAME,
    announcement: (s.site_announcement || '').trim(),
    maintenance_mode: s.maintenance_mode === '1',
    maintenance_message: (s.maintenance_message || '').trim(),
    uploads_enabled: s.uploads_enabled !== '0',
    initialized: s.initialized === '1',
    registration_mode: s.registration_mode,
    shared_library_locked: s.shared_library_locked === '1',
    guest_uploads_enabled: s.guest_uploads_enabled === '1',
    guest_uploads_require_approval: s.guest_uploads_require_approval === '1',
    guest_viewing_enabled: s.guest_viewing_enabled !== '0',
    upload_concurrency: (() => {
      const n = Number(s.upload_concurrency);
      return Math.min(8, Math.max(1, Math.round(Number.isFinite(n) ? n : 2)));
    })(),
    rules_version: Number(s.rules_version || 1),
    rules_acked_version: rulesAckedVersion,
    max_file_bytes: Number(s.max_file_bytes || 0),
    allowed_extensions: s.allowed_extensions || '',
    provider_upload_url: providerUploadUrl(ctx.env),
    provider_docs_url: providerDocsUrl(ctx.env),
    // Upload servers the site owner has switched ON - this is what a new
    // upload is copied to (AnonMP4, Gofile and/or FileDitch).
    providers: enabledServers(s),
    // Every server that exists, so the owner's Settings page can switch one
    // back on after turning it off.
    providers_all: publicServers(),
    default_provider: 'anonmp4',
    viewer: ctx.viewer.user
      ? {
          username: ctx.viewer.user.username,
          role_level: ctx.viewer.role,
          role_name: rankNameMap(s)[ctx.viewer.role] || 'Member',
          must_change_password: Boolean(ctx.viewer.user.must_change_password),
          default_album_id: defaultAlbumId,
          default_album_link: defaultAlbumLink,
          flags: ctx.viewer.user.flags,
          // Owner powers delegated to this account (Super Master = all).
          powers: [...powersFor(s, ctx.viewer.user)],
        }
      : null,
    is_guest: Boolean(ctx.viewer.anon),
  });
}

export async function getHealth() {
  return json({ ok: true, time: new Date().toISOString() });
}