import {
  conversationEvidence,
  listParts,
  coverRequests,
  demoteWeakReranks,
} from "./conversation";
import { valueSupport, questions, topicStatement } from "./support";
import { missingPremises } from "./premises";
import { preferSummary } from "./document";
import {
  balancedPool,
  clipWeight,
  frameTurn,
  isTalk,
  readerCost,
  readerTokens,
  requestIn,
  type ExchangePart,
} from "../sessions";
import { expand } from "./graph";
import type {
  SpiegelDeps,
  Principal,
  RecallRequest,
  RecallResult,
  RecallExplain,
  RecalledMemory,
  Authority,
  MemoryOrigin,
  SqlFragment,
  Statement,
} from "../types";
import { sql, raw, stmt, ms, day, check, and, ids, bounded } from "../driver";
import {
  keys,
  visible,
  coveredBy,
  view,
  columns,
  safeTerms,
  scrub,
  hasMemoryInjection,
  holdsAt,
  sourceTypeOf,
  type Row,
} from "../policy";
import { now, scopeClause, clean } from "../store";
import { detectInstructionInjection } from "../poisoning";
import { tagPlan } from "../tags";
import {
  holdsHan,
  isJapanese,
  mostlyJapanese,
  normTag,
  queryTerms,
  unique,
  withoutNames,
} from "../text";
import { parseTimeIntent } from "../time";
import { settle } from "./final";
import {
  defaults,
  settingsStatement,
  unpack,
  reserve,
  breaker,
  calibrationKey,
  passageSettings,
  inLanguage,
  logit,
  type SettingsRow,
} from "../settings";
import {
  fuse,
  idf,
  classifyDense,
  mmr,
  enoughShare,
  excerptWindows,
  safeSpan,
  interleaveTop,
  leadingSource,
  wordScores,
  coverScores,
  joinOrders,
  type Legs,
  type Hit,
  type Detail,
} from "./ranking";
import {
  profileDf,
  imprintQuery,
  imprintRowsQuery,
  imprintLeg,
  type ProfileRow,
  type UnitDf,
} from "./imprint";
import { lnChance, admit, byMargin, confirm } from "./gate";
import { compile, estimateQueryTokens, MAX_LONG_QUERY_CHARS } from "./compile";
import { buildStageCandidates, inferStance } from "./generate";
import { scoreCandidates } from "./score";
import { decide } from "./decide";
import { pack } from "./pack";
import { openDocument } from "./passages";
import {
  standingBudget,
  standingItems,
  standingStatements,
  type StandingFound,
} from "./standing";
import {
  historyBudget,
  historyItems,
  historyStatements,
  type Said,
} from "./history";
import { asksWhole } from "../topics";
import {
  timelineBudget,
  timelineCost,
  timelineItems,
  timelineStatements,
  withReplies,
} from "./timeline";
const PROFILE_DF_CAP = 2000;
const PROFILE_ROW_LIMIT = 60000;
const ARMS = ["ident", "dense", "imprint", "graph", "tag", "body_strict"];
const NEGATION =
  /\b(?:no|not|never|don't|didn't|without|except)\b|ない|禁止|不|没/i;
export const isProfileOrTimeline = (m: {
  kind: string;
  tags: readonly string[];
}) =>
  m.kind === "card" &&
  m.tags.some((t) => {
    const k = t.indexOf(":");
    if (k <= 0 || t.slice(0, k) !== "card") return false;
    const norm = normTag(t.slice(k + 1));
    return norm === "profile" || norm === "timeline";
  });
const isProfileCardRow = (m: Row) => {
  if (m.kind !== "card") return false;
  try {
    return isProfileOrTimeline({
      kind: m.kind,
      tags: JSON.parse(m.tags_json || "[]") as string[],
    });
  } catch {
    return false;
  }
};
const profileCard = (x: RecalledMemory) =>
  isProfileOrTimeline(x) || x.match_legs.includes("profile");
