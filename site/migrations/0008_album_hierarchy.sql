-- 0008_album_hierarchy.sql
--
-- Folders can now live inside folders: `parent_id` points at the folder that
-- contains this one. Deleting a parent never deletes anything - the children
-- simply become top-level folders again (ON DELETE SET NULL).

ALTER TABLE albums ADD COLUMN parent_id INTEGER REFERENCES albums(id) ON DELETE SET NULL;

CREATE INDEX idx_albums_parent ON albums(parent_id, visibility, updated_at DESC);
