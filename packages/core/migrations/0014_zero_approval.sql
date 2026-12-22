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
INSERT OR IGNORE INTO sp_migrations (name) VALUES ('0014_zero_approval');
