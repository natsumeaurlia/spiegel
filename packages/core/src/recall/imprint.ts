import type { SqlFragment } from "../types";
import { sql, stmt } from "../driver";
import type { Hit } from "./ranking";
/** One match of query unit `k` in memory `id` of source `s`. */
export type ProfileRow = { k: number; id: number; s: string };
/** Memories and sources that hold query unit `k`. */
export type UnitDf = { k: number; docs: number; sources: number };
export interface ImprintStats {
  docs: number;
  sources: number;
}
function group<K, V>(
  rows: ProfileRow[],
  key: (r: ProfileRow) => K,
  value: (r: ProfileRow) => V,
) {
  const map = new Map<K, Set<V>>();
  for (const r of rows) {
    const set = map.get(key(r)) ?? new Set<V>();
    set.add(value(r));
    map.set(key(r), set);
  }
  return map;
}
/** IDF times session specificity: a unit confined to few sources outweighs one spread over many. */
export function unitWeights(units: UnitDf[], stats: ImprintStats) {
  return new Map(
    units.map((u) => {
      const idf = Math.max(0, Math.log((stats.docs + 1) / (u.docs + 0.5)));
      const spec =
        stats.sources <= 1
          ? 1
          : Math.min(
              1,
              Math.max(
                0,
                1 - Math.log(1 + u.sources) / Math.log(1 + stats.sources),
              ),
            );
      return [u.k, (idf * (1 + spec)) / 2];
    }),
  );
}
export function imprintWeights(rows: ProfileRow[], stats: ImprintStats) {
  const sources = group(
    rows,
    (r) => r.k,
    (r) => r.s,
  );
  return unitWeights(
    [
      ...group(
        rows,
        (r) => r.k,
        (r) => r.id,
      ),
    ].map(([k, set]) => ({ k, docs: set.size, sources: sources.get(k)!.size })),
    stats,
  );
}
/** Sum of matched unit weights, plus a bounded bonus for units the rest of the memory's source holds. */
export function imprintScores(rows: ProfileRow[], stats: ImprintStats) {
  const weights = imprintWeights(rows, stats),
    units = group(
      rows,
      (r) => r.id,
      (r) => r.k,
    ),
    sources = group(
      rows,
      (r) => r.s,
      (r) => r.k,
    ),
    home = new Map(rows.map((r) => [r.id, r.s]));
  const avg =
    [...weights.values()].reduce((a, b) => a + b, 0) / (weights.size || 1);
  const scores = new Map<number, number>();
  for (const [id, set] of units) {
    let total = 0;
    for (const k of set) total += weights.get(k)!;
    const extra = sources.get(home.get(id)!)!.size - set.size;
    scores.set(id, total + 0.15 * Math.max(0, extra) * avg);
  }
  return scores;
}
export function imprintLeg(
  rows: ProfileRow[],
  stats: ImprintStats,
  limit: number,
): Hit[] {
  return [...imprintScores(rows, stats)]
    .filter(([, score]) => score > 0)
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id - b.id)
    .slice(0, limit);
}
const phrases = (units: string[]) =>
  units.map((u) => ['"' + u.replaceAll('"', '""') + '"']);
/** One row per query unit: how many readable memories and sources hold it. */
/** Counts read at most `cap` matches; counts that add up to `cap` may be short. */
export const profileDf = (units: string[], where: SqlFragment, cap: number) =>
  stmt(
    "recall.profile_df",
    sql`SELECT k,count(*) docs,count(DISTINCT s) sources FROM (SELECT j.key k,coalesce(m.source_ref,'#'||m.id) s FROM json_each(${JSON.stringify(phrases(units))}) j CROSS JOIN sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH j.value->>0 AND ${where} LIMIT ${cap}) r GROUP BY k`,
    "visible",
  );
/** `imprintLeg` scored in D1: only the best `limit` memories leave the database. */
export function imprintQuery(
  units: string[],
  df: UnitDf[],
  stats: ImprintStats,
  where: SqlFragment,
  limit: number,
) {
  const weights = unitWeights(df, stats),
    avg =
      [...weights.values()].reduce((a, b) => a + b, 0) / (weights.size || 1);
  const active = phrases(units).flatMap((x, k) =>
    weights.has(k) ? [[x[0], weights.get(k)!]] : [],
  );
  return stmt(
    "recall.imprint",
    sql`WITH r AS MATERIALIZED (SELECT CAST(j.value->>1 AS REAL) w,j.key k,m.id id,coalesce(m.source_ref,'#'||m.id) src FROM json_each(${JSON.stringify(active)}) j CROSS JOIN sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH j.value->>0 AND ${where}),u AS (SELECT src,count(DISTINCT k) n FROM r GROUP BY src) SELECT r.id,sum(r.w)+0.15*max(0,u.n-count(*))*${avg} score FROM r CROSS JOIN u ON u.src=r.src GROUP BY r.id HAVING score>0 ORDER BY score DESC,r.id LIMIT ${limit}`,
    "visible",
  );
}
/** Single-pass bounded IMPRINT rows (<= cap, e.g. 250): avoids a separate profile_df round trip and deep CTE nesting while keeping Worker CPU < 0.1 ms. */
export const imprintRowsQuery = (
  units: string[],
  where: SqlFragment,
  cap: number,
) =>
  stmt(
    "recall.imprint",
    sql`SELECT j.key k,m.id id,coalesce(m.source_ref,'#'||m.id) s FROM json_each(${JSON.stringify(phrases(units))}) j CROSS JOIN sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH j.value->>0 AND ${where} LIMIT ${cap}`,
    "visible",
  );
