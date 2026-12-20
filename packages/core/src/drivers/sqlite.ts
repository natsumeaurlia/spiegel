import type { SqlDriver, SqlValue } from "../types";
interface Handle {
  exec(s: string): unknown;
  prepare(s: string): {
    all(...v: SqlValue[]): unknown[];
    run(...v: SqlValue[]): {
      changes: number | bigint;
      lastInsertRowid: number | bigint;
    };
  };
}
export function sqlite(db: Handle): SqlDriver {
  db.exec("PRAGMA foreign_keys=ON");
  const cache = new Map<string, ReturnType<Handle["prepare"]>>();
  function prep(s: string) {
    let q = cache.get(s);
    if (!q) {
      q = db.prepare(s);
      if (cache.size > 256) cache.clear();
      cache.set(s, q);
    }
    return q;
  }
  function run(s: string, v: readonly SqlValue[] = []) {
    if (
      /^\s*(?:SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(s) ||
      /\bRETURNING\b/i.test(s)
    )
      return { rows: prep(s).all(...v), changes: 0, lastRowId: 0 };
    const r = prep(s).run(...v);
    return {
      rows: [],
      changes: Number(r.changes),
      lastRowId: Number(r.lastInsertRowid),
    };
  }
  return {
    async all<T>(s: string, v: readonly SqlValue[] = []) {
      return prep(s).all(...v) as T[];
    },
    async run(s, v) {
      return run(s, v);
    },
    async batch(ss) {
      db.exec("SAVEPOINT spiegel");
      try {
        const res = ss.map((s) => run(s.sql, s.binds));
        db.exec("RELEASE spiegel");
        return res;
      } catch (error) {
        db.exec("ROLLBACK TO spiegel; RELEASE spiegel");
        throw error;
      }
    },
  };
}
