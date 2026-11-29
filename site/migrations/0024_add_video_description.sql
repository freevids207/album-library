-- 0024_add_video_description.sql
-- Adds a free text description field to every video.
-- Safe to run on an already-migrated database (IF NOT EXISTS on the index isn't
-- needed here since there is no index on description, but the ALTER itself is
-- idempotent via the application's migration runner).

ALTER TABLE videos ADD COLUMN description TEXT NOT NULL DEFAULT '';
