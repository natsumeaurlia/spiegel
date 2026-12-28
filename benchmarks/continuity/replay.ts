/** Optional, offline reader for the model caches used by the development
 * experiments. No model or network fallback. Every miss is reported. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { SpiegelDeps } from "../../packages/core/src";
type Value = string | number | Value[];
// These keys were recorded with Python json.dumps(..., ensure_ascii=False).
function encoded(x: Value): string {
  return Array.isArray(x)
    ? "[" + x.map(encoded).join(", ") + "]"
    : JSON.stringify(x);
}
const key = (...parts: Value[]) =>
  createHash("sha256").update(encoded(parts)).digest("hex");
const dims = 768;
function unit(bytes: Uint8Array) {
  const v = new Float32Array(bytes.slice(0, 4 * dims).buffer, 0, dims);
  const n = Math.hypot(...v);
  if (!Number.isFinite(n) || n === 0) throw Error("Invalid vector");
  return v.map((x) => x / n);
}
export function modelReplay(db: Database, paths: string[]) {
  const caches = paths.map((path) => new Database(path, { readonly: true }));
  const calls = { embed: 0, rank: 0, judge: 0 },
    misses = { ...calls };
  const fail = (kind: keyof typeof misses): never => {
    misses[kind]++;
    throw Error("Missing cached " + kind);
  };
  const score = (model: string, k: string) => {
    for (const c of caches) {
      const found = c
        .query<{ v: number }, [string, string]>(
          "SELECT v FROM s WHERE m=? AND k=?",
        )
        .get(model, k);
      if (found && Number.isFinite(found.v)) return found.v;
    }
    return fail(model === "bge" ? "rank" : "judge");
  };
  const pool = new Map<string, { id: string; v: Float32Array }[]>();
  for (const r of db
    .query<{ p: string; id: string; v: Uint8Array }, []>(
      "SELECT p,id,v FROM _v WHERE m='gemma'",
    )
    .iterate()) {
    if (!pool.has(r.p)) pool.set(r.p, []);
    pool.get(r.p)!.push({ id: r.id, v: unit(r.v) });
  }
  if (!pool.size) throw Error("No saved document embeddings");
  const deps: Partial<SpiegelDeps> = {
    embedder: {
      dims,
      model: "gemma",
      async embed(texts, role) {
        if (role !== "query") throw Error("Read-only replay");
        calls.embed++;
        return texts.map((q) => {
          const k = key(
            "@cf/google/embeddinggemma-2",
            "task: search result | query: " + q,
          );
          for (const c of caches) {
            const found = c
              .query<{ v: Uint8Array }, [string]>("SELECT v FROM e WHERE k=?")
              .get(k);
            if (found) return unit(found.v);
          }
          return fail("embed");
        });
      },
    },
    vectors: {
      async upsert() {
        throw Error("Read-only replay");
      },
      async delete() {
        throw Error("Read-only replay");
      },
      async query(v, { partition, topK }) {
        return (pool.get(partition) ?? [])
          .map((row) => {
            let score = 0;
            for (let j = 0; j < dims; j++) score += v[j] * row.v[j];
            return { id: row.id, score };
          })
          .sort((a, b) => b.score - a.score)
          .slice(0, topK);
      },
    },
    reranker: {
      model: "BAAI/bge-reranker-base",
      scale: "logit",
      async rank(q, texts) {
        calls.rank++;
        return texts.map((t) => score("bge", key("bge", q, t)));
      },
    },
    judge: {
      model: "clef-flash",
      tokenCost: 3455 / 283,
      async read(q, passages) {
        calls.judge++;
        const about = passages.map((p) => p.opening ?? "");
        const order = passages.map((_, i) => i),
          first = order.map((i) => (about[i] ? about.indexOf(about[i]) : i));
        order.sort((a, b) => first[a] - first[b] || a - b);
        const out: number[] = [],
          size = Math.max(4, Math.ceil(order.length / 6));
        for (let j = 0; j < order.length; j += size) {
          const group = order.slice(j, j + size),
            ts = group.map((i) => passages[i].text),
            heads = group.map((i) => about[i]);
          group.forEach((i, k) => {
            out[i] = score(
              "flash",
              key("@cf/cloudflare/clef-flash", "all+o", q, ts, heads, k),
            );
          });
        }
        return out;
      },
    },
  };
  return {
    deps,
    calls,
    misses,
    close() {
      for (const c of caches) c.close();
    },
  };
}
