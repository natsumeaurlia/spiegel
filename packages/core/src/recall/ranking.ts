import type { SpiegelConfig, RecallExplain } from "../types";
import { fold } from "../text";
export type Hit = { id: number; score: number; divisor?: number };
export type Legs = Record<string, Hit[]>;
export type Detail = RecallExplain["results"][number];
export const enoughShare = (n: number) => Math.min(0.5, 1 / Math.sqrt(n));
export function median(a: number[]) {
  if (!a.length) return 0;
  const v = [...a].sort((x, y) => x - y);
  return (v[v.length >> 1] + v[(v.length - 1) >> 1]) / 2;
}
export function mad(a: number[]) {
  const center = median(a);
  return { center, sigma: 1.4826 * median(a.map((x) => Math.abs(x - center))) };
}
export function classifyDense(
  scores: number[],
  n: number,
  c: SpiegelConfig["gate"],
) {
  const k = scores.length,
    regime = k === 0 ? "none" : k >= n * c.bodyShare ? "body" : "tail";
  let sigma = 0,
    strong = 0,
    moderate = 0;
  if (regime === "body") {
    const stats = mad(scores);
    sigma = stats.sigma;
    if (sigma >= 1e-4)
      for (const [i, s] of scores.entries()) {
        const z = (s - stats.center) / sigma;
        if (z >= c.zStrong && k >= 8) strong = i + 1;
        if (z >= c.zModerate) moderate = i + 1;
      }
  } else if (regime === "tail") {
    const gap = scores.slice(1).map((s, i) => (i + 1) * (scores[i] - s));
    sigma = median(gap.slice(Math.ceil(k / 3) - 1)) / Math.LN2;
    if (sigma > 0 && k >= 8)
      gap.slice(0, c.J).forEach((g, i) => {
        if (Math.exp(-g / sigma) <= c.alphaStrong / c.J) strong = i + 1;
      });
    moderate = Math.max(strong, c.moderateRank);
  }
  return { regime, sigma, strong, moderate } as const;
}
export function fuse(legs: Legs, c: SpiegelConfig) {
  const map = new Map<number, Detail>();
  let wr = 0,
    wc = 0;
  for (const [leg, hits] of Object.entries(legs)) {
    if (!hits.length) continue;
    const w = c.rrf.w[leg] ?? 0,
      a = c.fusion.a[leg] ?? 0,
      k = c.rrf.k;
    wr += w / (k + 1);
    wc += a;
    const values = hits.map((h) => h.score),
      lo = leg === "dense" ? Math.min(...values) : 0,
      hi = Math.max(...values),
      z = c.fusion.normalization === "zscore" ? mad(values) : null;
    for (const [i, h] of hits.entries()) {
      const item: Detail = map.get(h.id) ?? {
        id: h.id,
        legs: [],
        rrf: 0,
        convex: 0,
        beta: c.fusion.beta,
        decay: 1,
        lifecycle_factor: 1,
        score: 0,
        rule: null,
        rerank_logit: null,
        excerpt_windows: [],
      };
      const rank = i + 1,
        norm = z?.sigma
          ? Math.min(1, Math.max(0, 0.5 + (h.score - z.center) / z.sigma / 8))
          : hi === lo
            ? 1
            : (h.score - lo) / (hi - lo);
      item.legs.push({ leg, rank, raw: h.score, norm });
      item.rrf += w / (k + rank / (h.divisor ?? 1));
      item.convex += a * norm;
      map.set(h.id, item);
    }
  }
  for (const x of map.values()) {
    x.rrf /= wr || 1;
    x.convex /= wc || 1;
    x.score = (1 - x.beta) * x.rrf + x.beta * x.convex;
  }
  return [...map.values()].sort((a, b) => b.score - a.score || a.id - b.id);
}
/** Keep the first `limit` items in order, but never drop the top `perLeg` hits of an active leg. */
export function interleaveTop<
  T extends { id: number; legs: { leg: string; rank: number }[] },
