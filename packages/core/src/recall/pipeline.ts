import { balancedPool, frameTurn } from "../sessions";
import { expand } from "./graph";
import type {
  SpiegelDeps,
  Principal,
  RecallRequest,
  RecallResult,
  RecallExplain,
  RecalledMemory,
  SqlFragment,
  Statement,
} from "../types";
import { sql, raw, stmt, ms, day, check, and, ids, bounded } from "../driver";
import {
  keys,
  visible,
  view,
  columns,
  safeTerms,
  scrub,
  type Row,
} from "../policy";
import { now, scopeClause, clean } from "../store";
import { detectInstructionInjection } from "../poisoning";
import { tagPlan } from "../tags";
import { queryTerms, unique } from "../text";
import { parseTimeIntent } from "../time";
import {
  settingsStatement,
  unpack,
  reserve,
  breaker,
  calibrationKey,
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
  type Legs,
  type Hit,
} from "./ranking";
import { lnChance, admit, byMargin, confirm } from "./gate";
const PROFILE_DF_CAP = 2000;
const PROFILE_ROW_LIMIT = 60000;
const ruleEvidence = {
  R1: "identity",
  R2: "lexical",
  R3: "dense",
  R4: "joint",
  R5: "graph",
  R6: "rerank",
} as const;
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
}
function match(column: string, terms: string[], strict = false) {
  const parts: string[] = [];
  for (const w of terms.slice(0, strict ? 8 : 24)) {
    const next =
      '"' +
      w.replaceAll('"', '""') +
      '"' +
      (strict && /^[a-z]{4,}$/.test(w) ? "*" : "");
    if (next.length + parts.join(" OR ").length < 512) parts.push(next);
  }
  return parts.length ? column + " : (" + parts.join(" OR ") + ")" : "";
}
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
    limit = bounded(req.limit, 8, 20);
  check(
    typeof req.query === "string" &&
      new TextEncoder().encode(req.query).length <= 1024 &&
      (req.fill === undefined ||
        typeof req.fill === "boolean" ||
        (Number.isInteger(req.fill) && req.fill >= 1 && req.fill <= 20)) &&
      (req.frame === undefined || typeof req.frame === "boolean"),
  );
  const frameTokens = bounded(req.frameTokens, 1200, 4000);
  const t = await safeTerms(d.privacy),
    question = scrub(d.privacy, t, req.query);
  const ref = ms(req.referenceTime) ?? time,
    q = question.text;
  const intent = parseTimeIntent(
      q,
      ref,
      req.timeZone ?? d.config?.time?.timeZone ?? "UTC",
    ),
    asOf = ms(req.asOf) ?? intent.asOf;
  const terms = queryTerms(intent.cleanedQuery),
    names = terms.names.filter((n) => n && n.length <= 110);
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
  async function finish(reason: RecallResult["abstained"]) {
    out.abstained = reason;
    explain.gate.abstained = reason;
    const k = day(time),
      kept = [...out.memories, ...out.open_questions];
    const data = Object.entries(legs).map(([l, v]) => [
      l,
      v.length,
      kept.filter((r) => r.match_legs.includes(l)).length,
    ]);
    await db.batch([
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
        sql`INSERT INTO sp_usage(target_type,target_id,day,event,count) SELECT 'memory',value,${k},'retrieved',1 FROM json_each(${JSON.stringify(kept.map((x) => x.id))}) WHERE 1 ON CONFLICT DO UPDATE SET count=count+1`,
      ),
    ]);
    explain.d1_round_trips++;
    explain.timings.push({
      stage: "total",
      ms: globalThis.performance.now() - start,
    });
    return out;
  }
  if (question.state === "held") {
    out.degraded.privacy_hold = true;
    return finish("privacy_hold");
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
  const base = [
    settingsStatement(),
    stmt(
      "scope.count",
      sql`SELECT sum(approved_count) n FROM sp_scopes WHERE scope_key IN ${ids(scopeKeys)}`,
    ),
    stmt(
      "scope.stats",
      sql`SELECT coalesce(sum(docs),0) docs,coalesce(sum(tokens),0) tokens,coalesce(sum(sources),0) sources FROM sp_scope_stats WHERE scope_key IN ${ids(scopeKeys)}`,
    ),
    ...plan.statements,
  ];
  const stats = stmt(
    "terms.df",
    sql`SELECT term,doc FROM sp_memory_fts_vocab WHERE term IN ${ids(units)} LIMIT 100`,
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
  const s = unpack(batch[0].rows[0] as SettingsRow, d),
    c = s.config,
    n = Number((batch[1].rows[0] as { n: number }).n) || 1,
    scopeStats = (batch[2].rows[0] as {
      docs: number;
      tokens: number;
      sources: number;
    }) ?? { docs: 0, tokens: 0, sources: 0 };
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
  const tags = plan.resolve(batch.slice(3, base.length).map((x) => x.rows));
  explain.tags = tags.info;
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
        (x) => x.score >= (req.filter?.fallback?.minScore ?? 0),
      );
      result.grounded = !!result.memories.length;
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
  const hasIdf = n >= 4 && !!batch[base.length] && c.fts5vocab;
  const gateV2 =
    hasIdf &&
    scopeStats.docs > 0 &&
    scopeStats.docs >= Math.ceil(n / 2) &&
    !options.baseline;
  const weight = (u: string) => (hasIdf ? idf(n, df.get(u) ?? 0) : 1);
  const pick = (words: string[]) => {
    const a = words.filter((u) => (df.get(u) ?? 0) <= n / 2);
    return (a.length >= 2 ? a : words)
      .sort((a, b) => weight(b) - weight(a))
      .slice(0, 12);
  };
  const body = pick(terms.body),
    ident = pick(
      unique([...terms.ident, ...names.map((n) => n.replaceAll(" ", ""))]),
    );
  const profiled = gateV2
    ? unique([...body, ...terms.ident]).filter(
        (u) => (df.get(u) ?? 0) <= PROFILE_DF_CAP,
      )
    : [];
  const lifecycleAllowed: SqlFragment[] = [];
  if (asOf !== null)
    lifecycleAllowed.push(
      sql`(m.valid_from IS NULL OR m.valid_from<=${asOf}) AND (m.valid_until IS NULL OR m.valid_until>${asOf})`,
    );
  else if (!intent.history) {
    if (!req.include?.historical)
      lifecycleAllowed.push(raw("m.lifecycle!='historical'"));
    if (!req.include?.superseded)
      lifecycleAllowed.push(raw("m.lifecycle!='superseded'"));
  }
  const allowed = [
    visible(d, p),
    scopeClause(req.scope),
    clean,
    tags.predicate,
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
  for (const [leg, ft] of [
    ["ident", match("ident_tokens", ident)],
    ["body_strict", match("body_tokens", body, true)],
    ["body_loose", match("body_tokens", body)],
  ]) {
    if (!ft) continue;
    const share =
      leg === "body_loose"
        ? sql`(SELECT count(*) FROM json_each(${JSON.stringify(body)}) j WHERE instr(' '||f.body_tokens||' ',' '||j.value||' ')>0)>=${Math.ceil(enoughShare(body.length) * body.length)}`
        : raw("1");
    add(
      leg,
      sql`SELECT m.id,-bm25(sp_memory_fts) score FROM sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH ${ft} AND ${share} AND ${where} ORDER BY score DESC LIMIT ${c.gate.listK}`,
    );
  }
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
  const dense = !!(s.vector_enabled && d.embedder && d.vectors),
    agent = !!(s.agent_memory_enabled && d.agentMemory);
  const mode = req.rerank ?? s.rerank_mode,
    rerank = !!(
      d.reranker &&
      mode !== "off" &&
      time >= (s.rerank_paused_until ?? 0)
    );
  // The reranker's tokens are reserved only when it runs, from what is actually sent.
  const budget =
    (dense || agent || rerank) &&
    (await reserve(
      db,
      s,
      time,
      true,
      q.length,
      Number(dense) + Number(rerank) + Number(agent),
    ));
  if (dense || agent || rerank) explain.d1_round_trips++;
  const order = req.scope
    ? [...scopeKeys].sort(
        (a, b) => req.scope!.indexOf(a) - req.scope!.indexOf(b),
      )
    : scopeKeys;
  const partitions = order
    .slice(0, c.select.partitions)
    .map((x) => d.scope.partitionOf(x));
  if ((dense || agent) && order.length > partitions.length) {
    out.degraded.dense_partitions = true;
    out.skipped_partitions = order.length - partitions.length;
  }
  const external = async () => {
    const maps: Record<string, { id: string; score: number }[]> = {};
    if (dense && budget)
      try {
        const [v] = await d.embedder!.embed([q], "query");
        maps.dense = (
          await Promise.all(
            partitions.map((partition) =>
              d.vectors!.query(v, { partition, topK: c.gate.listK }),
            ),
          )
        )
          .flat()
          .sort((a, b) => b.score - a.score)
          .slice(0, c.gate.listK);
      } catch {
        out.degraded.dense = true;
      }
    if (agent && budget)
      try {
        maps.agent_memory = (
          await Promise.all(
            partitions.map((partition) =>
              d.agentMemory!.search(q, { partition, topK: 30 }),
            ),
          )
        )
          .flat()
          .map((x, i) => ({ ...x, score: 1 / (i + 1) }));
      } catch {
        out.degraded.agent_memory = true;
      }
    if (!budget) {
      out.degraded.dense = dense;
      out.degraded.rerank = rerank;
      out.degraded.agent_memory = agent;
    }
    return maps;
  };
  mark("resolve");
  const remote = await external();
  for (const [name, records] of Object.entries(remote))
    add(
      name,
      sql`SELECT m.id,j.value->>'score' score FROM json_each(${JSON.stringify(records)}) j CROSS JOIN sp_memories m ON m.${raw(name === "dense" ? "vector_id" : "external_memory_id")}=j.value->>'id' WHERE ${where} ORDER BY score DESC LIMIT ${c.gate.listK}`,
    );
  if (profiled.length)
    queries.push(
      stmt(
        "recall.profile",
        sql`SELECT j.key k,m.id id,coalesce(m.source_ref,'#'||m.id) s FROM json_each(${JSON.stringify(profiled.map((u) => '"' + u.replaceAll('"', '""') + '"'))}) j CROSS JOIN sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH j.value AND ${and(visible(d, p), scopeClause(req.scope), clean)} LIMIT ${PROFILE_ROW_LIMIT}`,
        "visible",
      ),
    );
  const lex = await db.batch(queries);
  mark("retrieve");
  explain.d1_round_trips++;
  const profDocs = new Map<string, Set<number>>();
  let profileTruncated = false;
  for (const [i, r] of lex.entries()) {
    if (queries[i].name === "recall.profile") {
      if (r.rows.length >= PROFILE_ROW_LIMIT) {
        profileTruncated = true;
        continue;
      }
      for (const x of r.rows as { k: number; id: number; s: string }[]) {
        const u = profiled[Number(x.k)];
        let set = profDocs.get(u);
        if (!set) profDocs.set(u, (set = new Set()));
        set.add(x.id);
      }
      continue;
    }
    const name = queries[i].name.slice(4);
    const hits = [...(legs[name] ?? []), ...(r.rows as Hit[])].sort(
      (a, b) => b.score - a.score,
    );
    legs[name] = hits.filter(
      (x, i) => hits.findIndex((y) => y.id === x.id) === i,
    );
  }
  const profiledSet = new Set(profiled);
  const avgTokens = Math.max(
    1,
    scopeStats.tokens / Math.max(1, scopeStats.docs),
  );
  const unitDf = (u: string) =>
    !profileTruncated && profDocs.has(u)
      ? profDocs.get(u)!.size
      : !profileTruncated && profiledSet.has(u)
        ? 0
        : Math.min(scopeStats.docs, df.get(u) ?? scopeStats.docs);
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
      );
      legs.graph = graph.hits;
      graph.rescue.forEach((v, k) => rescue.set(k, v));
      explain.d1_round_trips++;
    } catch {
      out.degraded.graph = true;
    }
  }
  mark("graph");
  const ranked = fuse(legs, c).slice(0, c.select.pool);
  if (!ranked.length && intent.hard && window && !options.soft)
    return recall(d, p, req, { ...options, soft: true });
  if (!ranked.length)
    return req.filter?.narrow?.length ||
      (req.filter?.narrow_any?.length && req.filter.fallback?.widen)
      ? fallback()
      : finish("no_candidates");
  const pool = ids(ranked.map((x) => x.id));
  const [detail, relations] = await db.batch([
    stmt(
      "recall.recheck",
      sql`SELECT ${columns},f.ident_tokens,f.body_tokens FROM sp_memories m LEFT JOIN sp_memory_fts f ON f.rowid=m.id WHERE m.id IN ${pool} AND ${where} LIMIT 60`,
      "visible",
    ),
    stmt(
      "recall.companions",
      sql`SELECT e.src_id a,e.dst_id b,e.relation FROM sp_edges e CROSS JOIN sp_memories ma ON ma.id=e.src_id CROSS JOIN sp_memories mb ON mb.id=e.dst_id WHERE (e.src_id IN ${pool} OR e.dst_id IN ${pool}) AND e.state='accepted' AND (e.src_version IS NULL OR e.src_version=ma.version) AND (e.dst_version IS NULL OR e.dst_version=mb.version) AND ${visible(d, p, "ma")} AND ${visible(d, p, "mb")} LIMIT 300`,
      "visible",
    ),
  ]);
  explain.d1_round_trips++;
  const rows = new Map((detail.rows as Row[]).map((x) => [x.id, x]));
  const weights = new Map(
    unique([...body, ...terms.ident]).map((u) => [
      u,
      weight(u) * (terms.ident.includes(u) ? 2 : 1),
    ]),
  );
  const sum = [...weights.values()].reduce((a, b) => a + b, 0) || 1;
  let rescued = 0;
  const fallbackRule = new Map<number, (typeof ranked)[number]["rule"]>();
  const items = ranked
    .flatMap((x) => {
      const m = rows.get(x.id);
      if (!m) return [];
      const words = new Set((m.ident_tokens + " " + m.body_tokens).split(" "));
      const shared = [...weights.keys()].filter((u) => words.has(u)),
        cov = shared.reduce((a, u) => a + weights.get(u)!, 0) / sum;
      const rare = shared.filter(
        (u) =>
          (!c.gate.rareDfMax || (df.get(u) ?? 0) <= c.gate.rareDfMax) &&
          (hasIdf
            ? weight(u) >= c.gate.rareIdf
            : u.length >= 4 || /[一-龥ぁ-ん]/.test(u)),
      );
      const leg = (l: string) => x.legs.find((y) => y.leg === l);
      const rank = leg("dense")?.rank ?? Infinity,
        moderate = rank <= gap.moderate;
      const nonTag = (lnE = x.ln_e ?? Infinity) => {
        if (gateV2)
          return admit({
            tag: 0,
            lnE,
            coverage: cov,
            denseRank: rank,
            regime: gap.regime,
            strongPrefix: gap.strong,
            loneIdent: weights.size === 1 && !!leg("ident") && cov === 1,
            temporalOnly: !weights.size && !!leg("temporal"),
          });
        if (
          (rare.length &&
            cov >= enoughShare(weights.size) &&
            (weights.size === 1 || shared.length >= 2 || leg("body_strict"))) ||
          // A lone identifier names what the caller wants even when a small corpus mentions it often.
          (weights.size === 1 && leg("ident") && cov === 1) ||
          (!weights.size && leg("temporal"))
        )
          return "R2";
        if (rank <= gap.strong) return "R3";
        if (
          rare.length &&
          (moderate ||
            (leg("ident") && rare.some((u) => terms.ident.includes(u))))
        )
          return "R4";
        if (
          rescue.has(x.id) &&
          (moderate || cov > 0 || rescue.get(x.id)! >= 2) &&
          rescued < Math.ceil(limit / 3)
        )
          return "R5";
        return null;
      };
      if (gateV2) {
        const docTokens =
          countTokens(m.ident_tokens) + countTokens(m.body_tokens);
        const lnE = lnChance(
          shared,
          unitDf,
          scopeStats.docs,
          Math.max(1, docTokens) / avgTokens,
        );
        x.ln_e = Number.isFinite(lnE) ? lnE : null;
        x.rule = admit({
          tag: leg("tag")?.raw ?? 0,
          lnE,
          coverage: cov,
          denseRank: rank,
          regime: gap.regime,
          strongPrefix: gap.strong,
          loneIdent: weights.size === 1 && !!leg("ident") && cov === 1,
          temporalOnly: !weights.size && !!leg("temporal"),
        });
        if (x.rule === "R1") fallbackRule.set(x.id, nonTag(lnE));
      } else if (options.baseline)
        x.rule = options.baseline(
          n,
          rank,
          leg("dense")?.raw ?? 0,
          shared.length / (weights.size || 1),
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
        m.lifecycle === "superseded"
          ? 0.5
          : m.lifecycle === "historical" && !intent.history
            ? 0.6
            : 1;
      x.score *= x.decay * x.lifecycle_factor;
      return [{ ...x, words, m }];
    })
    .sort((a, b) => b.score - a.score);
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
    .map((x) => x.ln_e)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  const lnBest = lnOrder[0] ?? Infinity;
  const lnSecond = lnOrder[1] ?? Infinity;
  const marginOf = (x: (typeof items)[number]) =>
    typeof x.ln_e === "number" && byMargin(x.ln_e, lnBest, lnSecond);
  let rerankRan = false;
  // One long thread or chat may not fill the reranker's window and the answer on its own.
  const counts = new Map<string, number>();
  const candidates = items.filter((x) => {
    const k = x.m.source_ref ?? "#" + x.id;
    const count = counts.get(k) ?? 0;
    counts.set(k, count + 1);
    return count < c.select.perSource;
  });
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
    const pairs: { id: number; text: string }[] = [];
    let tokens = 0;
    const siblings = new Map(
      candidates
        .filter((x) => x.m.source_ref && x.m.source_seq != null)
        .map((x) => [
          JSON.stringify([x.m.scope_key, x.m.source_ref, x.m.source_seq]),
          x.m,
        ]),
    );
    for (const x of balancedPool(candidates, (v) => v.m.kind, c.rerank.max)) {
      const adjacent = (offset: number) => {
        const m = siblings.get(
          JSON.stringify([
            x.m.scope_key,
            x.m.source_ref,
            (x.m.source_seq ?? 0) + offset,
          ]),
        );
        return m && !["dream", "digest"].includes(m.origin)
          ? m.body
          : undefined;
      };
      const context =
        x.m.body.length < 300
          ? frameTurn(x.m.body, adjacent(-1), adjacent(1))
          : x.m.body;
      const text = scrub(d.privacy, t, x.m.title + "\n" + context);
      if (
        text.state === "held" ||
        x.m.origin === "digest" ||
        x.m.origin === "dream"
      )
        continue;
      x.excerpt_windows = excerptWindows(text.text, [...weights.keys()], {
        chars: c.rerank.excerptChars,
        windows: options.windows,
        weights,
      });
      for (const span of x.excerpt_windows) {
        const snippet = text.text.slice(...span),
          cost = Math.ceil(snippet.length * 0.75);
        if (pairs.length < c.rerank.max && tokens + cost <= c.rerank.tokens) {
          tokens += cost;
          pairs.push({ id: x.id, text: snippet });
        }
      }
    }
    const allowed =
      pairs.length > 0 &&
      (await reserve(db, s, time, true, tokens + q.length, 0));
    if (pairs.length) explain.d1_round_trips++;
    if (pairs.length && !allowed) out.degraded.rerank = true;
    if (allowed)
      try {
        const scores = await d.reranker!.rank(
          q,
          pairs.map((x) => x.text),
        );
        check(
          scores.length === pairs.length &&
            scores.every(
              (x) =>
                Number.isFinite(x) &&
                (d.reranker!.scale !== "probability" || (x >= 0 && x <= 1)),
            ),
        );
        const logits =
          d.reranker!.scale === "probability" ? scores.map(logit) : scores;
        rerankRan = true;
        const best = new Map<number, number>();
        pairs.forEach(({ id }, i) =>
          best.set(id, Math.max(best.get(id) ?? -Infinity, logits[i])),
        );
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
          unread = chance(sorted[sorted.length >> 1]),
          most = Math.max(...candidates.map((x) => x.score)) || 1;
        for (const x of candidates) {
          const l = best.get(x.id);
          if (l !== undefined) x.rerank_logit = l;
          if (gateV2) {
            if (x.rule !== "R5" && x.rule !== "R6")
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
        if (s.rerank_failures) await breaker(db, time, true);
      } catch {
        out.degraded.rerank = true;
        await breaker(db, time, false);
      }
  }
  if (gateV2 && !rerankRan)
    for (const x of candidates)
      if (x.rule !== "R5" && x.rule !== "R6")
        x.rule = confirm(x.rule, null, false, undefined, marginOf(x));
  mark("rerank");
  if (req.explain)
    explain.results = items.map(({ m: _memory, words: _words, ...x }) => x);
  const pass = candidates
    .filter((x) => x.rule || req.abstain === "off")
    .sort((a, b) => b.score - a.score);
  const selected = mmr(pass, c.mmr.lambda, 60);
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
  const sources = new Map<string, RecalledMemory>(),
    admittedSources = new Set<string>(),
    emitted = new Set<number>();
  let admittedCount = 0;
  for (const x of selected) {
    if (emitted.has(x.id)) continue;
    const v = view(x.m),
      source = v.source_ref ?? "#" + v.id,
      prev = sources.get(source);
    if (prev && req.dedupe !== "none") {
      if (prev.supporting.length < 2)
        prev.supporting.push({ id: x.id, excerpt: v.body.slice(0, 300) });
      continue;
    }
    if (out.memories.length + out.open_questions.length >= limit) continue;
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
      denied_by: conflicts.filter((id) => rows.get(id)?.kind === "denial"),
      supporting: [],
    };
    sources.set(source, item);
    if (x.rule) {
      admittedSources.add(source);
      admittedCount++;
    }
    emitted.add(x.id);
    (v.lifecycle === "open_question" ? out.open_questions : out.memories).push(
      item,
    );
    for (const m of companions) {
      if (emitted.has(m.id)) continue;
      if (out.memories.length + out.open_questions.length >= limit) {
        if (item.supporting.length < 2)
          item.supporting.push({ id: m.id, excerpt: m.body.slice(0, 300) });
        continue;
      }
      const other: RecalledMemory = {
        ...view(m),
        score: x.score,
        evidence: "graph",
        match_legs: ["companion"],
        conflicts: [x.id],
        denied_by: [],
        supporting: [],
      };
      const otherSource = m.source_ref ?? "#" + m.id;
      emitted.add(m.id);
      sources.set(otherSource, other);
      if (x.rule) admittedSources.add(otherSource);
      out.memories.push(other);
    }
  }
  if (req.fill) {
    const fillLimit = req.fill === true ? limit : bounded(req.fill, 1, 20);
    const floor = c.gate.logitFloor;
    const ungrounded = candidates
      .filter(
        (x) =>
          !x.rule &&
          !(
            cal &&
            floor !== null &&
            x.rerank_logit !== null &&
            x.rerank_logit < floor - 1e-6
          ),
      )
      .sort((a, b) => b.score - a.score);
    const tail = mmr(ungrounded, c.mmr.lambda, 60);
    const ctxOut: RecalledMemory[] = [];
    const ctxSources = new Set<string>(sources.keys());
    for (const x of tail) {
      if (ctxOut.length >= fillLimit) break;
      if (emitted.has(x.id)) continue;
      const v = view(x.m),
        source = v.source_ref ?? "#" + v.id;
      if (req.dedupe !== "none" && ctxSources.has(source)) continue;
      ctxSources.add(source);
      emitted.add(x.id);
      ctxOut.push({
        ...v,
        score: x.score,
        evidence: "context",
        match_legs: x.legs.map((l) => l.leg),
        conflicts: [],
        denied_by: [],
        supporting: [],
      });
    }
    out.context = ctxOut;
  }
  if (req.frame) {
    const targets = [...out.memories, ...(out.context ?? [])]
      .slice(0, 8)
      .filter((m) => m.source_ref != null && m.source_seq != null);
    if (targets.length) {
      const frameWhere = and(
        visible(d, p, "m"),
        scopeClause(req.scope),
        clean,
        raw("m.origin NOT IN ('dream','digest')"),
        tags.filterPredicate,
        ...lifecycleAllowed,
      );
      const [framed] = await db.batch([
        stmt(
          "recall.frame",
          sql`SELECT m.id,m.scope_key,m.source_ref,m.source_seq,m.title,m.body,m.canonical_name,m.aliases,(SELECT tags_json FROM sp_memory_revisions r WHERE r.memory_id=m.id AND r.version=m.version) tags_json FROM sp_memories s CROSS JOIN sp_memories m ON m.source_ref=s.source_ref AND m.source_seq BETWEEN s.source_seq-1 AND s.source_seq+1 AND m.scope_key=s.scope_key AND m.id<>s.id WHERE s.id IN ${ids(targets.map((x) => x.id))} AND s.source_ref IS NOT NULL AND s.source_seq IS NOT NULL AND ${frameWhere} LIMIT 16`,
          "visible",
        ),
      ]);
      explain.d1_round_trips++;
      const neighbors = new Map(
        (
          framed.rows as {
            id: number;
            scope_key: string;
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
            JSON.stringify([row.scope_key, row.source_ref, row.source_seq]),
            row,
          ]),
      );
      let budgetTokens = frameTokens;
      for (const target of targets) {
        const fr: { before?: string; after?: string } = {};
        for (const [side, offset] of [
          ["before", -1],
          ["after", 1],
        ] as const) {
          const nb = neighbors.get(
            JSON.stringify([
              target.scope,
              target.source_ref,
              target.source_seq! + offset,
            ]),
          );
          if (!nb || emitted.has(nb.id)) continue;
          const cost = Math.ceil(nb.body.length / 4);
          if (cost > budgetTokens) continue;
          fr[side] = nb.body;
          budgetTokens -= cost;
          emitted.add(nb.id);
        }
        if (fr.before || fr.after) target.frame = fr;
      }
    }
  }
  out.grounded = admittedCount > 0;
  out.independent_evidence_count = admittedSources.size;
  out.match_confidence = !admittedSources.size
    ? "none"
    : pass.some((x) => x.rule && !["R4", "R5"].includes(x.rule))
      ? "strong"
      : "weak";
  return finish(sources.size ? null : "gate");
}
