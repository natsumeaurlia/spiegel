-- Append-only changes to 0007. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- Keeps retried client_msg_ids idempotent even when dropSavedTurns deletes flushed turns.
CREATE TABLE IF NOT EXISTS sp_session_seen (
  session_pk INTEGER NOT NULL REFERENCES sp_sessions(id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (session_pk, client_msg_id)
);
CREATE INDEX IF NOT EXISTS idx_sp_session_seen_expires
  ON sp_session_seen(expires_at) WHERE expires_at IS NOT NULL;

-- Persists sub-turn chunk progress when a long turn is flushed across bounded D1 batches.
CREATE TABLE IF NOT EXISTS sp_session_progress (
  session_pk INTEGER PRIMARY KEY REFERENCES sp_sessions(id) ON DELETE CASCADE,
  turn_seq INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL DEFAULT 0
);

-- Backfill existing un-dropped turns so upgrades from pre-0008 DBs keep retry deduplication before dropping turns.
INSERT OR IGNORE INTO sp_session_seen (session_pk, client_msg_id, expires_at)
  SELECT session_pk, client_msg_id, expires_at FROM sp_session_turns;