const ruleEvidence = {
  R1: "identity",
  R2: "lexical",
  R3: "dense",
  R4: "joint",
  R5: "graph",
  R6: "rerank",
  R7: "judge",
} as const;
/** A body this short says little by itself, so the reranker and the judge read it between its neighbours. */
const isShort = (m: { body: string }) => m.body.length < 300;
const countTokens = (s?: string) => (s ? s.split(" ").length : 0);
export interface SearchOptions {
  baseline?: (
    n: number,
    rank: number,
    score: number,
    overlap: number,
    ident: boolean,
  ) => boolean;
  windows?: number;
  /** Set by the retry when a hard time window left nothing: the window then only ranks. */
  soft?: boolean;
  /** Nobody sees this result as it is, so it counts neither as a search nor as a use of its memories. */
  unseen?: boolean;
}
/** `starts` are matched by prefix, after the whole terms. */
function match(
  column: string,
  terms: string[],
  strict = false,
  starts: string[] = [],
) {
  const parts: string[] = [];
  for (const [w, open] of [
    ...terms.slice(0, strict ? 8 : 40).map((x) => [x, false] as const),
    ...starts.slice(0, 8).map((x) => [x, true] as const),
  ]) {
    const next =
      '"' +
      w.replaceAll('"', '""') +
      '"' +
      (open || (strict && /^[a-z]{4,}$/.test(w)) ? "*" : "");
    if (next.length + parts.join(" OR ").length < 1024) parts.push(next);
  }
  return parts.length ? column + " : (" + parts.join(" OR ") + ")" : "";
}
type Exchange = {
  thread: string;
  key: string;
} & Partial<Record<"prompt" | "answer" | "next", { id: number; text: string }>>;
/** How much of a request or reply is shown beside a hit. */
const EXCHANGE_CLIP = 600;
/** What must be left of a deadline for the judge to be asked at all, in ms. Most readings take 100 to 450. */
const JUDGE_ROOM = 500;
export async function recall(
  d: SpiegelDeps,
  p: Principal,
  req: RecallRequest,
  options: SearchOptions = {},
): Promise<RecallResult> {
  let stage = globalThis.performance.now();
  const start = stage,
    time = now(d),
    db = d.db,
    limit = bounded(req.limit, 8, 50);
  check(
    typeof req.query === "string" &&
      req.query.length <= (req.longQuery ? MAX_LONG_QUERY_CHARS : 1024) &&
      (req.fill === undefined ||
        typeof req.fill === "boolean" ||
        (Number.isInteger(req.fill) && req.fill >= 1 && req.fill <= 50)) &&
      (req.frame === undefined ||
        typeof req.frame === "boolean" ||
        req.frame === "exchange") &&
      (req.maxTokens === undefined ||
        (Number.isInteger(req.maxTokens) && req.maxTokens > 0)) &&
      (req.also === undefined ||
        (Array.isArray(req.also) &&
          req.also.length <= 3 &&
          req.also.every((x) => typeof x === "string" && x.length <= 1024))),
  );
  const cap =
    req.maxTokens === undefined
      ? Infinity
      : Math.min(32000, Math.max(200, req.maxTokens));
  const frameTokens = bounded(req.frameTokens, 1200, 4000);
  const ref = ms(req.referenceTime) ?? time,
    tz = req.timeZone ?? d.config?.time?.timeZone ?? "UTC";
  const t = await safeTerms(d.privacy),
    question = req.longQuery
      ? { state: "clean" as const, text: req.query, findings: [] }
      : scrub(d.privacy, t, req.query);
  const compiledPlan = compile(req.query, {
    privacy: req.longQuery ? d.privacy : undefined,
    terms: req.longQuery ? t : undefined,
    referenceTime: ref,
    timeZone: tz,
    shape: req.shape,
    facets: req.facets,
    names: req.names,
    asOf: ms(req.asOf),
    includeSuperseded: req.include?.superseded,
    longQuery: req.longQuery,
  });
  const q = req.longQuery ? compiledPlan.safe : question.text;
  const intent = parseTimeIntent(q, ref, tz);
  if (req.temporalWindow) {
    const from = ms(req.temporalWindow.start),
      end = ms(req.temporalWindow.end);
    check(
      from !== null &&
        end !== null &&
        from <= end &&
        from >= -8640000000000000 &&
        end < 8640000000000000,
    );
    intent.window = { from, to: end + 1 };
    intent.hard = false;
    intent.asOf = null;
  }
  if (req.minScores)
    check(
      Object.values(req.minScores).every(
        (x) => x === undefined || Number.isFinite(x),
      ),
    );
  const asOf = ms(req.asOf) ?? intent.asOf;
  const deadlineMs = req.deadlineMs ?? d.config?.retrieval?.deadlineMs;
  const hasDeadlineRoom = (reserveMs = 50) =>
    deadlineMs === undefined ||
    globalThis.performance.now() - start < deadlineMs - reserveMs;
  // Other wordings of the question search beside it. One that looks private is left out.
  const also = (req.also ?? [])
      .map((x) => scrub(d.privacy, t, x))
      .filter((x) => x.state !== "held" && x.text.trim())
      .map((x) => x.text),
    // A long list can exhaust the lexical index terms on its first item. Use
    // the same bounded sections for dense lookup in one embedding request.
    sections =
      !req.longQuery &&
      !req.also?.length &&
      !options.baseline &&
      question.state === "clean" &&
      isJapanese(q)
        ? listParts(intent.cleanedQuery)
        : [],
    wordings = [
      intent.cleanedQuery,
      ...sections,
      ...also.map((x) => parseTimeIntent(x, ref, tz).cleanedQuery),
    ].map(queryTerms),
    terms = {
      ident: unique(wordings.flatMap((x) => x.ident)),
      body: unique(wordings.flatMap((x) => x.body)),
      names: unique(wordings.flatMap((x) => x.names)),
    },
    starts = unique(wordings.flatMap((x) => x.starts)),
    names = terms.names.filter((n) => n && n.length <= 110),
    asked = [q, ...also].join("\n");
  const explain: RecallExplain = {
    query: {
      ident_terms: terms.ident,
      body_terms: terms.body,
      name_candidates: names,
      time_intent: intent,
    },
    tags: { resolved: [], fuzzy_truncated: false },
    results: [],
    gate: {
      regime: "none",
      n: 0,
      sigma: null,
      list_k: 0,
      strong_prefix: 0,
      logit_accept: null,
      logit_floor: null,
      abstained: null,
    },
    graph: { nodes: 0, seeds: [], mass: [], nonzeros: 0, paths: [] },
    timings: [],
    d1_round_trips: 1,
  };
  const out: RecallResult = {
    memories: [],
    ...(req.fill ? { context: [] } : {}),
    open_questions: [],
    grounded: false,
    abstained: null,
    match_confidence: "none",
    independent_evidence_count: 0,
    strategy: intent.window
      ? "time"
      : terms.ident.length
        ? "identifier"
        : "hybrid",
    time_intent: intent,
    query_report: compiledPlan.report,
    degraded: {
      dense: false,
      rerank: false,
      agent_memory: false,
      graph: false,
      privacy_hold: false,
      dense_partitions: false,
    },
    ...(req.explain ? { explain } : {}),
  };
  const mark = (name: string) => {
    const end = globalThis.performance.now();
    explain.timings.push({ stage: name, ms: end - stage });
    stage = end;
  };
  const legs: Legs = {};
  let spent = 0,
    cards: Row[] = [];
  /** Charge an item to `maxTokens`; bodies stay whole unless the caller gives up `spanPreserve`. */
  function fits<T extends { title: string; body: string }>(
    v: T,
    force = false,
  ) {
    const cost = readerTokens(v.title + v.body),
      room =
        Math.floor(
          ((cap - spent) * v.body.length) / (readerCost(v.body) || 1),
        ) - v.title.length;
    if (spent + cost <= cap) spent += cost;
    else if (req.spanPreserve === false && room >= 200) {
      spent = cap;
      const units = unique([...terms.ident, ...terms.body]);
      return {
        ...v,
        body: v.body.slice(
          ...excerptWindows(v.body, units, { chars: room })[0],
        ),
      };
    } else if (force) spent += cost;
    else return null;
    return v;
  }
  let valueCheck: ReturnType<typeof valueSupport>,
    conflict = false;
  async function finish(reason: RecallResult["abstained"]) {
    // A profile card never grounds an answer by itself: without one it only joins the context tier.
    const hasEvidence = out.memories.some((x) => !profileCard(x));
    const tier = out.grounded && hasEvidence ? out.memories : out.context,
      shown = new Set(
        [...out.memories, ...out.open_questions, ...(out.context ?? [])].map(
          (x) => x.id,
        ),
      );
    for (const m of cards) {
      const v = tier && !shown.has(m.id) ? fits(view(m)) : null;
      if (v)
        tier!.push({
          ...v,
          score: 0,
          evidence: "context",
          match_legs: ["profile"],
          conflicts: [],
          denied_by: [],
          supporting: [],
        });
    }
    if (conflict) {
      out.status = "partial";
      out.conflicting_values = true;
    }
    if (valueCheck) {
      if (!out.grounded) {
        out.status = "abstained";
        out.covered = [];
        out.missing = [q];
      } else if (
        out.memories.some((m) => valueCheck?.(m.body) === "direct") &&
        !conflict
      ) {
        out.status = "grounded";
        out.covered = [q];
        out.missing = [];
      }
    }
    // Independent questions require separate evidence checks in reflect.
    if (out.grounded && questions(q).length > 1) out.status = "partial";
    if (
      out.grounded &&
      req.evidencePolicy === "answer" &&
      c.values?.resolve &&
      !req.also?.length &&
      !req.longQuery &&
      !options.baseline &&
      req.abstain !== "off" &&
      question.state === "clean"
    ) {
      const gaps = missingPremises(
        q,
        out.memories.filter((m) => !profileCard(m)),
      );
      if (gaps.length) {
        out.status = "partial";
        out.covered = (out.covered ?? []).filter((x) => x !== q);
        out.missing = unique([...(out.missing ?? []), ...gaps]);
      }
    }
    out.abstained = reason;
    explain.gate.abstained = reason;
    if (options.unseen) return out;
    const k = day(time),
      kept = [...out.memories, ...out.open_questions];
    const data = Object.entries(legs).map(([l, v]) => [
      l,
      v.length,
      kept.filter((r) => r.match_legs.includes(l)).length,
    ]);
    const writeUsage = db.batch([
      stmt(
        "usage.search",
        sql`INSERT INTO sp_budget(day,search_total,search_empty,search_abstained,search_fallback) VALUES(${k},1,${+!kept.length},${+!!reason},${+Object.values(out.degraded).some(Boolean)}) ON CONFLICT(day) DO UPDATE SET search_total=search_total+1,search_empty=search_empty+excluded.search_empty,search_abstained=search_abstained+excluded.search_abstained,search_fallback=search_fallback+excluded.search_fallback`,
      ),
      stmt(
        "usage.legs",
        sql`INSERT INTO sp_leg_stats(day,leg,found,kept) SELECT ${k},value->>0,value->>1,value->>2 FROM json_each(${JSON.stringify(data)}) WHERE 1 ON CONFLICT(day,leg) DO UPDATE SET found=found+excluded.found,kept=kept+excluded.kept`,
      ),
      stmt(
        "usage.retrieved",
        sql`INSERT INTO sp_usage(target_type,target_id,day,event,count) SELECT 'memory',value,${k},'retrieved',1 FROM json_each(${JSON.stringify(kept.flatMap((x) => [x.id, ...(x.frame?.chunks ?? []).flatMap((y) => (y.evidence ? [y.id] : []))]))}) WHERE 1 ON CONFLICT DO UPDATE SET count=count+1`,
      ),
    ]);
    if (d.waitUntil) d.waitUntil(writeUsage.catch(() => {}));
    else await writeUsage;
    explain.d1_round_trips++;
    explain.timings.push({
      stage: "total",
      ms: globalThis.performance.now() - start,
    });
    return out;
  }
  // A held question still searches D1. Only the models and the external copy never see it.
  const outside = req.longQuery
    ? !compiledPlan.held
    : question.state !== "held";
  if (!outside) {
    out.degraded.privacy_hold = true;
    // Without the dictionary nothing can be checked, so nothing is searched either.
    if (!q.trim() || compiledPlan.held) return finish("privacy_hold");
  }
  if (!q.trim()) return finish("no_candidates");
  const plan = tagPlan(
    d,
    p,
    names,
    req.filter,
    req.focus === "named",
    req.scope,
  );
  const units = unique([...terms.ident, ...terms.body]);
  const scopeKeys = keys(p).filter((x) => !req.scope || req.scope.includes(x));
  const order = req.scope
    ? [...scopeKeys].sort(
        (a, b) => req.scope!.indexOf(a) - req.scope!.indexOf(b),
      )
    : scopeKeys;
  const until = asOf === null ? time : Math.min(asOf, time);
  // What the user asked for once and for all comes with every recall, whatever the question.
  const standing =
    req.standing === false ||
    req.filter !== undefined ||
    d.config?.standing?.enabled === false ||
    !scopeKeys.length
      ? []
      : standingStatements(d, p, scopeKeys, time, until);
  const history =
    (req.history === false && !d.config?.values?.resolve) ||
    (!!req.filter &&
      Object.keys(req.filter).some((k) => !["kinds", "where"].includes(k))) ||
    d.config?.values?.enabled === false ||
    !scopeKeys.length
      ? []
      : historyStatements(d, p, scopeKeys, time, until, asked, req.filter);
  const timeline =
    req.timeline === false ||
    req.filter !== undefined ||
    d.config?.topics?.enabled === false ||
    !scopeKeys.length
      ? []
      : timelineStatements(d, p, scopeKeys, time, until, asked, req.timeline);
  const base = [
    settingsStatement(),
    stmt(
      "scope.count",
      sql`SELECT sum(approved_count) n,(SELECT sum(approved_count) FROM sp_scopes) total FROM sp_scopes WHERE scope_key IN ${ids(scopeKeys)}`,
    ),
    stmt(
      "scope.stats",
      sql`SELECT coalesce(sum(docs),0) docs,coalesce(sum(tokens),0) tokens,coalesce(sum(sources),0) sources FROM sp_scope_stats WHERE scope_key IN ${ids(scopeKeys)}`,
    ),
    // A scope without a vector cannot answer the dense leg, so it neither costs an embedding nor a partition.
    stmt(
      "recall.vector_scopes",
      sql`SELECT k.value k FROM json_each(${JSON.stringify(d.embedder && d.vectors && outside ? order : [])}) k WHERE EXISTS(SELECT 1 FROM sp_memories m WHERE m.scope_key=k.value AND m.vector_id IS NOT NULL AND m.status='approved') LIMIT 100`,
    ),
    ...plan.statements,
    ...standing,
    ...history,
    ...timeline,
  ];
  const standingAt = 4 + plan.statements.length,
    historyAt = standingAt + standing.length,
    timelineAt = historyAt + history.length;
  // "絵はどこ" leaves one short noun, which the index holds only at the start of longer terms. It is written "絵*".
  const openers = unique(
    wordings.flatMap((x) =>
      x.body.length || x.ident.length ? [] : x.starts.slice(0, 4),
    ),
  );
  const stats = stmt(
    "terms.df",
    openers.length
      ? sql`SELECT term,doc FROM sp_memory_fts_vocab WHERE term IN ${ids(units)} UNION ALL SELECT k.value||'*',sum(v.doc) FROM json_each(${JSON.stringify(openers)}) k CROSS JOIN sp_memory_fts_vocab v WHERE v.term>=k.value AND v.term<k.value||char(1114111) GROUP BY k.value LIMIT 300`
      : sql`SELECT term,doc FROM sp_memory_fts_vocab WHERE term IN ${ids(units)} LIMIT 300`,
  );
  let batch;
  try {
    batch = await db.batch(
      d.config?.fts5vocab === false ? base : [...base, stats],
    );
  } catch (error) {
    if (!String(error).includes("sp_memory_fts_vocab")) throw error;
    batch = await db.batch(base);
  }
  explain.d1_round_trips++;
  const s = unpack(batch[0].rows[0] as SettingsRow, d);
  let c = s.config;
  const n = Number((batch[1].rows[0] as { n: number }).n) || 1,
    scopeStats = (batch[2].rows[0] as {
      docs: number;
      tokens: number;
      sources: number;
    }) ?? { docs: 0, tokens: 0, sources: 0 };
  const vectored = new Set((batch[3].rows as { k: string }[]).map((x) => x.k));
  const tags = plan.resolve(batch.slice(4, standingAt).map((x) => x.rows));
  explain.tags = tags.info;
  if (standing.length && c.standing?.enabled !== false) {
    const { items, tokens, omitted } = standingItems(
      p,
      batch[standingAt].rows as StandingFound[],
      batch[standingAt + 1].rows as StandingFound[],
      asked,
      standingBudget(c.standing, cap),
    );
    if (items.length) {
      out.standing = items;
      if (omitted) out.standing_omitted = omitted;
      spent = tokens;
    }
  }
  const outdated = new Map<number, number>();
  if (history.length && c.values?.enabled) {
    const {
      items,
      tokens,
      omitted,
      stale,
      conflict: hasConflict,
    } = historyItems(
      p,
      batch[historyAt].rows as Said[],
      asked,
      historyBudget(c.values, cap),
    );
    if (
      c.values.resolve &&
      !intent.history &&
      !req.include?.superseded &&
      !req.include?.historical &&
      !intent.window &&
      !/(?:経緯|変遷|以前|変更前|元の|最初|昔|履歴|時系列|過去|前は|originally|previous|before|history|formerly|timeline|used to)/iu.test(
        q,
      )
    )
      for (const [id, version] of stale) outdated.set(id, version);
    conflict = hasConflict;
    if (outdated.size) out.current_value_filter = true;
    if (req.history !== false) {
      if (items.length) out.history = items;
      if (omitted) out.history_omitted = omitted;
      spent += tokens;
    }
  }
  if (timeline.length && c.topics?.enabled) {
    const { items, omitted } = timelineItems(
      p,
      batch[timelineAt].rows as Said[],
      asked,
      timelineBudget(c.topics, cap),
    );
    if (items.length) {
      const whole = asksWhole(asked);
      if (whole) explain.d1_round_trips++;
      out.timeline = whole
        ? await withReplies(d, p, items, time, until)
        : items;
      if (omitted) out.timeline_omitted = omitted;
      spent += timelineCost(out.timeline);
    }
  }
  const fallback = async () => {
    if (
      (req.filter?.narrow?.length || req.filter?.narrow_any?.length) &&
      req.filter?.fallback?.widen
    ) {
      const result = await recall(
        d,
        p,
        {
          ...req,
          filter: { ...req.filter, narrow: [], narrow_any: [] },
          abstain: "calibrated",
        },
        options,
      );
      result.memories = result.memories.filter(
        (x) =>
          x.score >= (req.filter?.fallback?.minScore ?? 0) || profileCard(x),
      );
      result.grounded = result.memories.some((x) => !profileCard(x));
      if (!result.grounded) {
        const moved = result.memories.filter(profileCard);
        result.memories = result.memories.filter((x) => !profileCard(x));
        if (req.fill && moved.length) {
          const seen = new Set((result.context ?? []).map((x) => x.id));
          result.context = [
            ...(result.context ?? []),
            ...moved.filter((x) => !seen.has(x.id)),
          ];
        }
        result.abstained = "gate";
        if (result.explain) result.explain.gate.abstained = "gate";
        result.match_confidence = "none";
        result.independent_evidence_count = 0;
      }
      return result;
    }
    return finish("no_tag_match");
  };
  if (tags.empty) return fallback();
  const df = new Map(
    ((batch[base.length]?.rows ?? []) as { term: string; doc: number }[]).map(
      (x) => [x.term, x.doc],
    ),
  );
  const japanese = isJapanese(req.query);
  const hasIdf = n >= 4 && !!batch[base.length] && c.fts5vocab;
  const gateV2 =
    hasIdf &&
    scopeStats.docs > 0 &&
    scopeStats.docs >= Math.ceil(n / 2) &&
    !options.baseline;
  const weight = (u: string) => (hasIdf ? idf(n, df.get(u) ?? 0) : 1);
  const pick = (words: string[]) => {
    const a = words.filter((u) => (df.get(u) ?? 0) <= n / 2);
    // A word no memory holds matches nothing, so it only gets the room the others leave.
    const absent = (u: string) => Number(hasIdf && !df.get(u));
    return (a.length >= 2 ? a : words)
      .sort((x, y) => absent(x) - absent(y) || weight(y) - weight(x))
      .slice(0, 12);
  };
  // Every word that some memory holds, so a question is matched on all of it and not on its rarest few.
  const known = terms.body.filter((u) => (df.get(u) ?? 0) > 0),
    telling = known.filter((u) => (df.get(u) ?? 0) <= n / 2),
    wide = (
      telling.length >= 2 ? telling : known.length ? known : terms.body
    ).slice(0, 40);
  const bodies = wordings.map((x) => pick(x.body)),
    body = unique(bodies.flat()),
    ident = pick(
      unique([...terms.ident, ...names.map((n) => n.replaceAll(" ", ""))]),
    );
  const profiled = gateV2
    ? unique([...body, ...terms.ident]).filter(
        (u) => (df.get(u) ?? 0) <= PROFILE_DF_CAP,
      )
    : [];
  // An automatic write hides what it replaces only from readers of the present. History shows both.
  const coverAt =
      asOf ?? (intent.history || req.include?.superseded ? null : time),
    shown = (alias = "m") => visible(d, p, alias, "visible", time, coverAt),
    hiddenBy =
      coverAt === null ? sql`,${coveredBy(d, "m", time)} covered_by` : raw("");
  const lifecycleAllowed: SqlFragment[] = [];
  if (outdated.size)
    lifecycleAllowed.push(
      sql`NOT EXISTS(SELECT 1 FROM json_each(${JSON.stringify([...outdated])}) old WHERE old.value->>0=m.id AND old.value->>1=m.version)`,
    );
  if (asOf !== null)
    lifecycleAllowed.push(
      sql`(m.valid_from IS NULL OR m.valid_from<=${asOf}) AND (m.valid_until IS NULL OR m.valid_until>${asOf})`,
    );
  // A dated document can describe an earlier valid period. A statement about a
  // changing value, with no explicit validity interval, starts when it was said.
  if (asOf !== null && c.values?.resolve)
    lifecycleAllowed.push(
      sql`(m.valid_from IS NOT NULL OR coalesce(m.mentioned_at,m.created_at)<=${asOf} OR NOT EXISTS(SELECT 1 FROM sp_ledger v WHERE v.memory_id=m.id AND v.version=m.version AND v.kind='value'))`,
    );
  if (asOf === null && !intent.history) {
    if (!req.include?.historical)
      lifecycleAllowed.push(raw("m.lifecycle!='historical'"));
    if (!req.include?.superseded)
      lifecycleAllowed.push(raw("m.lifecycle!='superseded'"), holdsAt(time));
  }
  const allowed = [
    shown(),
    scopeClause(req.scope),
    clean,
    tags.predicate,
    // A nightly card repeats its members, so it answers only where a reader asks for cards.
    raw("NOT (m.origin='dream' AND m.authority='observed')"),
    ...lifecycleAllowed,
  ];
  const window = intent.window,
    from = window?.from ?? -8640000000000000,
    to = window?.to ?? 8640000000000000;
  if (intent.hard && window && !options.soft)
    allowed.push(
      sql`coalesce(m.occurred_end,m.occurred_start,m.mentioned_at)>=${from} AND coalesce(m.occurred_start,m.mentioned_at)<${to}`,
    );
  const where = and(...allowed);
  const queries: Statement[] = [];
  function add(leg: string, st: SqlFragment) {
    queries.push(stmt("leg." + leg, st, "visible"));
  }
  const dense = !!(
      s.vector_enabled &&
      outside &&
      d.embedder &&
      d.vectors &&
      vectored.size
    ),
    agent = !!(outside && s.agent_memory_enabled && d.agentMemory);
  // The dense leg waits for the lexical legs, which may already hold an unambiguous answer.
  const lazy =
    dense &&
    !!c.vector?.lazyDense &&
    !window &&
    !intent.history &&
    asOf === null &&
    req.focus !== "open" &&
    !NEGATION.test(req.query);
  const totalApproved = Number(
    (batch[1].rows[0] as { total?: number }).total ?? n,
  );
  const unread = Math.min(
    Math.max(0, totalApproved - n),
    unique([...body, ...ident, ...profiled]).reduce(
      (a, u) => a + (df.get(u) ?? 0),
      0,
    ),
  );
  const legacyReads = !!c.runtime?.legacyReads || unread + c.gate.listK > 120;
  for (const [leg, ft] of [
    ["ident", match("ident_tokens", ident)],
    ...unique(bodies.map((x) => match("body_tokens", x, true))).map((x) => [
      "body_strict",
      x,
    ]),
    ["body_loose", match("body_tokens", wide, false, starts)],
  ])
    // `ORDER BY f.rank` walks the matches best first and stops at the limit. `bm25()` in its place reads every match.
    if (ft)
      add(
        leg!,
        sql`SELECT m.id,-f.rank score${raw(lazy || japanese === null ? ",f.ident_tokens,f.body_tokens" : "")} FROM sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH ${ft} AND ${where} ORDER BY f.rank LIMIT ${c.gate.listK}`,
      );
  if (Object.keys(tags.weights).length)
    add(
      "tag",
      sql`SELECT m.id,max(w.value*iif(t.role='alias',0.85,1.0)) score FROM json_each(${JSON.stringify(tags.weights)}) w CROSS JOIN sp_memory_tags t ON t.vocab_id=CAST(w.key AS INTEGER) CROSS JOIN sp_memories m ON m.id=t.memory_id WHERE ${where} GROUP BY m.id ORDER BY score DESC LIMIT ${c.gate.listK}`,
    );
  if (window) {
    const width = Math.max(86400000, to - from);
    for (const col of ["occurred_start", "mentioned_at"]) {
      const axis = raw("m." + col);
      add(
        "temporal",
        sql`SELECT m.id,1.0/(1.0+max(0,${from}-${axis},${axis}-${to})*1.0/${width}) score FROM sp_memories m WHERE m.scope_key IN ${ids(scopeKeys)} AND ${axis} BETWEEN ${from - width} AND ${to + width} AND ${where} ORDER BY score DESC LIMIT ${c.gate.listK}`,
      );
    }
  }
  const mode = req.rerank ?? s.rerank_mode,
    rerank = !!(
      outside &&
      d.reranker &&
      mode !== "off" &&
      time >= (s.rerank_paused_until ?? 0)
    );
  // The reranker's tokens are reserved only when it runs, from what is actually sent.
  const upfront = Number(dense && !lazy) + Number(rerank) + Number(agent);
  const budget =
    upfront > 0 && (await reserve(db, s, time, true, asked.length, upfront));
  if (upfront > 0) {
    explain.d1_round_trips++;
    if (!budget) {
      out.degraded.dense = dense && !lazy;
      out.degraded.rerank = rerank;
      out.degraded.agent_memory = agent;
    }
  }
  // Agent Memory reads every scope; the dense leg only scopes that hold a vector. Coarse partitions are shared.
  const spread = (all: boolean) =>
    unique(
      order
        .filter((x) => all || vectored.has(x))
        .map((x) => d.scope.partitionOf(x)),
    );
  const reach = spread(agent).length;
  if ((dense || agent) && reach > c.select.partitions) {
    out.degraded.dense_partitions = true;
    out.skipped_partitions = reach - c.select.partitions;
  }
  type Found = { id: string; score: number }[];
  const legOf = (name: string, records: Found) =>
    stmt(
      "leg." + name,
      sql`SELECT m.id,j.value->>'score' score FROM json_each(${JSON.stringify(records)}) j CROSS JOIN sp_memories m ON m.${raw(name === "dense" ? "vector_id" : "external_memory_id")}=j.value->>'id' WHERE ${where} ORDER BY score DESC LIMIT ${c.gate.listK}`,
      "visible",
    );
  const remote = async (
    name: "dense" | "agent_memory",
    run: (partitions: string[]) => Promise<Found>,
  ) => {
    try {
      return legOf(
        name,
        await run(
          spread(name === "agent_memory").slice(0, c.select.partitions),
        ),
      );
    } catch {
      out.degraded[name] = true;
      return null;
    }
  };
  const vectorLeg = async (partitions: string[]) => {
    const vs = await d.embedder!.embed(
      sections.length ? sections : [q, ...also],
      "query",
    );
    const seen = new Set<string>();
    return (
      await Promise.all(
        vs.flatMap((v) =>
          partitions.map((partition) =>
            d.vectors!.query(v, { partition, topK: c.gate.listK }),
          ),
        ),
      )
    )
      .flat()
      .sort((a, b) => b.score - a.score)
      .filter((x) => !seen.has(x.id) && seen.add(x.id))
      .slice(0, c.gate.listK);
  };
  const agentLeg = async (partitions: string[]) =>
    (
      await Promise.all(
        partitions.map((partition) =>
          d.agentMemory!.search(q, { partition, topK: 30 }),
        ),
      )
    )
      .flat()
      .map((x, i) => ({ ...x, score: 1 / (i + 1) }));
  mark("resolve");
  const readable = and(shown(), scopeClause(req.scope), clean);
  // The unit counts come back while the query is embedded; IMPRINT then ranks inside D1.
  const [found, unitRows] = await Promise.all([
    Promise.all([
      dense && budget && !lazy ? remote("dense", vectorLeg) : null,
      agent && budget ? remote("agent_memory", agentLeg) : null,
    ]),
    legacyReads && profiled.length
      ? db
          .batch([profileDf(profiled, readable, PROFILE_ROW_LIMIT)])
          .then(([r]) => r.rows as UnitDf[])
      : [],
  ]);
  if (legacyReads && profiled.length) explain.d1_round_trips++;
  for (const x of found) if (x) queries.push(x);
  // Counts cut at the row limit are short, so IMPRINT and the unit counts sit this query out.
  const useProfileDf =
    legacyReads && unitRows.reduce((a, x) => a + x.docs, 0) < PROFILE_ROW_LIMIT;
  const IMPRINT_CAP = 200;
  let impUnits: string[] = [];
  // IMPRINT ignores tag, lifecycle-as-of and hard time filters, so it only ranks when none applies.
  const imprintAllowed =
    tags.predicate.sql === "1" &&
    asOf === null &&
    !(intent.hard && window && !options.soft);
  if (imprintAllowed) {
    if (legacyReads) {
      if (unitRows.length && useProfileDf)
        queries.push(
          imprintQuery(profiled, unitRows, scopeStats, where, c.gate.listK),
        );
    } else if (profiled.length) {
      impUnits = (() => {
        if (!hasIdf || df.size === 0) return profiled.slice(0, 8);
        const dfCap = Math.min(
          300,
          Math.max(200, Math.floor(scopeStats.docs * 0.08)),
        );
        const sorted = profiled
          .filter((u) => {
            const d = df.get(u) ?? 0;
            return d > 0 && d <= dfCap;
          })
          .sort((a, b) => (df.get(a) ?? 0) - (df.get(b) ?? 0));
        let cum = 0;
        return sorted.filter((u, idx) => {
          const d = df.get(u) ?? 0;
          if (idx > 0 && cum + d > IMPRINT_CAP) return false;
          cum += d;
          return true;
        });
      })();
      if (impUnits.length > 0)
        queries.push(imprintRowsQuery(impUnits, where, IMPRINT_CAP));
    }
  }
  const cardAt = asOf ?? time;
  if (req.includeProfile === true) {
    const cardFilter = and(
      visible(d, p, "m", "visible", time, cardAt),
      scopeClause(req.scope),
      clean,
    );
    for (const norm of ["profile", "timeline"] as const)
      queries.push(
        stmt(
          "recall.profile_cards",
          sql`SELECT ${columns} FROM sp_tag_vocab v CROSS JOIN sp_memory_tags t ON t.vocab_id=v.id CROSS JOIN sp_memories m ON m.id=t.memory_id WHERE v.key='card' AND v.norm=${norm} AND v.scope_key IN ${ids(scopeKeys)} AND m.kind='card' AND m.lifecycle='current' AND (m.valid_from IS NULL OR m.valid_from<=${cardAt}) AND (m.valid_until IS NULL OR m.valid_until>${cardAt}) AND ${cardFilter} GROUP BY m.id ORDER BY m.updated_at DESC,m.id DESC LIMIT 1`,
          "visible",
        ),
      );
  }
  type Tokens = { ident_tokens?: string; body_tokens?: string };
  const lexical = new Map<number, Tokens>();
  const collect = (name: string, rows: (Hit & Tokens)[]) => {
    // Only the owner sees raw word statistics across the store. A scoped
    // threshold uses rank among visible results, never a global BM25 value.
    if (name === "dense" && req.minScores?.semantic != null) {
      const floor = req.minScores.semantic;
      rows = rows.filter((x) => x.score >= floor);
    } else if (
      ["body_strict", "body_loose", "ident"].includes(name) &&
      req.minScores?.keyword != null
    ) {
      const floor = req.minScores.keyword;
      rows = rows.filter((_, i) => 1 / (i + 1) >= floor);
    }
    const hits = [
      ...(legs[name] ?? []),
      ...rows.map(({ id, score, ...words }) => {
        if (words.body_tokens !== undefined) lexical.set(id, words);
        return { id, score };
      }),
    ].sort((a, b) => b.score - a.score);
    legs[name] = hits.filter(
      (x, i) => hits.findIndex((y) => y.id === x.id) === i,
    );
  };
  const lex = await db.batch(queries);
  mark("retrieve");
  explain.d1_round_trips++;
  cards = [];
  const cardSeen = new Set<number>();
  const combinedDocs = new Map<string, number>();
  let imprintTruncated = false;
  for (const [i, r] of lex.entries()) {
    if (queries[i].name === "recall.profile_cards") {
      for (const row of r.rows as Row[])
        if (!cardSeen.has(row.id)) {
          cardSeen.add(row.id);
          cards.push(row);
        }
    } else if (queries[i].name === "recall.imprint") {
      if (legacyReads) legs.imprint = r.rows as Hit[];
      else {
        const rows = r.rows as ProfileRow[];
        imprintTruncated = rows.length >= IMPRINT_CAP;
        if (!imprintTruncated) {
          legs.imprint = imprintLeg(rows, scopeStats, c.gate.listK);
          for (const row of rows)
            combinedDocs.set(
              impUnits[row.k],
              (combinedDocs.get(impUnits[row.k]) ?? 0) + 1,
            );
        }
      }
    } else collect(queries[i].name.slice(4), r.rows as Hit[]);
  }
  const useCombinedDf =
    !legacyReads && impUnits.length > 0 && !imprintTruncated;
  const activeDf = legacyReads ? useProfileDf : useCombinedDf;
  const unitDocs = new Map(
      useProfileDf
        ? unitRows.map((x) => [profiled[x.k], x.docs])
        : useCombinedDf
          ? combinedDocs
          : [],
    ),
    profiledSet = new Set(
      legacyReads ? profiled : useCombinedDf ? impUnits : [],
    );
  const avgTokens = Math.max(
    1,
    scopeStats.tokens / Math.max(1, scopeStats.docs),
  );
  const unitDf = (u: string) =>
    unitDocs.get(u) ??
    (activeDf && profiledSet.has(u)
      ? 0
      : Math.min(scopeStats.docs, df.get(u) ?? scopeStats.docs));
  const scored = unique([...body, ...terms.ident]);
  const told = new Set<string>();
  const asks = wordings.flatMap((w, i) => {
    const units = unique([...bodies[i], ...w.ident]),
      keys = units.length ? units : w.starts.slice(0, 4).map((x) => x + "*"),
      same = [...keys].sort().join(" ");
    // A wording with no words of its own, or the same ones again, is not another reading of the question.
    if (i && (!same || told.has(same))) return [];
    told.add(same);
    const weights = new Map(
      keys.map((u) => [u, weight(u) * (w.ident.includes(u) ? 2 : 1)]),
    );
    return [
      {
        weights,
        sum: [...weights.values()].reduce((a, b) => a + b, 0) || 1,
        lone:
          weights.size === 1 ||
          (w.body.length === 1 && w.ident.length > 0 && w.names.length <= 1),
      },
    ];
  });
  const weights = new Map(
      asks.flatMap((x) =>
        [...x.weights].map(([u, v]) => [u.replace(/\*$/, ""), v]),
      ),
    ),
    timeOnly = !asks[0]!.weights.size;
  /** How much of the question a memory holds in each wording, and how likely that is by chance. The best fit comes with it. */
  const measure = (m: Tokens) => {
    const words = new Set((m.ident_tokens + " " + m.body_tokens).split(" ")),
      holds = (u: string) =>
        u.endsWith("*")
          ? [...words].some((w) => w.startsWith(u.slice(0, -1)))
          : words.has(u),
      length =
        Math.max(1, countTokens(m.ident_tokens) + countTokens(m.body_tokens)) /
        avgTokens;
    const readings = asks.map((ask, i) => {
      const shared = [...ask.weights.keys()].filter(holds);
      return {
        ask,
        shared,
        cov: shared.reduce((a, u) => a + ask.weights.get(u)!, 0) / ask.sum,
        // Each other wording is one more try at a lucky match. The question itself is judged as if it came alone.
        lnE:
          lnChance(shared, unitDf, scopeStats.docs, length) +
          (i ? Math.log(asks.length) : 0),
      };
    });
    const [best] = [...readings].sort((a, b) => a.lnE - b.lnE || b.cov - a.cov);
    // Another wording may fit better. That does not undo that the memory holds every word of the question.
    const full = Math.max(readings[0]!.cov, best!.cov) >= 0.95;
    return { words, readings, full, ...best! };
  };
  // A match far rarer than chance with a clear lead over the next one leaves dense nothing to add.
  const settled = () => {
    const [a, b] = [...lexical.values()]
      .map(measure)
      .sort((x, y) => x.lnE - y.lnE);
    return (
      gateV2 &&
      !!a &&
      a.lnE <= -8 &&
      a.cov >= 0.9 &&
      (b?.lnE ?? Infinity) - a.lnE >= 3
    );
  };
  if (lazy && !settled()) {
    if (!hasDeadlineRoom()) {
      out.degraded.dense = true;
    } else {
      const denseBudget = await reserve(db, s, time, true, asked.length, 1);
      explain.d1_round_trips++;
      if (!denseBudget) out.degraded.dense = true;
      else {
        const leg = await remote("dense", vectorLeg);
        if (leg) {
          collect("dense", (await db.batch([leg]))[0].rows as Hit[]);
          explain.d1_round_trips++;
        }
      }
    }
  }
  // What the records that hold its words are written in tells a question without kana from a Chinese one. A record that
  // only shares a Latin name with it says nothing about that.
  let language =
    (japanese ??
    mostlyJapanese(
      [...lexical.values()]
        .map((x) => x.body_tokens ?? "")
        .filter(holdsHan(wordings[0]!)),
    ))
      ? "ja"
      : null;
  explain.query.language = language;
  if (language) c = inLanguage(c, language, d.reranker?.model);
  const passageProfile =
    language && budget && rerank && gateV2 && legs.dense?.length
      ? passageSettings(c, language, d)
      : undefined;
  if (passageProfile) c = passageProfile;
  // Calibrated constants are logits; a reranker that does not declare its scale only reorders.
  const cal = d.reranker?.scale
    ? (c.calibration[calibrationKey(d.reranker.model)] as
        Partial<Record<string, number>> | undefined)
    : undefined;
  if (cal)
    c.gate = {
      ...c.gate,
      logitAccept: cal.accept ?? null,
      logitFloor: cal.floor ?? null,
      logitMargin: cal.margin ?? c.gate.logitMargin,
      logitWeak: cal.weak ?? c.gate.logitWeak,
      logitBand: cal.band ?? c.gate.logitBand,
      logitNear: cal.near ?? c.gate.logitNear,
    };
  const gap = classifyDense(
    (legs.dense ?? []).map((x) => x.score),
    n,
    c.gate,
  );
  explain.gate = {
    regime: gap.regime,
    n,
    list_k: legs.dense?.length ?? 0,
    sigma: gap.sigma,
    strong_prefix: gap.strong,
    logit_accept: c.gate.logitAccept,
    logit_floor: c.gate.logitFloor,
    abstained: null,
  };
  if (options.baseline) {
    delete legs.tag;
    if (!terms.ident.length) delete legs.ident;
  }
  const pre = fuse(legs, c);
  const rescue = new Map<number, number>();
  const seeds = pre
    .filter((x) =>
      x.legs.some(
        (l) =>
          l.leg === "tag" ||
          l.leg === "body_strict" ||
          (l.leg === "dense" && l.rank <= (gap.strong || c.graph.denseSeeds)),
      ),
    )
    .slice(0, 12);
  if (seeds.length && !options.baseline && c.graph.T) {
    try {
      const graph = await expand(
        d,
        p,
        seeds,
        [...terms.ident, ...names],
        scopeKeys,
        n,
        c.graph,
        explain.graph,
        c.knn?.enabled !== false,
        legacyReads,
      );
      legs.graph = graph.hits;
      graph.rescue.forEach((v, k) => rescue.set(k, v));
      explain.d1_round_trips++;
    } catch {
      out.degraded.graph = true;
    }
  }
  mark("graph");
  const arms = ARMS.filter((l) => legs[l]?.length),
    perLeg = c.interleave?.enabled ? (c.interleave.perLeg ?? 2) : 0;
  const fused = fuse(legs, c),
    ranked = perLeg
      ? interleaveTop(
          fused,
          arms,
          perLeg,
          c.select.pool,
          passageProfile ? Math.floor(c.select.pool * 0.8) : 0,
        )
      : fused.slice(0, c.select.pool);
  if (!ranked.length && intent.hard && window && !options.soft)
    return recall(d, p, req, { ...options, soft: true });
  if (!ranked.length)
    return req.filter?.narrow?.length ||
      (req.filter?.narrow_any?.length && req.filter.fallback?.widen)
      ? fallback()
      : finish("no_candidates");
  const rankedIds = JSON.stringify(ranked.map((x) => x.id)),
    pool = ids(ranked.map((x) => x.id));
  const dd = { ...defaults.rerank.drilldown!, ...c.rerank.drilldown },
    hasMultiChunk =
      legacyReads ||
      !(
        scopeStats.docs > 0 &&
        scopeStats.docs >= n &&
        scopeStats.docs === scopeStats.sources
      ),
    drill =
      (req.drilldown ?? !passageProfile) &&
      dd.enabled !== false &&
      hasMultiChunk;
  const [detail, relations, deep] = await db.batch([
    stmt(
      "recall.recheck",
      legacyReads
        ? sql`SELECT ${columns}${hiddenBy},f.ident_tokens,f.body_tokens FROM sp_memories m LEFT JOIN sp_memory_fts f ON f.rowid=m.id WHERE m.id IN ${pool} AND ${where} LIMIT 60`
        : sql`SELECT ${columns}${hiddenBy},f.ident_tokens,f.body_tokens FROM json_each(${rankedIds}) j CROSS JOIN sp_memories m ON m.id=j.value LEFT JOIN sp_memory_fts f ON f.rowid=m.id WHERE ${where} LIMIT 60`,
      "visible",
    ),
    stmt(
      "recall.companions",
      sql`SELECT e.src_id a,e.dst_id b,e.relation FROM sp_edges e CROSS JOIN sp_memories ma ON ma.id=e.src_id CROSS JOIN sp_memories mb ON mb.id=e.dst_id WHERE (e.src_id IN ${pool} OR e.dst_id IN ${pool}) AND e.state='accepted' AND ${c.knn?.enabled === false ? raw("e.origin<>'semantic_knn'") : raw("1")} AND (e.src_version IS NULL OR e.src_version=ma.version) AND (e.dst_version IS NULL OR e.dst_version=mb.version) AND ${shown("ma")} AND ${shown("mb")} LIMIT 300`,
      "visible",
    ),
    // The other chunks of the best sources, so a passage the legs missed can still reach the reranker.
    ...(drill
      ? [
          stmt(
            "recall.drilldown",
            sql`SELECT ${columns}${hiddenBy},f.ident_tokens,f.body_tokens,j.aid FROM (SELECT a.value aid,m.scope_key k,m.source_ref r,m.source_seq q,min(a.key) o FROM json_each(${rankedIds}) a CROSS JOIN sp_memories m ON m.id=a.value WHERE m.source_ref IS NOT NULL AND ${where} GROUP BY m.scope_key,m.source_ref ORDER BY o LIMIT ${dd.topSources}) j CROSS JOIN sp_memories m ON m.scope_key=j.k AND m.source_ref=j.r LEFT JOIN sp_memory_fts f ON f.rowid=m.id WHERE m.source_ref IS NOT NULL AND m.origin<>'ai' AND (j.q IS NULL OR m.source_seq BETWEEN j.q-32 AND j.q+32) AND m.id NOT IN ${pool} AND ${where} ORDER BY (SELECT count(*) FROM json_each(${JSON.stringify(scored)}) u WHERE instr(' '||f.ident_tokens||' '||f.body_tokens||' ',' '||u.value||' ')>0) DESC,abs(coalesce(m.source_seq,0)-coalesce(j.q,0)),m.id LIMIT ${dd.maxExtra}`,
            "visible",
          ),
        ]
      : []),
  ]);
  explain.d1_round_trips++;
  const rows = new Map((detail.rows as Row[]).map((x) => [x.id, x]));
  let rescued = 0;
  const fallbackRule = new Map<number, (typeof ranked)[number]["rule"]>();
  const build = (x: Detail) => {
    const m = rows.get(x.id);
    if (!m) return [];
    const { words, shared, cov, full, ask, lnE: chance, readings } = measure(m);
    const leg = (l: string) => x.legs.find((y) => y.leg === l);
    const rank = leg("dense")?.rank ?? Infinity,
      moderate = rank <= gap.moderate;
    /** The strongest rule any one wording meets. What several of them hold together proves nothing. */
    const nonTag = (): "R2" | "R3" | "R4" | "R5" | null => {
      const met = readings.map(({ ask, shared, cov, lnE }) => {
        const alone = ask.lone && !!leg("ident") && cov === 1,
          byTime = timeOnly && !!leg("temporal");
        if (gateV2)
          return admit({
            tag: 0,
            lnE,
            coverage: cov,
            denseRank: rank,
            regime: gap.regime,
            strongPrefix: gap.strong,
            // A lone identifier names what the caller wants even when a small corpus mentions it often.
            loneIdent: alone,
            temporalOnly: byTime,
          });
        const rare = shared.filter(
          (u) =>
            (!c.gate.rareDfMax || (df.get(u) ?? 0) <= c.gate.rareDfMax) &&
            (hasIdf
              ? weight(u) >= c.gate.rareIdf
              : u.length >= 4 || /[一-龥ぁ-ん]/.test(u)),
        );
        if (
          (rare.length &&
            cov >= enoughShare(ask.weights.size) &&
            (ask.weights.size === 1 ||
              shared.length >= 2 ||
              leg("body_strict"))) ||
          alone ||
          byTime
        )
          return "R2";
        if (rank <= gap.strong) return "R3";
        if (
          rare.length &&
          (moderate ||
            (leg("ident") && rare.some((u) => terms.ident.includes(u))))
        )
          return "R4";
        return null;
      });
      for (const rule of ["R2", "R3", "R4"] as const)
        if (met.includes(rule)) return rule;
      if (
        !gateV2 &&
        rescue.has(x.id) &&
        (moderate || cov > 0 || rescue.get(x.id)! >= 2) &&
        rescued < Math.ceil(limit / 3)
      )
        return "R5";
      return null;
    };
    if (gateV2) {
      x.ln_e = Number.isFinite(chance) ? chance : null;
      const rule = nonTag();
      x.rule = (leg("tag")?.raw ?? 0) >= 0.5 ? "R1" : rule;
      if (x.rule === "R1") fallbackRule.set(x.id, rule);
    } else if (options.baseline)
      x.rule = options.baseline(
        n,
        rank,
        leg("dense")?.raw ?? 0,
        shared.length / (ask.weights.size || 1),
        !!leg("ident"),
      )
        ? "R2"
        : null;
    else if ((leg("tag")?.raw ?? 0) >= 0.5) {
      x.rule = "R1";
      fallbackRule.set(x.id, nonTag());
    } else {
      const r = nonTag();
      if (r === "R5") rescued++;
      x.rule = r;
    }
    if (isProfileCardRow(m)) {
      x.rule = null;
      fallbackRule.delete(x.id);
    }
    const floor = c.decay[m.kind] ?? 0.9,
      half =
        m.kind === "handoff"
          ? 30
          : ["card", "digest", "observation"].includes(m.kind)
            ? 90
            : 365;
    x.decay =
      floor +
      (1 - floor) *
        2 **
          (-Math.max(0, ref - (m.mentioned_at ?? m.created_at)) /
            (86400000 * half));
    x.lifecycle_factor =
      m.covered_by || m.lifecycle === "superseded"
        ? 0.5
        : m.lifecycle === "historical" && !intent.history
          ? 0.6
          : 1;
    x.score *= x.decay * x.lifecycle_factor;
    return [{ ...x, words, m, cov, full }];
  };
  const items = ranked.flatMap(build);
  // A drilled chunk inherits its source's best fused score, scaled by how much of the query it holds.
  const drilled = new Set<number>(),
    anchors = new Map(ranked.map((x) => [x.id, x.score]));
  for (const [i, m] of (
    (deep?.rows ?? []) as (Row & { aid: number })[]
  ).entries()) {
    if (view(m).injection_warning) continue;
    rows.set(m.id, m);
    drilled.add(m.id);
    for (const y of build({
      id: m.id,
      legs: [{ leg: "drilldown", rank: i + 1, raw: 0, norm: 0 }],
      rrf: 0,
      convex: 0,
      beta: c.fusion.beta,
      decay: 1,
      lifecycle_factor: 1,
      score: anchors.get(m.aid) ?? 0,
      rule: null,
      rerank_logit: null,
      excerpt_windows: [],
    }))
      items.push({ ...y, score: y.score * y.cov });
  }
  items.sort((a, b) => b.score - a.score);
  // Within narrow_any queries, exact tag matches (>= 0.85) drop fuzzy R1 claims; demoted items keep non-tag rules.
  if (req.filter?.narrow_any?.length) {
    const tagOf = (x: (typeof items)[number]) =>
      x.legs.find((y) => y.leg === "tag")?.raw ?? 0;
    const r1 = items.filter((x) => x.rule === "R1");
    if (r1.length >= 2) {
      const maxTag = Math.max(...r1.map(tagOf));
      const floor = maxTag >= 0.85 ? 0.85 : 0.9 * maxTag;
      for (const x of r1)
        if (tagOf(x) < floor) {
          const next = fallbackRule.get(x.id) ?? null;
          if (next === "R5") {
            if (rescued < Math.ceil(limit / 3)) {
              rescued++;
              x.rule = "R5";
            } else x.rule = null;
          } else x.rule = next;
        }
    }
  }
  const lnOrder = items
    .filter((x) => !drilled.has(x.id))
    .map((x) => x.ln_e)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  const lnBest = lnOrder[0] ?? Infinity;
  const lnSecond = lnOrder[1] ?? Infinity;
  const marginOf = (x: (typeof items)[number]) =>
    typeof x.ln_e === "number" && byMargin(x.ln_e, lnBest, lnSecond);
  const threads = new Map<number, string>();
  const lexicalBefore =
    sections.length && passageProfile
      ? new Map(
          items.map((x) => [x.id, { admit: x.rule === "R2", score: x.score }]),
        )
      : undefined;
  let rerankRan = false;
  // One long thread or chat may not fill the reranker's window and the answer on its own.
  const counts = new Map<string, number>(),
    perSource =
      drill && req.dedupe === "none" ? dd.perSource : c.select.perSource;
  const candidates = items.filter((x) => {
    const k = x.m.source_ref ?? "#" + x.id;
    const count = counts.get(k) ?? 0;
    counts.set(k, count + 1);
    return count < perSource;
  });
  const leading = () =>
    leadingSource(
      candidates.filter(
        (x) => !drilled.has(x.id) && !view(x.m).injection_warning,
      ),
    );
  // Reranking changes the scores, and the document that leads before it is right more often than that of the best hit.
  const opening =
    req.frame && req.maxTokens !== undefined && c.retrieval?.passages
      ? leading()
      : undefined;
  /**
   * A question names its document and then asks for something in it. Every chunk near the name looks good, so the
   * leading document is read once more for what the question asks besides the name.
   */
  const readOn = async () => {
    const sought = match("body_tokens", wide, false, starts),
      lead =
        drill && dd.within && hasIdf && sought && hasDeadlineRoom()
          ? leading()
          : undefined;
    // A conversation has no heading that names it.
    if (!lead || lead.source_ref!.startsWith("session:")) return;
    // A source written in one go has neighbouring IDs. The window keeps one that grew over months from costing a scan of
    // everything stored in between.
    const here = sql`m.scope_key=${lead.scope_key} AND m.source_ref=${lead.source_ref}`,
      whole = sql`NOT EXISTS (SELECT 1 FROM sp_memory_exchange e WHERE e.memory_id=${lead.id})`,
      [opening, more] = await db.batch([
        stmt(
          "recall.opening",
          sql`SELECT f.ident_tokens,f.body_tokens FROM sp_memories m CROSS JOIN sp_memory_fts f ON f.rowid=m.id WHERE ${here} AND m.source_seq BETWEEN 0 AND 1 AND ${whole} AND ${where} LIMIT 4`,
          "visible",
        ),
        stmt(
          "recall.within",
          sql`SELECT ${columns}${hiddenBy},f.ident_tokens,f.body_tokens FROM sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH ${sought} AND f.rowid BETWEEN max(${lead.id - 2000},(SELECT min(m.id) FROM sp_memories m WHERE ${here})) AND min(${lead.id + 2000},(SELECT max(m.id) FROM sp_memories m WHERE ${here})) AND ${here} AND ${whole} AND m.origin<>'ai' AND m.id NOT IN ${pool} AND ${where} ORDER BY f.rank LIMIT ${dd.within!}`,
          "visible",
        ),
      ]);
    explain.d1_round_trips++;
    const start = new Set(
        (opening!.rows as Tokens[]).flatMap((x) =>
          (x.ident_tokens + " " + x.body_tokens).split(" "),
        ),
      ),
      said = new Set([...terms.body, ...terms.ident]),
      names = new Set(
        [...said].filter((u) => start.has(u) && weight(u) >= c.gate.rareIdf),
      ),
      question = [q, ...also]
        .map((x) => withoutNames(x, said, names))
        .join("\n"),
      words = new Map(
        [...said].filter((u) => !names.has(u)).map((u) => [u, weight(u)]),
      );
    // Next to nothing is left of a question that asks for the document itself.
    const asksMore =
      terms.body.filter(
        (u) =>
          words.has(u) &&
          (df.get(u) ?? 0) > 0 &&
          weight(u) >= c.gate.rareIdf &&
          !terms.body.some((x) => x !== u && u.startsWith(x)),
      ).length >= 2;
    if (!names.size || !asksMore) return;
    // What the limit for one source kept from the first reading is read here, but keeps no place it was not given.
    const first = new Set(candidates),
      left = dd.leftOver
        ? items.filter((x) => !first.has(x)).map((x) => ({ ...x, rule: null }))
        : [];
    const chunks = [...candidates, ...left].filter(
      (x) =>
        x.m.scope_key === lead.scope_key &&
        x.m.source_ref === lead.source_ref &&
        !view(x.m).injection_warning,
    );
    for (const [i, m] of (more!.rows as Row[]).entries()) {
      if (rows.has(m.id) || view(m).injection_warning) continue;
      rows.set(m.id, m);
      chunks.push(
        ...build({
          id: m.id,
          legs: [{ leg: "drilldown", rank: i + 1, raw: 0, norm: 0 }],
          rrf: 0,
          convex: 0,
          beta: c.fusion.beta,
          decay: 1,
          lifecycle_factor: 1,
          score: 0,
          rule: null,
          rerank_logit: null,
          excerpt_windows: [],
        }).map((x) => ({ ...x, rule: null })),
      );
    }
    // The name of the document is all over it, so only the other words tell its chunks apart.
    const held = dd.words
      ? (dd.wordScore === "coverage" ? coverScores : wordScores)(
          chunks.map((x) => ({ id: x.id, tokens: x.m.body_tokens ?? "" })),
          words,
        )
      : null;
    if (held)
      chunks.sort((a, b) => held.get(b.id)! - held.get(a.id)! || a.id - b.id);
    return { chunks, question, words, held };
  };
  const byScore = (a: { score: number }, b: { score: number }) =>
      b.score - a.score,
    /** The reranker read it and found nothing in it. */
    tooLow = (x: (typeof candidates)[number]) =>
      !(lexicalBefore && threads.has(x.id)) &&
      !!cal &&
      c.gate.logitFloor !== null &&
      x.rerank_logit !== null &&
      x.rerank_logit < c.gate.logitFloor - 1e-6;
  const writerOf = (m: Row) =>
      JSON.stringify([
        m.scope_key,
        m.source_ref ?? "#" + m.id,
        m.proposed_by,
        m.authority === "observed" ? 1 : 0,
      ]),
    asideOf = (m: Row) =>
      asOf !== null && m.valid_from !== null && m.valid_from > asOf
        ? "scheduled"
        : m.lifecycle === "open_question" || inferStance(m.body, m) === "open"
          ? "open"
          : "";
  /**
   * What surrounds the passages the judge reads. `openings` holds how each document begins, which is where most say what
   * they are, as its own writer put it. A conversation has no such opening; `exchanges` tells which of its exchanges a
   * turn belongs to when the answer is laid out by exchange.
   */
  const settingOf = async (list: Row[], chars: number) => {
    const docs = unique(
        list
          .filter(
            (m) =>
              chars > 0 &&
              m.source_seq !== null &&
              m.source_ref &&
              !m.source_ref.startsWith("session:"),
          )
          .map(writerOf),
      ),
      openings = new Map<string, string>(),
      exchanges = new Map<number, string>(),
      asks = [
        ...(docs.length
          ? [
              stmt(
                "recall.openings",
                sql`SELECT * FROM (SELECT ${columns}${hiddenBy},row_number() OVER (PARTITION BY j.key ORDER BY m.id) place FROM json_each(${"[" + docs.join(",") + "]"}) j CROSS JOIN sp_memories m ON m.scope_key=json_extract(j.value,'$[0]') AND m.source_ref=json_extract(j.value,'$[1]') AND m.source_seq=0 AND m.proposed_by IS json_extract(j.value,'$[2]') AND (m.authority='observed')=json_extract(j.value,'$[3]') WHERE ${where} AND m.origin NOT IN ('ai','digest','dream')) WHERE place=1`,
                "visible",
              ),
            ]
          : []),
        ...(req.frame === "exchange"
          ? [
              stmt(
                "recall.exchange_of",
                sql`SELECT memory_id id,thread,exchange FROM json_each(${JSON.stringify(list.map((m) => m.id))}) j CROSS JOIN sp_memory_exchange e ON e.memory_id=j.value`,
              ),
            ]
          : []),
      ];
    if (asks.length) {
      const found = await db.batch(asks);
      explain.d1_round_trips++;
      for (const m of docs.length ? (found[0]!.rows as Row[]) : []) {
        const text = scrub(d.privacy, t, m.body);
        if (text.state === "held" || view(m).injection_warning) continue;
        const flat = text.text.replace(/\s+/g, " ").trim();
        openings.set(writerOf(m), flat.slice(...safeSpan(flat, 0, chars)));
      }
      if (req.frame === "exchange")
        for (const x of found.at(-1)!.rows as {
          id: number;
          thread: string;
          exchange: number;
        }[])
          exchanges.set(x.id, JSON.stringify([x.thread, x.exchange]));
    }
    return { openings, exchanges };
  };
  /** The second reading: its chunks, what the reranker made of them, and the scores that order them. */
  type Second = {
    chunks: typeof candidates;
    logits: Map<number, number>;
    order: Map<number, number>;
  };
  /**
   * The document gets the places it won, two at least. The best of the second reading comes first. What the first reading
   * liked best stays right behind it, since the question may be about the document as a whole.
   */
  const reorder = ({ chunks, logits, order: by }: Second) => {
    const known = new Set(candidates),
      won = chunks
        .filter((x) => known.has(x) && x.rule)
        .sort((a, b) => b.score - a.score),
      order = chunks
        .filter((x) => logits.has(x.id))
        .sort((a, b) => by.get(b.id)! - by.get(a.id)!);
    if (!won.length || !order.length) return;
    const places = won.map((x) => x.score),
      last = places.at(-1)!,
      taking = unique([order[0]!, won[0]!, ...order]).slice(
        0,
        Math.max(2, places.length),
      );
    for (const x of won)
      if (!taking.includes(x)) {
        x.rule = null;
        x.score = last;
      }
    for (const [i, x] of taking.entries()) {
      if (!known.has(x)) {
        x.rerank_logit = logits.get(x.id)!;
        join(x);
      }
      x.score = places[i] ?? last;
      x.rule ??= "R6";
    }
  };
  /** A passage of the second reading joins the candidates, in place of its own copy that the first one left out. */
  const join = (x: (typeof candidates)[number]) => {
    const at = items.findIndex((y) => y.id === x.id);
    drilled.add(x.id);
    items.splice(at < 0 ? items.length : at, 1, x);
    candidates.push(x);
  };
  const staged = (x: (typeof candidates)[number]) => ({
    id: x.id,
    m: x.m,
    legs: x.legs,
    ln_e: x.ln_e,
    rerank_logit: x.rerank_logit,
    rule: isProfileCardRow(x.m) ? null : x.rule,
    drilled: drilled.has(x.id),
  });
  /** The candidates as the gate left them, once the judge has given places to other passages. */
  let gated: ReturnType<typeof staged>[] | undefined;
  /** What the second reading made of its chunks, and the judge of all it read. */
  let further: Second | null = null;
  const chanceOf = new Map<number, number>();
  /** What the judge likes enough for a second place beside another passage of the same source. */
  const liked = new Set<number>();
  /** The judge found no answer in what it read. */
  let refused = false;
  /** Who gave up a place, by which rule it was held, and who took it. */
  const moved: {
    from: (typeof candidates)[number];
    to: (typeof candidates)[number];
    rule: (typeof candidates)[number]["rule"];
  }[] = [];
  // A question in another language over Japanese memories. Nobody measured this case, so it is off by default.
  if (
    !language &&
    c.languages?.ja?.passages &&
    mostlyJapanese(
      candidates
        .slice(0, c.rerank.final?.top || defaults.rerank.final!.top)
        .map((x) => x.m.body),
    )
  ) {
    explain.query.language = language = "ja";
    c = { ...c, rerank: inLanguage(c, language, d.reranker?.model).rerank };
  }
  // A question of nothing but a time ("昨日何をした？") is answered by the dates, and the judge is told none.
  const trust =
    language && d.judge && !timeOnly
      ? c.languages?.[language]?.judge?.[calibrationKey(d.judge.model)]
      : undefined;
  if (
    budget &&
    rerank &&
    (candidates.length >= 3 ||
      (gateV2 && candidates.some((x) => x.rule === "R3" || x.rule === "R4"))) &&
    (mode === "on" ||
      (candidates.length > 1 &&
        candidates[1].score >= candidates[0].score * (1 - c.rerank.closeGap)) ||
      // Weak admissions are only trusted once the reranker agrees with them.
      candidates.some((x) => ["R3", "R4", "R5"].includes(x.rule ?? "")))
  ) {
    const siblings = new Map(
      candidates
        .filter((x) => x.m.source_ref && x.m.source_seq != null)
        .map((x) => [
          JSON.stringify([x.m.scope_key, x.m.source_ref, x.m.source_seq]),
          x.m,
        ]),
    );
    const balanced = balancedPool(candidates, (v) => v.m.kind, c.rerank.max);
    const sent =
      perLeg && candidates.length > balanced.length
        ? interleaveTop(
            [...balanced, ...candidates.filter((x) => !balanced.includes(x))],
            arms,
            perLeg,
            c.rerank.max,
          )
        : balanced;
    /** The passages of each candidate that hold the most of `words`, as many as one rerank call takes, `most` at the most. */
    const passages = (
      list: typeof candidates,
      words: Map<string, number>,
      chars: (place: number) => number,
      fit: (m: Row) => boolean = () => true,
      count = (text: string) => Math.ceil(text.length * 0.75),
      most = c.rerank.max,
      room = c.rerank.tokens,
    ) => {
      const pairs: { id: number; text: string }[] = [];
      let tokens = 0;
      for (const [place, x] of list.entries()) {
        const adjacent = (offset: number) => {
          const m = siblings.get(
            JSON.stringify([
              x.m.scope_key,
              x.m.source_ref,
              (x.m.source_seq ?? 0) + offset,
            ]),
          );
          return m && !["dream", "digest"].includes(m.origin) && fit(m)
            ? m.body
            : undefined;
        };
        const context = isShort(x.m)
          ? frameTurn(x.m.body, adjacent(-1), adjacent(1))
          : x.m.body;
        const text = scrub(d.privacy, t, x.m.title + "\n" + context);
        if (
          text.state === "held" ||
          x.m.origin === "digest" ||
          x.m.origin === "dream"
        )
          continue;
        const windows = excerptWindows(text.text, [...words.keys()], {
          chars: chars(place),
          windows: options.windows,
          weights: words,
        });
        if (!x.excerpt_windows.length) x.excerpt_windows = windows;
        for (const span of windows) {
          const snippet = text.text.slice(...span),
            cost = count(snippet);
          if (pairs.length < most && tokens + cost <= room) {
            tokens += cost;
            pairs.push({ id: x.id, text: snippet });
          }
        }
      }
      return { pairs, tokens };
    };
    // Short windows lose the surrounding explanation in long documents.
    // The paired model reads a full excerpt within the same token accounting.
    const { pairs, tokens } = passages(sent, weights, (place) =>
      passageProfile || place < 10
        ? c.rerank.excerptChars
        : Math.min(600, c.rerank.excerptChars),
    );
    const failed = () => {
      out.degraded.rerank = true;
      return null;
    };
    /** The judge reads the leading candidates and what else their document offers, and settles the order among them. */
    const finish = async (second: Second | null) => {
      const f = { ...defaults.rerank.final!, ...c.rerank.final },
        safe = (m: Row) => !view(m).injection_warning,
        clear = candidates.filter((x) => !isProfileCardRow(x.m) && safe(x.m)),
        lead = [
          ...clear.filter((x) => x.rule).sort(byScore),
          ...clear
            .filter((x) => !x.rule && !drilled.has(x.id) && !tooLow(x))
            .sort(byScore),
        ].slice(0, f.top);
      // Nobody sees an order among candidates that all stay out, unless the judge may let one in.
      const seen = req.fill || req.abstain === "off" || lead[0]?.rule || trust;
      if (!d.judge || !seen || !lead.length || !hasDeadlineRoom(JUDGE_ROOM))
        return;
      // While it rests nothing is reserved for it.
      if (d.judge.ready?.() === false) {
        failed();
        return;
      }
      const more = (second?.chunks ?? [])
          .filter(
            (x) =>
              second!.logits.has(x.id) &&
              safe(x.m) &&
              !(f.beside && lead.includes(x)),
          )
          .sort((a, b) => second!.order.get(b.id)! - second!.order.get(a.id)!)
          .slice(0, f.extra),
        line = unique([...lead, ...more]),
        texts = new Map<number, string>();
      for (const x of passages(
        line,
        weights,
        () => c.rerank.excerptChars,
        safe,
        undefined,
        // They go out in several requests, so what one call of the reranker takes is no limit here.
        Infinity,
        Infinity,
      ).pairs)
        if (!texts.has(x.id)) texts.set(x.id, x.text);
      const read = line.filter((x) => texts.has(x.id));
      if (read.length < 2) return;
      const { openings, exchanges } = await settingOf(
          read.map((x) => x.m),
          f.openingChars,
        ),
        asking = read.map((x) => ({
          text: texts.get(x.id)!,
          opening: openings.get(writerOf(x.m)),
        })),
        // Every passage brings the question and its instructions along, and every document its opening once.
        cost =
          asking.reduce(
            (n, x) => n + 120 + estimateQueryTokens(asked + x.text),
            0,
          ) +
          [...openings.values()].reduce(
            (n, x) => n + estimateQueryTokens(x),
            0,
          );
      explain.d1_round_trips++;
      if (
        !hasDeadlineRoom(JUDGE_ROOM) ||
        !(await reserve(
          db,
          s,
          time,
          true,
          Math.ceil(cost * d.judge.tokenCost),
          1,
          f.budgetShare,
        ))
      )
        return;
      const chances = await d.judge.read(
        asked,
        asking,
        deadlineMs === undefined
          ? undefined
          : deadlineMs - (globalThis.performance.now() - start),
      );
      check(
        chances.length === read.length &&
          Array.from(chances).every(
            (x) => Number.isFinite(x) && x >= 0 && x <= 1,
          ),
      );
      for (const [i, x] of read.entries()) {
        chanceOf.set(x.id, chances[i]!);
        // A short one went out between its neighbours, so what the judge liked may be theirs.
        if (chances[i]! >= f.again! && !isShort(x.m)) liked.add(x.id);
      }
      const known = new Set(candidates);
      if (trust) {
        for (const [i, x] of read.entries())
          if (!x.rule && chances[i]! >= trust.admit) {
            if (!known.has(x)) {
              x.rerank_logit = second!.logits.get(x.id)!;
              x.score = 0;
              join(x);
              known.add(x);
            }
            drilled.delete(x.id);
            x.rule = "R7";
          }
        // For synthesis, a low probability assigned to an individual passage
        // is a reason to keep it in context only. The threshold already belongs
        // to this language and model. Unread candidates and exact matches stay.
        if (req.evidencePolicy === "answer" && req.abstain !== "off")
          for (const [i, x] of read.entries())
            if (
              x.rule &&
              x.rule !== "R1" &&
              !x.full &&
              chances[i] < trust.refuse
            )
              x.rule = null;
        // It can only say that there is no answer when it read all that may be one: whatever the gate admitted, digests and
        // cards included, and whatever stands above a passage it did read.
        const least = Math.min(
            ...lead.filter((x) => texts.has(x.id)).map((x) => x.score),
          ),
          all = candidates.every(
            (x) =>
              texts.has(x.id) ||
              isProfileCardRow(x.m) ||
              (!x.rule && (drilled.has(x.id) || tooLow(x) || x.score <= least)),
          );
        // A tag names the memory and a memory with every word of the question speaks for itself, so those stay.
        if (all && Math.max(...chances) < trust.refuse) {
          for (const x of candidates)
            if (x.rule !== "R1" && !x.full) x.rule = null;
          refused = true;
        }
      }
      // A place goes to a passage of the same kind by the same writer only. So a note beside a document cannot take it
      // over, an open question does not stand in for a fact, and every exchange of a conversation stays in the answer.
      const owner = (m: Row) =>
          writerOf(m) +
          JSON.stringify([m.origin, asideOf(m), exchanges.get(m.id)]),
        settled = settle(
          read.map((x, i) => ({
            id: x.id,
            source: owner(x.m),
            score: x.score,
            admitted: !!x.rule,
            hidden:
              !known.has(x) ||
              drilled.has(x.id) ||
              (tooLow(x) && req.abstain !== "off"),
            chance: chances[i]!,
          })),
          f.weight,
        ),
        leaving = read.filter((x) => x.rule && !settled.get(x.id)!.admitted);
      gated = candidates.map(staged);
      for (const [i, x] of read.entries()) {
        const { score, admitted } = settled.get(x.id)!;
        if (!known.has(x)) {
          if (!admitted) continue;
          x.rerank_logit = second!.logits.get(x.id)!;
          join(x);
        }
        if (admitted && !x.rule) {
          const at = leaving.findIndex((y) => owner(y.m) === owner(x.m)),
            [from] = leaving.splice(at, 1);
          moved.push({ from: from!, to: x, rule: from!.rule });
          x.rule = "R6";
        }
        x.score = score;
        x.judge_chance = chances[i];
      }
      for (const { from } of moved) from.rule = null;
    };
    let last: (() => Promise<void>) | undefined;
    const reading = pairs.length ? readOn().catch(failed) : null;
    const allowed =
      pairs.length > 0 &&
      hasDeadlineRoom() &&
      (await reserve(db, s, time, true, tokens + asked.length, 0));
    if (pairs.length && !hasDeadlineRoom()) out.degraded.rerank = true;
    if (pairs.length) explain.d1_round_trips++;
    if (pairs.length && !allowed) out.degraded.rerank = true;
    if (allowed)
      try {
        const judge = async (question: string, asked: typeof pairs) => {
          const scores = await d.reranker!.rank(
            question,
            asked.map((x) => x.text),
          );
          check(
            scores.length === asked.length &&
              scores.every(
                (x) =>
                  Number.isFinite(x) &&
                  (d.reranker!.scale !== "probability" || (x >= 0 && x <= 1)),
              ),
          );
          const best = new Map<number, number>();
          asked.forEach(({ id }, i) =>
            best.set(
              id,
              Math.max(
                best.get(id) ?? -Infinity,
                d.reranker!.scale === "probability"
                  ? logit(scores[i])
                  : scores[i],
              ),
            ),
          );
          return best;
        };
        // The second reading pays for itself and comes on top: whatever stops it leaves the first as it is.
        const again = async () => {
          const r = await reading;
          if (!r) return null;
          const more = passages(
            r.chunks,
            r.words,
            () => c.rerank.excerptChars,
            undefined,
            dd.tokensByScript ? estimateQueryTokens : undefined,
            dd.passages,
          );
          if (!more.pairs.length || !hasDeadlineRoom()) return null;
          explain.d1_round_trips++;
          const cost = more.tokens + r.question.length;
          if (!(await reserve(db, s, time, true, cost, 1))) return null;
          const logits = await judge(r.question, more.pairs);
          return {
            chunks: r.chunks,
            logits,
            order: r.held ? joinOrders(logits, r.held) : logits,
          };
        };
        const [best, second] = await Promise.all([
          judge(asked, pairs),
          again().catch(failed),
        ]);
        rerankRan = true;
        const sorted = [...best.values()].sort((a, b) => b - a),
          top = sorted[0],
          {
            logitAccept,
            logitFloor,
            logitMargin,
            logitWeak,
            logitBand,
            logitNear,
          } = c.gate,
          // Calibrated probability of relevance; without a calibration, the logit's rank stands in.
          chance = (l: number) =>
            cal?.temp
              ? 1 / (1 + Math.exp(((cal.shift ?? 0) - l) / cal.temp))
              : top === sorted.at(-1)
                ? 0.5
                : 1 - sorted.indexOf(l) / (sorted.length - 1),
          unread = passageProfile ? 0 : chance(sorted[sorted.length >> 1]),
          most = Math.max(...candidates.map((x) => x.score)) || 1;
        for (const x of candidates) {
          const l = best.get(x.id);
          if (l !== undefined) x.rerank_logit = l;
          if (gateV2) {
            if (x.rule !== "R5" && x.rule !== "R6" && x.rule !== "R7")
              x.rule = confirm(
                x.rule,
                l ?? null,
                true,
                cal
                  ? {
                      accept: logitAccept,
                      floor: logitFloor,
                      near: logitNear,
                    }
                  : undefined,
                marginOf(x),
                !!legs.dense?.length,
              );
          } else if (l !== undefined) {
            if (!x.rule && logitAccept !== null && l >= logitAccept - 1e-6)
              x.rule = "R6";
            // Dense, joint and graph admissions lack lexical support, so the reranker must agree with them.
            const weak = ["R3", "R4", "R5"].includes(x.rule ?? "");
            if (
              (x.rule !== "R1" &&
                logitFloor !== null &&
                l < logitFloor - 1e-6) ||
              (weak &&
                ((logitMargin !== null && l < top - logitMargin) ||
                  (logitWeak !== null && l < logitWeak)))
            )
              x.rule = null;
          }
          // A weak lexical match must not displace a much stronger passage.
          // Keep identities and graph decisions. The rejected passage may
          // still appear as context, never as a citation on this basis.
          if (
            passageProfile &&
            (x.rule === "R2" || x.rule === "R3" || x.rule === "R4") &&
            (l === undefined ||
              l <
                Math.min(
                  0,
                  top - 2.5,
                  Math.max(logitNear ?? -Infinity, top - 4),
                ))
          )
            x.rule = null;
          x.score =
            (1 - c.rerank.weight) * (x.score / most) +
            c.rerank.weight * (l === undefined ? unread : chance(l));
        }
        // An answer spread over several turns or sessions leaves its other parts just below an admitted answer, so
        // once a lexical or reranker admission stands, reranked candidates close to its logit are admitted too.
        const anchor = Math.max(
          ...candidates
            .filter((x) => ["R1", "R2", "R6"].includes(x.rule ?? ""))
            .map((x) => x.rerank_logit ?? -Infinity),
        );
        if (!gateV2 && logitBand !== null && anchor > -Infinity)
          for (const x of candidates)
            if (
              !x.rule &&
              x.rerank_logit !== null &&
              x.rerank_logit >=
                Math.max(anchor - logitBand, logitNear ?? -Infinity)
            )
              x.rule = "R6";
        further = second;
        if (second) reorder(second);
        last = () => finish(second);
        if (s.rerank_failures) await breaker(db, time, true);
      } catch {
        out.degraded.rerank = true;
        await breaker(db, time, false);
      }
    // Its own failure leaves the reranker's order and does not count against the reranker.
    if (last) await last().catch(failed);
  }
  if (gateV2 && !rerankRan)
    for (const x of candidates)
      if (x.rule !== "R5" && x.rule !== "R6" && x.rule !== "R7")
        x.rule = confirm(x.rule, null, false, undefined, marginOf(x));
  if (
    japanese &&
    gateV2 &&
    (!rerankRan || lexicalBefore) &&
    !refused &&
    c.values?.resolve &&
    !req.also?.length &&
    !req.longQuery &&
    req.abstain !== "off" &&
    question.state === "clean"
  ) {
    const byScope = new Map<string, typeof candidates>();
    for (const x of candidates) {
      const m = x.m;
      if (
        !m.source_ref?.startsWith("session:") ||
        m.origin !== "source" ||
        m.lifecycle !== "current" ||
        m.covered_by ||
        drilled.has(x.id) ||
        isProfileCardRow(m)
      )
        continue;
      const v = view(m);
      if (
        v.injection_warning ||
        !v.sources.some(
          (s) => s.type === "session" && s.cited && s.ref === m.source_ref,
        )
      )
        continue;
      const parts = byScope.get(m.scope_key) ?? [];
      parts.push(x);
      byScope.set(m.scope_key, parts);
    }
    for (const parts of byScope.values()) {
      const evidence = rerankRan
        ? null
        : conversationEvidence(q, parts, scopeStats.docs, unitDf);
      for (const x of parts) {
        if (evidence?.has(x.id)) x.rule ??= "R2";
        // A global reading can miss the second request. Preserve independent
        // matches with a strong chance bound, after visibility and source checks.
        const before = rerankRan && lexicalBefore?.get(x.id);
        if (before) {
          if (before.admit && (x.ln_e ?? Infinity) <= -6) x.rule ??= "R2";
          x.score = (before.score + x.score) / 2;
        }
        if (req.frame === "exchange" && req.dedupe !== "none")
          threads.set(x.id, writerOf(x.m));
      }
      if (sections.length) {
        coverRequests(parts, units, (x) => writerOf(x.m));
        if (rerankRan && cal?.temp && cal.shift != null)
          demoteWeakReranks(parts, cal.shift);
      }
    }
  }
  for (const x of candidates) if (isProfileCardRow(x.m)) x.rule = null;
  const checkValues =
    c.values?.resolve &&
    req.abstain !== "off" &&
    !req.also?.length &&
    !options.baseline &&
    !req.longQuery &&
    question.state === "clean";
  valueCheck = checkValues ? valueSupport(q) : undefined;
  const directTopic =
    checkValues && !valueCheck && !rerankRan && !refused && language === "ja"
      ? topicStatement(q)
      : undefined;
  if (directTopic)
    for (const x of candidates) {
      if (
        !x.rule &&
        x.m.lifecycle === "current" &&
        !x.m.covered_by &&
        !isProfileCardRow(x.m) &&
        !drilled.has(x.id) &&
        directTopic(x.m.body) &&
        !view(x.m).injection_warning
      )
        x.rule = "R2";
    }
  if (valueCheck)
    for (const x of candidates) {
      const fit = valueCheck(x.m.body);
      if (fit === "unsupported" && req.evidencePolicy === "answer")
        x.rule = null;
      else if (
        fit === "direct" &&
        !isProfileCardRow(x.m) &&
        !view(x.m).injection_warning &&
        !drilled.has(x.id)
      )
        x.rule ??= "R2";
    }
  if (req.minScores?.reranker != null) {
    const floor = req.minScores.reranker;
    for (const x of candidates)
      if (
        !d.reranker?.scale ||
        x.rerank_logit == null ||
        1 / (1 + Math.exp(-x.rerank_logit)) < floor
      )
        x.rule = null;
  }
  const retrievalCfg = c.retrieval;
  if (retrievalCfg?.vnextDecide !== false) {
    const vnextCal = cal
      ? {
          n: 200,
          lambda: c.rerank.weight,
          b: cal.shift ?? 0,
          T: cal.temp ?? 3.472,
          alpha: 0,
          beta: 0.5,
          gamma: -0.25,
          tau: 0.65,
          auc: 0.8,
        }
      : null;
    const scored = (list: ReturnType<typeof staged>[]) =>
      scoreCandidates(
        buildStageCandidates(
          compiledPlan,
          list
            .filter((x) => !view(x.m).injection_warning)
            .map((x) => (refused && !x.rule ? { ...x, floorDrop: true } : x)),
          { asOf, includeSuperseded: req.include?.superseded },
        ),
        { weights: c.rrf.w, rrfK: 60, calibration: vnextCal },
      );
    // The judge has no say in whether there is an answer, so this looks at what the gate admitted.
    const scoredCands = scored(gated ?? candidates.map(staged));
    const decided = decide(compiledPlan, scoredCands, {
      facetPrune: retrievalCfg?.facetPrune ?? true,
      anchorSwap: retrievalCfg?.anchorSwap ?? true,
      nameRescue: retrievalCfg?.nameRescue ?? false,
      nearBest: retrievalCfg?.nearBest ?? false,
      calibration: vnextCal,
      rerankRan,
    });
    const taken = new Map(
      scored(moved.map((x) => staged(x.to))).map((x) => [x.id, x]),
    );
    const packed = pack(compiledPlan, decided, {
      limit,
      highlights: req.highlights ?? retrievalCfg?.highlights ?? false,
      stead: new Map(
        moved.flatMap((x) => {
          const to = taken.get(x.to.id);
          return to ? [[x.from.id, to] as const] : [];
        }),
      ),
    });
    out.status = packed.status;
    out.covered = packed.covered;
    out.missing = packed.missing;
    out.lanes = packed.lanes;
  }
  mark("rerank");
  if (req.explain)
    explain.results = items.map(
      ({ m: _memory, words: _words, cov: _cov, full: _full, ...x }) => x,
    );
  // Drilled chunks the gate did not admit never surface: they were pulled in only for the reranker.
  const pass = candidates
    .filter(
      (x) =>
        !isProfileCardRow(x.m) &&
        (x.rule || (req.abstain === "off" && !drilled.has(x.id))),
    )
    .sort((a, b) => b.score - a.score);
  const thread = threads.size
    ? (x: { id: number }) => threads.get(x.id)
    : undefined;
  const readPassages = !!passageProfile && rerankRan;
  const diversity =
    readPassages && c.mmr.lambda === defaults.mmr.lambda ? 1 : c.mmr.lambda;
  const selected = mmr(pass, diversity, 60, thread);
  if (selected.length > 1) {
    const sure = selected.findIndex(
      (x) => x.m.authority !== "observed" && x.rule && x.cov >= selected[0].cov,
    );
    if (sure > 0) selected.unshift(...selected.splice(sure, 1));
  }
  const links = relations.rows as { a: number; b: number; relation: string }[];
  const linked = unique(
    links.flatMap((e) => [e.a, e.b]).filter((id) => !rows.has(id)),
  );
  if (linked.length) {
    const [extra] = await db.batch([
      stmt(
        "recall.linked",
        sql`SELECT ${columns} FROM sp_memories m WHERE m.id IN ${ids(linked)} AND ${where} LIMIT 100`,
        "visible",
      ),
    ]);
    for (const m of extra.rows as Row[]) rows.set(m.id, m);
    explain.d1_round_trips++;
  }
  const tail = req.fill
    ? mmr(
        candidates
          .filter((x) => !x.rule && !drilled.has(x.id) && !tooLow(x))
          .sort(byScore),
        diversity,
        60,
        thread,
        new Set(selected.flatMap((x) => threads.get(x.id) ?? [])),
      )
    : [];
  if (checkValues && !rerankRan && !refused && req.dedupe !== "none") {
    const documentKey = ({ m }: { m: Row }) => {
      if (
        m.origin !== "source" ||
        m.lifecycle !== "current" ||
        !!m.pinned ||
        !m.source_ref ||
        m.source_ref.startsWith("session:") ||
        isProfileCardRow(m)
      )
        return;
      const memory = view(m);
      if (!memory.injection_warning)
        return JSON.stringify([
          writerOf(m),
          m.authority,
          m.owner_ref,
          m.created_at,
          m.version,
          m.kind,
          memory.sources[0]?.type,
        ]);
    };
    preferSummary(q, selected, documentKey);
    preferSummary(q, tail, documentKey);
  }
  const frameWhere = and(
    shown(),
    scopeClause(req.scope),
    clean,
    raw("m.origin NOT IN ('dream','digest','ai')"),
    tags.filterPredicate,
    ...lifecycleAllowed,
  );
  const exchanges = new Map<number, Exchange>();
  if (req.frame === "exchange" && selected.length + tail.length) {
    const at = JSON.stringify(
      [...selected, ...tail].slice(0, 40).map((x) => x.id),
    );
    const [own, found] = await db.batch([
      stmt(
        "recall.exchange_of",
        sql`SELECT memory_id id,thread,exchange FROM json_each(${at}) j CROSS JOIN sp_memory_exchange e ON e.memory_id=j.value`,
      ),
      stmt(
        "recall.exchange",
        sql`SELECT j.value tid,m.id,x.exchange,x.part,m.title,m.body,m.canonical_name,m.aliases,(SELECT r.tags_json FROM sp_memory_revisions r WHERE r.memory_id=m.id AND r.version=m.version) tags_json,(SELECT h.context_header FROM sp_memory_context h WHERE h.memory_id=m.id) context_header FROM json_each(${at}) j CROSS JOIN sp_memory_exchange e ON e.memory_id=j.value CROSS JOIN sp_memories s ON s.id=e.memory_id CROSS JOIN sp_memory_exchange x ON x.thread=e.thread AND x.exchange IN (e.exchange,(SELECT min(n.exchange) FROM sp_memory_exchange n WHERE n.thread=e.thread AND n.exchange>e.exchange)) CROSS JOIN sp_memories m ON m.id=x.memory_id WHERE x.part IN ('whole','ask','answer') AND x.piece=0 AND x.memory_id<>e.memory_id AND m.scope_key=s.scope_key AND m.source_ref IS s.source_ref AND ${sourceTypeOf("m")} IS ${sourceTypeOf("s")} AND (m.authority<>'observed' OR m.proposed_by IS s.proposed_by) AND ${frameWhere} ORDER BY j.key,x.exchange,x.turn LIMIT 400`,
        "visible",
      ),
    ]);
    explain.d1_round_trips++;
    const place = new Map<number, number>();
    for (const r of own!.rows as {
      id: number;
      thread: string;
      exchange: number;
    }[]) {
      place.set(r.id, r.exchange);
      exchanges.set(r.id, {
        thread: r.thread,
        key: JSON.stringify([r.thread, r.exchange]),
      });
    }
    for (const r of found!.rows as {
      tid: number;
      id: number;
      exchange: number;
      part: ExchangePart;
      title: string;
      body: string;
      canonical_name: string | null;
      aliases: string;
      tags_json: string | null;
      context_header: string | null;
    }[]) {
      const ex = exchanges.get(r.tid);
      if (
        !ex ||
        hasMemoryInjection({
          ...r,
          aliases: [r.aliases],
          tags: [r.tags_json ?? ""],
        })
      )
        continue;
      const text = clipWeight(
        r.part === "whole" ? requestIn(r.body) : r.body,
        EXCHANGE_CLIP,
      );
      if (r.exchange !== place.get(r.tid)) {
        if (r.part !== "answer") ex.next ??= { id: r.id, text };
      }
      // A request stored before its reply came is a whole of its own.
      else if (r.part !== "answer") ex.prompt ??= { id: r.id, text };
      // An exchange stored in several flushes has a last reply for each; the latest one closes it.
      else ex.answer = { id: r.id, text };
    }
  }
  const shownTexts = new Set<string>();
  // Set by the caller, `frameTokens` bounds what comes beside the hits. `maxTokens` bounds everything.
  let beside = req.frameTokens === undefined ? Infinity : frameTokens;
  /** What the reader needs beside the hit, as far as the budget goes and without repeating what is already shown. */
  const surround = (item: RecalledMemory) => {
    const ex = exchanges.get(item.id);
    if (!ex) return;
    const out: NonNullable<RecalledMemory["exchange"]> = { ids: {} };
    for (const k of ["prompt", "answer", "next"] as const) {
      const part = ex[k];
      if (!part) continue;
      const same = ex.thread + "\n" + part.text,
        cost = readerTokens(part.text);
      if (shownTexts.has(same) || cost > beside || spent + cost > cap) continue;
      spent += cost;
      beside -= cost;
      shownTexts.add(same);
      out[k] = part.text;
      out.ids[k] = part.id;
    }
    if (Object.keys(out.ids).length) item.exchange = out;
  };
  const sourceKey = (id: number, ref: string | null) =>
    exchanges.get(id)?.key ?? ref ?? "#" + id;
  const sources = new Map<string, RecalledMemory>(),
    admittedSources = new Set<string>(),
    emitted = new Set<number>();
  let admittedCount = 0;
  const evidenceKey = (m: {
    authority: Authority;
    proposed_by: string | null;
    origin: MemoryOrigin;
    source_ref: string | null;
    id: number;
  }) =>
    m.authority === "observed"
      ? "writer:" + (m.proposed_by ?? "unknown") + ":" + m.origin
      : (m.source_ref ?? "#" + m.id);
  const support = (
    item: RecalledMemory,
    id: number,
    body: string,
    authority?: Authority,
    proposed_by?: string | null,
  ) => {
    const s =
      item.supporting.length < 2 &&
      fits({ title: "", body: body.slice(...safeSpan(body, 0, 300)) });
    if (s)
      item.supporting.push(
        authority === "observed"
          ? { id, excerpt: s.body, authority, proposed_by: proposed_by ?? null }
          : { id, excerpt: s.body },
      );
  };
  const isFull = () => out.memories.length + out.open_questions.length >= limit,
    /** One memory speaks for its source, unless all are asked for or the judge finds that this one helps too. */
    oneEach = (id: number) =>
      req.dedupe === undefined
        ? !liked.has(id) && !(readPassages && rows.get(id)?.source_seq != null)
        : req.dedupe === "source";
  for (const x of selected) {
    if (emitted.has(x.id)) continue;
    const full = view(x.m),
      source = sourceKey(full.id, full.source_ref),
      prev = sources.get(source);
    if (prev && exchanges.has(x.id)) continue;
    const excerpt = () =>
      support(prev!, x.id, full.body, full.authority, full.proposed_by);
    if (prev && (oneEach(x.id) || (isFull() && req.dedupe !== "none"))) {
      excerpt();
      continue;
    }
    if (isFull()) continue;
    const v = fits(
      full,
      (!!x.rule && !admittedCount) || (req.abstain === "off" && !sources.size),
    );
    if (!v) {
      if (prev && req.dedupe !== "none") excerpt();
      continue;
    }
    const companions = links
      .filter((e) => e.a === x.id || e.b === x.id)
      .flatMap((e) => {
        const other = rows.get(e.a === x.id ? e.b : e.a);
        return other &&
          (e.relation === "contradicts" ||
            other.kind === "denial" ||
            other.kind === "exception")
          ? [other]
          : [];
      });
    const conflicts = companions.map((m) => m.id);
    const item: RecalledMemory = {
      ...v,
      score: x.score,
      evidence: x.rule ? ruleEvidence[x.rule] : "context",
      match_legs: x.legs.map((l) => l.leg),
      conflicts,
      denied_by: companions.filter((m) => m.kind === "denial").map((m) => m.id),
      supporting: [],
    };
    if (!prev) sources.set(source, item);
    if (x.rule) {
      admittedSources.add(evidenceKey(full));
      admittedCount++;
    }
    emitted.add(x.id);
    (v.lifecycle === "open_question" ? out.open_questions : out.memories).push(
      item,
    );
    for (const m of companions) {
      if (emitted.has(m.id) || isProfileCardRow(m)) continue;
      if (out.memories.length + out.open_questions.length >= limit) {
        support(item, m.id, m.body, m.authority, m.proposed_by);
        continue;
      }
      const shown = fits(view(m));
      if (!shown) continue;
      const other: RecalledMemory = {
        ...shown,
        score: x.score,
        evidence: "graph",
        match_legs: ["companion"],
        conflicts: [x.id],
        denied_by: full.kind === "denial" ? [x.id] : [],
        supporting: [],
      };
      const otherSource = m.source_ref ?? "#" + m.id;
      emitted.add(m.id);
      sources.set(otherSource, other);
      if (x.rule) admittedSources.add(evidenceKey(m));
      out.memories.push(other);
    }
    // What denies or limits the hit is paid for first.
    surround(item);
  }
  const fillLimit = req.fill === true ? limit : bounded(req.fill || 1, 1, 50),
    vectorPlaces = Math.min(
      readPassages &&
        c.retrieval!.vectorPlaces === defaults.retrieval!.vectorPlaces
        ? 0
        : (c.retrieval!.vectorPlaces ?? 0),
      Math.floor((limit * 3) / 8),
    ),
    ctxOut: RecalledMemory[] = [];
  const openLead = async (opening: Row) => {
    const second = further as Second | null,
      of = (m: Row) =>
        m.scope_key === opening.scope_key &&
        m.source_ref === opening.source_ref &&
        m.source_seq !== null,
      most = req.dedupe === "none" ? c.retrieval!.passages! : 1,
      hits = out.memories.filter(
        (m) =>
          m.scope === opening.scope_key &&
          m.source_ref === opening.source_ref &&
          m.source_seq !== null &&
          !m.exchange,
      ),
      places = Math.min(
        most - hits.length,
        fillLimit,
        limit - out.memories.length - out.open_questions.length,
      ),
      rest = new Map(
        [...candidates, ...(second?.chunks ?? [])]
          .filter(
            (x) =>
              of(x.m) &&
              !emitted.has(x.id) &&
              !tooLow(x) &&
              !view(x.m).injection_warning,
          )
          .map((x) => [x.id, x]),
      ),
      by = (x: (typeof candidates)[number]) =>
        [
          chanceOf.get(x.id) ?? -1,
          second?.order.get(x.id) ?? -Infinity,
          x.score,
        ] as const,
      // What the judge liked best comes first, then the second reading, then the search.
      spare = [...rest.values()].sort((a, b) => {
        const [p, q] = [by(a), by(b)],
          i = p.findIndex((v, k) => v !== q[k]);
        return i < 0 ? a.id - b.id : q[i]! - p[i]!;
      }),
      least = Math.min(
        ...candidates.filter((x) => of(x.m)).map((x) => x.score),
      ),
      room = Math.min(cap, c.retrieval!.passageTokens ?? 4096) - spent;
    if (
      !hasDeadlineRoom() ||
      (!hits.length && (!req.fill || places < 1)) ||
      // A transcript is a conversation too, and most show it before anything is looked up.
      isTalk(
        items
          .filter((x) => of(x.m))
          .map((x) => x.m.body)
          .join("\n"),
      )
    )
      return;
    const found = await openDocument(db, frameWhere, {
      lead: opening,
      hits,
      spare:
        req.fill && places > 0
          ? spare.map((x) => ({
              ...view(x.m),
              score: candidates.includes(x) ? x.score : least,
              evidence: "context" as const,
              match_legs: x.legs.map((l) => l.leg),
              conflicts: [],
              denied_by: [],
              supporting: [],
            }))
          : [],
      elsewhere: new Set(
        [...emitted].filter((id) => !hits.some((x) => x.id === id)),
      ),
      most: Math.max(hits.length, Math.min(most, hits.length + places)),
      room,
      beside: req.frameTokens === undefined ? undefined : frameTokens,
    });
    explain.d1_round_trips++;
    if (!found) return;
    const now = new Map(found.map((x) => [x.id, x]));
    out.memories = out.memories.flatMap((x) =>
      hits.includes(x) ? (now.get(x.id) ?? []) : [x],
    );
    const old = new Set(hits.map((x) => x.id));
    for (const x of found) {
      if (!old.has(x.id)) {
        ctxOut.push(x);
        spent += readerTokens(x.title + x.body);
      }
      emitted.add(x.id);
      spent += readerTokens((x.frame?.before ?? "") + (x.frame?.after ?? ""));
      for (const y of x.frame?.chunks ?? []) emitted.add(y.id);
    }
  };
  if (opening && !opening.source_ref!.startsWith("session:"))
    await openLead(opening);
  if (req.fill) {
    const ctxSources = new Set<string>([
      ...sources.keys(),
      ...ctxOut.map((x) => sourceKey(x.id, x.source_ref)),
    ]);
    const add = (x: (typeof items)[number], anySource = false) => {
      if (ctxOut.length >= fillLimit || emitted.has(x.id)) return;
      const full = view(x.m),
        source = sourceKey(full.id, full.source_ref);
      if (
        !anySource &&
        (oneEach(x.id) || exchanges.has(x.id)) &&
        ctxSources.has(source)
      )
        return;
      const v = fits(full);
      if (!v) return;
      ctxSources.add(source);
      emitted.add(x.id);
      const item: RecalledMemory = {
        ...v,
        score: x.score,
        evidence: "context",
        match_legs: x.legs.map((l) => l.leg),
        conflicts: [],
        denied_by: [],
        supporting: [],
      };
      surround(item);
      ctxOut.push(item);
    };
    // What the gate admitted and the limit cut off comes before what it refused. The best vector hits then keep the last
    // of the first `limit` places, whatever the reranker thought of them. Pieces of a session do not: one for each
    // session found more than several of the same (benchmarks/TUNING.md, round 9).
    const rest = [...selected, ...tail],
      nearest = items
        .flatMap((x) => {
          const rank = x.legs.find((l) => l.leg === "dense")?.rank;
          return rank === undefined || x.m.source_ref?.startsWith("session:")
            ? []
            : [{ x, rank }];
        })
        .sort((p, q) => p.rank - q.rank)
        .slice(0, vectorPlaces && vectorPlaces + 2)
        .map(({ x }) => x),
      before = Math.max(
        0,
        limit - out.memories.length - out.open_questions.length - vectorPlaces,
      );
    for (const x of rest) {
      if (ctxOut.length >= before) break;
      add(x);
    }
    const most = ctxOut.length + vectorPlaces;
    for (const x of nearest) {
      if (ctxOut.length >= most) break;
      add(x, true);
    }
    for (const x of rest) add(x);
    out.context = ctxOut;
  }
  if (req.frame === true) {
    const targets = [...out.memories, ...(out.context ?? [])]
      .slice(0, 8)
      .filter((m) => m.source_ref != null && m.source_seq != null && !m.frame);
    if (targets.length) {
      const typeOf = (t: RecalledMemory) => {
        const matches = t.sources
          .filter((s) => s.ref === t.source_ref)
          .sort((a, b) =>
            a.cited !== b.cited
              ? +b.cited - +a.cited
              : a.type < b.type
                ? -1
                : a.type > b.type
                  ? 1
                  : 0,
          );
        return matches[0]?.type ?? null;
      };
      const [framed] = await db.batch([
        stmt(
          "recall.frame",
          sql`SELECT m.id,m.scope_key,${sourceTypeOf("m")} source_type,m.source_ref,m.source_seq,m.title,m.body,m.canonical_name,m.aliases,(SELECT tags_json FROM sp_memory_revisions r WHERE r.memory_id=m.id AND r.version=m.version) tags_json FROM sp_memories s CROSS JOIN sp_memories m ON m.source_ref=s.source_ref AND m.source_seq BETWEEN s.source_seq-1 AND s.source_seq+1 AND m.scope_key=s.scope_key AND m.id<>s.id AND ${sourceTypeOf("m")} IS ${sourceTypeOf("s")} WHERE s.id IN ${ids(targets.map((x) => x.id))} AND s.source_ref IS NOT NULL AND s.source_seq IS NOT NULL AND (m.authority<>'observed' OR m.proposed_by IS s.proposed_by) AND ${frameWhere} LIMIT 16`,
          "visible",
        ),
      ]);
      explain.d1_round_trips++;
      const neighbors = new Map(
        (
          framed.rows as {
            id: number;
            scope_key: string;
            source_type: string | null;
            source_ref: string;
            source_seq: number;
            title: string;
            body: string;
            canonical_name: string | null;
            aliases: string;
            tags_json: string | null;
          }[]
        )
          .filter(
            (row) =>
              !detectInstructionInjection(
                [
                  row.title,
                  row.body,
                  row.canonical_name,
                  row.aliases,
                  row.tags_json,
                ].join("\n"),
              ),
          )
          .map((row) => [
            JSON.stringify([
              row.scope_key,
              row.source_type ?? null,
              row.source_ref,
              row.source_seq,
            ]),
            row,
          ]),
      );
      const frameBudget = Math.min(frameTokens, cap - spent);
      let budgetTokens = frameBudget;
      for (const target of targets) {
        const targetType = typeOf(target);
        const fr: NonNullable<RecalledMemory["frame"]> = { ids: {} };
        for (const [side, offset] of [
          ["before", -1],
          ["after", 1],
        ] as const) {
          const wantedSeq = target.source_seq! + offset;
          if (!Number.isSafeInteger(wantedSeq)) continue;
          const nb = neighbors.get(
            JSON.stringify([
              target.scope,
              targetType,
              target.source_ref,
              wantedSeq,
            ]),
          );
          if (!nb || emitted.has(nb.id)) continue;
          const cost = readerTokens(nb.body);
          if (cost > budgetTokens) continue;
          fr[side] = nb.body;
          fr.ids[side] = nb.id;
          budgetTokens -= cost;
          emitted.add(nb.id);
        }
        if (fr.before || fr.after) target.frame = fr;
      }
      spent += frameBudget - budgetTokens;
    }
  }
  out.grounded = admittedCount > 0;
  out.independent_evidence_count = admittedSources.size;
  out.match_confidence = !admittedSources.size
    ? "none"
    : pass.some((x) => {
          // A place is as sure as what won it.
          const rule = moved.find((y) => y.to === x)?.rule ?? x.rule;
          return rule && !["R4", "R5"].includes(rule);
        })
      ? "strong"
      : "weak";
  return finish(sources.size ? null : "gate");
}
