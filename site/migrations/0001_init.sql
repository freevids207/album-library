-- 0001_init.sql - full Album Library schema.
-- SQLite/D1. Everything is parameterised at query time; no string-built SQL with user data.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- settings: single key/value table. Includes the initialisation gate.
-- ---------------------------------------------------------------------------
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT INTO settings (key, value) VALUES
  ('initialized', '0'),
  ('site_name', 'Album Library'),
  ('registration_mode', 'invite'),            -- 'invite' | 'public'
  ('shared_library_locked', '0'),             -- '0' | '1'
  ('guest_uploads_enabled', '1'),
  ('guest_uploads_require_approval', '0'),    -- guest uploads publish immediately by default
  ('guest_daily_uploads', '10'),
  ('user_daily_uploads', '50'),
  ('max_file_bytes', '2147483648'),           -- 2 GiB client-side cap (provider allows far more)
  ('allowed_extensions', 'mp4,m4v,mov,mkv,avi,webm,flv,wmv,mpg,mpeg,3gp,ts'),
  ('rules_version', '1'),
  ('rules_body', 'Welcome to this library. Be lawful and be respectful: no illegal content, no content that harms others, and no copyright infringement. Upload only videos you have the right to share. Accounts that break these rules may be suspended. Enjoy the library.'),
  ('maintenance_message', 'The site is being initialised. Please try again shortly.');

-- ---------------------------------------------------------------------------
-- users: five level hierarchy. role_level 4 = Super Master (created only by
-- scripts/apply-owner-config.mjs). App code never assigns 4.
-- ---------------------------------------------------------------------------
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
);
CREATE INDEX idx_users_role ON users(role_level, is_hidden);
CREATE INDEX idx_users_status ON users(status);

-- ---------------------------------------------------------------------------
-- sessions: server-side, only the SHA-256 of the cookie token is stored.
-- ---------------------------------------------------------------------------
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
CREATE INDEX idx_sessions_user ON sessions(user_id, revoked_at);

-- ---------------------------------------------------------------------------
-- anon_sessions: guest identity (random cookie, stored hashed). No dashboard.
-- ---------------------------------------------------------------------------
CREATE TABLE anon_sessions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash      TEXT NOT NULL UNIQUE,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  idle_expires_at TEXT NOT NULL,
  ip_hash         TEXT
);
CREATE INDEX idx_anon_expiry ON anon_sessions(idle_expires_at);

-- ---------------------------------------------------------------------------
-- invitation_codes / redemptions (created before users so FKs resolve)
-- ---------------------------------------------------------------------------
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
CREATE INDEX idx_invites_hash ON invitation_codes(code_hash);

CREATE TABLE invitation_redemptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id    INTEGER NOT NULL REFERENCES invitation_codes(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (code_id, user_id)
);

-- ---------------------------------------------------------------------------
-- shares (temporary) and share_items - defined before albums because albums
-- may point at the share collection they belong to.
-- ---------------------------------------------------------------------------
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
);
CREATE INDEX idx_shares_owner ON shares(owner_id, expires_at);

-- ---------------------------------------------------------------------------
-- albums: personal, shared-library, guest system album, temporary share sets.
-- album_id NULL on a video = Unorganized Files.
-- ---------------------------------------------------------------------------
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
);
CREATE INDEX idx_albums_owner ON albums(owner_id, type);
CREATE INDEX idx_albums_type ON albums(type, visibility);
CREATE INDEX idx_albums_share ON albums(share_id);

-- The two system albums everybody shares.
INSERT INTO albums (owner_id, type, name, description, visibility) VALUES
  (NULL, 'guest',  'Guest Uploads', 'Videos uploaded by visitors without an account.', 'public'),
  (NULL, 'shared', 'Shared Library', 'The shared library that Members may organize.',  'public');

CREATE TABLE share_items (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id  INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('video','album')),
  item_id   INTEGER NOT NULL,
  UNIQUE (share_id, item_type, item_id)
);

-- ---------------------------------------------------------------------------
-- videos: metadata only. Video bytes live on AnonMP4, never here.
-- provider_delete_secret is AES-GCM ciphertext and is never selected by any
-- public serializer.
-- ---------------------------------------------------------------------------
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
);
CREATE INDEX idx_videos_album ON videos(album_id, created_at DESC);
CREATE INDEX idx_videos_owner ON videos(owner_id, created_at DESC);
CREATE INDEX idx_videos_public ON videos(status, is_hidden, created_at DESC);
CREATE INDEX idx_videos_title ON videos(title);
CREATE INDEX idx_videos_filename ON videos(original_filename);
CREATE INDEX idx_videos_created ON videos(created_at DESC);

-- ---------------------------------------------------------------------------
-- upload_recovery: "uploaded to provider, not yet listed".
-- ---------------------------------------------------------------------------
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
CREATE INDEX idx_recovery_status ON upload_recovery(status, updated_at);

-- ---------------------------------------------------------------------------
-- reports + moderation decisions
-- ---------------------------------------------------------------------------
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
-- one report per account, and one per guest session, per target
CREATE UNIQUE INDEX idx_reports_one_per_user
  ON reports(target_type, target_id, reporter_id) WHERE reporter_id IS NOT NULL;
CREATE UNIQUE INDEX idx_reports_one_per_anon
  ON reports(target_type, target_id, reporter_anon)
  WHERE reporter_id IS NULL AND reporter_anon IS NOT NULL;
CREATE INDEX idx_reports_status ON reports(status, created_at);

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
CREATE INDEX idx_moddec_target ON moderation_decisions(target_type, target_id);

-- ---------------------------------------------------------------------------
-- deletion_queue: permanent deletion is separate from moderation.
-- ---------------------------------------------------------------------------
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
CREATE INDEX idx_deletion_status ON deletion_tasks(status, priority_score DESC, created_at);

-- ---------------------------------------------------------------------------
-- notices + rules
-- ---------------------------------------------------------------------------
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
CREATE INDEX idx_notices_feed ON notices(status, pinned DESC, published_at DESC);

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
INSERT INTO rules_versions (version, body, active) VALUES (1,
  (SELECT value FROM settings WHERE key = 'rules_body'), 1);

CREATE TABLE rules_acks (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version  INTEGER NOT NULL,
  acked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, version)
);

-- ---------------------------------------------------------------------------
-- password requests (never grant access, never store passwords)
-- ---------------------------------------------------------------------------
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
CREATE INDEX idx_pwreq_status ON password_requests(status, created_at);

-- ---------------------------------------------------------------------------
-- rate_limits: keyed counters + lockouts (lazy cleanup on write)
-- ---------------------------------------------------------------------------
CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  blocked_until TEXT
);
CREATE INDEX idx_ratelimit_expiry ON rate_limits(expires_at);

-- ---------------------------------------------------------------------------
-- audit_log: never stores passwords, vault keys, tokens or provider secrets.
-- ---------------------------------------------------------------------------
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
CREATE INDEX idx_audit_created ON audit_log(created_at DESC);
CREATE INDEX idx_audit_action ON audit_log(action, created_at DESC);
CREATE INDEX idx_audit_actor ON audit_log(actor_id, created_at DESC);