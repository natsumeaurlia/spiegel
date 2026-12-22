import type {
  MentionRow,
  TypedEdge,
  GraphOptions,
  NodeIndex,
  SpiegelDeps,
  Principal,
  SpiegelConfig,
  RecallExplain,
} from "../types";
import { sql, stmt, ids, raw } from "../driver";
import { visible } from "../policy";
import { idf, mad, type Detail } from "./ranking";
export interface SparseGraph {
  n: number;
  rowPtr: Int32Array;
  col: Int32Array;
  val: Float32Array;
}
export const relationWeights: Record<string, number> = {
  supersedes: 1,
  updates: 1,
  contradicts: 1,
  extends: 0.8,
  evidenced_by: 0.7,
  derived_from: 0.7,
  implements: 0.7,
  related: 0.65,
  temporal_next: 0.4,
  duplicates: 0.2,
};
export function graphStatements(
  d: SpiegelDeps,
  p: Principal,
  seeds: number[],
  query: string[],
  scope: string[],
  dfMax: number,
  neighbours = true,
  legacyReads = false,
) {
  const seed = ids(seeds),
    terms = ids(query.slice(0, 16)),
    keys = ids(scope);
  const g1 = legacyReads
    ? sql`WITH seed_norm AS (
 SELECT e.norm,0 from_query FROM sp_entity_mentions em CROSS JOIN sp_entities e ON e.id=em.entity_id WHERE em.memory_id IN ${seed}
 UNION SELECT value,1 FROM json_each(${JSON.stringify(query.slice(0, 16))})
 UNION SELECT e.norm,1 FROM sp_entity_aliases a CROSS JOIN sp_entities e ON e.id=a.entity_id WHERE a.norm IN ${terms} AND e.scope_key IN ${keys}),
 start AS (SELECT norm,max(from_query) from_query FROM seed_norm GROUP BY norm)
 SELECT e.norm,e.df,st.from_query,em.memory_id,em.weight FROM start st
 CROSS JOIN sp_entities e ON e.norm=st.norm AND e.scope_key IN ${keys}
 CROSS JOIN sp_entity_mentions em ON em.entity_id=e.id CROSS JOIN sp_memories m ON m.id=em.memory_id
 WHERE e.df<=${dfMax} AND ${visible(d, p)} ORDER BY e.df,em.memory_id DESC LIMIT 3000`
    : sql`WITH seed_norm AS (
 SELECT e.norm,0 from_query FROM sp_entity_mentions em CROSS JOIN sp_entities e ON e.id=em.entity_id WHERE em.memory_id IN ${seed}
 UNION SELECT value,1 FROM json_each(${JSON.stringify(query.slice(0, 16))})
 UNION SELECT e.norm,1 FROM sp_entity_aliases a CROSS JOIN sp_entities e ON e.id=a.entity_id WHERE a.norm IN ${terms} AND e.scope_key IN ${keys}),
 start AS (SELECT norm,max(from_query) from_query FROM seed_norm GROUP BY norm),
 top_e AS MATERIALIZED (
 SELECT e.id,e.norm,e.df,st.from_query FROM start st
 CROSS JOIN sp_entities e ON e.norm=st.norm AND e.scope_key IN ${keys}
 WHERE e.df<=${dfMax} ORDER BY st.from_query DESC,e.df,e.id LIMIT 14),
 cand AS MATERIALIZED (
 SELECT te.norm,te.df,te.from_query,em.memory_id,em.weight FROM top_e te
 CROSS JOIN sp_entity_mentions em ON em.entity_id=te.id LIMIT 120)
 SELECT c.norm,c.df,c.from_query,c.memory_id,c.weight FROM cand c
 CROSS JOIN sp_memories m ON m.id=c.memory_id
 WHERE ${visible(d, p)} ORDER BY c.df,c.memory_id DESC LIMIT 120`;
  const branch = (
    col: string,
  ) => sql`SELECT x.src_id a,x.dst_id b,x.relation FROM sp_edges x CROSS JOIN sp_memories ma ON ma.id=x.src_id CROSS JOIN sp_memories mb ON mb.id=x.dst_id
 WHERE x.${raw(col)} IN ${seed} AND ${neighbours ? raw("1") : raw("x.origin<>'semantic_knn'")} AND x.state='accepted' AND (x.src_version IS NULL OR x.src_version=ma.version) AND (x.dst_version IS NULL OR x.dst_version=mb.version) AND ${visible(d, p, "ma")} AND ${visible(d, p, "mb")} AND ma.scope_key IN ${keys} AND mb.scope_key IN ${keys}`;
  const g2 = sql`${branch("src_id")} UNION ALL ${branch("dst_id")} UNION ALL
 SELECT s.id,n.id,'temporal_next' FROM sp_memories s CROSS JOIN sp_memories n ON n.source_ref=s.source_ref AND n.scope_key=s.scope_key AND n.source_seq BETWEEN s.source_seq-1 AND s.source_seq+1 AND n.id<>s.id AND n.origin<>'ai'
 WHERE s.id IN ${seed} AND s.source_ref IS NOT NULL AND ${visible(d, p, "n")} LIMIT 1000`;
  return [stmt("graph.G1", g1, "visible"), stmt("graph.G2", g2, "visible")];
}
export function buildGraph(
  rows: MentionRow[],
  edges: TypedEdge[],
  opts: GraphOptions,
) {
  const { maxNodes, maxEdges } = opts;
  const index: NodeIndex = {
    memoryNode: new Map(),
    entityNode: new Map(),
    nodes: [],
  };
  const { nodes, memoryNode, entityNode } = index;
  const ptr = new Int32Array(maxNodes + 1),
    totals = new Float64Array(maxNodes),
    a = new Int32Array(maxEdges),
    b = new Int32Array(maxEdges),
    w = new Float64Array(maxEdges);
  function memory(id: number) {
    let i = memoryNode.get(id);
    if (i === undefined) {
      if (nodes.length >= maxNodes) return -1;
      i = nodes.length;
      memoryNode.set(id, i);
      nodes.push({ memory: id });
    }
    return i;
  }
  function entity(name: string) {
    let i = entityNode.get(name);
    if (i === undefined) {
      if (nodes.length >= maxNodes) return -1;
      i = nodes.length;
      entityNode.set(name, i);
      nodes.push({ entity: name });
    }
    return i;
  }
  let size = 0;
  function link(x: number, y: number, v: number) {
    if (x < 0 || y < 0 || v <= 0 || size >= maxEdges) return;
    a[size] = x;
    b[size] = y;
    w[size++] = v;
    totals[x] += v;
    totals[y] += v;
    ptr[x + 1]++;
    ptr[y + 1]++;
  }
  const max = idf(opts.n, 1);
  for (const r of rows) {
    const v = idf(opts.n, r.df);
    if (v >= opts.idfMin)
      link(memory(r.memory_id), entity(r.norm), (r.weight * v) / max);
  }
  for (const e of edges)
    link(memory(e.a), memory(e.b), opts.relationWeights[e.relation] ?? 0.7);
  const n = nodes.length,
    col = new Int32Array(2 * size),
    val = new Float32Array(2 * size);
  for (let i = 1; i <= n; i++) ptr[i] += ptr[i - 1];
  const next = ptr.slice();
  for (let j = 0; j < size; j++) {
    const x = a[j],
      y = b[j],
      i = next[x]++,
      k = next[y]++;
    col[i] = y;
    val[i] = w[j] / totals[x];
    col[k] = x;
    val[k] = w[j] / totals[y];
  }
  return { graph: { n, rowPtr: ptr.subarray(0, n + 1), col, val }, index };
}
export function personalizedPageRank(
  g: SparseGraph,
  p: Float64Array,
  d = 0.5,
  iterations = 4,
) {
  let v = p.slice(),
    next = new Float64Array(g.n);
  for (let round = 0; round < iterations; round++) {
    next.fill(0);
    let lost = 0;
    for (let i = 0; i < g.n; i++) {
      if (g.rowPtr[i] === g.rowPtr[i + 1]) lost += v[i];
      for (let j = g.rowPtr[i]; j < g.rowPtr[i + 1]; j++)
        next[g.col[j]] += d * v[i] * g.val[j];
    }
    for (let i = 0; i < g.n; i++) next[i] += (1 - d + d * lost) * p[i];
    const tmp = v;
    v = next;
    next = tmp;
  }
  return v;
}
export async function expand(
  d: SpiegelDeps,
  p: Principal,
  seeds: Detail[],
  terms: string[],
  scope: string[],
  n: number,
  c: SpiegelConfig["graph"],
  explain: RecallExplain["graph"],
  neighbours = true,
  legacyReads = false,
) {
  const start = seeds.map((x) => x.id);
  const [one, two] = await d.db.batch(
    graphStatements(
      d,
      p,
      start,
      terms,
      scope,
      c.dfExpandMax,
      neighbours,
      legacyReads,
    ),
  );
  const rows = one.rows as MentionRow[],
    edges = [
      ...new Map(
        (two.rows as TypedEdge[]).map((e) => [
          [e.a, e.b, e.relation].join(":"),
          e,
        ]),
      ).values(),
    ];
  const { graph: g, index } = buildGraph(rows, edges, {
    n,
    idfMin: c.idfMin,
    maxNodes: 600,
    maxEdges: 4000,
    relationWeights,
  });
  const restart = new Float64Array(g.n);
  const df = new Map(rows.map((r) => [r.norm, r.df]));
  const entities = [
    ...new Set(
      rows
        .filter((r) => r.from_query && index.entityNode.has(r.norm))
        .map((r) => r.norm),
    ),
  ].slice(0, 8);
  const qTotal = entities.reduce((a, e) => a + idf(n, df.get(e)!), 0);
  const total = seeds.reduce(
    (a, s) => a + (index.memoryNode.has(s.id) ? s.score : 0),
    0,
  );
  const qe = !total ? 1 : !qTotal ? 0 : c.qe;
  for (const s of seeds) {
    const i = index.memoryNode.get(s.id);
    if (i !== undefined && total) restart[i] = ((1 - qe) * s.score) / total;
  }
  for (const e of entities)
    restart[index.entityNode.get(e)!] = (qe * idf(n, df.get(e)!)) / qTotal;
  const mass = personalizedPageRank(g, restart, c.d, c.T);
  const hits = [...index.memoryNode]
    .map(([id, i]) => ({ id, score: mass[i] }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const others = hits.filter((x) => !start.includes(x.id)),
    stats = mad(others.map((x) => x.score));
  const rescue = new Map<number, number>(),
    bridges = new Map<number, Set<string>>();
  const paths: RecallExplain["graph"]["paths"] = [];
  for (const source of start) {
    const i = index.memoryNode.get(source);
    if (i === undefined) continue;
    for (let j = g.rowPtr[i]; j < g.rowPtr[i + 1]; j++) {
      const k = g.col[j],
        e = index.nodes[k];
      if (!("entity" in e)) continue;
      const doc = df.get(e.entity)!;
      for (let z = g.rowPtr[k]; z < g.rowPtr[k + 1]; z++) {
        const m = index.nodes[g.col[z]];
        if (!("memory" in m) || m.memory === source) continue;
        paths.push({
          from: source,
          to: m.memory,
          via: e.entity,
          share: restart[i] * g.val[j] * g.val[z],
        });
        if (doc <= c.rescue.dfMax && idf(n, doc) >= c.rescue.idfMin) {
          const set = bridges.get(m.memory) ?? new Set();
          set.add(e.entity);
          bridges.set(m.memory, set);
        }
      }
    }
  }
  for (const [i, x] of others.entries()) {
    if (
      others.length < 8
        ? i >= 2
        : x.score - stats.center < c.rescue.z * Math.max(1e-12, stats.sigma)
    )
      continue;
    const count = bridges.get(x.id)?.size ?? 0;
    if (
      count ||
      edges.some(
        (e) => e.relation !== "duplicates" && (e.a === x.id || e.b === x.id),
      )
    )
      rescue.set(x.id, count);
  }
  const seen = new Map<number, number>();
  Object.assign(explain, {
    nodes: g.n,
    seeds: start,
    nonzeros: g.val.length,
    mass: hits.map((x) => ({ id: x.id, g: x.score })),
    paths: paths
      .sort((a, b) => b.share - a.share)
      .filter((x) => {
        const count = seen.get(x.to) ?? 0;
        seen.set(x.to, count + 1);
        return count < 2;
      }),
  });
  return { hits, rescue };
}
