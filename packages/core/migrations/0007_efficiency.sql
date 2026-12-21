-- Append-only changes to 0006. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
CREATE TABLE IF NOT EXISTS sp_media_thumbs (
  asset_id INTEGER PRIMARY KEY REFERENCES sp_media_assets(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp','image/gif')),
  data BLOB NOT NULL CHECK (length(data) <= 32768)
);

-- A thumbnail leaves with the memory's approval, privacy, scope or consent generation, like the R2 copy does.
CREATE TRIGGER IF NOT EXISTS sp_media_thumbs_stale
AFTER UPDATE OF status, privacy_state, scope_key, scope_generation ON sp_memories
WHEN (OLD.status = 'approved' AND NEW.status <> 'approved')
  OR NEW.privacy_state NOT IN ('clean','redacted')
  OR NEW.scope_key <> OLD.scope_key
  OR NEW.scope_generation <> OLD.scope_generation
BEGIN
  DELETE FROM sp_media_thumbs WHERE asset_id IN (SELECT id FROM sp_media_assets WHERE memory_id = NEW.id);
END;

-- Recall skips the embedding when no scope it reads holds a vector.
CREATE INDEX IF NOT EXISTS idx_sp_memories_vector_scope ON sp_memories(scope_key, status) WHERE vector_id IS NOT NULL;

-- The queue finds superseded and historical memories that still hold a vector without reading the others.
CREATE INDEX IF NOT EXISTS idx_sp_memories_vector_inactive
  ON sp_memories(lifecycle) WHERE vector_id IS NOT NULL AND lifecycle IN ('superseded','historical');
