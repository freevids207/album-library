-- 0020_cold_store.sql - the index cards for videos parked in Turso.
--
-- A HOT video keeps its whole row in `videos` (nothing changes).
-- A COLD video has its whole row and its old server links copied to Turso, and
-- only the columns below stay here. The card keeps the folder listing honest
-- and lets a direct link find the video without scanning the archive.

CREATE TABLE IF NOT EXISTS videos_archive (
  id               INTEGER PRIMARY KEY,
  link_token       TEXT NOT NULL,
  album_id         INTEGER,
  owner_id         INTEGER,
  title            TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  file_size        INTEGER NOT NULL DEFAULT 0,
  mime_type        TEXT,
  thumbnail_url    TEXT,
  status           TEXT NOT NULL DEFAULT 'active',
  is_hidden        INTEGER NOT NULL DEFAULT 0,
  pending_approval INTEGER NOT NULL DEFAULT 0,
  min_role_level   INTEGER NOT NULL DEFAULT 0,
  view_count       INTEGER NOT NULL DEFAULT 0,
  download_count   INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  archived_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_token ON videos_archive(link_token);
CREATE INDEX IF NOT EXISTS idx_archive_album ON videos_archive(album_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_archive_created ON videos_archive(created_at DESC);
