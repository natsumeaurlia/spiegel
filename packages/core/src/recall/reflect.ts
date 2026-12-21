import type {
  SpiegelDeps,
  Principal,
  ReflectRequest,
  ReflectResult,
  RecallRequest,
  RecallResult,
  RecalledMemory,
} from "../types";
import { bounded, check, read, sql, stmt } from "../driver";
import { boundary, keys, quote, safeTerms, scrub } from "../policy";
import { now } from "../store";
import { reserve, settings } from "../settings";
import { recall } from "./pipeline";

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
  const first = await recall(d, p, base),
    passes: RecallResult[] = [first],
    subqueries = [req.query];
  let missing: string[] = [],
    synthesis: string | null = null,
    degraded = true;
  const [s, t, susp] = await Promise.all([
    settings(d),
    safeTerms(d.privacy),
    read<{ n: number }>(
      d.db,
      stmt(
        "reflect.principal",
        sql`SELECT 1 n FROM sp_principals WHERE ref=${p.ref} AND state='suspended' LIMIT 1`,
      ),
    ),
  ]);
  const model = d.decider ?? d.generator,
    question = scrub(d.privacy, t, req.query);
  const ai =
    s.enabled &&
    s.ai_enabled &&
    !!s.consent_at &&
    !!model &&
    question.state !== "held" &&
    !!question.text.trim() &&
    !susp.length &&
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
              return x.length <= 256 && !seen.has(k) && !!seen.add(k);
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
  const grounded = passes.some((x) => x.grounded && x.memories.length > 0);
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
  const memories = ranked.filter((m, i) => {
    if (mCount >= limit || !fits(m, grounded && i === 0)) return false;
    mCount++;
    return true;
  });
  let cCount = 0;
  const context = best(
    passes.map((x) => x.context ?? []),
    new Set(ranked.map((m) => m.id)),
  ).filter((m) => {
    if (cCount >= limit || !fits(m)) return false;
    cCount++;
    return true;
  });
  // Without AI `degraded` is already set; an ungrounded answer is never synthesized.
  if (req.synthesize && grounded && ai)
    try {
      const r = records(memories, 1200);
      check(r.sent.size, "PRIVACY_HOLD");
      const out = await ask<{ answer?: unknown }>(
        "Answer the question in a few sentences using only the quoted records. Cite every record you rely on as [m<id>]. Output schema-valid JSON.",
        r.user,
        ANSWER,
        512,
      );
      const answer = typeof out?.answer === "string" ? out.answer.trim() : "";
      const cited = [...answer.matchAll(/\[m(\d+)\]/g)].map((x) => +x[1]);
      check(
        cited.length && cited.every((id) => r.sent.has(id)),
        "INVALID_OUTPUT",
      );
      synthesis = answer.slice(0, 4000);
    } catch {
      degraded = true;
    }
  const flags = { ...first.degraded };
  for (const k of Object.keys(flags) as (keyof typeof flags)[])
    flags[k] = passes.some((x) => x.degraded[k]);
  return {
    memories,
    context,
    subqueries,
    missing_aspects: missing,
    synthesis,
    grounded,
    abstained: grounded ? null : (first.abstained ?? "gate"),
    match_confidence: passes.some((x) => x.match_confidence === "strong")
      ? "strong"
      : grounded
        ? "weak"
        : "none",
    degraded: { ...flags, reflect: degraded },
  };
}
