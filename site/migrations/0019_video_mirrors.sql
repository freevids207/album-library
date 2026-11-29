-- 0019_video_mirrors.sql - one video can now live on more than one upload
-- server (owner, 2026-11-27: "new videos should be uploaded to all these
-- servers simultaneously" and old files may have links added, replaced or
-- removed). One row per video + server; videos.provider / videos.watch_url
-- stay the PRIMARY source, so nothing that already works changes.
--
-- Append-only: this file is never edited once applied.

CREATE TABLE IF NOT EXISTS video_mirrors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  provider_video_id TEXT,
  watch_url TEXT NOT NULL,
  embed_url TEXT,
  download_url TEXT,
  file_size INTEGER,
  added_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (video_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_video_mirrors_video ON video_mirrors(video_id);
