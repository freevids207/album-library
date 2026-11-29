-- 0010_system_guest_user.sql - one universal account for visitors who are not
-- signed in. Share links require an owner (shares.owner_id is NOT NULL and
-- references users), and the owner asked for a universal guest user instead of
-- a schema change, so every anonymous share hangs off this single row.
--
-- Safety:
--   * 'guest' is a reserved username - registration can never take it
--     (validate.js blocks it), so nobody can ever sign in as this account
--     by registering it.
--   * password_hash is NOT a valid PBKDF2 string ('disabled'), so the login
--     verifier can never succeed for it, whatever the attacker types.
--   * is_hidden = 1 keeps it out of every public query through the one shared
--     visibility helper (profiles, search, directories).
--   * password_vault stays NULL: there is no password to reveal.
--   * role_level 0 matches the guest role; the CHECK constraint allows it.
--   * idempotent: re-running the migration never creates a second row.

INSERT INTO users (username, normalized_username, role_level, is_hidden, status, password_hash)
SELECT 'guest', 'guest', 0, 1, 'active', 'disabled'
WHERE NOT EXISTS (SELECT 1 FROM users WHERE normalized_username = 'guest');
