import type { SqlDriver, SqlValue } from "../types.ts";
interface Result {
  results: unknown[];
  meta: { changes: number; last_row_id: number };
}
interface Prepared {
  bind(...v: SqlValue[]): Prepared;
  all(): Promise<Result>;
  run(): Promise<Result>;
}
interface D1 {
  prepare(s: string): Prepared;
  batch(s: Prepared[]): Promise<Result[]>;
}
const map = (r: Result) => ({
  rows: r.results,
  changes: r.meta.changes,
  lastRowId: r.meta.last_row_id,
});
export function d1(db: D1): SqlDriver {
  const prep = (s: string, v: readonly SqlValue[] = []) =>
    v.length ? db.prepare(s).bind(...v) : db.prepare(s);
  return {
    async all<T>(s: string, v?: readonly SqlValue[]) {
      return (await prep(s, v).all()).results as T[];
    },
    async run(s, v) {
      return map(await prep(s, v).run());
    },
    async batch(ss) {
      return ss.length
        ? (await db.batch(ss.map((s) => prep(s.sql, s.binds)))).map(map)
        : [];
    },
  };
}
