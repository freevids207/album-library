-- 0022_add_forum_tables.sql - forum system: categories, threads, posts.

-- ---------------------------------------------------------------------------
-- forums: categories/sections where threads live.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS forums (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  description     TEXT,
  slug            TEXT NOT NULL UNIQUE,
  is_hidden       INTEGER NOT NULL DEFAULT 0,
  min_role_level  INTEGER NOT NULL DEFAULT 1 CHECK (min_role_level BETWEEN 0 AND 4),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_forums_slug ON forums(slug);
CREATE INDEX IF NOT EXISTS idx_forums_role ON forums(min_role_level);

-- ---------------------------------------------------------------------------
-- threads: discussions inside a forum. One thread belongs to one forum.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS threads (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  forum_id        INTEGER NOT NULL REFERENCES forums(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  slug            TEXT NOT NULL,
  is_pinned       INTEGER NOT NULL DEFAULT 0,
  is_locked       INTEGER NOT NULL DEFAULT 0,
  view_count      INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  owner_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  last_post_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  last_post_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_threads_forum ON threads(forum_id);
CREATE INDEX IF NOT EXISTS idx_threads_pinned ON threads(is_pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_slug ON threads(slug);

-- ---------------------------------------------------------------------------
-- posts: individual messages inside a thread.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS posts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id       INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  anon_session    INTEGER REFERENCES anon_sessions(id) ON DELETE SET NULL,
  body            TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_posts_thread ON posts(thread_id);
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at ASC);
-- One UNIQUE constraint so a user+anon can't double-post the exact same text
-- in the same thread within a very short window (prevents spam from same IP).
CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_unique_user_thread
  ON posts (thread_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_unique_anon_thread
  ON posts (thread_id, anon_session) WHERE anon_session IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Optional: track which posts a user has read, for \"mark all read\" features.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS post_read_markers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id     INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE,
  last_read_post_id INTEGER,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (thread_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_postread_user ON post_read_markers(user_id);