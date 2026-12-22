-- No row means 'auto': what an agent writes applies at once. Only an owner adds a row.
CREATE TABLE IF NOT EXISTS sp_scope_modes (
  scope_key TEXT PRIMARY KEY,
  review_mode TEXT NOT NULL CHECK (review_mode IN ('auto', 'approve')),
  set_by TEXT NOT NULL,
  set_at INTEGER NOT NULL
) WITHOUT ROWID;
-- One row for each item that took effect without a person. Items written together share a run.
CREATE TABLE IF NOT EXISTS sp_commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK (target_type IN ('memory', 'skill')),
  target_id INTEGER NOT NULL,
  version INTEGER NOT NULL,
  scope_key TEXT NOT NULL,
  actor_ref TEXT NOT NULL,
  run TEXT,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  undone_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_sp_commits_target ON sp_commits(target_type, target_id, id);
CREATE INDEX IF NOT EXISTS idx_sp_commits_run ON sp_commits(run, id) WHERE run IS NOT NULL;
-- What a write nobody confirmed hides. Every member of a chain has the ID of its first memory, the first one included, so
-- the newest member in force is found from any other, and a deleted member leaves the order of the rest as it was.
CREATE TABLE IF NOT EXISTS sp_covers (
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  chain INTEGER NOT NULL,
  replaced INTEGER,
  PRIMARY KEY (memory_id, chain)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_covers_chain ON sp_covers(chain, memory_id);
-- Few rows: what was learned automatically and directs an agent. Every brief reads them, so it must not scan the others.
CREATE INDEX IF NOT EXISTS idx_sp_memories_learned ON sp_memories(scope_key, pinned DESC, approved_at DESC, id DESC)
  WHERE authority = 'observed' AND kind IN ('rule', 'denial', 'decision', 'exception', 'preference');
-- A person who replaces one memory of a chain replaces the whole chain, so nothing hidden under it comes back. When the
-- successor is itself in the chain, a person has just stood behind it, and other chains of the closed memory go on.
CREATE TRIGGER IF NOT EXISTS sp_cover_replaced AFTER UPDATE OF superseded_by ON sp_memories
WHEN NEW.superseded_by IS NOT NULL AND OLD.superseded_by IS NULL
BEGIN
  UPDATE sp_memories
    SET lifecycle = iif(NEW.lifecycle = 'superseded', 'superseded', lifecycle),
        valid_until = min(coalesce(valid_until, NEW.valid_until), NEW.valid_until),
        superseded_by = NEW.superseded_by, updated_at = NEW.updated_at, scope_generation = scope_generation + 1
    WHERE superseded_by IS NULL AND status = 'approved' AND id <> NEW.id
      AND id IN (SELECT c.memory_id FROM sp_covers mine CROSS JOIN sp_covers c ON c.chain = mine.chain WHERE mine.memory_id = NEW.id)
      AND NOT EXISTS (SELECT 1 FROM sp_covers mine CROSS JOIN sp_covers c ON c.chain = mine.chain WHERE mine.memory_id = NEW.id AND c.memory_id = NEW.superseded_by);
END;
-- The skill versions in use today become the first entries, so taking back a later one finds them.
INSERT INTO sp_commits (target_type, target_id, version, scope_key, actor_ref, created_at)
  SELECT 'skill', k.id, k.current_version, k.scope_key, coalesce(v.approved_by, v.created_by, 'system'), k.updated_at
  FROM sp_skills k CROSS JOIN sp_skill_versions v ON v.skill_id = k.id AND v.version = k.current_version
  WHERE k.status = 'active' AND NOT EXISTS (SELECT 1 FROM sp_commits c WHERE c.target_type = 'skill' AND c.target_id = k.id);
-- Scope-leading index for brief.recent so foreign scopes are never walked.
DROP INDEX IF EXISTS idx_sp_memories_notes;
CREATE INDEX IF NOT EXISTS idx_sp_memories_notes
  ON sp_memories(scope_key, status, updated_at DESC, id DESC)
  WHERE lifecycle = 'current' AND (title <> '' OR source_ref IS NULL);
-- Lookup indexes so suspending a writer with only proposals or session turns never scans.
CREATE INDEX IF NOT EXISTS idx_sp_memories_proposed_by
  ON sp_memories(proposed_by, status) WHERE status IN ('approved', 'proposed');
CREATE INDEX IF NOT EXISTS idx_sp_session_authors_ref
  ON sp_session_authors(ref);
-- Per-session flush failure backoff (kept separate from active leases in sp_queue_locks).
CREATE TABLE IF NOT EXISTS sp_session_backoff (
  session_pk INTEGER PRIMARY KEY REFERENCES sp_sessions(id) ON DELETE CASCADE,
  retry_after INTEGER NOT NULL
) WITHOUT ROWID;
-- Preserve media assets, thumbnails and extract_facts jobs across reversible observed-writer suspend/resume.
DROP TRIGGER IF EXISTS sp_media_assets_stale;
CREATE TRIGGER IF NOT EXISTS sp_media_assets_stale
AFTER UPDATE OF status, privacy_state, scope_key, scope_generation ON sp_memories
WHEN (OLD.status = 'approved' AND NEW.status <> 'approved')
  OR NEW.privacy_state NOT IN ('clean','redacted')
  OR NEW.scope_key <> OLD.scope_key
  OR (NEW.scope_generation <> OLD.scope_generation
      AND NOT (NEW.authority = 'observed' AND (NEW.sync_error = 'principal suspended' OR OLD.sync_error = 'principal suspended')))
BEGIN
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part, run_after)
    SELECT 'blob', a.r2_key, a.scope_key, 0
    FROM sp_media_assets a
    WHERE a.memory_id = NEW.id AND a.status = 'synced';
  UPDATE sp_media_assets
    SET status = 'deleted'
    WHERE memory_id = NEW.id AND status = 'synced';
