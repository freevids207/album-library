-- 0009_share_folders.sql
--
--   * a share link can carry a NAME, so it reads like a temporary share
--     folder: files from several albums are collected into it and one link
--     shares all of them.

ALTER TABLE shares ADD COLUMN name TEXT;