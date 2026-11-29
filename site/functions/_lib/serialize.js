// serialize.js - allowlist serializers.
// A public response is built field by field, so a private column cannot leak
// by accident (provider_delete_secret, idempotency_key, hashes, ip hashes...).

import { ROLE_NAME } from './config.js';

/** The Super Master's real username is never shown on content it owns. */
export const OWNER_PSEUDONYM = 'One Above All';

/** "Online right now" = seen by the server in the last five minutes. */
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

function ownerName(username, role) {
  if (role != null && Number(role) === 4) return OWNER_PSEUDONYM;
  return username || null;
}

export function publicVideo(v, viewer) {
  if (!v) return null;
  return {
    id: v.id,
    title: v.title,
    filename: v.original_filename,
    file_size: v.file_size,
    mime_type: v.mime_type || null,
    duration: v.duration || null,
    album_id: v.album_id,
    provider: v.provider || 'anonmp4',
    provider_video_id: v.provider_video_id,
    watch_url: v.watch_url,
    embed_url: v.embed_url || null,
    thumbnail_url: v.thumbnail_url || null,
    download_url: v.download_url || v.watch_url,
    status: v.status,
    is_hidden: v.is_hidden,
    pending_approval: v.pending_approval,
    source_kind: v.source_kind,
    upload_date: v.upload_date || null,
    created_at: v.created_at,
    // Rank visibility: 0 = everybody, 4 = Super Master only. It is a viewing
    // rule, not a secret, so the catalogue may show it.
    min_role_level: Number(v.min_role_level) || 0,
    // Popularity counters: public by nature, used to sort "most watched".
    view_count: Number(v.view_count) || 0,
    download_count: Number(v.download_count) || 0,
    owner_username: ownerName(v.owner_username, v.owner_role),
    album_name: v.album_name || null,
    // Hashed links (owner, 2026-10-30): the opaque token that opens this
    // file / its folder in the browser. Row ids never leave here as links.
    link_id: v.link_token || null,
    album_link_id: v.album_link_token || null,
    mine: Boolean(viewer && v.owner_id != null && viewer.id === v.owner_id),
  };
}

/** One watchable address of a video: the primary copy or a mirror on
 *  another upload server (video_mirrors). */
export function publicMirror(m) {
  if (!m) return null;
  return {
    id: m.id == null ? null : Number(m.id),
    provider: m.provider || 'anonmp4',
    provider_video_id: m.provider_video_id || null,
    watch_url: m.watch_url || null,
    embed_url: m.embed_url || null,
    download_url: m.download_url || null,
    file_size: m.file_size == null ? null : Number(m.file_size),
    primary: Boolean(m.primary),
  };
}

export function adminVideo(v) {
  const base = publicVideo(v, null);
  if (!base) return null;
  return {
    ...base,
    owner_id: v.owner_id,
    anon_id: v.anon_id,
    remote_deleted_at: v.remote_deleted_at,
    has_delete_secret: Boolean(v.provider_delete_secret),
    updated_at: v.updated_at,
  };
}

export function publicAlbum(a, viewer) {
  if (!a) return null;
  return {
    id: a.id,
    name: a.name,
    // Opaque link token for /album.html?id= (hashed URLs, 2026-10-30).
    link_id: a.link_token || null,
    description: a.description || '',
    type: a.type,
    visibility: a.visibility,
    owner_username: ownerName(a.owner_username, a.owner_role),
    // Folder inside a folder: null for a top-level folder.
    parent_id: a.parent_id == null ? null : Number(a.parent_id),
    parent_name: a.parent_name || null,
    // Opaque link token of the PARENT folder - clients walk a breadcrumb up
    // through tokens without ever fetching a folder by its row number.
    parent_link: a.parent_link_token || null,
    locked: Number(a.locked) === 1,
    locked_at: a.locked_at || null,
    is_default: Number(a.is_default) === 1,
    // A temporary upload-batch folder: private, and listed in its own section.
    is_batch: Number(a.is_batch) === 1,
    video_count: a.video_count || 0,
    created_at: a.created_at,
    updated_at: a.updated_at,
    mine: Boolean(viewer && a.owner_id != null && viewer.id === a.owner_id),
  };
}

export function publicUser(u, viewer, rankNames = null) {
  if (!u) return null;
  // Rank and presence are member information: signed-in accounts see them,
  // guests never do (owner's rule).
  const signedIn = Boolean(viewer);
  const out = {
    username: u.username,
    bio: u.bio || '',
    created_at: u.created_at,
    album_count: u.album_count || 0,
    video_count: u.video_count || 0,
    // "See their folder" from the member directory (their default folder).
    default_album_id: u.default_album_id != null ? Number(u.default_album_id) : null,
    default_album_link: u.default_album_link || null,
    is_self: Boolean(viewer && viewer.id === u.id),
  };
  if (signedIn) {
    out.id = u.id;
    out.role_level = u.role_level;
    out.role_name = (rankNames || ROLE_NAME)[u.role_level] || 'Member';
    out.last_seen_at = u.last_seen_at || null;
    // Rank and presence are member information: guests never see them.
    out.online = Boolean(
      u.last_seen_at && Date.now() - Date.parse(u.last_seen_at) < ONLINE_WINDOW_MS
    );
  }
  return out;
}

