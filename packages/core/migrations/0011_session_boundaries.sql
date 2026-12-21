-- Append-only changes to 0010. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- Stores ordered turn-seq boundaries (both active page ends and inspected review ceilings) so neither bounded resumes nor later appends cross inspected chunk boundaries.
CREATE TABLE IF NOT EXISTS sp_session_boundaries (
  session_pk INTEGER NOT NULL REFERENCES sp_sessions(id) ON DELETE CASCADE,
  upto_seq INTEGER NOT NULL,
  PRIMARY KEY (session_pk, upto_seq)
);
INSERT OR IGNORE INTO sp_session_boundaries (session_pk, upto_seq)
  SELECT sp_session_window.session_pk, sp_session_window.page_upto
  FROM sp_session_window
  INNER JOIN sp_sessions s ON s.id = sp_session_window.session_pk
  WHERE sp_session_window.page_upto > s.flushed_seq
    AND sp_session_window.page_upto <= s.last_seq;
DELETE FROM sp_session_window;