END;
DROP TRIGGER IF EXISTS sp_media_thumbs_stale;
CREATE TRIGGER IF NOT EXISTS sp_media_thumbs_stale
AFTER UPDATE OF status, privacy_state, scope_key, scope_generation ON sp_memories
WHEN (OLD.status = 'approved' AND NEW.status <> 'approved')
  OR NEW.privacy_state NOT IN ('clean','redacted')
  OR NEW.scope_key <> OLD.scope_key
  OR (NEW.scope_generation <> OLD.scope_generation
      AND NOT (NEW.authority = 'observed' AND (NEW.sync_error = 'principal suspended' OR OLD.sync_error = 'principal suspended')))
BEGIN
  DELETE FROM sp_media_thumbs WHERE asset_id IN (SELECT id FROM sp_media_assets WHERE memory_id = NEW.id);
END;
DROP TRIGGER IF EXISTS sp_writer_suspending;
CREATE TRIGGER IF NOT EXISTS sp_writer_suspending BEFORE UPDATE OF state ON sp_principals
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  UPDATE sp_memories SET sync_error = 'principal suspended'
    WHERE authority = 'observed' AND proposed_by = NEW.ref
      AND (vector_id IS NOT NULL OR blob_key IS NOT NULL OR external_memory_id IS NOT NULL
           OR EXISTS (SELECT 1 FROM sp_media_assets a WHERE a.memory_id = sp_memories.id AND a.status = 'synced'));
END;
DROP TRIGGER IF EXISTS sp_writer_suspended;
CREATE TRIGGER IF NOT EXISTS sp_writer_suspended AFTER UPDATE OF state ON sp_principals
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  UPDATE sp_memories
    SET vector_id = NULL, blob_key = NULL, external_memory_id = NULL, sync_state = 'local_only',
        scope_generation = scope_generation + 1
    WHERE authority = 'observed' AND proposed_by = NEW.ref;
  UPDATE sp_queue SET state = 'paused'
    WHERE state = 'pending' AND task = 'extract_facts' AND target_type = 'memory'
      AND target_id IN (SELECT CAST(id AS TEXT) FROM sp_memories WHERE authority = 'observed' AND proposed_by = NEW.ref);
END;
DROP TRIGGER IF EXISTS sp_writer_resumed;
CREATE TRIGGER IF NOT EXISTS sp_writer_resumed AFTER UPDATE OF state ON sp_principals
WHEN OLD.state <> 'active' AND NEW.state = 'active'
BEGIN
  UPDATE sp_memories
    SET scope_generation = scope_generation + 1,
        sync_error = iif(sync_error = 'principal suspended', NULL, sync_error)
    WHERE authority = 'observed' AND proposed_by = NEW.ref;
  INSERT INTO sp_queue (task, target_type, target_id, generation)
    SELECT 'sync', 'memory', id, scope_generation FROM sp_memories
    WHERE authority = 'observed' AND proposed_by = NEW.ref AND status = 'approved'
      AND privacy_state IN ('clean','redacted')
      AND EXISTS (SELECT 1 FROM sp_settings WHERE enabled = 1 AND consent_at IS NOT NULL)
  ON CONFLICT (task, target_type, target_id) DO UPDATE
    SET state = 'pending', generation = excluded.generation, attempts = 0, run_after = 0;
  UPDATE sp_queue
    SET state = 'pending',
        generation = (SELECT scope_generation FROM sp_memories WHERE id = CAST(sp_queue.target_id AS INTEGER)),
        attempts = 0, run_after = 0
    WHERE state = 'paused' AND task = 'extract_facts' AND target_type = 'memory'
      AND target_id IN (SELECT CAST(id AS TEXT) FROM sp_memories WHERE authority = 'observed' AND proposed_by = NEW.ref);
END;
-- One-time repair of human-confirmed rows wrongly demoted to observed by 0013 (shared user/connector ref).
UPDATE sp_memories SET authority = 'stated'
  WHERE authority = 'observed' AND status = 'approved'
    AND id IN (
      SELECT CAST(target AS INTEGER) FROM sp_audit_log
      WHERE action = 'memory.decide' AND target LIKE '%:approved'
    )
    AND NOT EXISTS (SELECT 1 FROM sp_migrations WHERE name = '0014_zero_approval');
INSERT OR IGNORE INTO sp_migrations (name) VALUES ('0014_zero_approval');
-- Reviewed directives in brief order so single-scope added/total never sort or scan facts.
CREATE INDEX IF NOT EXISTS idx_sp_memories_reviewed
  ON sp_memories(scope_key, pinned DESC, approved_at DESC, id DESC)
  WHERE status = 'approved' AND lifecycle = 'current'
    AND authority <> 'observed' AND origin NOT IN ('ai', 'digest', 'dream')
    AND kind IN ('rule', 'denial', 'decision', 'preference', 'exception');
