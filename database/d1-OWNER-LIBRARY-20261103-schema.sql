PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE IF NOT EXISTS "d1_migrations"(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE users (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  username                    TEXT NOT NULL,
  normalized_username         TEXT NOT NULL UNIQUE,
  role_level                  INTEGER NOT NULL DEFAULT 1 CHECK (role_level BETWEEN 0 AND 4),
  is_hidden                   INTEGER NOT NULL DEFAULT 0,
  status                      TEXT NOT NULL DEFAULT 'active'
                              CHECK (status IN ('active','suspended','banned','temp_banned')),
  ban_until                   TEXT,
  ban_reason                  TEXT,
  password_hash               TEXT NOT NULL,
  password_vault              TEXT,               -- AES-256-GCM (iv:tag:ciphertext), ordinary users only
  password_updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  must_change_password        INTEGER NOT NULL DEFAULT 0,
  must_change_password_reason TEXT,
  can_permanently_delete_videos  INTEGER NOT NULL DEFAULT 0,
  can_manage_notices             INTEGER NOT NULL DEFAULT 0,
  can_handle_password_requests   INTEGER NOT NULL DEFAULT 0,
  totp_enabled                 INTEGER NOT NULL DEFAULT 0,
  totp_secret                  TEXT,
  totp_recovery_codes          TEXT,             -- JSON array of SHA-256 hashes
  bio                          TEXT,
  invite_code_id               INTEGER REFERENCES invitation_codes(id) ON DELETE SET NULL,
  created_at                   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at                   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_login_at                TEXT
, albums_revoked INTEGER NOT NULL DEFAULT 0, album_limit    INTEGER, last_seen_at   TEXT, directory_hidden INTEGER NOT NULL DEFAULT 0);
CREATE TABLE sessions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash          TEXT NOT NULL UNIQUE,
  csrf_token          TEXT NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  idle_expires_at     TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  revoked_at          TEXT,
  revoked_reason      TEXT,
  ip_hash             TEXT,
  user_agent          TEXT
);
CREATE TABLE anon_sessions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash      TEXT NOT NULL UNIQUE,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  idle_expires_at TEXT NOT NULL,
  ip_hash         TEXT
);
CREATE TABLE invitation_codes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash   TEXT NOT NULL UNIQUE,      -- SHA-256 of the full code, never the code
  code_hint   TEXT NOT NULL,             -- first 4 characters, for the admin list only
  role_level  INTEGER NOT NULL DEFAULT 1 CHECK (role_level IN (1,2,3)),
  created_by  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TEXT,
  max_uses    INTEGER,
  uses        INTEGER NOT NULL DEFAULT 0,
  revoked_at  TEXT,
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE invitation_redemptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id    INTEGER NOT NULL REFERENCES invitation_codes(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (code_id, user_id)
);
CREATE TABLE shares (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash      TEXT NOT NULL UNIQUE,  -- SHA-256 of the URL token
  password_hash   TEXT,                  -- optional share password (any iteration count)
  unlock_hash     TEXT,                  -- SHA-256 of the short-lived unlock token
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    TEXT,
  expires_at      TEXT NOT NULL,
  revoked_at      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
, name TEXT);
CREATE TABLE albums (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  type        TEXT NOT NULL CHECK (type IN ('personal','shared','guest','share')),
  name        TEXT NOT NULL,
  description TEXT,
  visibility  TEXT NOT NULL DEFAULT 'private'
              CHECK (visibility IN ('public','unlisted','private')),
  share_id    INTEGER REFERENCES shares(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
, locked     INTEGER NOT NULL DEFAULT 0, is_default INTEGER NOT NULL DEFAULT 0, previous_owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL, locked_by INTEGER REFERENCES users(id) ON DELETE SET NULL, locked_at TEXT, parent_id INTEGER REFERENCES albums(id) ON DELETE SET NULL, is_batch INTEGER NOT NULL DEFAULT 0, link_token TEXT);
CREATE TABLE share_items (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id  INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('video','album')),
  item_id   INTEGER NOT NULL,
  UNIQUE (share_id, item_type, item_id)
);
CREATE TABLE videos (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  provider              TEXT NOT NULL DEFAULT 'anonmp4',
  provider_video_id     TEXT NOT NULL UNIQUE,
  source_kind           TEXT NOT NULL DEFAULT 'user' CHECK (source_kind IN ('user','guest')),
  owner_id              INTEGER REFERENCES users(id) ON DELETE SET NULL,
  anon_id               INTEGER REFERENCES anon_sessions(id) ON DELETE SET NULL,
  album_id              INTEGER REFERENCES albums(id) ON DELETE SET NULL,
  title                 TEXT NOT NULL,
  original_filename     TEXT NOT NULL,
  file_size             INTEGER NOT NULL DEFAULT 0,
  mime_type             TEXT,
  duration              TEXT,
  watch_url             TEXT NOT NULL,
  embed_url             TEXT,
  thumbnail_url         TEXT,
  download_url          TEXT,
  upload_date           TEXT,
  status                TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active','hidden','unlisted','pending','removed')),
  is_hidden             INTEGER NOT NULL DEFAULT 0,
  pending_approval      INTEGER NOT NULL DEFAULT 0,
  idempotency_key       TEXT UNIQUE,
  dup_hash              TEXT NOT NULL,
  provider_delete_secret TEXT,              -- encrypted, server-only
  remote_deleted_at     TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
, min_role_level INTEGER NOT NULL DEFAULT 0, view_count    INTEGER NOT NULL DEFAULT 0, download_count INTEGER NOT NULL DEFAULT 0, removed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL, removed_at  TEXT, link_token TEXT);
CREATE TABLE upload_recovery (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  owner_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  anon_id         INTEGER REFERENCES anon_sessions(id) ON DELETE SET NULL,
  payload         TEXT NOT NULL,          -- JSON: provider response + client details
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','recorded','failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE reports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type   TEXT NOT NULL CHECK (target_type IN ('video','album')),
  target_id     INTEGER NOT NULL,
  reporter_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reporter_anon TEXT,                      -- anon session id for guests
  reason        TEXT NOT NULL,
  note          TEXT,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','rejected','dismissed','resolved')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  decided_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at    TEXT,
  decision_note TEXT
);
CREATE TABLE moderation_decisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id   INTEGER REFERENCES reports(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL,
  target_id   INTEGER NOT NULL,
  actor_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action      TEXT NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE deletion_tasks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id        INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  requested_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued','approved','rejected','running','failed',
                                    'awaiting_retry','done','cancelled')),
  priority_score  INTEGER NOT NULL DEFAULT 0,
  reporter_count  INTEGER NOT NULL DEFAULT 0,
  reason          TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  provider_response TEXT,
  confirmed       INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at    TEXT,
  UNIQUE (video_id)
);
CREATE TABLE notices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  visibility  TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','members')),
  status      TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft','published')),
  pinned      INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  expires_at  TEXT,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE notice_acks (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  notice_id INTEGER NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  acked_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (notice_id, user_id)
);
CREATE TABLE rules_versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  version    INTEGER NOT NULL UNIQUE,
  body       TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE rules_acks (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version  INTEGER NOT NULL,
  acked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, version)
);
CREATE TABLE password_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username      TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'reset' CHECK (kind IN ('change','reset')),
  message       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','completed','rejected')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  decided_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at    TEXT,
  decision_note TEXT
);
CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  blocked_until TEXT
);
CREATE TABLE audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id      INTEGER,
  actor_username TEXT,
  actor_role    INTEGER,
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     TEXT,
  target_label  TEXT,
  outcome       TEXT NOT NULL DEFAULT 'ok' CHECK (outcome IN ('ok','denied','failed')),
  detail        TEXT,
  ip_hash       TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE move_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id      INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  from_album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
  to_album_id   INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  requested_by  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  locker_id     INTEGER REFERENCES users(id) ON DELETE SET NULL, -- who locked the folder
  locker_role   INTEGER,                                          -- their level at that moment
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','rejected')),
  decided_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at    TEXT,
  note          TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE rename_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id     INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  requested_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  new_title    TEXT NOT NULL,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',
  decided_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at   TEXT,
  created_at   TEXT NOT NULL
);
DELETE FROM sqlite_sequence;
CREATE INDEX idx_users_role ON users(role_level, is_hidden);
CREATE INDEX idx_users_status ON users(status);
CREATE INDEX idx_sessions_user ON sessions(user_id, revoked_at);
CREATE INDEX idx_anon_expiry ON anon_sessions(idle_expires_at);
CREATE INDEX idx_invites_hash ON invitation_codes(code_hash);
CREATE INDEX idx_shares_owner ON shares(owner_id, expires_at);
CREATE INDEX idx_albums_owner ON albums(owner_id, type);
CREATE INDEX idx_albums_type ON albums(type, visibility);
CREATE INDEX idx_albums_share ON albums(share_id);
CREATE INDEX idx_videos_album ON videos(album_id, created_at DESC);
CREATE INDEX idx_videos_owner ON videos(owner_id, created_at DESC);
CREATE INDEX idx_videos_public ON videos(status, is_hidden, created_at DESC);
CREATE INDEX idx_videos_title ON videos(title);
CREATE INDEX idx_videos_filename ON videos(original_filename);
CREATE INDEX idx_videos_created ON videos(created_at DESC);
CREATE INDEX idx_recovery_status ON upload_recovery(status, updated_at);
CREATE UNIQUE INDEX idx_reports_one_per_user
  ON reports(target_type, target_id, reporter_id) WHERE reporter_id IS NOT NULL;
