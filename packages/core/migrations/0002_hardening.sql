-- Append-only changes to 0001. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- sp_scope_members (0001) is reserved for host-managed membership. Nothing reads or writes it yet; scopes come from token keys and host policies.
-- Old windows of the failure counter are removed every five minutes.
CREATE INDEX IF NOT EXISTS idx_sp_auth_failures_window ON sp_auth_failures(window_start);

CREATE TRIGGER IF NOT EXISTS sp_tokens_expiry_insert BEFORE INSERT ON sp_tokens
WHEN NEW.expires_at IS NOT NULL AND typeof(NEW.expires_at) <> 'integer'
BEGIN
 SELECT RAISE(ABORT,'expires_at must be milliseconds');
END;
CREATE TRIGGER IF NOT EXISTS sp_tokens_expiry_update BEFORE UPDATE OF expires_at ON sp_tokens
WHEN NEW.expires_at IS NOT NULL AND typeof(NEW.expires_at) <> 'integer'
BEGIN
 SELECT RAISE(ABORT,'expires_at must be milliseconds');
END;

-- A forgotten memory takes its text out of the task proposals made from it.
CREATE TRIGGER IF NOT EXISTS sp_proposal_material_deleted AFTER DELETE ON sp_memories
WHEN EXISTS (SELECT 1 FROM sp_proposal_sources WHERE memory_id = OLD.id)
BEGIN
 DELETE FROM sp_proposals WHERE state IN ('proposed','failed_accept')
  AND id IN (SELECT proposal_id FROM sp_proposal_sources WHERE memory_id = OLD.id);
 UPDATE sp_proposals SET title = '', body = ''
  WHERE id IN (SELECT proposal_id FROM sp_proposal_sources WHERE memory_id = OLD.id);
END;
