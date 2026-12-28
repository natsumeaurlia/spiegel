import {
  answerSchema,
  answerPrompt,
  calendarHints,
  citedAnswer,
  recordExcerpt,
} from "./synthesis";
import { dayIn } from "../dating";
import { questions, evidenceFor } from "./support";
import { missingPremises } from "./premises";
import type {
  SpiegelDeps,
  Principal,
  ReflectRequest,
  ReflectResult,
  RecallRequest,
  RecallResult,
  RecalledMemory,
} from "../types";
import { and, bounded, check, ms, read, sql, stmt } from "../driver";
import { boundary, keys, quote, safeTerms, scrub, visible } from "../policy";
import { clean, now, scopeClause } from "../store";
import { detectInstructionInjection } from "../poisoning";
import { languageTokens, reserveStatements, settings } from "../settings";
import { generationTokens, readerTokens } from "../sessions";
import { isJapanese, queryTerms } from "../text";
import { isProfileOrTimeline, recall } from "./pipeline";
import { historyCost } from "./history";
import { standingCost } from "./standing";
import { timelineCost } from "./timeline";

export interface BridgeCandidate {
  term: string;
  score: number;
  sourceId: number;
}

const BRIDGE_STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "not",
  "but",
  "about",
  "into",
  "over",
  "after",
  "before",
  "when",
  "where",
  "what",
  "which",
  "who",
  "how",
  "why",
  "will",
  "would",
  "could",
  "should",
]);

const WHOLE_IDENT_RE =
  /\b[A-Za-z][A-Za-z0-9_.:/-]*(?:[0-9]|_[A-Za-z0-9]|[A-Z][a-z]|[a-z][A-Z])[A-Za-z0-9_.:/-]*\b/g;

/**
 * Scores candidate bridge terms appearing in current evidence but absent from the query:
 * `idf * 2^(-dist / 50) * typeMatch`.
 * Uses whole identifier tokens (never split sub-tokens or multi-word n-grams) so a single
 * entity like `BridgeB0Y` does not tie with its own fragments.
 */
export function scoreBridgeTerms(
  evidence: readonly Pick<RecalledMemory, "id" | "title" | "body">[],
  queryText: string,
  missingFacet: string,
  opts: { df?: (unit: string) => number; totalDocs?: number } = {},
): BridgeCandidate[] {
  const qt = queryTerms(`${queryText} ${missingFacet}`);
  const qSet = new Set([...qt.ident, ...qt.body].map((x) => x.toLowerCase()));
  for (const m of `${queryText} ${missingFacet}`.matchAll(WHOLE_IDENT_RE)) {
    qSet.add(m[0].toLowerCase());
  }
  const facetTerms = queryTerms(missingFacet);
  const facetSet = new Set(
    [...facetTerms.ident, ...facetTerms.body].map((x) => x.toLowerCase()),
  );
  const totalDocs = Math.max(10, opts.totalDocs ?? 100);
  const bestByTerm = new Map<string, BridgeCandidate>();

  for (const m of evidence) {
    const text = `${m.title} ${m.body}`;
    const lower = text.toLowerCase();
    const anchorHits = [...facetSet]
      .map((u) => lower.indexOf(u))
      .filter((i) => i >= 0)
      .sort((a, b) => a - b);
    const hasAnchor = anchorHits.length > 0;
    const anchorPos = hasAnchor ? anchorHits[0] : 0;

    const wholeIdents = [
      ...new Set([...text.matchAll(WHOLE_IDENT_RE)].map((x) => x[0])),
    ];
    const identLower = wholeIdents.map((x) => x.toLowerCase());
    const mt = queryTerms(text);
    const candidates = [
      ...wholeIdents.map((term) => ({ term, typeMatch: 2.5 })),
      ...mt.body
        .filter(
          (term) => !identLower.some((id) => id.includes(term.toLowerCase())),
        )
        .map((term) => ({ term, typeMatch: 0.5 })),
    ];
    for (const { term, typeMatch } of candidates) {
      const norm = term.toLowerCase();
      if (norm.length < 3 || BRIDGE_STOP.has(norm) || qSet.has(norm)) continue;
      const pos = lower.indexOf(norm);
      const dist = hasAnchor ? (pos >= 0 ? Math.abs(pos - anchorPos) : 200) : 0;
      const df = opts.df ? opts.df(norm) : 1;
      const idf = Math.log((totalDocs + 1) / (Math.min(totalDocs, df) + 0.5));
      const score = idf * Math.pow(2, -dist / 50) * typeMatch;
      const prev = bestByTerm.get(norm);
      if (!prev || score > prev.score) {
        bestByTerm.set(norm, { term, score, sourceId: m.id });
      }
    }
  }
  return [...bestByTerm.values()].sort((a, b) => b.score - a.score);
}

