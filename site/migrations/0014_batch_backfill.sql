-- 0014_batch_backfill.sql - backfill the batch flag on OLD temporary folders.
-- Batch folders created before 0013 did not carry is_batch, so they still
-- turned up among the PUBLIC album cards on Browse (owner rule: a batch folder
-- lives only in the "Temporary batch folders" section, never in public lists).
-- "Upload batch <date>, <time>" is exactly this app's own batchName() format,
-- so the pattern only ever matches folders the upload page itself created.
-- Visibility is deliberately untouched: pre-0013 batch folders may be
-- referenced by older album-mode share links and must stay resolvable.

UPDATE albums
   SET is_batch = 1
 WHERE is_batch = 0
   AND type = 'personal'
   AND name LIKE 'Upload batch %';
