-- 0018_popular_sort_index.sql - D1 rows-read quota fix, part of the 2026-10-31 audit.
--
-- EXPLAIN QUERY PLAN audit (local + live insights) found the common queries
-- already index-backed after 0017, EXCEPT the "most watched" sort:
--
--   search.js ORDER BY v.view_count DESC, v.created_at DESC
--   plan before: SEARCH v USING INDEX idx_videos_public (status, is_hidden)
--                | USE TEMP B-TREE FOR ORDER BY
--   => temp-sorts every active video (~1,300 rows read) for a 24-row page.
--
-- This index serves the filter AND the full ORDER BY, so the planner walks it
-- in view_count order and stops at LIMIT (~24 rows read).
--
-- Session lookups (PK), rate limiting (autoindex on key + idx_ratelimit_expiry)
-- and audit views (idx_audit_created/action/actor, bounded index scans) were
-- audited in the same pass and already search their indexes - no change needed.
CREATE INDEX idx_videos_popular_rank
  ON videos(status, is_hidden, pending_approval, view_count DESC, created_at DESC);
