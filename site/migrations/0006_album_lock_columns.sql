-- 0006_album_lock_columns.sql
--
-- 0004 added `albums.locked` but never the two columns the lock actually
-- needs: who locked the folder and when. Without them POST /albums/:id/lock
-- cannot record the locker (their level decides who may approve a move into
-- the folder) and the lock timestamp is lost.

ALTER TABLE albums ADD COLUMN locked_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE albums ADD COLUMN locked_at TEXT;