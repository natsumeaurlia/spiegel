-- Append-only changes to 0003. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- One row per indexed memory: scope_key, source_key, and token count. Present alongside sp_memory_fts.
CREATE TABLE IF NOT EXISTS sp_memory_stats (
  memory_id INTEGER PRIMARY KEY,
  scope_key TEXT NOT NULL,
  source_key TEXT NOT NULL,
  tokens INTEGER NOT NULL CHECK (tokens >= 0)
);
CREATE INDEX IF NOT EXISTS idx_sp_memory_stats_source ON sp_memory_stats(scope_key, source_key);

-- One row per scope: searchable memories, their token total, and distinct sources.
CREATE TABLE IF NOT EXISTS sp_scope_stats (
  scope_key TEXT PRIMARY KEY,
  docs INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  sources INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- No conflict clause inside the triggers: the clause of the statement that fires a trigger overrides the one written in it.
CREATE TRIGGER IF NOT EXISTS sp_memory_stats_ins AFTER INSERT ON sp_memory_stats
BEGIN
  INSERT INTO sp_scope_stats (scope_key)
    SELECT NEW.scope_key WHERE NOT EXISTS (SELECT 1 FROM sp_scope_stats WHERE scope_key = NEW.scope_key);
  UPDATE sp_scope_stats SET
    docs = docs + 1,
    tokens = tokens + NEW.tokens,
    sources = sources + NOT EXISTS (
      SELECT 1 FROM sp_memory_stats
      WHERE scope_key = NEW.scope_key AND source_key = NEW.source_key AND memory_id <> NEW.memory_id)
  WHERE scope_key = NEW.scope_key;
END;

CREATE TRIGGER IF NOT EXISTS sp_memory_stats_del AFTER DELETE ON sp_memory_stats
BEGIN
  UPDATE sp_scope_stats SET
    docs = docs - 1,
    tokens = tokens - OLD.tokens,
    sources = sources - NOT EXISTS (
      SELECT 1 FROM sp_memory_stats WHERE scope_key = OLD.scope_key AND source_key = OLD.source_key)
  WHERE scope_key = OLD.scope_key;
END;

-- The statistics row goes away on exactly the changes that remove the full-text row (sp_stale_index, sp_memories_cleanup).
CREATE TRIGGER IF NOT EXISTS sp_stale_stats AFTER UPDATE OF status, privacy_state, scope_key, version ON sp_memories
WHEN NEW.status <> 'approved' OR NEW.privacy_state NOT IN ('clean','redacted') OR NEW.scope_key <> OLD.scope_key OR OLD.version <> NEW.version
BEGIN
  DELETE FROM sp_memory_stats WHERE memory_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS sp_memories_stats_cleanup AFTER DELETE ON sp_memories
BEGIN
  DELETE FROM sp_memory_stats WHERE memory_id = OLD.id;
END;
