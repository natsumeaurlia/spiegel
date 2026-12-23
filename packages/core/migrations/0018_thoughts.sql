-- Append-only changes after 0016; the number 0017 is not used. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- A session that asked to be told about relevant memories. No row means it never asked.
CREATE TABLE IF NOT EXISTS sp_session_thinking (
  session_pk INTEGER PRIMARY KEY REFERENCES sp_sessions(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_thought INTEGER NOT NULL DEFAULT 0,
  acked INTEGER NOT NULL DEFAULT 0,
  checked_seq INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL DEFAULT 0,
  holder TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  checks INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  day TEXT,
  day_calls INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sp_session_thinking_day
  ON sp_session_thinking(day, day_calls);
-- What a session was told, already knows or was asked about. It holds places in the memory and never its text, so a
-- memory that is forgotten leaves nothing behind.
CREATE TABLE IF NOT EXISTS sp_session_thoughts (
  session_pk INTEGER NOT NULL REFERENCES sp_sessions(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  memory_version INTEGER,
  seq INTEGER,
  known INTEGER NOT NULL DEFAULT 0 CHECK (known IN (0, 1)),
  asked_seq INTEGER,
  lang TEXT,
  quote_from INTEGER,
  quote_to INTEGER,
  offer TEXT,
  offered_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  PRIMARY KEY (session_pk, memory_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_session_thoughts_memory
  ON sp_session_thoughts(memory_id);
INSERT OR IGNORE INTO sp_migrations (name) VALUES ('0018_thoughts');
