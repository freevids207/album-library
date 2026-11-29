-- 0023_backfill_video_tags.sql - populate tags on existing videos based on
-- their title, filename, and album context. Tags are comma-separated keywords
-- derived automatically to power the tag filter UI.
-- NOTE: This is a simplified approach; SQLite doesn't have great string split.
-- The real tag population should happen via app logic. For now, set a few
-- strategic tags based on patterns in titles.

-- Tag videos that have common patterns in their titles
UPDATE videos SET tags = 'popular' || CASE
  WHEN lower(title) LIKE '%tutorial%' THEN ',tutorial'
  WHEN lower(title) LIKE '%guide%' THEN ',guide'
  WHEN lower(title) LIKE '%lesson%' THEN ',lesson'
  WHEN lower(title) LIKE '%course%' THEN ',course'
  WHEN lower(title) LIKE '%how to%' THEN ',howto'
  WHEN lower(title) LIKE '%demo%' THEN ',demo'
  WHEN lower(title) LIKE '%overview%' THEN ',overview'
  ELSE ''
END || CASE
  WHEN lower(title) LIKE '%walkthrough%' THEN ',walkthrough'
  WHEN lower(title) LIKE '%review%' THEN ',review'
  WHEN lower(title) LIKE '%unboxing%' THEN ',unboxing'
  WHEN lower(title) LIKE '%interview%' THEN ',interview'
  WHEN lower(title) LIKE '%podcast%' THEN ',podcast'
  WHEN lower(title) LIKE '%talk%' THEN ',talk'
  WHEN lower(title) LIKE '%lecture%' THEN ',lecture'
  ELSE ''
END || CASE
  WHEN lower(title) LIKE '%animation%' THEN ',animation'
  WHEN lower(title) LIKE '%cartoon%' THEN ',cartoon'
  WHEN lower(title) LIKE '%anime%' THEN ',anime'
  WHEN lower(title) LIKE '%drawing%' THEN ',drawing'
  WHEN lower(title) LIKE '%art%' THEN ',art'
  WHEN lower(title) LIKE '%music%' THEN ',music'
  WHEN lower(title) LIKE '%concert%' THEN ',concert'
  WHEN lower(title) LIKE '%performance%' THEN ',performance'
  ELSE ''
END
WHERE status = 'active' AND tags = '' AND (
  lower(title) LIKE '%tutorial%' OR lower(title) LIKE '%guide%' OR
  lower(title) LIKE '%demo%' OR lower(title) LIKE '%review%' OR
  lower(title) LIKE '%animation%' OR lower(title) LIKE '%music%' OR
  lower(title) LIKE '%art%' OR lower(title) LIKE '%podcast%'
);

-- Tag videos that might be "new" or recent additions
UPDATE videos SET tags = coalesce(NULLIF(tags, ''), '') || 'new'
WHERE status = 'active' AND tags = '' AND upload_date >= date('now', '-30 days');

-- Tag videos with high view counts
UPDATE videos SET tags = coalesce(NULLIF(tags, ''), '') || 'popular'
WHERE status = 'active' AND tags NOT LIKE '%popular%' AND view_count > 100;

-- Clean up: remove duplicate tags
UPDATE videos SET tags = replace(replace(replace(tags, ',,', ','), ',,', ','), ',,', ',')
WHERE tags LIKE '%,%';

CREATE INDEX IF NOT EXISTS idx_videos_tags ON videos(tags);