CREATE UNIQUE INDEX idx_reports_one_per_anon
  ON reports(target_type, target_id, reporter_anon)
  WHERE reporter_id IS NULL AND reporter_anon IS NOT NULL;
CREATE INDEX idx_reports_status ON reports(status, created_at);
CREATE INDEX idx_moddec_target ON moderation_decisions(target_type, target_id);
CREATE INDEX idx_deletion_status ON deletion_tasks(status, priority_score DESC, created_at);
CREATE INDEX idx_notices_feed ON notices(status, pinned DESC, published_at DESC);
CREATE INDEX idx_pwreq_status ON password_requests(status, created_at);
CREATE INDEX idx_ratelimit_expiry ON rate_limits(expires_at);
CREATE INDEX idx_audit_created ON audit_log(created_at DESC);
CREATE INDEX idx_audit_action ON audit_log(action, created_at DESC);
CREATE INDEX idx_audit_actor ON audit_log(actor_id, created_at DESC);
CREATE INDEX idx_users_last_seen ON users(last_seen_at);
CREATE INDEX idx_albums_locked ON albums(locked, visibility);
CREATE INDEX idx_move_requests_target ON move_requests(to_album_id, status, created_at DESC);
CREATE INDEX idx_move_requests_owner ON move_requests(requested_by, status, created_at DESC);
CREATE UNIQUE INDEX idx_move_requests_open
  ON move_requests(video_id, to_album_id) WHERE status = 'pending';
CREATE INDEX idx_videos_popular ON videos(view_count DESC, created_at DESC);
CREATE INDEX idx_albums_parent ON albums(parent_id, visibility, updated_at DESC);
CREATE INDEX idx_albums_batch ON albums(owner_id, is_batch) WHERE is_batch = 1;
CREATE INDEX idx_rename_requests_target ON rename_requests(video_id, status, created_at DESC);
CREATE INDEX idx_rename_requests_owner   ON rename_requests(requested_by, status, created_at DESC);
CREATE UNIQUE INDEX idx_rename_requests_open
  ON rename_requests(video_id, requested_by) WHERE status = 'pending';
CREATE UNIQUE INDEX idx_albums_link_token ON albums(link_token);
CREATE UNIQUE INDEX idx_videos_link_token ON videos(link_token);