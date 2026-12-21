-- Append-only changes to 0011. Wrangler and ensureSchema may both apply this file, so every statement is idempotent.
-- One-time backfill of legacy pre-0012 review interval ends into sp_session_boundaries so upgraded DBs keep inspected review ceilings without turning later per-turn append marks into boundaries on replay.
INSERT OR IGNORE INTO sp_session_boundaries (session_pk, upto_seq)
  SELECT sp_session_review.session_pk, sp_session_review.seq
  FROM sp_session_review
  INNER JOIN sp_sessions s ON s.id = sp_session_review.session_pk
  WHERE NOT EXISTS (SELECT 1 FROM sp_migrations WHERE name = '0012_session_review_boundaries')
    AND sp_session_review.seq > 0
    AND sp_session_review.seq > s.flushed_seq
    AND sp_session_review.seq <= s.last_seq
    AND NOT EXISTS (
      SELECT 1 FROM sp_session_review n
      WHERE n.session_pk = sp_session_review.session_pk
        AND n.seq = sp_session_review.seq + 1
        AND n.seq <= s.last_seq
    );
INSERT OR IGNORE INTO sp_migrations (name) VALUES ('0012_session_review_boundaries');
