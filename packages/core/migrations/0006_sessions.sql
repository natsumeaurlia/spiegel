-- Append-only changes to 0005. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
CREATE TABLE IF NOT EXISTS sp_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  owner_ref TEXT,
  title TEXT NOT NULL DEFAULT '',
  document_enabled INTEGER NOT NULL DEFAULT 1 CHECK (document_enabled IN (0, 1)),
  index_tool_output INTEGER NOT NULL DEFAULT 1 CHECK (index_tool_output IN (0, 1)),
  drop_saved_turns INTEGER NOT NULL DEFAULT 0 CHECK (drop_saved_turns IN (0, 1)),
  retention_days INTEGER NOT NULL DEFAULT 7 CHECK (retention_days >= 0),
  chunking TEXT NOT NULL DEFAULT 'fixed' CHECK (chunking IN ('fixed', 'scan')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  last_seq INTEGER NOT NULL DEFAULT 0,
  flushed_seq INTEGER NOT NULL DEFAULT 0,
  pending_turn_ends INTEGER NOT NULL DEFAULT 0,
  flush_batch INTEGER NOT NULL DEFAULT 0,
  last_activity_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (scope_key, session_id)
);
CREATE INDEX IF NOT EXISTS idx_sp_sessions_scope ON sp_sessions(scope_key, last_activity_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sp_sessions_flush ON sp_sessions(document_enabled, last_activity_at) WHERE flushed_seq < last_seq;

CREATE TABLE IF NOT EXISTS sp_session_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_pk INTEGER NOT NULL REFERENCES sp_sessions(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  client_msg_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool', 'developer')),
  content TEXT NOT NULL DEFAULT '',
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  tool_call_id TEXT,
  tool_name TEXT,
  tool_output TEXT NOT NULL DEFAULT '',
  privacy_state TEXT NOT NULL DEFAULT 'clean' CHECK (privacy_state IN ('clean', 'redacted', 'held')),
  turn_end INTEGER NOT NULL DEFAULT 0 CHECK (turn_end IN (0, 1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  UNIQUE (session_pk, client_msg_id),
  UNIQUE (session_pk, seq)
);
CREATE INDEX IF NOT EXISTS idx_sp_session_turns_session_seq ON sp_session_turns(session_pk, seq);
CREATE INDEX IF NOT EXISTS idx_sp_session_turns_scope_time ON sp_session_turns(scope_key, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sp_session_turns_expires ON sp_session_turns(expires_at) WHERE expires_at IS NOT NULL;

-- Held turns never get a row here.
CREATE VIRTUAL TABLE IF NOT EXISTS sp_session_turns_fts USING fts5(
  content_tokens,
  tool_tokens,
  tokenize = 'unicode61 remove_diacritics 0'
);

CREATE TRIGGER IF NOT EXISTS sp_session_turns_cleanup AFTER DELETE ON sp_session_turns
BEGIN
  DELETE FROM sp_session_turns_fts WHERE rowid = OLD.id;
END;