>(
  ranked: T[],
  activeLegs: string[],
  perLeg: number,
  limit: number,
  densePlaces = 0,
): T[] {
  const keep = new Set<T>();
  const lists = activeLegs.map((leg) => {
    const rank = (x: T) => x.legs.find((l) => l.leg === leg)?.rank ?? Infinity;
    return ranked
      .filter((x) => rank(x) < Infinity)
      .sort((a, b) => rank(a) - rank(b));
  });
  for (let r = 0; r < perLeg; r++)
    for (const list of lists)
      if (list[r] && keep.size < limit) keep.add(list[r]);
  // Fill the reserved part in vector order. The head of each active leg
  // still has priority. Keep the original order for the SQL visibility check.
  if (densePlaces) {
    const dense = lists[activeLegs.indexOf("dense")] ?? [];
    for (const x of dense.slice(0, densePlaces))
      if (keep.size < limit) keep.add(x);
  }
  for (const x of ranked) if (keep.size < limit) keep.add(x);
  return ranked.filter((x) => keep.has(x));
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** Clamp `[a, b]` to `text` without splitting a UTF-16 surrogate pair. */
export function safeSpan(text: string, a: number, b: number): [number, number] {
  let start = Math.max(0, Math.min(text.length, a));
  let end = Math.max(start, Math.min(text.length, b));
  if (
    start > 0 &&
    start < end &&
    isLow(text.charCodeAt(start)) &&
    isHigh(text.charCodeAt(start - 1))
  )
    start++;
  if (
    end > start &&
    end < text.length &&
    isHigh(text.charCodeAt(end - 1)) &&
    isLow(text.charCodeAt(end))
  )
    end--;
  return [start, end];
}
export function excerptWindows(
  text: string,
  units: string[],
  options: {
    chars?: number;
    windows?: number;
    minGap?: number;
    weights?: Map<string, number>;
  } = {},
) {
  const { chars = 600, windows = 1, minGap = 300, weights } = options;
  const s = fold(text),
    hits: [number, string][] = [];
  for (const u of units)
    for (let i = s.indexOf(u); u && i >= 0; i = s.indexOf(u, i + u.length))
      hits.push([i, u]);
  hits.sort((a, b) => a[0] - b[0]);
  const spans: [number, number][] = [];
  for (let round = 0; round < windows; round++) {
    let start = 0,
      best = 0,
      sum = 0,
      lo = 0;
    const count = new Map<string, number>();
    for (const [at, w] of hits) {
      if (!count.get(w)) sum += weights?.get(w) ?? 1;
      count.set(w, (count.get(w) ?? 0) + 1);
      while (at - hits[lo][0] > chars - 100) {
        const x = hits[lo++][1];
        count.set(x, count.get(x)! - 1);
        if (!count.get(x)) sum -= weights?.get(x) ?? 1;
      }
      const p = Math.max(0, Math.min(hits[lo][0] - 100, text.length - chars));
      if (
        sum > best &&
        spans.every(([a, b]) => p >= b + minGap || p + chars + minGap <= a)
      ) {
        best = sum;
        start = p;
      }
    }
    if (round && !best) break;
    spans.push(safeSpan(text, start, start + chars));
  }
  return spans;
}
export function excerpt(text: string, units: string[]) {
  return text.slice(...excerptWindows(text, units)[0]);
}
/** The source whose three best chunks add up highest, where the chunks have an order to read on in. */
export function leadingSource<
  M extends {
    scope_key: string;
    source_ref: string | null;
    source_seq: number | null;
  },
>(ranked: { score: number; m: M }[]) {
  const sources = new Map<string, { at: M; n: number; sum: number }>();
  for (const { m, score } of ranked) {
    if (!m.source_ref || m.source_seq == null) continue;
    const key = JSON.stringify([m.scope_key, m.source_ref]),
      x = sources.get(key) ?? { at: m, n: 0, sum: 0 };
    if (x.n++ < 3) x.sum += score;
    sources.set(key, x);
  }
  let best: { at: M; sum: number } | undefined;
  for (const x of sources.values()) if (!best || x.sum > best.sum) best = x;
  return best?.at;
}
/** BM25 of each text against `words` and their weights. `tokens` is what the index holds of the text. */
export function wordScores(
  texts: { id: number; tokens: string }[],
  words: Map<string, number>,
) {
  const read = texts.map((x) => ({ id: x.id, tokens: x.tokens.split(" ") })),
    mean =
      read.reduce((n, x) => n + x.tokens.length, 0) / (read.length || 1) || 1;
  return new Map(
    read.map(({ id, tokens }) => {
      const held = new Map<string, number>();
      for (const w of tokens)
        if (words.has(w)) held.set(w, (held.get(w) ?? 0) + 1);
      let sum = 0;
      for (const [w, n] of held)
        sum +=
          (words.get(w)! * n * 2.2) /
          (n + 1.2 * (0.25 + (0.75 * tokens.length) / mean));
      return [id, sum];
    }),
  );
}
/**
 * Another score by the same words. A word counts by how few of these texts hold it, not by how rare it is in the store, a
 * repeated one adds little, and a text that holds more of the words is worth more than one that repeats a few.
 */
export function coverScores(
  texts: { id: number; tokens: string }[],
  words: Map<string, number>,
) {
  const read = texts.map(({ id, tokens }) => {
      const held = new Map<string, number>();
      for (const w of tokens.split(" "))
        if (words.has(w)) held.set(w, (held.get(w) ?? 0) + 1);
      return { id, held };
    }),
    df = new Map<string, number>();
  for (const { held } of read)
    for (const w of held.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  return new Map(
    read.map(({ id, held }) => {
      let sum = 0;
      for (const [w, n] of held)
        sum +=
          ((1 + Math.log((read.length + 1) / (1 + df.get(w)!))) * 2 * n) /
          (1 + n);
      return [id, sum * (1 + 0.22 * held.size)];
    }),
  );
}
/**
 * Joins two orders of the same items by their ranks. Equal scores share a rank, and an item missing from `other` counts as
 * last there.
 */
export function joinOrders(
  scores: Map<number, number>,
  other: Map<number, number>,
) {
  const joined = new Map([...scores.keys()].map((id) => [id, 0]));
  for (const by of [scores, other]) {
    const at = (id: number) => by.get(id) ?? -Infinity;
    let rank = 0,
      last = Infinity;
    for (const [i, id] of [...scores.keys()]
      .sort((a, b) => (at(a) === at(b) ? a - b : at(b) - at(a)))
      .entries()) {
      if (at(id) !== last) [rank, last] = [i, at(id)];
      joined.set(id, joined.get(id)! + 1 / (20 + rank));
    }
  }
  return joined;
}
export const idf = (n: number, df: number) =>
  Math.log((n + 1) / (Math.min(n, df) + 0.5));
export function mmr<
  T extends { score: number; words: Set<string>; rule: string | null },
>(
  ranked: T[],
  lambda: number,
  limit: number,
  group?: (item: T) => string | undefined,
  seen = new Set<string>(),
) {
  const chosen: T[] = [],
    pool = [...ranked],
    penalty = new Map<T, number>();
  while (pool.length && chosen.length < limit) {
    let pos = 0,
      best = -Infinity;
    for (const [i, item] of pool.entries()) {
      const key = group?.(item);
      const v =
        lambda * item.score * (key && seen.has(key) ? 0.8 : 1) -
        (1 - lambda) * (penalty.get(item) ?? 0);
      if (v > best) {
        best = v;
        pos = i;
      }
      if (!i && item.rule === "R1") break;
    }
    const item = pool.splice(pos, 1)[0];
    chosen.push(item);
    const key = group?.(item);
    if (key) seen.add(key);
    for (const other of pool) {
      let overlap = 0;
      for (const w of item.words) if (other.words.has(w)) overlap++;
      penalty.set(
        other,
        Math.max(
          penalty.get(other) ?? 0,
          overlap / (item.words.size + other.words.size - overlap || 1),
        ),
      );
    }
  }
  return chosen;
}
