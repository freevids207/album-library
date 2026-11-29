-- 0013_batch_folders.sql - upload batches get their OWN temporary folder, and
-- that folder must never appear in the public album lists (owner rule
-- 2026-10-29). is_batch marks it: batch folders are created private and are
-- shown in their own section instead of mixing with real folders.
--
-- Append-only: this file is never edited once applied.

ALTER TABLE albums ADD COLUMN is_batch INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_albums_batch ON albums(owner_id, is_batch) WHERE is_batch = 1;
