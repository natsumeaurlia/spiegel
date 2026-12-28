/** Compare two independent Japanese runs. The rows contain counts and ordinal
 * references. No query, text, original source ID or model access is required. */
import type { Row } from "./japanese";
import { pairedClusterBootstrap } from "../lib/stats";

const read = async (file: string): Promise<Row[]> =>
  (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s) as Row)
    .sort((a, b) => a.index - b.index);
type View = "admitted" | "candidates" | "answer";

function measure(q: Row, view: View, cap: number) {
  const result = view === "answer" ? q.answer : q.after;
  const limit = view === "candidates" ? 8 : result.admitted.count;
  const seen = new Set<number>(),
    turns = new Set<number>();
  let tokens = 0,
    count = 0,
    relevant = 0,
    rr = 0;
  // Keep an ordered prefix of complete hits. Never skip an expensive miss.
  for (const h of result.hits.slice(0, limit)) {
    if (tokens + h.tokens > cap) break;
    tokens += h.tokens;
    count++;
    for (const turn of h.turns) turns.add(turn);
    if (!h.relevant) continue;
    relevant++;
    rr ||= 1 / count;
    seen.add(h.source);
  }
  const all = +(q.gold > 0 && seen.size === q.gold);
  return {
    all,
    any: +(relevant > 0),
    complete: +(q.annotated > 0 && turns.size === q.annotated),
    exact: +(all && count === relevant),
    rr,
    tokens,
    count,
    relevant,
  };
}
type Result = ReturnType<typeof measure>;
const sum = (a: Result[], key: keyof Result) =>
  a.reduce((n, r) => n + r[key], 0);
function report(rows: Row[], hits: Result[]) {
  const multi = hits.filter((_, i) => rows[i].gold > 1);
  const count = sum(hits, "count"),
    good = sum(hits, "relevant");
  return {
    any: sum(hits, "any"),
    all: sum(hits, "all"),
    multiAll: sum(multi, "all"),
    singleAll: sum(hits, "all") - sum(multi, "all"),
    complete: sum(hits, "complete"),
    clean: sum(hits, "exact"),
    mrr: sum(hits, "rr") / hits.length,
    count,
    unrelated: count - good,
    precision: count ? good / count : null,
    tokens: sum(hits, "tokens"),
    empty: hits.filter((x) => !x.count).length,
  };
}

const files = process.argv.slice(2);
if (files.length !== 2)
  throw Error("Supply the control and candidate JSONL files");
const [before, after] = await Promise.all(files.map(read));
if (!before.length || before.length !== after.length)
  throw Error("Mismatched rows");
for (const [i, a] of before.entries()) {
  const b = after[i];
  if (
    a.index !== i ||
    b.index !== i ||
    (
      [
        "cluster",
        "type",
        "abs",
        "gold",
        "annotated",
        "turns",
        "sessions",
      ] as const
    ).some((k) => a[k] !== b[k])
  )
    throw Error("Missing, duplicate or unmatched row " + i);
  for (const r of [a, b]) {
    for (const result of [r.after, r.answer]) {
      if (
        result.encoding !== "cl100k_base" ||
        result.hits.length !== result.candidates.count ||
        result.hits.some(
          (h) => !Number.isSafeInteger(h.tokens) || h.tokens <= 0,
        )
      )
        throw Error("Invalid token trace " + i);
    }
  }
  if (a.before && JSON.stringify(a.before) !== JSON.stringify(a.after))
    throw Error("Control self-comparison changed at row " + i);
}
const rows = after.filter((q) => !q.abs),
  multi = rows.filter((q) => q.gold > 1);
if (!rows.length || !multi.length)
  throw Error("Need answerable multi-session rows");
const time = (a: Row[]) => {
  const ms = a.map((q) => q.elapsed).sort((x, y) => x - y);
  return {
    p50: ms[Math.ceil(0.5 * ms.length) - 1],
    p95: ms[Math.ceil(0.95 * ms.length) - 1],
  };
};
function compare(view: View, cap: number, sameSpend = false) {
  const y = rows.map((q) => measure(q, view, cap));
  const x = rows.map((q, i) =>
    measure(
      before[q.index],
      sameSpend ? "candidates" : view,
      sameSpend ? y[i].tokens : cap,
    ),
  );
  const pairs = rows.flatMap((q, i) =>
    q.gold > 1
      ? [
          {
            id: String(q.index),
            clusterId: String(q.cluster),
            baseline: x[i].all,
            candidate: y[i].all,
          },
        ]
      : [],
  );
  const { delta, ciLow, ciHigh, nClusters } = pairedClusterBootstrap(pairs, {
    iterations: 10000,
  });
  return {
    control: report(rows, x),
    candidate: report(rows, y),
    multi: { delta, ciLow, ciHigh, nClusters },
  };
}
const abstentions = (a: Row[]) => {
  const absent = a.filter((q) => q.abs);
  return {
    absent: absent.length,
    silent: absent.filter((q) => q.after.empty).length,
    related: absent.filter((q) => q.after.admitted.any).length,
    answerSilent: absent.filter((q) => q.answer.empty).length,
  };
};
console.log(
  JSON.stringify(
    {
      answerable: rows.length,
      multi: multi.length,
      controlTime: time(before),
      candidateTime: time(after),
      controlAbsent: abstentions(before),
      candidateAbsent: abstentions(after),
      controlOnNewIndexChanges: after.filter(
        (q, i) =>
          q.before &&
          JSON.stringify(q.before) !== JSON.stringify(before[i].after),
      ).length,
      budgets: [2000, 5000, Infinity].map((cap) => ({
        cap: Number.isFinite(cap) ? cap : "uncapped",
        admitted: compare("admitted", cap),
        candidates: compare("candidates", cap),
        answer: compare("answer", cap),
        controlCandidatesAtCandidateSpend: compare("admitted", cap, true),
      })),
    },
    null,
    2,
  ),
);
