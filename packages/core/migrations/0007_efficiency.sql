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
  INSERT INTO sp_queue (task, target_type, target_id, generation, run_after)
    SELECT 'sync', 'memory', p.id, p.scope_generation, CAST(strftime('%s','now') AS INTEGER) * 1000 + 1000
    FROM sp_edges g CROSS JOIN sp_memories p ON p.id = g.dst_id
    WHERE g.src_id = NEW.id AND g.relation = 'derived_from' AND p.vector_id IS NULL
      AND p.status = 'approved' AND p.privacy_state IN ('clean','redacted')
      AND p.lifecycle NOT IN ('superseded','historical')
      AND EXISTS (SELECT 1 FROM sp_settings WHERE enabled = 1 AND consent_at IS NOT NULL AND vector_enabled = 1)
      AND NOT EXISTS (SELECT 1 FROM sp_principals WHERE ref = p.owner_ref AND state = 'suspended')
      AND NOT EXISTS (
        SELECT 1 FROM sp_edges e CROSS JOIN sp_memories f ON f.id = e.src_id
        WHERE e.dst_id = p.id AND e.dst_version = p.version AND e.relation = 'derived_from'
          AND f.id <> NEW.id AND f.status = 'approved' AND f.vector_id IS NOT NULL
      )
  ON CONFLICT (task, target_type, target_id) DO UPDATE
    SET state = 'pending', generation = excluded.generation, attempts = 0, run_after = excluded.run_after;
END;

-- Deleting a vectored AI fact runs before sp_edges cascades so the parent can reclaim its own vector.
CREATE TRIGGER IF NOT EXISTS sp_fact_vector_deleted
BEFORE DELETE ON sp_memories
WHEN OLD.origin = 'ai' AND OLD.vector_id IS NOT NULL
BEGIN
  INSERT INTO sp_queue (task, target_type, target_id, generation, run_after)
    SELECT 'sync', 'memory', p.id, p.scope_generation, CAST(strftime('%s','now') AS INTEGER) * 1000 + 1000
    FROM sp_edges g CROSS JOIN sp_memories p ON p.id = g.dst_id
    WHERE g.src_id = OLD.id AND g.relation = 'derived_from' AND p.vector_id IS NULL
      AND p.status = 'approved' AND p.privacy_state IN ('clean','redacted')
      AND p.lifecycle NOT IN ('superseded','historical')
      AND EXISTS (SELECT 1 FROM sp_settings WHERE enabled = 1 AND consent_at IS NOT NULL AND vector_enabled = 1)
      AND NOT EXISTS (SELECT 1 FROM sp_principals WHERE ref = p.owner_ref AND state = 'suspended')
      AND NOT EXISTS (
        SELECT 1 FROM sp_edges e CROSS JOIN sp_memories f ON f.id = e.src_id
        WHERE e.dst_id = p.id AND e.dst_version = p.version AND e.relation = 'derived_from'
          AND f.id <> OLD.id AND f.status = 'approved' AND f.vector_id IS NOT NULL
      )
  ON CONFLICT (task, target_type, target_id) DO UPDATE
    SET state = 'pending', generation = excluded.generation, attempts = 0, run_after = excluded.run_after;
END;

-- Derived facts, digests and cards leave approved status when a pinned member is held, superseded or rescheduled.
CREATE TRIGGER IF NOT EXISTS sp_digest_member_lifecycle
AFTER UPDATE OF privacy_state, lifecycle, valid_until, expires_at ON sp_memories
WHEN (NEW.privacy_state NOT IN ('clean','redacted')
  OR NEW.lifecycle = 'superseded'
  OR NEW.valid_until IS NOT OLD.valid_until
  OR NEW.expires_at IS NOT OLD.expires_at)
  AND EXISTS (SELECT 1 FROM sp_digest_members WHERE memory_id = NEW.id)
BEGIN
  UPDATE sp_memories
    SET status = 'proposed', approved_by = NULL, approved_at = NULL,
        vector_id = NULL, blob_key = NULL, external_memory_id = NULL, sync_state = 'local_only'
    WHERE id IN (SELECT digest_id FROM sp_digest_members WHERE memory_id = NEW.id)
      AND status IN ('approved', 'proposed');
END;

-- Suspending a principal bumps scope_generation on owned memories so media assets and thumbnails purge too.
CREATE TRIGGER IF NOT EXISTS sp_principal_suspended_media
AFTER UPDATE OF state ON sp_principals
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  UPDATE sp_memories
    SET scope_generation = scope_generation + 1
    WHERE owner_ref = NEW.ref;
END;

-- Recall skips the embedding when no scope it reads holds a vector.
CREATE INDEX IF NOT EXISTS idx_sp_memories_vector_scope ON sp_memories(scope_key, status) WHERE vector_id IS NOT NULL;

-- The queue finds superseded and historical memories that still hold a vector without reading the others.
CREATE INDEX IF NOT EXISTS idx_sp_memories_vector_inactive
  ON sp_memories(lifecycle) WHERE vector_id IS NOT NULL AND lifecycle IN ('superseded','historical');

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
