-- 0003_guest_controls.sql
-- Owner request (second round): guests must be able to browse, watch, download
-- AND upload without an account by default. The Super Master gets two switches
-- in Settings to turn each ability off, so "guest_uploads_enabled = 0" from
-- migration 0002 becomes the default-ON state again:
--
--   guest_uploads_enabled  '1'  guests may upload (0 = upload needs an account)
--   guest_viewing_enabled  '1'  guests may browse/watch/download (0 = sign-in
--                               required to see anything)
--   upload_concurrency     '2'  how many files upload at once, 1..8, chosen by
--                               the Super Master instead of each visitor

UPDATE settings SET value = '1' WHERE key = 'guest_uploads_enabled';

INSERT INTO settings (key, value) VALUES ('guest_viewing_enabled', '1')
  ON CONFLICT(key) DO UPDATE SET value = '1';

INSERT INTO settings (key, value) VALUES ('upload_concurrency', '2')
  ON CONFLICT(key) DO UPDATE SET value = value;