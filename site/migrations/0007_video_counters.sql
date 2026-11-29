-- 0007_video_counters.sql
--
-- Popularity counters: every watch and every download of a file bumps these,
-- and search can sort by them ("most watched"). They are plain integers on
-- the row itself - one UPDATE per counted interaction, no extra table.

ALTER TABLE videos ADD COLUMN view_count    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN download_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_videos_popular ON videos(view_count DESC, created_at DESC);
