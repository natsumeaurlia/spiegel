CREATE TABLE IF NOT EXISTS sp_session_authors (
  session_pk INTEGER NOT NULL REFERENCES sp_sessions(id) ON DELETE CASCADE,
  seq_from INTEGER NOT NULL,
  ref TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'agent',
  approves INTEGER NOT NULL DEFAULT 0 CHECK (approves IN (0, 1)),
  PRIMARY KEY (session_pk, seq_from)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_memories_notes
  ON sp_memories(status, updated_at DESC, id DESC)
  WHERE lifecycle = 'current' AND (title <> '' OR source_ref IS NULL);
CREATE INDEX IF NOT EXISTS idx_sp_memories_unconfirmed
  ON sp_memories(proposed_by) WHERE authority = 'observed';
CREATE TRIGGER IF NOT EXISTS sp_writer_suspending BEFORE UPDATE OF state ON sp_principals
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  UPDATE sp_memories SET sync_error = 'principal suspended'
    WHERE authority = 'observed' AND proposed_by = NEW.ref
      AND (vector_id IS NOT NULL OR blob_key IS NOT NULL OR external_memory_id IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS sp_writer_suspended AFTER UPDATE OF state ON sp_principals
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  UPDATE sp_memories
    SET vector_id = NULL, blob_key = NULL, external_memory_id = NULL, sync_state = 'local_only',
        scope_generation = scope_generation + 1
    WHERE authority = 'observed' AND proposed_by = NEW.ref;
END;
CREATE TRIGGER IF NOT EXISTS sp_writer_resumed AFTER UPDATE OF state ON sp_principals
WHEN OLD.state <> 'active' AND NEW.state = 'active'
BEGIN
  UPDATE sp_memories SET scope_generation = scope_generation + 1
    WHERE authority = 'observed' AND proposed_by = NEW.ref;
  INSERT INTO sp_queue (task, target_type, target_id, generation)
    SELECT 'sync', 'memory', id, scope_generation FROM sp_memories
    WHERE authority = 'observed' AND proposed_by = NEW.ref AND status = 'approved'
      AND privacy_state IN ('clean','redacted')
      AND EXISTS (SELECT 1 FROM sp_settings WHERE enabled = 1 AND consent_at IS NOT NULL)
  ON CONFLICT (task, target_type, target_id) DO UPDATE
    SET state = 'pending', generation = excluded.generation, attempts = 0, run_after = 0;
END;
UPDATE sp_memories SET authority = 'observed'
  WHERE status = 'approved' AND authority = 'stated' AND origin = 'agent' AND approved_by = proposed_by
    AND NOT EXISTS (SELECT 1 FROM sp_memory_revisions r WHERE r.memory_id = sp_memories.id
      AND r.version = sp_memories.version AND r.edited_by <> sp_memories.proposed_by)
    AND NOT EXISTS (SELECT 1 FROM sp_migrations WHERE name = '0013_containment');
UPDATE sp_memories SET authority = 'observed'
  WHERE status = 'approved' AND authority = 'stated' AND proposed_by = 'system' AND approved_by = 'system' AND source_ref LIKE 'session:%'
    AND NOT EXISTS (SELECT 1 FROM sp_memory_revisions r WHERE r.memory_id = sp_memories.id
      AND r.version = sp_memories.version AND r.edited_by <> 'system')
    AND NOT EXISTS (SELECT 1 FROM sp_migrations WHERE name = '0013_containment');
UPDATE sp_memories SET authority = 'observed', proposed_by = (
    SELECT p.proposed_by FROM sp_digest_members g CROSS JOIN sp_memories p ON p.id = g.memory_id
    WHERE g.digest_id = sp_memories.id AND p.authority = 'observed' LIMIT 1)
  WHERE origin = 'ai' AND status = 'approved' AND proposed_by = 'system'
    AND (approved_by IS NULL OR approved_by = 'system' OR approved_by = (
      SELECT p.proposed_by FROM sp_digest_members g CROSS JOIN sp_memories p ON p.id = g.memory_id
      WHERE g.digest_id = sp_memories.id AND p.authority = 'observed' LIMIT 1))
    AND NOT EXISTS (SELECT 1 FROM sp_memory_revisions r WHERE r.memory_id = sp_memories.id
      AND r.version = sp_memories.version AND r.edited_by <> 'system')
    AND EXISTS (SELECT 1 FROM sp_digest_members g CROSS JOIN sp_memories p ON p.id = g.memory_id
      WHERE g.digest_id = sp_memories.id AND p.authority = 'observed')
    AND NOT EXISTS (SELECT 1 FROM sp_migrations WHERE name = '0013_containment');
UPDATE sp_memories
  SET sync_error = iif(vector_id IS NOT NULL OR blob_key IS NOT NULL OR external_memory_id IS NOT NULL, 'principal suspended', sync_error),
      vector_id = NULL, blob_key = NULL, external_memory_id = NULL, sync_state = 'local_only',
      scope_generation = scope_generation + 1
  WHERE authority = 'observed'
    AND EXISTS (SELECT 1 FROM sp_principals p WHERE p.ref = sp_memories.proposed_by AND p.state <> 'active')
    AND NOT EXISTS (SELECT 1 FROM sp_migrations WHERE name = '0013_containment');
INSERT OR IGNORE INTO sp_migrations (name) VALUES ('0013_containment');
