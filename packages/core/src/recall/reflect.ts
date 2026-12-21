import type {
  SpiegelDeps,
  Principal,
  ReflectRequest,
  ReflectResult,
  RecallRequest,
  RecallResult,
  RecalledMemory,
} from "../types";
import { and, bounded, check, read, sql, stmt } from "../driver";
import { boundary, keys, quote, safeTerms, scrub, visible } from "../policy";
import { clean, now, scopeClause } from "../store";
import { detectInstructionInjection } from "../poisoning";
import { reserveStatements, settings } from "../settings";
import { isProfileOrTimeline, recall } from "./pipeline";

const clip = (s: string, n: number) =>
  s.length <= n ? s : s.slice(0, /[\uD800-\uDBFF]/.test(s[n - 1]) ? n - 1 : n);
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
const ANSWER = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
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
  const maxSubqueries = bounded(req.maxSubqueries, 2, 3),
    maxTokens = bounded(req.maxTokens, 8000, 32000),
    limit = bounded(req.limit, 20, 50);
  // Every pass reuses these options with only the query swapped, so a follow-up can never widen access.
  const base: RecallRequest = {
    query: req.query,
    scope: req.scope,
    referenceTime: req.referenceTime,
    timeZone: req.timeZone,
    filter: req.filter,
    limit,
    maxTokens,
    includeProfile: req.includeProfile ?? true,
    drilldown: true,
    fill: true,
    dedupe: "none",
    explain: req.explain,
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
  const first = await recall(d, p, base),
    passes: RecallResult[] = [first],
    subqueries = [req.query];
  let missing: string[] = [],
    synthesis: string | null = null,
    degraded = true;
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
  function records(list: RecalledMemory[], chars: number) {
    const sent = new Set<number>(),
      lines: string[] = [];
    for (const m of list) {
      const r = scrub(d.privacy, t, m.title + "\n" + m.body);
      if (r.state === "held" || m.injection_warning) continue;
      sent.add(m.id);
      lines.push(`- [m${m.id}] ${quote(r.text.slice(0, chars))}`);
    }
    return {
      sent,
      user: `Question: ${question.text}\n\nRecords:\n${lines.join("\n") || "(none)"}`,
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
  const keyOf = (m: RecalledMemory) => `${m.id}:${m.version}:${m.lifecycle}`;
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
      ...reserveStatements(s, now(d), true, estTokens, 1, extraWhere),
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
    extraSent: RecalledMemory[] = [],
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
  if (ai)
    try {
      const plannerSystem = `Decide whether the quoted records fully answer the question. If not, name the missing aspects, such as customer-specific exceptions, official manual defaults, earlier contradictions, alternate names or aliases and date ranges, and give at most ${maxSubqueries} short search queries (under 256 characters each) that would find them. Do not repeat the question. Output schema-valid JSON.`;
      const plannerCandidates = dedupeById([
        ...first.memories,
        ...(first.context ?? []).slice(0, 5),
      ]);
      const pr = records(plannerCandidates, 300);
      plannerSent = plannerCandidates.filter((m) => pr.sent.has(m.id));
      const est = Math.ceil(
        (boundary.length + plannerSystem.length + pr.user.length) / 3,
      );
      const vr = await verifyAndReserve(plannerSent, est + 256);
      check(vr.reserved, "BUDGET");
      plannerRan = true;
      const plan = await model!.json<Record<string, unknown>>(
        boundary + "\n" + plannerSystem,
        pr.user,
        {
          schema: PLAN,
          maxTokens: 256,
          temperature: 0,
        },
      );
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
    passes.map((x) => x.memories),
    new Set(),
  );
  let budget = maxTokens;
  const fits = (m: RecalledMemory, keep = false) => {
    const cost = Math.ceil((m.title + m.body).length / 4);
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
    passes.map((x) => x.context ?? []),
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
  if (req.synthesize && grounded && ai) {
    try {
      const synthSystem =
        "Answer the question in a few sentences using only the quoted records. Cite every record you rely on as [m<id>]. Output schema-valid JSON.";
      const prepareSynth = () => {
        const r = records(memories, 1200);
        const sent = dedupeById(memories.filter((m) => r.sent.has(m.id)));
        const est = Math.ceil(
          (boundary.length + synthSystem.length + r.user.length) / 3,
        );
        return { r, sent, est };
      };
      let prep = prepareSynth();
      check(
        prep.sent.some((m) => !isProfileCard(m)),
        "PRIVACY_HOLD",
      );
      let vr = await verifyAndReserve(prep.sent, prep.est + 512);
      if (!vr.reserved && vr.validIds.size < prep.sent.length) {
        memories = memories.filter(
          (m) => !prep.r.sent.has(m.id) || vr.validIds.has(m.id),
        );
        grounded = reconcile();
        if (grounded) {
          prep = prepareSynth();
          if (prep.sent.some((m) => !isProfileCard(m)))
            vr = await verifyAndReserve(prep.sent, prep.est + 512);
        }
      }
      if (!grounded) {
        degraded = true;
      } else {
        check(vr.reserved, "BUDGET");
        synthSent = prep.sent;
        synthRan = true;
        const out = await model!.json<{ answer?: unknown }>(
          boundary + "\n" + synthSystem,
          prep.r.user,
          {
            schema: ANSWER,
            maxTokens: 512,
            temperature: 0,
          },
        );
        const rawAnswer =
          typeof out?.answer === "string" ? out.answer.trim() : "";
        const answer = clip(rawAnswer, 4000);
        const cited = [...answer.matchAll(/\[m(\d+)\]/g)].map((x) => +x[1]);
        const rawCited = [...rawAnswer.matchAll(/\[m(\d+)\]/g)].map(
          (x) => +x[1],
        );
        check(
          cited.length &&
            cited.every((id) => prep.r.sent.has(id)) &&
            rawCited.every((id) => prep.r.sent.has(id)),
          "INVALID_OUTPUT",
        );
        synthesis = answer;
      }
    } catch {
      degraded = true;
    }
  }
  if (!verifiedAll || plannerRan || synthRan) {
    const post = await verifyAdopted(
      memories,
      context,
      plannerRan || synthRan,
      [...plannerSent, ...synthSent],
    );
    memories = post.memories;
    context = post.context;
    grounded = reconcile();
    verifiedAll = true;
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
  return {
    memories,
    context,
    subqueries,
    missing_aspects: missing,
    synthesis,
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
    degraded: { ...flags, reflect: degraded },
  };
}
