"""Compile each statement independently with the local SQLite parser."""

import json
import sqlite3
import sys
from pathlib import Path

db = sqlite3.connect(":memory:", cached_statements=0)
depth = sqlite3.SQLITE_LIMIT_EXPR_DEPTH
for key, limit in (
    (depth, 70),
    (sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 100),
    (sqlite3.SQLITE_LIMIT_COMPOUND_SELECT, 5),
):
    db.setlimit(key, limit)
    assert db.getlimit(key) == limit
db.execute("PRAGMA foreign_keys=ON")
for name in ("0001_init.sql", "0002_hardening.sql", "0003_indexes.sql", "0004_profile.sql", "0005_v3.sql", "0006_sessions.sql", "0007_efficiency.sql", "0008_sessions_hardening.sql", "0009_sessions_review.sql", "0010_session_window.sql", "0011_session_boundaries.sql", "0012_session_review_boundaries.sql", "0013_containment.sql", "0014_zero_approval.sql", "0015_cell.sql", "0016_exchanges.sql", "0018_thoughts.sql", "0019_standing.sql"):
    db.executescript(Path("packages/core/migrations", name).read_text())
db.execute(
    "CREATE VIRTUAL TABLE IF NOT EXISTS sp_memory_fts_vocab USING fts5vocab(sp_memory_fts,'row')"
)
rows = []
for sql, info in json.load(sys.stdin):
    name = info["name"]
    n = sql.count("?")

    def explain(d):
        db.setlimit(depth, d)
        db.execute("EXPLAIN " + sql, [None] * n)

    try:
        explain(70)
    except Exception as error:
        raise RuntimeError(name + " failed to prepare") from error
    lo, hi = 1, 70
    while lo < hi:
        mid = (lo + hi) // 2
        try:
            explain(mid)
        except sqlite3.OperationalError as e:
            if (
                "depth" not in str(e)
                and "too large" not in str(e)
                and "too deep" not in str(e)
            ):
                raise
            lo = mid + 1
        else:
            hi = mid
    rows.append([name, lo, n, info["visibility"]])
json.dump(rows, sys.stdout)
