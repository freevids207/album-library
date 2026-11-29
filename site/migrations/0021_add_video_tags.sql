-- 0021_add_video_tags.sql - add tags column to videos table.
-- Tags are stored as a comma-separated list in a TEXT column.
-- Front-end may send them as an array; the record API will join them.

ALTER TABLE videos ADD COLUMN tags TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_videos_tags ON videos(tags);