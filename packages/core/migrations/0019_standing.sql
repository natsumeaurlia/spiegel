-- Append-only changes to 0016. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- Where a person said how they always want things done, or what they like: a place in a stored text and nothing else.
-- The words are read from the memory itself, so an entry can neither outlive nor differ from its source. An entry holds
-- for the version it was read in. `at` and `len` count characters the way SQLite's substr() does.
CREATE TABLE IF NOT EXISTS sp_standing (
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  version INTEGER NOT NULL,
  scope_key TEXT NOT NULL,
  said_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('instruction', 'preference')),
  op TEXT NOT NULL CHECK (op IN ('set', 'withdraw')),
  at INTEGER NOT NULL,
  len INTEGER NOT NULL,
  found_by TEXT NOT NULL CHECK (found_by IN ('rules', 'model')),
  PRIMARY KEY (memory_id, n)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_standing ON sp_standing(scope_key, kind, said_at);
CREATE TRIGGER IF NOT EXISTS sp_standing_scope AFTER UPDATE OF scope_key ON sp_memories
WHEN OLD.scope_key <> NEW.scope_key
BEGIN
  UPDATE sp_standing SET scope_key = NEW.scope_key WHERE memory_id = NEW.id;
END;
INSERT OR IGNORE INTO sp_migrations (name) VALUES ('0019_standing');
