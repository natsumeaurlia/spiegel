-- Append-only changes after 0016; the number 0017 is not used. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- A session that asked to be told about relevant memories. No row means it never asked.
CREATE TABLE IF NOT EXISTS sp_session_thinking (
  session_pk INTEGER PRIMARY KEY REFERENCES sp_sessions(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_thought INTEGER NOT NULL DEFAULT 0,
  checked_seq INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL DEFAULT 0,
  holder TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  checks INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0
);
-- One row for all sessions: the model calls of a day and how the last ones ended. It stands apart from the sessions, so
-- deleting one does not give its calls back.
CREATE TABLE IF NOT EXISTS sp_thought_use (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  day TEXT,
  calls INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  paused_until INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO sp_thought_use (id) VALUES (1);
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
