-- Append-only changes to 0009. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- Pins the ending turn seq of an in-progress flush page so bounded resumes keep identical chunk boundaries.
CREATE TABLE IF NOT EXISTS sp_session_window (
  session_pk INTEGER PRIMARY KEY REFERENCES sp_sessions(id) ON DELETE CASCADE,
  page_upto INTEGER NOT NULL
);
