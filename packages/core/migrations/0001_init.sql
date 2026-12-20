CREATE TABLE IF NOT EXISTS sp_migrations (
  name TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TABLE IF NOT EXISTS sp_setup (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  completed_at INTEGER,
  owner_principal_id INTEGER
);

CREATE TABLE IF NOT EXISTS sp_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  ai_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ai_enabled IN (0, 1)),
  vector_enabled INTEGER NOT NULL DEFAULT 0 CHECK (vector_enabled IN (0, 1)),
  blob_enabled INTEGER NOT NULL DEFAULT 0 CHECK (blob_enabled IN (0, 1)),
  agent_memory_enabled INTEGER NOT NULL DEFAULT 0 CHECK (agent_memory_enabled IN (0, 1)),
  rerank_mode TEXT NOT NULL DEFAULT 'off',
  rerank_failures INTEGER NOT NULL DEFAULT 0,
  rerank_paused_until INTEGER,
  consent_at INTEGER,
  consent_by TEXT,
  consent_generation INTEGER NOT NULL DEFAULT 0,
  daily_calls INTEGER NOT NULL DEFAULT 200,
  daily_tokens INTEGER NOT NULL DEFAULT 200000,
  search_daily_calls INTEGER NOT NULL DEFAULT 500,
  search_daily_tokens INTEGER NOT NULL DEFAULT 500000,
  quota_paused_until INTEGER,
  brief_epoch INTEGER NOT NULL DEFAULT 0,
  brief_epoch_at INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}'
);
INSERT OR IGNORE INTO sp_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS sp_principals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('owner', 'member', 'agent', 'link')),
  label TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'suspended')),
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TABLE IF NOT EXISTS sp_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  principal_id INTEGER NOT NULL REFERENCES sp_principals(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  grants TEXT NOT NULL DEFAULT '["read"]',
  scope_keys TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER,
  revoked_at INTEGER,
  last_used_day TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TABLE IF NOT EXISTS sp_auth_failures (
  bucket TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sp_scopes (
  scope_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  parent_key TEXT,
  owner_ref TEXT,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  external_generation INTEGER NOT NULL DEFAULT 0,
  approved_count INTEGER NOT NULL DEFAULT 0,
  labels_json TEXT NOT NULL DEFAULT '[]',
  ingest_level INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TABLE IF NOT EXISTS sp_scope_members (
  scope_key TEXT NOT NULL REFERENCES sp_scopes(scope_key) ON DELETE CASCADE,
  principal_id INTEGER NOT NULL REFERENCES sp_principals(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (scope_key, principal_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sp_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  scope_generation INTEGER NOT NULL DEFAULT 0,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  owner_ref TEXT,
  kind TEXT NOT NULL DEFAULT 'observation',
  status TEXT NOT NULL DEFAULT 'proposed',
  lifecycle TEXT NOT NULL DEFAULT 'current'
    CHECK (lifecycle IN ('current', 'historical', 'open_question', 'superseded')),
  authority TEXT NOT NULL DEFAULT 'stated',
  origin TEXT NOT NULL DEFAULT 'user',
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  canonical_name TEXT,
  aliases TEXT NOT NULL DEFAULT '[]',
  lang TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  content_hash TEXT NOT NULL,
  privacy_state TEXT NOT NULL DEFAULT 'unchecked'
    CHECK (privacy_state IN ('unchecked', 'clean', 'redacted', 'held')),
  injection_approved_hash TEXT,
  occurred_start INTEGER,
  occurred_end INTEGER,
  mentioned_at INTEGER,
  valid_from INTEGER,
  valid_until INTEGER,
  superseded_by INTEGER REFERENCES sp_memories(id) ON DELETE SET NULL,
  expires_at INTEGER,
  source_ref TEXT,
  source_seq INTEGER,
  source_fingerprint TEXT,
  promoted_from INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  vector_id TEXT,
  blob_key TEXT,
  external_memory_id TEXT,
  sync_state TEXT NOT NULL DEFAULT 'local_only',
  sync_error TEXT,
  proposed_by TEXT,
  approved_by TEXT,
  approved_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE INDEX IF NOT EXISTS idx_sp_memories_scope_list
  ON sp_memories(scope_key, status, lifecycle, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sp_memories_status_list
  ON sp_memories(status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sp_memories_brief
  ON sp_memories(scope_key, status, kind, id);
CREATE INDEX IF NOT EXISTS idx_sp_memories_mentioned
  ON sp_memories(scope_key, status, mentioned_at);
CREATE INDEX IF NOT EXISTS idx_sp_memories_occurred
  ON sp_memories(scope_key, status, occurred_start);
CREATE INDEX IF NOT EXISTS idx_sp_memories_source
  ON sp_memories(source_ref, source_seq) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sp_memories_name
  ON sp_memories(canonical_name, scope_key) WHERE canonical_name IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sp_memories_fingerprint
  ON sp_memories(source_fingerprint) WHERE source_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sp_memories_superseded
  ON sp_memories(superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sp_memories_expires
  ON sp_memories(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sp_memories_sync
  ON sp_memories(sync_state, id) WHERE sync_state <> 'local_only';
CREATE UNIQUE INDEX IF NOT EXISTS idx_sp_memories_promoted_active
  ON sp_memories(promoted_from)
  WHERE promoted_from IS NOT NULL AND status IN ('proposed', 'approved');

CREATE TABLE IF NOT EXISTS sp_memory_revisions (
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  canonical_name TEXT,
  aliases TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL,
  lifecycle TEXT NOT NULL,
  occurred_start INTEGER,
  occurred_end INTEGER,
  mentioned_at INTEGER,
  valid_from INTEGER,
  valid_until INTEGER,
  content_hash TEXT NOT NULL,
  privacy_state TEXT NOT NULL,
  edited_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  closed_at INTEGER,
  PRIMARY KEY (memory_id, version)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS sp_revisions_append_only
BEFORE UPDATE OF memory_id, version, title, body, canonical_name, aliases, tags_json, kind, lifecycle,
  occurred_start, occurred_end, mentioned_at, valid_from, valid_until, content_hash
ON sp_memory_revisions
BEGIN
  SELECT RAISE(ABORT, 'sp_memory_revisions is append-only');
END;

CREATE VIRTUAL TABLE IF NOT EXISTS sp_memory_fts USING fts5(
  ident_tokens,
  body_tokens,
  tokenize = 'unicode61 remove_diacritics 0'
);

CREATE TABLE IF NOT EXISTS sp_tag_vocab (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  key TEXT NOT NULL,
  norm TEXT NOT NULL,
  display TEXT NOT NULL,
  prefix2 TEXT NOT NULL,
  len INTEGER NOT NULL,
  fuzzy INTEGER NOT NULL DEFAULT 0 CHECK (fuzzy IN (0, 1)),
  UNIQUE (scope_key, key, norm)
);
CREATE INDEX IF NOT EXISTS idx_sp_tag_vocab_lookup ON sp_tag_vocab(key, norm, scope_key);
CREATE INDEX IF NOT EXISTS idx_sp_tag_vocab_fuzzy
  ON sp_tag_vocab(key, prefix2, len, scope_key) WHERE fuzzy = 1;

CREATE TABLE IF NOT EXISTS sp_memory_tags (
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  vocab_id INTEGER NOT NULL REFERENCES sp_tag_vocab(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'value',
  origin TEXT NOT NULL DEFAULT 'rule',
  PRIMARY KEY (memory_id, vocab_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_memory_tags_vocab ON sp_memory_tags(vocab_id, memory_id);

CREATE TABLE IF NOT EXISTS sp_tag_trigrams (
  tri TEXT NOT NULL,
  vocab_id INTEGER NOT NULL REFERENCES sp_tag_vocab(id) ON DELETE CASCADE,
  PRIMARY KEY (tri, vocab_id)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS sp_tag_unused AFTER DELETE ON sp_memory_tags
WHEN NOT EXISTS (SELECT 1 FROM sp_memory_tags WHERE vocab_id = OLD.vocab_id)
BEGIN
  DELETE FROM sp_tag_vocab WHERE id = OLD.vocab_id;
END;

CREATE TABLE IF NOT EXISTS sp_memory_sources (
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  source_version TEXT,
  visibility_key TEXT,
  cited INTEGER NOT NULL DEFAULT 0 CHECK (cited IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  PRIMARY KEY (memory_id, source_type, source_ref)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_memory_sources_ref ON sp_memory_sources(source_type, source_ref, memory_id);

CREATE TABLE IF NOT EXISTS sp_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  src_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  dst_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'user',
  state TEXT NOT NULL DEFAULT 'accepted',
  src_version INTEGER,
  dst_version INTEGER,
  confidence REAL,
  note TEXT,
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  UNIQUE (src_id, dst_id, relation)
);
CREATE INDEX IF NOT EXISTS idx_sp_edges_src ON sp_edges(src_id, state, relation, dst_id);
CREATE INDEX IF NOT EXISTS idx_sp_edges_dst ON sp_edges(dst_id, state, relation, src_id);
CREATE INDEX IF NOT EXISTS idx_sp_edges_pending ON sp_edges(state, id) WHERE state = 'proposed';

CREATE TABLE IF NOT EXISTS sp_entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'term',
  norm TEXT NOT NULL,
  display TEXT NOT NULL,
  df INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  UNIQUE (scope_key, norm)
);
CREATE INDEX IF NOT EXISTS idx_sp_entities_norm ON sp_entities(norm, scope_key);

CREATE TABLE IF NOT EXISTS sp_entity_aliases (
  entity_id INTEGER NOT NULL REFERENCES sp_entities(id) ON DELETE CASCADE,
  norm TEXT NOT NULL,
  PRIMARY KEY (entity_id, norm)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_entity_aliases_norm ON sp_entity_aliases(norm, entity_id);

CREATE TABLE IF NOT EXISTS sp_entity_mentions (
  entity_id INTEGER NOT NULL REFERENCES sp_entities(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  weight REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (entity_id, memory_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_entity_mentions_memory ON sp_entity_mentions(memory_id, entity_id);

CREATE TRIGGER IF NOT EXISTS sp_entity_mentioned AFTER INSERT ON sp_entity_mentions
BEGIN
  UPDATE sp_entities SET df = df + 1 WHERE id = NEW.entity_id;
END;

CREATE TRIGGER IF NOT EXISTS sp_entity_unmentioned AFTER DELETE ON sp_entity_mentions
BEGIN
  UPDATE sp_entities SET df = df - 1 WHERE id = OLD.entity_id;
  DELETE FROM sp_entities WHERE id = OLD.entity_id AND df <= 0;
END;

CREATE TABLE IF NOT EXISTS sp_digest_members (
  digest_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL,
  memory_version INTEGER NOT NULL,
  PRIMARY KEY (digest_id, memory_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_digest_members_memory ON sp_digest_members(memory_id);

CREATE TABLE IF NOT EXISTS sp_dismissed (
  fingerprint TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TRIGGER IF NOT EXISTS sp_digest_member_changed
AFTER UPDATE OF version, status, is_internal, scope_key ON sp_memories
WHEN (OLD.version <> NEW.version OR OLD.status <> NEW.status
      OR OLD.is_internal <> NEW.is_internal OR OLD.scope_key <> NEW.scope_key)
  AND EXISTS (SELECT 1 FROM sp_digest_members WHERE memory_id = NEW.id)
BEGIN
  UPDATE sp_memories
    SET status = 'proposed', approved_by = NULL, approved_at = NULL,
        vector_id = NULL, blob_key = NULL, external_memory_id = NULL, sync_state = 'local_only'
    WHERE id IN (SELECT digest_id FROM sp_digest_members WHERE memory_id = NEW.id)
      AND status IN ('approved', 'proposed');
END;

CREATE TRIGGER IF NOT EXISTS sp_digest_member_deleted AFTER DELETE ON sp_memories
WHEN EXISTS (SELECT 1 FROM sp_digest_members WHERE memory_id = OLD.id)
BEGIN
  UPDATE sp_memories
    SET status = 'proposed', approved_by = NULL, approved_at = NULL,
        vector_id = NULL, blob_key = NULL, external_memory_id = NULL, sync_state = 'local_only'
    WHERE id IN (SELECT digest_id FROM sp_digest_members WHERE memory_id = OLD.id)
      AND status IN ('approved', 'proposed');
END;

CREATE TRIGGER IF NOT EXISTS sp_generated_deleted AFTER DELETE ON sp_memories
WHEN OLD.source_fingerprint LIKE 'digest:%' OR OLD.source_fingerprint LIKE 'dream:%'
BEGIN
  INSERT OR IGNORE INTO sp_dismissed (fingerprint) VALUES (OLD.source_fingerprint);
END;

CREATE TRIGGER IF NOT EXISTS sp_generated_revoked AFTER UPDATE OF status ON sp_memories
WHEN NEW.status = 'revoked' AND OLD.status <> 'revoked'
  AND (NEW.source_fingerprint LIKE 'digest:%' OR NEW.source_fingerprint LIKE 'dream:%')
BEGIN
  INSERT OR IGNORE INTO sp_dismissed (fingerprint) VALUES (NEW.source_fingerprint);
END;

CREATE TABLE IF NOT EXISTS sp_pair_reads (
  memory_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES sp_memories(id) ON DELETE CASCADE,
  memory_version INTEGER NOT NULL,
  target_version INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'ok',
  PRIMARY KEY (memory_id, target_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sp_memory_state (
  memory_id INTEGER PRIMARY KEY REFERENCES sp_memories(id) ON DELETE CASCADE,
  consolidated_version INTEGER NOT NULL DEFAULT 0,
  entities_version INTEGER NOT NULL DEFAULT 0,
  extracted_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sp_consolidation_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_night_day TEXT,
  last_dream_day TEXT,
  night_cursor TEXT NOT NULL DEFAULT '',
  dream_cursor TEXT NOT NULL DEFAULT '',
  health_cursor TEXT NOT NULL DEFAULT '',
  health_json TEXT NOT NULL DEFAULT '{}'
);
INSERT OR IGNORE INTO sp_consolidation_state (id) VALUES (1);

CREATE TABLE IF NOT EXISTS sp_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  kind TEXT NOT NULL DEFAULT 'task',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'proposed',
  accepting_at INTEGER,
  accepting_by TEXT,
  result_ref TEXT,
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE INDEX IF NOT EXISTS idx_sp_proposals_state ON sp_proposals(state, accepting_at, id);
CREATE INDEX IF NOT EXISTS idx_sp_proposals_scope ON sp_proposals(scope_key, state, id);

CREATE TABLE IF NOT EXISTS sp_proposal_sources (
  proposal_id INTEGER NOT NULL REFERENCES sp_proposals(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL,
  memory_version INTEGER NOT NULL,
  cited INTEGER NOT NULL DEFAULT 0 CHECK (cited IN (0, 1)),
  PRIMARY KEY (proposal_id, memory_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_proposal_sources_memory ON sp_proposal_sources(memory_id);

CREATE TABLE IF NOT EXISTS sp_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  UNIQUE (task, target_type, target_id)
);
CREATE INDEX IF NOT EXISTS idx_sp_queue_due ON sp_queue(state, run_after, id);

CREATE TABLE IF NOT EXISTS sp_queue_locks (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sp_external_deletes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL,
  ref TEXT NOT NULL,
  part TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  UNIQUE (target, ref)
);
CREATE INDEX IF NOT EXISTS idx_sp_external_deletes_due ON sp_external_deletes(state, run_after, id);

CREATE TABLE IF NOT EXISTS sp_blob_intents (
  blob_key TEXT PRIMARY KEY,
  memory_id INTEGER NOT NULL,
  memory_version INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'intended',
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TRIGGER IF NOT EXISTS sp_memories_cleanup AFTER DELETE ON sp_memories
BEGIN
  DELETE FROM sp_memory_fts WHERE rowid = OLD.id;
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part)
    SELECT 'vector', OLD.vector_id, OLD.scope_key WHERE OLD.vector_id IS NOT NULL;
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part)
    SELECT 'blob', OLD.blob_key, OLD.scope_key WHERE OLD.blob_key IS NOT NULL;
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part)
    SELECT 'agent_memory', OLD.external_memory_id, OLD.scope_key WHERE OLD.external_memory_id IS NOT NULL;
END;

CREATE TRIGGER IF NOT EXISTS sp_copies_replaced
AFTER UPDATE OF vector_id, blob_key, external_memory_id ON sp_memories
BEGIN
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part)
    SELECT 'vector', OLD.vector_id, OLD.scope_key
    WHERE OLD.vector_id IS NOT NULL AND OLD.vector_id IS NOT NEW.vector_id;
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part)
    SELECT 'blob', OLD.blob_key, OLD.scope_key
    WHERE OLD.blob_key IS NOT NULL AND OLD.blob_key IS NOT NEW.blob_key;
  INSERT OR IGNORE INTO sp_external_deletes (target, ref, part)
    SELECT 'agent_memory', OLD.external_memory_id, OLD.scope_key
    WHERE OLD.external_memory_id IS NOT NULL AND OLD.external_memory_id IS NOT NEW.external_memory_id;
END;

CREATE TRIGGER IF NOT EXISTS sp_scope_count_ins AFTER INSERT ON sp_memories
WHEN NEW.status = 'approved'
BEGIN
  UPDATE sp_scopes SET approved_count = approved_count + 1 WHERE scope_key = NEW.scope_key;
END;

CREATE TRIGGER IF NOT EXISTS sp_scope_count_upd AFTER UPDATE OF status, scope_key ON sp_memories
WHEN OLD.status <> NEW.status OR OLD.scope_key <> NEW.scope_key
BEGIN
  UPDATE sp_scopes SET approved_count = approved_count - 1
    WHERE scope_key = OLD.scope_key AND OLD.status = 'approved';
  UPDATE sp_scopes SET approved_count = approved_count + 1
    WHERE scope_key = NEW.scope_key AND NEW.status = 'approved';
END;

CREATE TRIGGER IF NOT EXISTS sp_scope_count_del AFTER DELETE ON sp_memories
WHEN OLD.status = 'approved'
BEGIN
  UPDATE sp_scopes SET approved_count = approved_count - 1 WHERE scope_key = OLD.scope_key;
END;

CREATE TRIGGER IF NOT EXISTS sp_principal_suspending BEFORE UPDATE OF state ON sp_principals
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  UPDATE sp_memories SET sync_error = 'principal suspended'
    WHERE owner_ref = NEW.ref AND (vector_id IS NOT NULL OR blob_key IS NOT NULL OR external_memory_id IS NOT NULL);
END;

CREATE TRIGGER IF NOT EXISTS sp_principal_suspended AFTER UPDATE OF state ON sp_principals
WHEN OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  UPDATE sp_memories
    SET vector_id = NULL, blob_key = NULL, external_memory_id = NULL, sync_state = 'local_only'
    WHERE owner_ref = NEW.ref AND (vector_id IS NOT NULL OR blob_key IS NOT NULL OR external_memory_id IS NOT NULL);
END;

CREATE TABLE IF NOT EXISTS sp_budget (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  search_calls INTEGER NOT NULL DEFAULT 0,
  search_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_micro_usd INTEGER NOT NULL DEFAULT 0,
  search_total INTEGER NOT NULL DEFAULT 0,
  search_fallback INTEGER NOT NULL DEFAULT 0,
  search_empty INTEGER NOT NULL DEFAULT 0,
  search_abstained INTEGER NOT NULL DEFAULT 0,
  search_error INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sp_usage (
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (target_type, target_id, day, event)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_usage_event_day ON sp_usage(event, day, target_type, target_id, count);

CREATE TABLE IF NOT EXISTS sp_leg_stats (
  day TEXT NOT NULL,
  leg TEXT NOT NULL,
  found INTEGER NOT NULL DEFAULT 0,
  kept INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, leg)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sp_private_terms (
  term TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'private',
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TABLE IF NOT EXISTS sp_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  actor_ref TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_sp_audit_log_at ON sp_audit_log(at DESC, id DESC);

CREATE TABLE IF NOT EXISTS sp_skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  current_version INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  UNIQUE (scope_key, name)
);
CREATE INDEX IF NOT EXISTS idx_sp_skills_status ON sp_skills(status, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS sp_skill_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id INTEGER NOT NULL REFERENCES sp_skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'user',
  state TEXT NOT NULL DEFAULT 'proposed',
  has_internal INTEGER NOT NULL DEFAULT 0 CHECK (has_internal IN (0, 1)),
  content_hash TEXT NOT NULL,
  injection_approved_hash TEXT,
  created_by TEXT,
  approved_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  UNIQUE (skill_id, version)
);

CREATE TABLE IF NOT EXISTS sp_skill_sources (
  version_id INTEGER NOT NULL REFERENCES sp_skill_versions(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL,
  memory_version INTEGER NOT NULL,
  PRIMARY KEY (version_id, memory_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sp_skill_sources_memory ON sp_skill_sources(memory_id);

CREATE TABLE IF NOT EXISTS sp_skill_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id INTEGER NOT NULL REFERENCES sp_skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE INDEX IF NOT EXISTS idx_sp_skill_feedback_skill ON sp_skill_feedback(skill_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_sp_owner ON sp_memories(owner_ref, status);
CREATE INDEX IF NOT EXISTS idx_sp_vector ON sp_memories(vector_id) WHERE vector_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sp_agent_memory ON sp_memories(external_memory_id) WHERE external_memory_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS sp_stale_index AFTER UPDATE OF status,privacy_state,scope_key,version ON sp_memories
WHEN NEW.status <> 'approved' OR NEW.privacy_state NOT IN ('clean','redacted') OR NEW.scope_key <> OLD.scope_key OR OLD.version <> NEW.version
BEGIN
 DELETE FROM sp_memory_fts WHERE rowid=NEW.id;
 DELETE FROM sp_memory_tags WHERE memory_id=NEW.id;
 DELETE FROM sp_entity_mentions WHERE memory_id=NEW.id;
 UPDATE sp_settings SET brief_epoch=brief_epoch+1 WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS sp_revision_metadata BEFORE UPDATE OF privacy_state,edited_by,created_at ON sp_memory_revisions
BEGIN
 SELECT RAISE(ABORT,'immutable revision');
END;
CREATE TRIGGER IF NOT EXISTS sp_revision_delete BEFORE DELETE ON sp_memory_revisions
WHEN EXISTS (SELECT 1 FROM sp_memories WHERE id=OLD.memory_id)
BEGIN
 SELECT RAISE(ABORT,'use forget to erase revisions');
END;
