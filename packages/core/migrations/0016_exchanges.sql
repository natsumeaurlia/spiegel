-- Append-only changes to 0015. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- Which exchange of a conversation a chunk belongs to, so a hit can be shown with the request it served and the reply it led to.
-- `thread` names one conversation: a session keeps its own even when its ID is used again after a removal.
CREATE TABLE IF NOT EXISTS sp_memory_exchange (
  memory_id INTEGER PRIMARY KEY REFERENCES sp_memories(id) ON DELETE CASCADE,
  thread TEXT NOT NULL,
  exchange INTEGER NOT NULL,
  turn INTEGER NOT NULL,
  piece INTEGER NOT NULL DEFAULT 0,
  part TEXT NOT NULL CHECK (part IN ('whole', 'ask', 'work', 'answer'))
);
CREATE INDEX IF NOT EXISTS idx_sp_memory_exchange
  ON sp_memory_exchange(thread, exchange, part, piece, turn);
-- Where the next flush of a session goes on: the exchange its last flushed turn belongs to, and whether a turn stored in
-- part was cut by exchange. Both outlive the memories, which a person can forget at any time.
CREATE TABLE IF NOT EXISTS sp_session_exchange (
  session_pk INTEGER PRIMARY KEY REFERENCES sp_sessions(id) ON DELETE CASCADE,
  open INTEGER,
  by_exchange INTEGER NOT NULL DEFAULT 1 CHECK (by_exchange IN (0, 1))
);
-- The search budget used 1% of the free Workers AI allowance and reranking was off. A deployment where nobody ever turned
-- AI on or set one of these values starts with reranking and 28% of that allowance. Every other deployment keeps its own.
UPDATE sp_settings SET rerank_mode='on', search_daily_calls=2000, search_daily_tokens=10000000
WHERE id=1 AND consent_at IS NULL AND rerank_mode='off' AND search_daily_calls=500 AND search_daily_tokens=500000 AND consent_generation=0
  AND NOT EXISTS (SELECT 1 FROM sp_audit_log WHERE action IN ('consent.grant', 'consent.withdraw')
    OR (action='settings.update' AND (target LIKE '%rerank_mode%' OR target LIKE '%search_daily_%')))
  AND NOT EXISTS (SELECT 1 FROM sp_migrations WHERE name='0016_exchanges');
INSERT OR IGNORE INTO sp_migrations (name) VALUES ('0016_exchanges');
