-- 0004_scope_rework.sql - the owner's restructure:
--   * the shared drive is removed and its files go back to Unorganised,
--   * folders can be LOCKED by their owner (or the Super Master) and moving
--     into a locked folder needs an approval from a level not below the
--     locker's,
--   * every account gets one default folder named after the account, which
--     receives every upload unless another folder was chosen,
--   * the Super Master can revoke folder creation or cap how many a user may
--     own,
--   * last-seen tracking for the member list,
--   * new albums are public automatically (no visibility choice below level 4).

-- 1. Shared drive removed --------------------------------------------------
UPDATE videos
   SET album_id = NULL,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE album_id IN (SELECT id FROM albums WHERE type = 'shared');

DELETE FROM albums WHERE type = 'shared';

UPDATE settings SET value = '0' WHERE key = 'shared_library_locked';

-- 2. Per-folder locks ------------------------------------------------------
ALTER TABLE albums ADD COLUMN locked     INTEGER NOT NULL DEFAULT 0;
-- Every account has ONE default folder (flagged here, created in section 5).
ALTER TABLE albums ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;

ALTER TABLE users ADD COLUMN albums_revoked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN album_limit    INTEGER; -- NULL = unlimited
ALTER TABLE users ADD COLUMN last_seen_at   TEXT;

-- Rank visibility for a single video: 0 = everybody, 4 = Super Master only.
ALTER TABLE videos ADD COLUMN min_role_level INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_users_last_seen ON users(last_seen_at);
CREATE INDEX idx_albums_locked ON albums(locked, visibility);

-- 4. Move requests ---------------------------------------------------------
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
CREATE INDEX idx_move_requests_target ON move_requests(to_album_id, status, created_at DESC);
CREATE INDEX idx_move_requests_owner ON move_requests(requested_by, status, created_at DESC);
-- one open request per video+folder, decided ones may repeat later
CREATE UNIQUE INDEX idx_move_requests_open
  ON move_requests(video_id, to_album_id) WHERE status = 'pending';

-- 5. The default folder of every existing account (name = username), the
--    Super Master included: without it their own uploads would land in
--    Unorganised and be impossible to find later.
INSERT INTO albums (owner_id, type, name, description, visibility, is_default, created_at, updated_at)
SELECT u.id,
       'personal',
       u.username,
       'Default folder - every upload lands here unless another folder is chosen.',
       'public',
       1,
       strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM users u
 WHERE u.role_level <= 4
   AND NOT EXISTS (
     SELECT 1 FROM albums a
      WHERE a.owner_id = u.id AND a.type = 'personal' AND a.name = u.username
   );