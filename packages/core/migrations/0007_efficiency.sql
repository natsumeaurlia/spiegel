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

-- A parent that gave its vector up to its facts is checked again when one of them loses its own.
CREATE TRIGGER IF NOT EXISTS sp_fact_vector_dropped
AFTER UPDATE OF vector_id ON sp_memories
WHEN NEW.origin = 'ai' AND OLD.vector_id IS NOT NULL AND NEW.vector_id IS NULL
BEGIN
  INSERT INTO sp_queue (task, target_type, target_id, generation)
    SELECT 'sync', 'memory', p.id, p.scope_generation
    FROM sp_edges g CROSS JOIN sp_memories p ON p.id = g.dst_id
    WHERE g.src_id = NEW.id AND g.relation = 'derived_from' AND p.vector_id IS NULL
      AND p.status = 'approved' AND p.privacy_state IN ('clean','redacted')
  ON CONFLICT (task, target_type, target_id) DO UPDATE
    SET state = 'pending', generation = excluded.generation, attempts = 0, run_after = 0;
END;

-- Recall skips the embedding when no scope it reads holds a vector.
CREATE INDEX IF NOT EXISTS idx_sp_memories_vector_scope ON sp_memories(scope_key, status) WHERE vector_id IS NOT NULL;

-- The queue finds superseded and historical memories that still hold a vector without reading the others.
CREATE INDEX IF NOT EXISTS idx_sp_memories_vector_inactive
  ON sp_memories(lifecycle) WHERE vector_id IS NOT NULL AND lifecycle IN ('superseded','historical');
