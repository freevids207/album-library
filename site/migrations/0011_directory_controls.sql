-- 0011_directory_controls.sql - owner's directory controls:
--   * Super Master can hide a specific user from the directory (per-user flag)
--   * Super Master chooses which RANKS may see the directory at all
--     (bitmask-style comma list of ranks 0..4; 0 = guests)
--   * Super Master can rename the five rank display names anytime
--
-- directory_hidden lives on users so public visibility queries can filter it
-- with one indexed predicate; the two settings are ordinary key/value rows.

ALTER TABLE users ADD COLUMN directory_hidden INTEGER NOT NULL DEFAULT 0;

INSERT INTO settings (key, value) VALUES
  ('directory_view_ranks', '0,1,2,3,4'),  -- everyone by default, owner may narrow
  ('rank_names', '');                      -- JSON overrides; empty = built-in names