export function noticeOut(n) {
  if (!n) return null;
  return {
    id: n.id,
    title: n.title,
    body: n.body,
    visibility: n.visibility,
    pinned: Boolean(n.pinned),
    published_at: n.published_at,
    expires_at: n.expires_at,
    status: n.status,
    acked: Boolean(n.acked),
  };
}

export function shareOut(s) {
  if (!s) return null;
  return {
    id: s.id,
    name: s.name || null, // the folder name the sharer gave this link
    token: s.token || null, // only returned to the creator at creation time
    url_path: s.url_path || null,
    expires_at: s.expires_at,
    revoked_at: s.revoked_at,
    has_password: Boolean(s.password_hash),
    created_at: s.created_at,
    item_count: s.item_count || 0,
    active: !s.revoked_at && s.expires_at > new Date().toISOString(),
  };
}

export function reportOut(r) {
  if (!r) return null;
  return {
    id: r.id,
    target_type: r.target_type,
    target_id: r.target_id,
    target_title: r.target_title || null,
    reason: r.reason,
    note: r.note || '',
    status: r.status,
    created_at: r.created_at,
    // The Super Master's name never leaves this server, not even here.
    reporter_username: Number(r.reporter_role) === 4 ? OWNER_PSEUDONYM : r.reporter_username || null,
    decided_at: r.decided_at || null,
    decision_note: r.decision_note || null,
  };
}

export function deletionTaskOut(t) {
  if (!t) return null;
  return {
    id: t.id,
    video_id: t.video_id,
    // Hashed link to open the file (owner rule, 2026-10-30: no numeric URLs).
    video_link: t.video_link_token || null,
    video_title: t.video_title || null,
    provider_video_id: t.provider_video_id || null,
    status: t.status,
    priority_score: t.priority_score,
    reporter_count: t.reporter_count,
    reason: t.reason || null,
    attempts: t.attempts,
    last_error: t.last_error || null,
    confirmed: Boolean(t.confirmed),
    created_at: t.created_at,
    completed_at: t.completed_at || null,
  };
}

export function adminUserOut(u, rankNames = null) {
  if (!u) return null;
  const names = rankNames || ROLE_NAME;
  return {
    id: u.id,
    username: u.username,
    role_level: u.role_level,
    role_name: names[u.role_level] || 'Member',
    directory_hidden: Boolean(u.directory_hidden),
    status: u.status,
    ban_until: u.ban_until || null,
    is_hidden: Boolean(u.is_hidden),
    must_change_password: Boolean(u.must_change_password),
    flags: {
      can_permanently_delete_videos: Boolean(u.can_permanently_delete_videos),
      can_manage_notices: Boolean(u.can_manage_notices),
      can_handle_password_requests: Boolean(u.can_handle_password_requests),
    },
    has_vault: Boolean(u.password_vault),
    created_at: u.created_at,
    last_login_at: u.last_login_at || null,
    last_seen_at: u.last_seen_at || null,
    ban_reason: u.ban_reason || null,
    // The account's default folder - staff open it straight from the Users list.
    default_album_id: u.default_album_id != null ? Number(u.default_album_id) : null,
    default_album_link: u.default_album_link || null,
    albums_revoked: Boolean(u.albums_revoked),
    album_limit: u.album_limit == null ? null : Number(u.album_limit),
  };
}

/** Reduced, read-only directory shape for signed-in viewers below Master:
 *  exactly what the owner asked for - username, rank, last seen, joined -
 *  and nothing sensitive (no status, no flags, no vault marker, no limits). */
export function directoryUserOut(u, rankNames = null) {
  if (!u) return null;
  const names = rankNames || ROLE_NAME;
  return {
    id: u.id,
    username: u.username,
    role_level: u.role_level,
    role_name: names[u.role_level] || 'Member',
    created_at: u.created_at,
    last_seen_at: u.last_seen_at || null,
  };
}

export function passwordRequestOut(r) {
  if (!r) return null;
  return {
    id: r.id,
    username: Number(r.role_level) === 4 ? OWNER_PSEUDONYM : r.username,
    kind: r.kind,
    message: r.message || '',
    status: r.status,
    created_at: r.created_at,
    decided_at: r.decided_at || null,
    decision_note: r.decision_note || null,
  };
}

export function auditOut(a) {
  return {
    id: a.id,
    actor_username: Number(a.actor_role) === 4 ? OWNER_PSEUDONYM : a.actor_username,
    actor_role: a.actor_role,
    action: a.action,
    target_type: a.target_type,
    target_id: a.target_id,
    target_label: a.target_label,
    outcome: a.outcome,
    detail: a.detail,
    created_at: a.created_at,
  };
}