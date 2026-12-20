import { buildGraph, personalizedPageRank } from "../../src/recall/graph";
const rows = Array.from({ length: 3000 }, (_, i) => ({
  memory_id: i % 400,
  norm: "term" + ((i + Math.floor(i / 400) * 31) % 200),
  df: 15,
  weight: 1,
  from_query: 0 as const,
}));
const edges = Array.from({ length: 1000 }, (_, i) => ({
  a: i % 400,
  b: (i + 1 + Math.floor(i / 400)) % 400,
  relation: "extends",
}));
const p = new Float64Array(600).fill(1 / 600);
const times = [];
for (let i = 0; i < 1000; i++) {
  const t = globalThis.performance.now();
  const { graph } = buildGraph(rows, edges, {
    n: 400,
    maxNodes: 600,
    maxEdges: 4000,
    idfMin: 0.7,
    relationWeights: { extends: 0.8 },
  });
  const sum = personalizedPageRank(graph, p, 0.5, 4).reduce((a, b) => a + b, 0);
  times.push(globalThis.performance.now() - t);
  if (graph.n !== 600 || graph.val.length !== 8000 || Math.abs(sum - 1) > 1e-5)
    throw Error("mass or size");
}
const p95 = times.sort((a, b) => a - b)[949];
console.log({ p95 });
if (p95 >= 2) throw Error("Graph exceeds budget");
