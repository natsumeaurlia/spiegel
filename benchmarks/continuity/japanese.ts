/**
 * Offline retrieval audit on Japanese conversation histories. Supply an unpacked
 * JSON array and, optionally, the root of a second checkout to compare with the
 * same ingested corpus. No answers, annotations, original IDs or question text
 * are passed to the engine at write time. Output contains counts and row indices.
 */
import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import {
  defaultPrivacy,
  ensureSchema,
  keysetPolicy,
  type Principal,
  type RecallResult,
  type SpiegelDeps,
} from "../../packages/core/src";
import { sqlite } from "../../packages/core/src/drivers/sqlite";
import { sessions } from "../../packages/core/src/session-store";
import { readerTokens } from "../../packages/core/src/sessions";
import { recall } from "../../packages/core/src/recall/pipeline";

type Turn = {
  role: "user" | "assistant";
  content: string;
  has_answer?: boolean;
};
type Example = {
  question_id: string;
  question_type: string;
  question: string;
  question_date: string;
  haystack_session_ids: string[];
  haystack_dates: string[];
  haystack_sessions: Turn[][];
  answer_session_ids: string[];
};
const when = (date: string) => {
  const [_, y, m, d, h, min] =
    /^(\d{4})\/(\d{2})\/(\d{2}) \(\w+\) (\d{2}):(\d{2})$/.exec(date) ?? [];
  if (!y) throw Error("Invalid date");
  return Date.UTC(+y, +m - 1, +d, +h - 9, +min);
};
const scope = "project";
const p: Principal = { kind: "owner", ref: "evaluator", scopeKeys: [scope] };
const session = (i: number) => "s" + (i + 1);
async function ingest(
  d: SpiegelDeps,
  clock: { at: number },
  history: Turn[][],
  dates: string[],
) {
  const log = sessions(d);
  if (history.length !== dates.length) throw Error("Inconsistent history");
  for (const [i, turns] of history.entries()) {
    const start = when(dates[i]),
      sessionId = session(i);
    clock.at = start + turns.length;
    await log.append(p, {
      scope,
      sessionId,
      session: { retentionDays: 0, dropSavedTurns: true },
      messages: turns.map(({ role, content }, j) => ({
        id: "t" + (j + 1),
        role,
        content,
        createdAt: start + j,
      })),
    });
    let flushed = 0;
    for (let k = 0; k < turns.length + 1 && flushed < turns.length; k++) {
      const next = await log.flush(p, sessionId, { force: true });
      if (next.flushedSeq <= flushed && !next.chunks)
        throw Error("No session progress");
      flushed = next.flushedSeq;
    }
    if (flushed !== turns.length) throw Error("Incomplete session");
  }
}
// An optional external js-tiktoken module lets two checkouts pay exactly the same
// token prices. The engine never sees the tokenizer or the answer key.
const tokenizer = process.env.CL100K_MODULE
  ? (await import(resolve(process.env.CL100K_MODULE))).getEncoding(
      "cl100k_base",
    )
  : undefined;
const encoding = tokenizer ? "cl100k_base" : "estimate";
const cost = (s: string): number =>
  tokenizer ? tokenizer.encode(s, [], []).length : readerTokens(s);
