-- Append-only changes to 0004. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
CREATE TABLE IF NOT EXISTS sp_memory_context (
  memory_id INTEGER PRIMARY KEY REFERENCES sp_memories(id) ON DELETE CASCADE,
  context_header TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sp_memories_scope_source_seq
  ON sp_memories(scope_key, source_ref, source_seq) WHERE source_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS sp_media_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp','image/gif')),
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5242880),
  r2_key TEXT NOT NULL UNIQUE,
  width INTEGER,
  height INTEGER,
  page_number INTEGER,
  caption TEXT NOT NULL DEFAULT '',
  ocr_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','synced','deleted')),
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE INDEX IF NOT EXISTS idx_sp_media_assets_memory ON sp_media_assets(memory_id);
CREATE INDEX IF NOT EXISTS idx_sp_media_assets_scope ON sp_media_assets(scope_key, memory_id);

-- Reuse target='blob' with media/ prefix so existing queue cleanup deletes R2 bytes directly.
CREATE TRIGGER IF NOT EXISTS sp_media_assets_cleanup AFTER DELETE ON sp_media_assets
WHEN OLD.status = 'synced'
BEGIN
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part, run_after)
    VALUES ('blob', OLD.r2_key, OLD.scope_key, 0);
END;

CREATE TRIGGER IF NOT EXISTS sp_media_assets_stale
AFTER UPDATE OF status, privacy_state, scope_key, scope_generation ON sp_memories
WHEN (OLD.status = 'approved' AND NEW.status <> 'approved')
  OR NEW.privacy_state NOT IN ('clean','redacted')
  OR NEW.scope_key <> OLD.scope_key
  OR NEW.scope_generation <> OLD.scope_generation
BEGIN
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part, run_after)
    SELECT 'blob', a.r2_key, a.scope_key, 0
    FROM sp_media_assets a
    WHERE a.memory_id = NEW.id AND a.status = 'synced';
  UPDATE sp_media_assets
    SET status = 'deleted'
    WHERE memory_id = NEW.id AND status = 'synced';
END;
