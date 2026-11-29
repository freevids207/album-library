-- 0002_owner_requests.sql
-- Owner requests (2026-10-27), applied to local and remote databases.
--
-- 1. Guest uploads are OFF by default: uploading now requires an account.
--    Browsing, searching, streaming, downloading, profiles, notices and shares
--    stay fully anonymous - only uploading needs a sign-in. The Super Master
--    can switch guest uploads back on in the dashboard (Settings) at any time.
--
-- 2. Accept everything the provider accepts (AnonMP4 documents video/* with a
--    20 GB maximum), so the list below is every common video container/codec
--    extension and the size cap is the provider's own limit. Both values are
--    read at runtime from `settings`, so the UI, the client-side check and the
--    server-side check all pick them up without a code change.

UPDATE settings SET value = '0'  WHERE key = 'guest_uploads_enabled';
UPDATE settings SET value = '21474836480' WHERE key = 'max_file_bytes';
UPDATE settings
   SET value = 'mp4,m4v,mov,mkv,avi,webm,flv,wmv,mpg,mpeg,m2ts,mts,ts,3gp,3g2,vob,ogv,ogg,f4v,divx,xvid,rm,rmvb,asf,mod'
 WHERE key = 'allowed_extensions';