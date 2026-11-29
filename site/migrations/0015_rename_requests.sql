-- 0015_rename_requests.sql - "Request rename" for accounts that cannot rename
-- a file themselves (owner rule, 2026-10-29: anyone without the authority to
-- move OR rename a file gets a request option instead of a missing action).
-- Mirrors move_requests: pending until the file's owner (or staff) approves,
-- and an approval rewrites the video's title in one UPDATE.

CREATE TABLE rename_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id     INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  requested_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  new_title    TEXT NOT NULL,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',
  decided_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at   TEXT,
  created_at   TEXT NOT NULL
);

CREATE INDEX idx_rename_requests_target ON rename_requests(video_id, status, created_at DESC);
CREATE INDEX idx_rename_requests_owner   ON rename_requests(requested_by, status, created_at DESC);
CREATE UNIQUE INDEX idx_rename_requests_open
  ON rename_requests(video_id, requested_by) WHERE status = 'pending';