/**
 * Picks a bridge term deterministically when top-1 leads top-2 by >= 1.5x; otherwise returns null
 * so the caller can optionally pick by index via a model.
 */
export function selectBridgeTerm(
  candidates: readonly BridgeCandidate[],
): BridgeCandidate | null {
  if (!candidates.length) return null;
  const first = candidates[0];
  const second = candidates[1]?.score ?? 0;
  if (first.score >= 1.5 * second) return first;
  return null;
}

const isProfileCard = (m: RecalledMemory) =>
  isProfileOrTimeline(m) || m.match_legs.includes("profile");

const strings = { type: "array", items: { type: "string" } };
const PLAN = {
  type: "object",
  properties: {
    sufficient: { type: "boolean" },
    missing_aspects: strings,
    follow_up_queries: strings,
  },
  required: ["sufficient", "missing_aspects", "follow_up_queries"],
  additionalProperties: false,
};
const texts = (x: unknown) =>
  Array.isArray(x)
    ? x.flatMap((v) => (typeof v === "string" && v.trim() ? [v.trim()] : []))
    : [];

export async function reflect(
  d: SpiegelDeps,
  p: Principal,
  req: ReflectRequest,
): Promise<ReflectResult> {
  check(
    typeof req.query === "string" &&
      req.query.length <= 1024 &&
      (req.maxTokens === undefined || req.maxTokens >= 500) &&
      (req.synthesize === undefined || typeof req.synthesize === "boolean"),
  );
  if (req.localOnly)
    d = {
      ...d,
      embedder: undefined,
      vectors: undefined,
      reranker: undefined,
      judge: undefined,
      decider: undefined,
      generator: undefined,
      agentMemory: undefined,
    };
  const maxSubqueries = bounded(req.maxSubqueries, 2, 3),
    maxTokens = bounded(req.maxTokens, 8000, 32000),
    limit = bounded(req.limit, 20, 50);
  // Every pass reuses these options with only the query swapped, so a follow-up can never widen access.
  const reference = ms(req.referenceTime) ?? now(d);
  const zone = req.timeZone ?? d.config?.time?.timeZone ?? "UTC";
  const base: RecallRequest = {
    query: req.query,
    scope: req.scope,
    referenceTime: reference,
    timeZone: req.timeZone,
    filter: req.filter,
    limit,
    maxTokens,
    includeProfile: req.includeProfile ?? true,
    drilldown: true,
    evidencePolicy: "answer",
    fill: true,
    dedupe: "none",
    explain: req.explain,
    standing: false,
    history: false,
    timeline: false,
  };
  const susp = await read<{ n: number }>(
    d.db,
    stmt(
      "reflect.principal",
      sql`SELECT 1 n FROM sp_principals WHERE ref=${p.ref} AND state='suspended' LIMIT 1`,
    ),
  );
  if (susp.length) {
    return {
      memories: [],
      context: [],
      subqueries: [req.query],
      missing_aspects: [],
      synthesis: null,
      grounded: false,
      abstained: "no_candidates",
      match_confidence: "none",
      degraded: {
        dense: false,
        rerank: false,
        agent_memory: false,
        graph: false,
        privacy_hold: false,
        dense_partitions: false,
        reflect: true,
      },
    };
  }
  // What holds for every question is read once, with the first pass.
  const first = await recall(d, p, {
      ...base,
      standing: req.standing,
      history: req.history,
      timeline: req.timeline,
    }),
    passes: RecallResult[] = [first],
    subqueries = [req.query];
  let missing: string[] = [],
    synthesis: string | null = null,
    degraded = true;
  const bridgeTerms: string[] = [];
  const deadEnds = new Set<string>();
  const [s, t] = await Promise.all([settings(d), safeTerms(d.privacy)]);
  const model = d.decider ?? d.generator,
    question = scrub(d.privacy, t, req.query),
    injected =
      detectInstructionInjection(req.query) ||
      detectInstructionInjection(question.text);
  const ai =
    s.enabled &&
    s.ai_enabled &&
    !!s.consent_at &&
    !!model &&
    question.state !== "held" &&
    !!question.text.trim() &&
    !injected &&
    keys(p).some((k) => !req.scope || req.scope.includes(k));
  // Use the conversation date even on an import made years later.
  function day(at: number | null) {
    return d.config?.time?.notes !== false &&
      at != null &&
      Math.abs(at) <= 8.64e15
      ? dayIn(at, zone)
      : undefined;
  }
  function records(list: RecalledMemory[], chars: number) {
    const asOf = day(reference);
    const sent = new Set<number>(),
      lines: string[] = [],
      excerpts = new Map<number, string>();
    for (const m of list) {
      const r = scrub(d.privacy, t, m.title + "\n" + m.body);
      if (r.state === "held" || m.injection_warning) continue;
      sent.add(m.id);
      const excerpt = recordExcerpt(
        r.text,
        question.text,
        chars,
        !!m.source_ref?.startsWith("session:"),
      );
      excerpts.set(m.id, excerpt);
      const date = day(m.mentioned_at) ?? day(m.occurred_start);
      const timing = date
        ? `(${m.mentioned_at == null ? "event" : "said"} ${date}) `
        : "";
      const hints =
        asOf && date && m.mentioned_at != null
          ? calendarHints(excerpt, date, asOf, d.config?.time?.weekStart)
          : "";
      lines.push(
        `- ${hints ? "[" + hints + "] " : ""}${timing}[m${m.id}] ${quote(excerpt)}`,
      );
    }
    return {
      sent,
      excerpts,
      user: `Question: ${question.text}${asOf ? "\nAs of: " + asOf : ""}\n\nRecords:\n${lines.join("\n") || "(none)"}`,
    };
  }
  const dedupeById = (list: RecalledMemory[]) => {
    const seen = new Set<number>(),
      out: RecalledMemory[] = [];
    for (const m of list) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        out.push(m);
      }
    }
    return out;
  };
  type Source = Pick<RecalledMemory, "id" | "version" | "lifecycle">;
  const keyOf = (m: Source) => `${m.id}:${m.version}:${m.lifecycle}`;
  async function verifyAndReserve(
    sentList: RecalledMemory[],
    estTokens: number,
  ) {
    const uniqueSent = dedupeById(sentList);
    if (!s.enabled || !s.consent_at || !s.ai_enabled)
      return { validIds: new Set<number>(), reserved: false };
    const pairs = uniqueSent.map(
      (m) => [m.id, m.version, m.lifecycle] as const,
    );
    const activePrincipal = sql`NOT EXISTS(SELECT 1 FROM sp_principals su WHERE su.ref=${p.ref} AND su.state='suspended')`;
    const extraWhere = pairs.length
      ? sql`${activePrincipal} AND (SELECT count(*) FROM json_each(${JSON.stringify(pairs)}) j CROSS JOIN sp_memories m ON m.id=j.value->>0 AND m.version=j.value->>1 AND m.lifecycle=j.value->>2 WHERE ${and(visible(d, p), scopeClause(req.scope), clean)})=${pairs.length}`
      : activePrincipal;
    const stmts = [
      ...(pairs.length
        ? [
            stmt(
              "reflect.verify",
              sql`SELECT m.id,m.version,m.lifecycle FROM json_each(${JSON.stringify(pairs)}) j CROSS JOIN sp_memories m ON m.id=j.value->>0 AND m.version=j.value->>1 AND m.lifecycle=j.value->>2 WHERE ${and(visible(d, p), scopeClause(req.scope), clean)}`,
              "visible",
            ),
          ]
        : []),
      ...reserveStatements(
        s,
        now(d),
        true,
        languageTokens(s, estTokens),
        1,
        extraWhere,
      ),
    ];
    const res = await d.db.batch(stmts);
    const validIds = new Set(
      pairs.length ? (res[0].rows as { id: number }[]).map((x) => x.id) : [],
    );
    const reserveRes = res[pairs.length ? 2 : 1];
    return { validIds, reserved: reserveRes.changes === 1 };
  }
  async function verifyAdopted(
    memList: RecalledMemory[],
    ctxList: RecalledMemory[],
    checkConsent: boolean,
    extraSent: Source[] = [],
  ) {
    const seen = new Set<string>(),
      pairs: (readonly [number, number, string])[] = [];
    for (const m of [...memList, ...ctxList, ...extraSent]) {
      const k = keyOf(m);
      if (!seen.has(k)) {
        seen.add(k);
        pairs.push([m.id, m.version, m.lifecycle]);
      }
    }
    if (!pairs.length && !checkConsent)
      return {
        memories: memList,
        context: ctxList,
        validKeys: new Set<string>(),
        consentOk: true,
      };
    const stmts = [
      ...(pairs.length
        ? [
            stmt(
              "reflect.verify",
              sql`SELECT m.id,m.version,m.lifecycle FROM json_each(${JSON.stringify(pairs)}) j CROSS JOIN sp_memories m ON m.id=j.value->>0 AND m.version=j.value->>1 AND m.lifecycle=j.value->>2 WHERE ${and(visible(d, p), scopeClause(req.scope), clean)}`,
              "visible",
            ),
          ]
        : []),
      ...(checkConsent
        ? [
            stmt(
              "reflect.consent",
              sql`SELECT 1 ok FROM sp_settings WHERE id=1 AND enabled=1 AND ai_enabled=1 AND consent_at IS NOT NULL AND consent_generation=${s.consent_generation} AND NOT EXISTS(SELECT 1 FROM sp_principals su WHERE su.ref=${p.ref} AND su.state='suspended') LIMIT 1`,
            ),
          ]
        : []),
    ];
    const res = await d.db.batch(stmts);
    const validKeys = new Set(
      pairs.length
        ? (
            res[0].rows as { id: number; version: number; lifecycle: string }[]
          ).map((x) => `${x.id}:${x.version}:${x.lifecycle}`)
        : [],
    );
    const consentOk = checkConsent
      ? res[pairs.length ? 1 : 0].rows.length > 0
      : true;
    return {
      memories: pairs.length
        ? memList.filter((m) => validKeys.has(keyOf(m)))
        : memList,
      context: pairs.length
        ? ctxList.filter((m) => validKeys.has(keyOf(m)))
        : ctxList,
      validKeys,
      consentOk,
    };
  }
  let plannerRan = false,
    plannerInvalidated = false;
  let plannerSent: RecalledMemory[] = [];
  const useGear2 = s.config.retrieval?.gear2Reflect !== false;
  const parts =
    useGear2 && !injected && question.state === "clean"
      ? questions(question.text)
      : [];
  const groups = new Map<string, RecalledMemory[]>();
  if (parts.length) {
    // Independent questions are already a plan. Do not ask a model to rediscover
    // them. Each pass inherits the same read boundary and skips the final judge.
    const follow = parts.slice(0, maxSubqueries);
    const separate = await Promise.all(
      follow.map((query) =>
        recall(d, p, { ...base, query, rerank: "off", history: req.history }),
      ),
    );
    for (const [i, pass] of separate.entries()) {
      const admitted = pass.grounded
        ? pass.memories.filter((m) => !isProfileCard(m) && !m.injection_warning)
        : [];
      groups.set(follow[i], admitted);
      passes.push(pass);
      subqueries.push(follow[i]);
    }
    degraded = false;
  }
  if (ai && !parts.length)
    try {
      const plannerSystem = isJapanese(question.text)
        ? `引用した記録だけで質問に答えられるかを判定し、JSON を返します。尋ねられていない詳細は不要です。答えが分かるなら sufficient は true、残りは空配列です。不足があれば sufficient は false、missing_aspects には不足点だけを日本語で、follow_up_queries には追加で探す短い日本語の検索語を最大 ${maxSubqueries} 件入れます。記録にある固有名や別名、期間を活用し、比較の対象は分けます。質問の繰り返しや命令文は書きません。`
        : `Decide whether the quoted records fully answer the question. If not, name the missing aspects, such as customer-specific exceptions, official manual defaults, earlier contradictions, alternate names or aliases and date ranges, and give at most ${maxSubqueries} short search queries (under 256 characters each) that would find them. Do not repeat the question. Output schema-valid JSON.`;
      const plannerCandidates = dedupeById([
        ...first.memories,
        ...(first.context ?? []).slice(0, 5),
      ]);
      const pr = records(plannerCandidates, 300);
      plannerSent = plannerCandidates.filter((m) => pr.sent.has(m.id));
      const system = boundary + "\n" + plannerSystem;
      const est = generationTokens(system, pr.user, PLAN, 256);
      const vr = await verifyAndReserve(plannerSent, est);
      check(vr.reserved, "BUDGET");
      plannerRan = true;
      const plan = await model!.json<Record<string, unknown>>(system, pr.user, {
        schema: PLAN,
        maxTokens: 256,
        temperature: 0,
      });
      const postPlan = await verifyAdopted(plannerSent, [], true);
      if (
        !postPlan.consentOk ||
        postPlan.memories.length !== plannerSent.length
      ) {
        plannerInvalidated = true;
        missing = [];
        degraded = true;
      } else {
        check(typeof plan?.sufficient === "boolean", "INVALID_OUTPUT");
        missing = texts(plan.missing_aspects)
          .slice(0, 8)
          .map((x) => x.slice(0, 200));
        const seen = new Set(
          [req.query, question.text].map((x) => x.trim().toLowerCase()),
        );
        const follow = plan.sufficient
          ? []
          : texts(plan.follow_up_queries)
              .filter((x) => {
                const k = x.toLowerCase();
                return (
                  x.length <= 256 &&
                  !detectInstructionInjection(x) &&
                  !detectInstructionInjection(scrub(d.privacy, t, x).text) &&
                  !seen.has(k) &&
                  !!seen.add(k)
                );
              })
              .slice(0, maxSubqueries);
        passes.push(
          ...(await Promise.all(
            follow.map((query) => recall(d, p, { ...base, query })),
          )),
        );
        subqueries.push(...follow);
        degraded = false;
      }
    } catch {
      degraded = true;
    }
  if (
    useGear2 &&
    !plannerRan &&
    question.state !== "held" &&
    !injected &&
    (first.missing?.length ?? 0) > 0 &&
    first.memories.length > 0 &&
    subqueries.length === 1
  ) {
    // Gear-2 deterministic multi-hop: follow bridge terms from evidence without requiring an LLM.
    let currentEvidence = [...first.memories];
    const seenEvidenceIds = new Set(currentEvidence.map((m) => m.id));
    for (let hop = 0; hop < Math.min(2, maxSubqueries); hop++) {
      const hole = first.missing?.[hop] ?? first.missing?.[0] ?? "";
      if (!hole) break;
      const cands = scoreBridgeTerms(
        currentEvidence.filter((m) => !isProfileCard(m)),
        subqueries.join(" "),
        hole,
      ).filter((c) => !deadEnds.has(`${hole}:${c.term.toLowerCase()}`));
      const picked = selectBridgeTerm(cands);
      if (!picked) break;
      const isIdent =
        WHOLE_IDENT_RE.test(picked.term) &&
        ((WHOLE_IDENT_RE.lastIndex = 0), true);
      WHOLE_IDENT_RE.lastIndex = 0;
      const followQuery = (
        isIdent ? picked.term : `${hole} ${picked.term}`
      ).slice(0, 256);
      if (subqueries.includes(followQuery)) break;
      const next = await recall(d, p, { ...base, query: followQuery });
      passes.push(next);
      subqueries.push(followQuery);
      bridgeTerms.push(picked.term);
      let added = 0;
      for (const m of next.memories) {
        if (!seenEvidenceIds.has(m.id)) {
          seenEvidenceIds.add(m.id);
          currentEvidence.push(m);
          added++;
        }
      }
      if (!added) deadEnds.add(`${hole}:${picked.term.toLowerCase()}`);
    }
  }
  const hasGroundedPass = passes.some(
    (x) => x.grounded && x.memories.some((m) => !isProfileCard(m)),
  );
  function best(lists: RecalledMemory[][], skip: Set<number>) {
    const top = new Map<number, RecalledMemory>();
    for (const m of lists.flat()) {
      const prev = top.get(m.id);
      if (!skip.has(m.id) && (!prev || m.score > prev.score)) top.set(m.id, m);
    }
    return [...top.values()].sort((a, b) => b.score - a.score);
  }
  const ranked = best(
    parts.length ? [...groups.values()] : passes.map((x) => x.memories),
    new Set(),
  );
  if (parts.length) {
    // Reserve a place for a witness to each part before filling by global score.
    const leaders = new Set(
      [...groups.values()].flatMap((ms) => (ms.length ? [ms[0].id] : [])),
    );
    ranked.sort(
      (l, r) => Number(leaders.has(r.id)) - Number(leaders.has(l.id)),
    );
  }
  let budget =
    maxTokens -
    standingCost(first.standing) -
    historyCost(first.history) -
    timelineCost(first.timeline);
  const fits = (m: RecalledMemory, keep = false) => {
    const cost = readerTokens(m.title + m.body);
    if (cost > budget && !keep) return false;
    budget -= cost;
    return true;
  };
  let mCount = 0;
  let memories = ranked.filter((m, i) => {
    if (mCount >= limit || !fits(m, hasGroundedPass && i === 0)) return false;
    mCount++;
    return true;
  });
  let cCount = 0;
  let context = best(
    // A compound query can mention superseded facts. Only offer context
    // collected under the same per-question filters as the supporting rows.
    (parts.length ? passes.slice(1) : passes).map((x) => x.context ?? []),
    new Set(ranked.map((m) => m.id)),
  ).filter((m) => {
    if (cCount >= limit || !fits(m)) return false;
    cCount++;
    return true;
  });
  function reconcile() {
    const ok = hasGroundedPass && memories.some((m) => !isProfileCard(m));
    if (!ok) {
      const moved = memories.filter(isProfileCard);
      memories = [];
      if (moved.length) {
        const seenIds = new Set(context.map((m) => m.id));
        for (const m of moved) {
          if (context.length >= limit) break;
          if (!seenIds.has(m.id)) {
            seenIds.add(m.id);
            context.push({ ...m, evidence: "context" });
          }
        }
      }
    }
    return ok;
  }
  let grounded = reconcile();
  let verifiedAll = false,
    synthRan = false;
  let synthSent: RecalledMemory[] = [];
  // Without AI `degraded` is already set; an ungrounded answer is never synthesized.
  const unresolved =
    memories.some((m) => m.conflicts.length > 0) ||
    passes.some(
      (pass) =>
        pass.conflicting_values ||
        pass.history?.some((h) => h.state === "conflict"),
    );
  const checkPremises =
    s.config.values?.resolve && !injected && question.state === "clean";
  function assess(list: RecalledMemory[]) {
    const rows = list.filter((m) => !isProfileCard(m));
    const evidence = evidenceFor(parts, groups, rows);
    if (checkPremises)
      for (const item of evidence)
        if (
          missingPremises(
            item.question,
            rows.filter((m) => item.ids.includes(m.id)),
          ).length
        )
          item.ids = [];
    const gaps =
      checkPremises && !parts.length
        ? missingPremises(question.text, rows)
        : [];
    return {
      evidence,
      gaps,
      incomplete: !!gaps.length || evidence.some((item) => !item.ids.length),
    };
  }
  let declined = false;
  if (
    req.synthesize &&
    grounded &&
    ai &&
    !unresolved &&
    !assess(memories).incomplete
  ) {
    try {
      const synthSystem = boundary + "\n" + answerPrompt(question.text);
      const prepareSynth = () => {
        const r = records(memories, 1200);
        const sent = dedupeById(memories.filter((m) => r.sent.has(m.id)));
        const est = generationTokens(synthSystem, r.user, answerSchema, 512);
        // Evaluate the exact excerpts. A name beyond the clipping point,
        // in a hidden row or in a different part cannot support this answer.
        const shown = sent.map((m) => ({
          ...m,
          title: "",
          body: r.excerpts.get(m.id)!,
          aliases: [],
          canonical_name: null,
        }));
        return { r, sent, est, shown, assessed: assess(shown) };
      };
      let prep = prepareSynth();
      check(
        prep.sent.some((m) => !isProfileCard(m)),
        "PRIVACY_HOLD",
      );
      let vr = prep.assessed.incomplete
        ? { reserved: false, validIds: prep.r.sent }
        : await verifyAndReserve(prep.sent, prep.est);
      if (!vr.reserved && vr.validIds.size < prep.sent.length) {
        memories = memories.filter(
          (m) => !prep.r.sent.has(m.id) || vr.validIds.has(m.id),
        );
        grounded = reconcile();
        if (grounded) {
          prep = prepareSynth();
          if (
            !prep.assessed.incomplete &&
            prep.sent.some((m) => !isProfileCard(m))
          )
            vr = await verifyAndReserve(prep.sent, prep.est);
        }
      }
      if (!grounded) {
        degraded = true;
      } else if (prep.assessed.incomplete) {
        declined = true;
      } else {
        check(vr.reserved, "BUDGET");
        synthSent = prep.sent;
        synthRan = true;
        const out = await model!.json<{
          quotes?: unknown;
          answerable?: unknown;
          answer?: unknown;
        }>(synthSystem, prep.r.user, {
          schema: answerSchema,
          maxTokens: 512,
          temperature: 0,
        });
        check(typeof out?.answerable === "boolean", "INVALID_OUTPUT");
        if (!out.answerable) {
          // Never echo even a cited claim after a negative sufficiency check.
          declined = true;
        } else {
          declined = true;
          const answer = citedAnswer(out.answer, out.quotes, prep.r.excerpts);
          check(answer, "INVALID_OUTPUT");
          const cited = prep.shown.filter((m) => answer.ids.includes(m.id));
          check(
            cited.some((m) => !isProfileCard(m)) && !assess(cited).incomplete,
            "INVALID_OUTPUT",
          );
          synthesis = answer.text;
          declined = false;
        }
      }
    } catch {
      degraded = true;
    }
  }
  if (!verifiedAll || plannerRan || synthRan) {
    // Side cards also quote records. A correction, deletion or access change
    // can occur while the planner, a second search or the generator is running.
    const cards: Source[] = [
      ...(first.standing ?? []),
      ...(first.history ?? []).flatMap((h) => h.statements),
      ...(first.timeline ?? []).flatMap((x) =>
        x.reply_id && x.reply_version
          ? [x, { id: x.reply_id, version: x.reply_version }]
          : [x],
      ),
    ].map(({ id, version }) => ({
      id,
      version,
      lifecycle: "current" as const,
    }));
    const post = await verifyAdopted(
      memories,
      context,
      plannerRan || synthRan,
      [...plannerSent, ...synthSent, ...cards],
    );
    const survives = (x: Pick<Source, "id" | "version">) =>
      post.validKeys.has(keyOf({ ...x, lifecycle: "current" }));
    if (cards.some((x) => !survives(x))) {
      degraded = true;
      first.standing = first.standing?.filter(survives);
      // Losing a single statement can change which value was current.
      first.history = first.history?.filter((h) =>
        h.statements.every(survives),
      );
      first.timeline = first.timeline
        ?.filter(survives)
        .map(({ reply, reply_id, reply_version, ...x }) =>
          reply_id &&
          reply_version &&
          survives({ id: reply_id, version: reply_version })
            ? { ...x, reply, reply_id, reply_version }
            : x,
        );
    }
    memories = post.memories;
    context = post.context;
    grounded = reconcile();
    verifiedAll = true;
    if (
      synthRan &&
      declined &&
      (!post.consentOk || synthSent.some((m) => !post.validKeys.has(keyOf(m))))
    ) {
      declined = false;
      degraded = true;
    }
    if (synthRan && synthesis !== null) {
      const liveIds = new Set(memories.map((m) => m.id));
      const cited = [...synthesis.matchAll(/\[m(\d+)\]/g)].map((x) => +x[1]);
      if (
        !post.consentOk ||
        !grounded ||
        !cited.length ||
        !cited.every((id) => liveIds.has(id)) ||
        synthSent.some((m) => !post.validKeys.has(keyOf(m)))
      ) {
        synthesis = null;
        degraded = true;
      }
    }
    if (
      plannerRan &&
      (plannerInvalidated ||
        !post.consentOk ||
        plannerSent.some((m) => !post.validKeys.has(keyOf(m))))
    ) {
      missing = [];
      subqueries.length = 1;
      degraded = true;
    }
  }
  const flags = { ...first.degraded };
  for (const k of Object.keys(flags) as (keyof typeof flags)[])
    flags[k] = passes.some((x) => x.degraded[k]);
  const liveEvidenceIds = new Set(
    memories.filter((m) => !isProfileCard(m)).map((m) => m.id),
  );
  // Bounded freshness & refutation check metadata for Gear-2 verification.
  const hasConflicts = memories.some((m) => m.conflicts.length > 0);
  const { evidence, gaps } = assess(memories);
  if (parts.length) {
    missing = evidence.filter((p) => !p.ids.length).map((p) => p.question);
    if (missing.length) synthesis = null;
  }
  if (gaps.length || declined) {
    synthesis = null;
    missing = [...new Set([...missing, ...gaps])];
    if (!missing.length) missing = [question.text];
  }
  // The planner describes the first pass. Only the final, verified answer can
  // resolve those tentative gaps. Retain them on failed or skipped synthesis.
  if (synthesis && grounded && !unresolved && !hasConflicts) missing = [];
  const coveredOut =
    declined || gaps.length
      ? []
      : parts.length
        ? evidence.filter((p) => p.ids.length).map((p) => p.question)
        : (first.covered ?? []);
  const missingOut = parts.length
    ? missing
    : missing.length
      ? missing
      : hasGroundedPass
        ? []
        : (first.missing ?? []);
  const statusOut: ReflectResult["status"] = unresolved
    ? "partial"
    : !grounded
      ? "abstained"
      : missingOut.length > 0 || hasConflicts
        ? "partial"
        : "grounded";
  return {
    memories,
    ...(first.standing ? { standing: first.standing } : {}),
    ...(first.standing_omitted
      ? { standing_omitted: first.standing_omitted }
      : {}),
    ...(first.timeline ? { timeline: first.timeline } : {}),
    ...(first.timeline_omitted
      ? { timeline_omitted: first.timeline_omitted }
      : {}),
    ...(first.history ? { history: first.history } : {}),
    ...(first.history_omitted
      ? { history_omitted: first.history_omitted }
      : {}),
    context,
    subqueries,
    ...(evidence.length ? { parts: evidence } : {}),
    missing_aspects: missing,
    synthesis,
    ...(declined || gaps.length
      ? { answerable: false }
      : synthesis
        ? { answerable: true }
        : {}),
    grounded,
    abstained: grounded ? null : (first.abstained ?? "gate"),
    match_confidence: !grounded
      ? "none"
      : passes.some(
            (x) =>
              x.grounded &&
              x.match_confidence === "strong" &&
              x.memories.some((m) => liveEvidenceIds.has(m.id)),
          )
        ? "strong"
        : "weak",
    status: statusOut,
    covered: coveredOut,
    missing: missingOut,
    ...(bridgeTerms.length ? { bridge_terms: bridgeTerms } : {}),
    checked: { freshness: true, refutation: true },
    degraded: { ...flags, reflect: degraded },
  };
}