const norm = (text: string) => text.normalize("NFC").replace(/\s+/gu, "");
function score(q: Example, r: RecallResult) {
  const ids = new Map(
    q.haystack_session_ids.map((id, i) => ["session:" + session(i), id]),
  );
  const gold = new Set(q.answer_session_ids);
  const turnText = q.haystack_sessions.flatMap((turns, i) =>
    turns
      .filter((t) => t.has_answer)
      .map((t) => ({ ref: "session:" + session(i), text: norm(t.content) })),
  );
  const candidates = [...r.memories, ...(r.context ?? [])].slice(0, 8);
  const sized = candidates.map((m) => {
    const ref = m.source_ref ?? "";
    const parts = [
      m.exchange?.prompt,
      m.body,
      m.exchange?.answer,
      m.exchange?.next,
    ].filter((x): x is string => !!x);
    const text = parts.map(norm);
    const source = q.haystack_session_ids.indexOf(ids.get(ref) ?? "");
    if (source < 0) throw Error("Unrecognized source in session recall");
    return {
      source,
      relevant: gold.has(ids.get(ref)!),
      tokens: cost(parts.join("\n\n")),
      turns: turnText.flatMap((t, i) =>
        t.ref === ref && t.text && text.some((s) => s.includes(t.text))
          ? [i]
          : [],
      ),
    };
  });
  function hits(count: number) {
    const prefix = sized.slice(0, count),
      relevant = prefix.filter((h) => h.relevant);
    const sessions = new Set(relevant.map((h) => h.source)).size;
    // A quoted fragment does not receive credit for a complete labelled turn.
    const turns = new Set(prefix.flatMap((h) => h.turns)).size;
    return {
      count: prefix.length,
      relevant: relevant.length,
      tokens: prefix.reduce((n, h) => n + h.tokens, 0),
      any: +(sessions > 0),
      all: +(gold.size > 0 && sessions === gold.size),
      any_turn: +(turns > 0),
      all_turns: +(turns > 0 && turns === turnText.length),
    };
  }
  return {
    encoding,
    hits: sized,
    empty: +!r.memories.length,
    admitted: hits(r.memories.length),
    candidates: hits(candidates.length),
  };
}
async function evaluate(q: Example, control?: typeof recall) {
  const raw = new Database(":memory:");
  try {
    const db = sqlite(raw),
      clock = { at: when(q.haystack_dates[0]) };
    await ensureSchema(db);
    const base: SpiegelDeps = {
      db,
      scope: keysetPolicy(),
      privacy: defaultPrivacy(undefined, { personal: true }),
      clock: () => clock.at,
    };
    const d: SpiegelDeps = {
      ...base,
      config: {
        values: { enabled: true, resolve: true, tokens: 400 },
        topics: { enabled: true, tokens: 600 },
      },
    };
    await ingest(d, clock, q.haystack_sessions, q.haystack_dates);
    clock.at = when(q.question_date);
    const req = {
      query: q.question,
      scope: [scope],
      timeZone: "Asia/Tokyo",
      referenceTime: clock.at,
      limit: 8,
      fill: 8,
      frame: "exchange" as const,
      rerank: "off" as const,
    };
    // Older comparisons deliberately disabled the optional ledgers on the control.
    const before = control
      ? score(
          q,
          await control(process.env.LEGACY_CONTROL === "1" ? base : d, p, req),
        )
      : undefined;
    const start = performance.now();
    const response = await recall(d, p, req);
    const elapsed = performance.now() - start;
    if (Object.values(response.degraded).some(Boolean))
      throw Error("Degraded recall");
    const after = score(q, response);
    const answer = score(
      q,
      await recall(d, p, { ...req, evidencePolicy: "answer" }),
    );
    return {
      elapsed,
      type: q.question_type,
      abs: q.question_id.endsWith("_abs"),
      sessions: q.haystack_sessions.length,
      turns: q.haystack_sessions.reduce((n, x) => n + x.length, 0),
      gold: new Set(q.answer_session_ids).size,
      annotated: q.haystack_sessions.flat().filter((t) => t.has_answer).length,
      before,
      after,
      answer,
    };
  } finally {
    raw.close();
  }
}
export type Row = Awaited<ReturnType<typeof evaluate>> & {
  index: number;
  cluster: number;
};
function summary(rows: Row[]) {
  if (new Set(rows.map((x) => x.index)).size !== rows.length)
    throw Error("Duplicate row index");
  const answerable = rows.filter((x) => !x.abs);
  const absent = rows.filter((x) => x.abs);
  const multi = answerable.filter((x) => x.gold > 1);
  const marked = answerable.filter((x) => x.annotated > 0);
  function count(side: "before" | "after" | "answer") {
    if (!rows.every((x) => x[side])) return;
    function entries(tier: "admitted" | "candidates") {
      const n = (set: Row[], key: "all" | "any" | "all_turns" | "any_turn") =>
        set.reduce((acc, r) => acc + r[side]![tier][key], 0);
      return {
        any: n(answerable, "any"),
        all: n(answerable, "all"),
        multi_all: n(multi, "all"),
        any_turn: n(marked, "any_turn"),
        all_turns: n(marked, "all_turns"),
      };
    }
    return {
      silent: absent.filter((x) => x[side]!.empty).length,
      admitted: entries("admitted"),
      candidates: entries("candidates"),
    };
  }
  return {
    n: rows.length,
    sessions: rows.reduce((n, x) => n + x.sessions, 0),
    turns: rows.reduce((n, x) => n + x.turns, 0),
    answerable: answerable.length,
    absent: absent.length,
    multi: multi.length,
    marked: marked.length,
    before: count("before"),
    after: count("after"),
    answer: count("answer"),
  };
}
if (process.argv[2] === "summary") {
  const lines = await Promise.all(
    process.argv.slice(3).map(async (path) =>
      (await Bun.file(path).text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((x) => JSON.parse(x) as Row),
    ),
  );
  const rows = lines.flat();
  if (!rows.length) throw Error("No results");
  console.log(JSON.stringify(summary(rows), null, 2));
} else {
  const [path, root] = process.argv.slice(2);
  if (!path) throw Error("Supply an unpacked LongMemEval-JA JSON file");
  const control: typeof recall | undefined = root
    ? (await import(resolve(root, "packages/core/src/recall/pipeline.ts")))
        .recall
    : undefined;
  const data: Example[] = await Bun.file(path).json();
  // Link questions sharing an annotated source. Ordinal group identifiers work
  // across shards and keep the output free of the original session IDs.
  const groups = data.map((_, i) => i);
  const group = (i: number): number =>
    groups[i] === i ? i : (groups[i] = group(groups[i]));
  const owners = new Map<string, number>();
  for (const [i, q] of data.entries())
    for (const id of q.answer_session_ids) {
      const prev = owners.get(id);
      if (prev === undefined) owners.set(id, i);
      else groups[group(i)] = group(prev);
    }
  const [index, total] = (process.env.SHARD ?? "0/1").split("/").map(Number);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index < 0 ||
    total <= index
  )
    throw Error("SHARD is zero-based, for example 0/4");
  for (const [i, q] of data.entries())
    if (i % total === index && i >= Number(process.env.FROM ?? 0)) {
      try {
        console.log(
          JSON.stringify({
            index: i,
            cluster: group(i),
            ...(await evaluate(q, control)),
          }),
        );
      } catch (err) {
        console.error("Failed to process row", i);
        throw err;
      }
    }
}
