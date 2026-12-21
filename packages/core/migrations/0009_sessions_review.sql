-- Append-only changes to 0008. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- Marks session turns explicitly appended as proposed (seq > 0) or an in-progress partial flush pinned to proposed (seq = 0).
CREATE TABLE IF NOT EXISTS sp_session_review (
  session_pk INTEGER NOT NULL REFERENCES sp_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  PRIMARY KEY (session_pk, seq)
);
