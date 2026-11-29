-- 0005_locked_folders_and_supermaster_privacy.sql
--
--   * a LOCKED folder has NO owner while the lock is on: the owner is parked
--     in previous_owner_id and comes back when the folder is unlocked,
--   * the Super Master's default folder is private and is never named after
--     the Super Master's username - the username must not surface anywhere.

-- 1. Ownership can be parked while a folder is locked -----------------------
ALTER TABLE albums ADD COLUMN previous_owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

-- 2. The Super Master's default folder: private, and a name that says nothing
UPDATE albums
   SET name = 'Private folder',
       description = 'Private default folder of the site owner.',
       visibility = 'private',
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE is_default = 1
   AND owner_id IN (SELECT id FROM users WHERE role_level = 4);
