-- cold-schema.sql - the Turso half of the split.
-- Apply it once to the free Turso database: `npm run turso:setup`.
-- The columns mirror `videos` and `video_mirrors` exactly, minus the foreign
-- keys and uniqueness rules (the archive is a copy, and D1 stays the referee).

CREATE TABLE IF NOT EXISTS cold_videos (
  id                     INTEGER PRIMARY KEY,
  provider               TEXT NOT NULL DEFAULT 'anonmp4',
  provider_video_id      TEXT NOT NULL,
  source_kind            TEXT NOT NULL DEFAULT 'user',
  owner_id               INTEGER,
  anon_id                INTEGER,
  album_id               INTEGER,
  title                  TEXT NOT NULL,
  original_filename      TEXT NOT NULL,
  file_size              INTEGER NOT NULL DEFAULT 0,
  mime_type              TEXT,
  duration               TEXT,
  watch_url              TEXT NOT NULL,
  embed_url              TEXT,
  thumbnail_url          TEXT,
  download_url           TEXT,
  upload_date            TEXT,
  status                 TEXT NOT NULL DEFAULT 'active',
  is_hidden              INTEGER NOT NULL DEFAULT 0,
  pending_approval       INTEGER NOT NULL DEFAULT 0,
  idempotency_key        TEXT,
  dup_hash               TEXT,
  provider_delete_secret TEXT,
  remote_deleted_at      TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  min_role_level         INTEGER NOT NULL DEFAULT 0,
  view_count             INTEGER NOT NULL DEFAULT 0,
  download_count         INTEGER NOT NULL DEFAULT 0,
  removed_by             INTEGER,
  removed_at             TEXT,
  link_token             TEXT,
  archived_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_cold_videos_token ON cold_videos(link_token);
CREATE INDEX IF NOT EXISTS idx_cold_videos_album ON cold_videos(album_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cold_videos_created ON cold_videos(created_at DESC);

CREATE TABLE IF NOT EXISTS cold_video_mirrors (
  id                INTEGER PRIMARY KEY,
  video_id          INTEGER NOT NULL,
  provider          TEXT NOT NULL,
  provider_video_id TEXT,
  watch_url         TEXT,
  embed_url         TEXT,
  download_url      TEXT,
  file_size         INTEGER,
  added_by          INTEGER,
  created_at        TEXT,
  updated_at        TEXT
);

CREATE INDEX IF NOT EXISTS idx_cold_mirrors_video ON cold_video_mirrors(video_id);
