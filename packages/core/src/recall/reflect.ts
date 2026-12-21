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
import { reserve, settings } from "../settings";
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
      new TextEncoder().encode(req.query).length <= 1024 &&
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
  async function ask<T>(
    system: string,
    user: string,
    schema: object,
    out: number,
  ) {
    const est = Math.ceil((boundary.length + system.length + user.length) / 3);
    check(await reserve(d.db, s, now(d), true, est + out), "BUDGET");
    return model!.json<T>(boundary + "\n" + system, user, {
      schema,
      maxTokens: out,
      temperature: 0,
    });
  }
  if (ai)
    try {
      const plan = await ask<Record<string, unknown>>(
        `Decide whether the quoted records fully answer the question. If not, name the missing aspects, such as customer-specific exceptions, official manual defaults, earlier contradictions, alternate names or aliases and date ranges, and give at most ${maxSubqueries} short search queries (under 256 characters each) that would find them. Do not repeat the question. Output schema-valid JSON.`,
        records([...first.memories, ...(first.context ?? []).slice(0, 5)], 300)
          .user,
        PLAN,
        256,
      );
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
  async function verifyAdopted(
    memList: RecalledMemory[],
    ctxList: RecalledMemory[],
    checkConsent: boolean,
  ) {
    const all = [...memList, ...ctxList];
    const pairs = all.map((m) => [m.id, m.version, m.lifecycle] as const);
    if (!pairs.length && !checkConsent)
      return { memories: memList, context: ctxList, consentOk: true };
    const stmts = [
      ...(pairs.length
        ? [
            stmt(
              "reflect.verify",
              sql`SELECT m.id,m.version FROM json_each(${JSON.stringify(pairs)}) j CROSS JOIN sp_memories m ON m.id=j.value->>0 AND m.version=j.value->>1 AND m.lifecycle=j.value->>2 WHERE ${and(visible(d, p), scopeClause(req.scope), clean)}`,
              "visible",
            ),
          ]
        : []),
      ...(checkConsent
        ? [
            stmt(
              "reflect.consent",
              sql`SELECT 1 ok FROM sp_settings WHERE id=1 AND enabled=1 AND ai_enabled=1 AND consent_at IS NOT NULL AND consent_generation=${s.consent_generation} LIMIT 1`,
            ),
          ]
        : []),
    ];
    const res = await d.db.batch(stmts);
    const valid = new Set(
      pairs.length ? (res[0].rows as { id: number }[]).map((x) => x.id) : [],
    );
    const consentOk = checkConsent
      ? res[pairs.length ? 1 : 0].rows.length > 0
      : true;
    return {
      memories: pairs.length ? memList.filter((m) => valid.has(m.id)) : memList,
      context: pairs.length ? ctxList.filter((m) => valid.has(m.id)) : ctxList,
      consentOk,
    };
  }
  let grounded = reconcile();
  let verifiedPreSynth = false,
    synthRan = false;
  // Without AI `degraded` is already set; an ungrounded answer is never synthesized.
  if (req.synthesize && grounded && ai) {
    const pre = await verifyAdopted(memories, context, true);
    memories = pre.memories;
    context = pre.context;
    verifiedPreSynth = true;
    grounded = reconcile();
    if (!pre.consentOk) {
      degraded = true;
    } else if (grounded) {
      try {
        const r = records(memories, 1200);
        const hasSentEvidence = memories.some(
          (m) => r.sent.has(m.id) && !isProfileCard(m),
        );
        check(hasSentEvidence, "PRIVACY_HOLD");
        synthRan = true;
        const out = await ask<{ answer?: unknown }>(
          "Answer the question in a few sentences using only the quoted records. Cite every record you rely on as [m<id>]. Output schema-valid JSON.",
          r.user,
          ANSWER,
          512,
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
            cited.every((id) => r.sent.has(id)) &&
            rawCited.every((id) => r.sent.has(id)),
          "INVALID_OUTPUT",
        );
        synthesis = answer;
      } catch {
        degraded = true;
      }
    }
  }
  if (!verifiedPreSynth || synthRan) {
    const post = await verifyAdopted(memories, context, synthesis !== null);
    memories = post.memories;
    context = post.context;
    grounded = reconcile();
    if (synthesis !== null) {
      const liveIds = new Set(memories.map((m) => m.id));
      const cited = [...synthesis.matchAll(/\[m(\d+)\]/g)].map((x) => +x[1]);
      if (
        !post.consentOk ||
        !grounded ||
        !cited.length ||
        !cited.every((id) => liveIds.has(id))
      ) {
        synthesis = null;
        degraded = true;
      }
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
