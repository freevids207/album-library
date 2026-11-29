-- 0016_link_tokens.sql - hashed URLs for folders and files (owner, 2026-10-30):
-- "url for any file or folder must be hashed so no one can just randomly
--  enters a number and enter a folder".
--
-- Every album and every video gets a random 20-hex-character link token
-- (CSPRNG in the migration, crypto.randomHex(10) for new rows). Browser links
-- (?id=<token>) and the three detail endpoints (GET /albums/:id,
-- GET /albums/:id/videos, GET /videos/:id) accept ONLY the token; a plain
-- number answers 404, so old sequential links stop working. Internal
-- operations (move, lock, moderation, counts) keep using the row id inside
-- authenticated API calls - they are not typed into a browser.

ALTER TABLE albums ADD COLUMN link_token TEXT;
ALTER TABLE videos ADD COLUMN link_token TEXT;

UPDATE albums SET link_token = lower(hex(randomblob(10))) WHERE link_token IS NULL;
UPDATE videos SET link_token = lower(hex(randomblob(10))) WHERE link_token IS NULL;

CREATE UNIQUE INDEX idx_albums_link_token ON albums(link_token);
CREATE UNIQUE INDEX idx_videos_link_token ON videos(link_token);
