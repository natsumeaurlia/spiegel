-- Append-only changes to 0002. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- Deleting a memory looks up the pair reads that point at it, so the target column needs its own index.
CREATE INDEX IF NOT EXISTS idx_sp_pair_reads_target ON sp_pair_reads(target_id);

-- A token stored before 0002 may carry a text expiry, which compares above every number, so it is revoked once.
UPDATE sp_tokens SET revoked_at = CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE expires_at IS NOT NULL AND typeof(expires_at) <> 'integer' AND revoked_at IS NULL;
