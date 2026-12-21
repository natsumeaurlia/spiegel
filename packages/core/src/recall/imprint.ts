import type { Hit } from "./ranking";
/** One `recall.profile` row: query unit index `k`, memory `id` and its source `s`. */
export type ProfileRow = { k: number; id: number; s: string };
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
export function imprintWeights(rows: ProfileRow[], stats: ImprintStats) {
  const docs = group(
      rows,
      (r) => r.k,
      (r) => r.id,
    ),
    sources = group(
      rows,
      (r) => r.k,
      (r) => r.s,
    );
  const weights = new Map<number, number>();
  for (const [k, set] of docs) {
    const idf = Math.max(0, Math.log((stats.docs + 1) / (set.size + 0.5)));
    const spec =
      stats.sources <= 1
        ? 1
        : Math.min(
            1,
            Math.max(
              0,
              1 -
                Math.log(1 + sources.get(k)!.size) /
                  Math.log(1 + stats.sources),
            ),
          );
    weights.set(k, (idf * (1 + spec)) / 2);
  }
  return weights;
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
