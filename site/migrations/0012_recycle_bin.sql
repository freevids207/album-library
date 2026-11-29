-- 0012_recycle_bin.sql - the owner's recycle bin.
-- Removing a video is already a soft delete (status = 'removed'; the album
-- link stays put, the provider file is untouched). These two columns record
-- WHO removed it and WHEN, so the Super Master's private bin can list
-- everything removed by anyone else and reverse it (restore) or purge it
-- permanently (empty bin). Rows removed before this migration have
-- removed_by = NULL and are treated as bin entries too.

ALTER TABLE videos ADD COLUMN removed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE videos ADD COLUMN removed_at  TEXT;
