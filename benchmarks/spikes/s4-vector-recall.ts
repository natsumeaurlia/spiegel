/**
 * S4 vector quantization & binary recall evaluation.
 * Ground truth: top-10 exact cosine hits on 768d float32 vectors.
 * Candidates: top-200 under 256d f32, 256d int8, 256-bit binary, 768-bit binary.
 */

import { mulberry32, wilsonInterval } from "../lib/stats.ts";

export type LangTag = "en" | "ja" | "code";

export interface VectorDoc {
  id: number;
  lang: LangTag;
  vec: Float32Array;
}

export interface VectorQuery {
  id: number;
  lang: LangTag;
  vec: Float32Array;
}

function l2norm(v: Float32Array, dims = v.length): Float32Array {
  const out = new Float32Array(dims);
  let sum = 0;
  for (let i = 0; i < dims; i++) {
    out[i] = v[i];
    sum += v[i] * v[i];
  }
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < dims; i++) out[i] /= norm;
  return out;
}

function quantizeInt8(v: Float32Array): { q: Int8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < v.length; i++)
    if (Math.abs(v[i]) > maxAbs) maxAbs = Math.abs(v[i]);
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++)
    q[i] = Math.max(-127, Math.min(127, Math.round(v[i] / scale)));
  return { q, scale };
}

function toBinary(v: Float32Array, bits: number): Uint32Array {
  const words = new Uint32Array(Math.ceil(bits / 32));
  for (let i = 0; i < bits; i++) {
    if (v[i] >= 0) words[i >>> 5] |= 1 << (i & 31);
  }
  return words;
}

function popcnt32(x: number): number {
  let n = x >>> 0;
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

function dotFloat(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function dotInt8(a: Int8Array, b: Int8Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function negHamming(a: Uint32Array, b: Uint32Array): number {
  let dist = 0;
  for (let i = 0; i < a.length; i++) dist += popcnt32(a[i] ^ b[i]);
  return -dist;
}

function topIds(
  docs: readonly number[],
  scoreFn: (docIdx: number) => number,
  k: number,
): number[] {
  const scored = docs.map((idx) => ({ idx, score: scoreFn(idx) }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k).map((x) => x.idx);
}

export function evaluateQuantization(
  docs: readonly VectorDoc[],
  queries: readonly VectorQuery[],
  candK = 200,
  gtK = 10,
) {
  const f768 = docs.map((d) => l2norm(d.vec, 768));
  const f256 = docs.map((d) => l2norm(d.vec, 256));
  const i256 = f256.map(quantizeInt8);
  const b256 = docs.map((d) => toBinary(d.vec, 256));
  const b768 = docs.map((d) => toBinary(d.vec, 768));
  const indices = docs.map((_, i) => i);

  const modes = ["f32_256", "int8_256", "bin_256", "bin_768"] as const;
  const langs: readonly LangTag[] = ["en", "ja", "code"];
  const stats = new Map<string, { hits: number; total: number }>();
  for (const mode of modes) {
    stats.set(`${mode}:all`, { hits: 0, total: 0 });
    for (const l of langs) stats.set(`${mode}:${l}`, { hits: 0, total: 0 });
  }

  for (const q of queries) {
    const q768 = l2norm(q.vec, 768);
    const q256 = l2norm(q.vec, 256);
    const qi256 = quantizeInt8(q256);
    const qb256 = toBinary(q.vec, 256);
    const qb768 = toBinary(q.vec, 768);
    const truth = topIds(indices, (idx) => dotFloat(q768, f768[idx]), gtK);

    const candByMode: Record<(typeof modes)[number], Set<number>> = {
      f32_256: new Set(
        topIds(indices, (idx) => dotFloat(q256, f256[idx]), candK),
      ),
      int8_256: new Set(
        topIds(
          indices,
          (idx) =>
            dotInt8(qi256.q, i256[idx].q) * qi256.scale * i256[idx].scale,
          candK,
        ),
      ),
      bin_256: new Set(
        topIds(indices, (idx) => negHamming(qb256, b256[idx]), candK),
      ),
      bin_768: new Set(
        topIds(indices, (idx) => negHamming(qb768, b768[idx]), candK),
      ),
    };

    for (const mode of modes) {
      const set = candByMode[mode];
      const hitCount = truth.filter((idx) => set.has(idx)).length;
      const all = stats.get(`${mode}:all`)!;
      all.hits += hitCount;
      all.total += truth.length;
      const byLang = stats.get(`${mode}:${q.lang}`)!;
      byLang.hits += hitCount;
      byLang.total += truth.length;
    }
  }

  const out: Record<string, ReturnType<typeof wilsonInterval>> = {};
  for (const [k, v] of stats.entries())
    out[k] = wilsonInterval(v.hits, v.total);
  return out;
}

function syntheticUnit(rng: () => number): Float32Array {
  const v = new Float32Array(768);
  for (let i = 0; i < 768; i++) v[i] = rng() * 2 - 1;
  return l2norm(v, 768);
}

async function main() {
  if (!process.argv.includes("--synthetic-check")) {
    console.error(
      "Live S4 requires public EN/JA/code embeddings from embeddinggemma-2. Pass --synthetic-check for offline smoke verification.",
    );
    process.exit(1);
  }
  const rng = mulberry32(20261222);
  const langs: readonly LangTag[] = ["en", "ja", "code"];
  const docs: VectorDoc[] = Array.from({ length: 120 }, (_, id) => ({
    id,
    lang: langs[id % langs.length],
    vec: syntheticUnit(rng),
  }));
  const queries: VectorQuery[] = Array.from({ length: 30 }, (_, id) => {
    const base = docs[id % docs.length];
    const noisy = new Float32Array(768);
    for (let i = 0; i < 768; i++) noisy[i] = base.vec[i] + (rng() - 0.5) * 0.2;
    return { id, lang: base.lang, vec: l2norm(noisy, 768) };
  });
  const result = evaluateQuantization(docs, queries, 40, 5);
  console.log(JSON.stringify({ mode: "synthetic-check", result }, null, 2));
}

if (import.meta.main) await main();
