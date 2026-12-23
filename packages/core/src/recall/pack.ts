import type {
  HighlightOmitted,
  PackedRecallItem,
  RecallLanes,
  RecallPlan,
  ScoredCand,
} from "../types.ts";
import { queryTerms, unique } from "../text.ts";
import type { DecisionResult } from "./decide.ts";

const GUARD_RE =
  /\b(?:no|not|never|must(?:\s+not)?|cannot|can't|don't|didn't|won't|except|unless|only\s+if|if\s+not|without|instead|deprecated|rejected|decided|approved|deadline|limit|at\s+most|at\s+least)\b|(?:\d+(?:\.\d+)?%?|USD|EUR|JPY|\$\d+)|ない|禁止|除く|例外|条件|決定|承認|却下|必ず|のみ|以下|以上|未定|不|没|除非|除了|必须|决定|禁止|超过/i;
const CODE_OR_DIFF_RE =
  /(?:```|^\s*diff --git |^\s*@@\s+-\d+|^\s*[+-]{3}\s+\S)/m;

/**
 * DST-safe local calendar day window `[startOfDay, instant]` spanning `days` local calendar days.
 */
export function calendarWindow(
  instantMs: number,
  days: number,
  timeZone = "UTC",
): [number, number] {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const localStr = fmt.format(new Date(instantMs));
  const [y, m, d] = localStr.split("-").map(Number);
  // Target local date `days` earlier.
  const target = new Date(Date.UTC(y, m - 1, d - Math.max(0, days)));
  const ty = target.getUTCFullYear();
  const tm = target.getUTCMonth() + 1;
  const td = target.getUTCDate();
  const targetKey = `${String(ty).padStart(4, "0")}-${String(tm).padStart(2, "0")}-${String(td).padStart(2, "0")}`;

  // Probe UTC midnight +/- 14h (2-hour steps, then binary refine to 1-second precision) to locate exact local midnight.
  const approx = Date.UTC(ty, tm - 1, td);
  let lo = approx - 16 * 3_600_000;
  let hi = approx + 16 * 3_600_000;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (fmt.format(new Date(mid)) < targetKey) lo = mid;
    else hi = mid;
  }
  const startOfDay = Math.floor((lo + 999) / 1000) * 1000;
  // Snap cleanly to the exact minute boundary if within 60s of the transition.
  const rounded = Math.ceil(startOfDay / 60_000) * 60_000;
  const finalStart =
    fmt.format(new Date(rounded)) === targetKey &&
    fmt.format(new Date(rounded - 1000)) < targetKey
      ? rounded
      : hi;
  return [finalStart, instantMs];
}

function splitSentencesKeep(text: string): string[] {
  return text
    .split(/(?<=[.!?。！？])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function tokenSetOf(text: string): Set<string> {
  const qt = queryTerms(text);
  return new Set([...qt.ident, ...qt.body]);
}

function jaccardSet(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter || 1);
}

export interface HighlightResult {
  text: string;
  omitted: HighlightOmitted;
  keptWhole: boolean;
}

/**
 * Highlights-first extractive compression:
 * - Preserves code/diff, short passages (<= 2 sentences), or >50%-kept passages verbatim.
 * - Keeps 1-2 core sentences per facet plus guard sentences touching the same entity/terms.
 * - Accurately counts EVERY omitted sentence and EVERY omitted guard-pattern sentence.
 */
export function extractHighlights(
  text: string,
  facetUnits: readonly (readonly string[])[],
  opts: { keepThreshold?: number } = {},
): HighlightResult {
  const keepThreshold = opts.keepThreshold ?? 0.5;
  if (!text.trim() || CODE_OR_DIFF_RE.test(text)) {
    return { text, omitted: { sentences: 0, guards: 0 }, keptWhole: true };
  }
  const sents = splitSentencesKeep(text);
  if (sents.length <= 2) {
    return { text, omitted: { sentences: 0, guards: 0 }, keptWhole: true };
  }

  const sentTokens = sents.map((s) => tokenSetOf(s));
  const keep = new Set<number>();

  // 1-2 core sentences per facet.
  const allUnits = new Set(
    facetUnits.flatMap((u) => u.map((x) => x.toLowerCase())),
  );
  for (const units of facetUnits) {
    if (!units.length) continue;
    const uSet = new Set(units.map((u) => u.toLowerCase()));
    const ranked = sents
      .map((_, idx) => {
        let hit = 0;
        for (const t of sentTokens[idx]) if (uSet.has(t.toLowerCase())) hit++;
        return { idx, hit };
      })
      .filter((x) => x.hit > 0)
      .sort((a, b) => b.hit - a.hit || a.idx - b.idx);
    for (const r of ranked.slice(0, 2)) keep.add(r.idx);
  }
  if (!keep.size) keep.add(0);

  // Guard sentences touching the core entity/query terms.
  const coreIndices = [...keep];
  for (let i = 0; i < sents.length; i++) {
    if (keep.has(i)) continue;
    if (!GUARD_RE.test(sents[i])) continue;
    const touchesQuery = [...sentTokens[i]].some((t) =>
      allUnits.has(t.toLowerCase()),
    );
    const touchesCore = coreIndices.some((ci) => {
      if (Math.abs(ci - i) <= 1) return true;
      return jaccardSet(sentTokens[ci], sentTokens[i]) >= 0.15;
    });
    if (touchesQuery || touchesCore) keep.add(i);
  }

  if (keep.size / sents.length > keepThreshold) {
    return { text, omitted: { sentences: 0, guards: 0 }, keptWhole: true };
  }

  const keptLines: string[] = [];
  let omittedSentences = 0;
  let omittedGuards = 0;
  for (let i = 0; i < sents.length; i++) {
    if (keep.has(i)) {
      keptLines.push(sents[i]);
    } else {
      omittedSentences++;
      if (GUARD_RE.test(sents[i])) omittedGuards++;
    }
  }
  return {
    text: keptLines.join(" "),
    omitted: { sentences: omittedSentences, guards: omittedGuards },
    keptWhole: false,
  };
}

function formatUntrustedText(text: string): string {
  const safe = text
    .replaceAll("<memory>", "&lt;memory&gt;")
    .replaceAll("</memory>", "&lt;/memory&gt;");
  return `<memory>${safe}</memory>`;
}

function toPackedItem(
  c: ScoredCand,
  lane: PackedRecallItem["lane"],
  facetUnits: readonly (readonly string[])[],
  opts: { highlights: boolean; contextMaxChars?: number },
): PackedRecallItem {
  let text = c.text ?? "";
  let omitted: HighlightOmitted | undefined;
  let expand: string | undefined;

  if (lane === "context") {
    const limit = opts.contextMaxChars ?? 160;
    if (text.length > limit) {
      text = text.slice(0, limit).trimEnd() + "...";
      expand = `m${c.id}`;
    }
  } else if (opts.highlights && text.length > 0) {
    const hl = extractHighlights(text, facetUnits);
    text = hl.text;
    omitted = hl.omitted;
    if (!hl.keptWhole) expand = `m${c.id}`;
  }

  const isExternal = !!c.external;
  if (isExternal) {
    text = formatUntrustedText(text);
  }

  const provenance =
    c.authority === "observed"
      ? `auto:${c.proposedBy ?? "unknown"}${c.commitId ? ` c${c.commitId}` : ""}`
      : undefined;

  return {
    id: c.id,
    lane,
    facets: [...c.covers],
    at: c.at ?? null,
    stance: c.stance ?? "unknown",
    origin: c.origin,
    text,
    ...(provenance ? { provenance } : {}),
    ...(isExternal ? { untrusted: true } : {}),
    ...(c.priorValue ? { prior_value: true } : {}),
    ...(omitted ? { omitted } : {}),
    ...(expand ? { expand } : {}),
  };
}

function selectByShape(
  plan: RecallPlan,
  evidence: readonly ScoredCand[],
  limit: number,
): ScoredCand[] {
  if (!evidence.length) return [];
  if (plan.shape === "point") {
    const out: ScoredCand[] = [];
    const sources = new Set<string>();
    for (const c of evidence) {
      if (out.length >= limit) break;
      if (!sources.has(c.source) && sources.size >= 3) continue;
      sources.add(c.source);
      out.push(c);
    }
    return out;
  }
  if (plan.shape === "set") {
    // Greedy diversity: gain = order * 0.5^(sameSourceCount) * (1 - maxTokenJaccard), stop below 20% of first gain.
    const pool = [...evidence];
    const tokenMap = new Map(pool.map((c) => [c.id, tokenSetOf(c.text ?? "")]));
    const picked: ScoredCand[] = [];
    const sourceCount = new Map<string, number>();
    let firstGain = 0;

    while (pool.length && picked.length < limit) {
      let bestIdx = 0;
      let bestGain = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i];
        const sc = sourceCount.get(c.source) ?? 0;
        let maxSim = 0;
        const ct = tokenMap.get(c.id)!;
        for (const p of picked) {
          maxSim = Math.max(maxSim, jaccardSet(ct, tokenMap.get(p.id)!));
        }
        const gain = c.order * Math.pow(0.5, sc) * (1 - maxSim);
        if (gain > bestGain) {
          bestGain = gain;
          bestIdx = i;
        }
      }
      if (!picked.length) firstGain = Math.max(bestGain, 1e-6);
      else if (bestGain < 0.2 * firstGain) break;
      const chosen = pool.splice(bestIdx, 1)[0];
      picked.push(chosen);
      sourceCount.set(chosen.source, (sourceCount.get(chosen.source) ?? 0) + 1);
    }
    return picked.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.id - b.id);
  }
  if (plan.shape === "timeline") {
    const dated = [...evidence].sort(
      (a, b) => (a.at ?? 0) - (b.at ?? 0) || a.id - b.id,
    );
    const buckets = Math.max(1, Math.min(4, Math.ceil(limit / 2)));
    const bucketSize = Math.ceil(dated.length / buckets);
    const out: ScoredCand[] = [];
    for (let b = 0; b < buckets; b++) {
      const slice = dated
        .slice(b * bucketSize, (b + 1) * bucketSize)
        .sort((x, y) => y.order - x.order)
        .slice(0, 2);
      out.push(...slice);
    }
    return out
      .slice(0, limit)
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.id - b.id);
  }
  if (plan.shape === "standing") {
    const maxChars = 600 * 3;
    let used = 0;
    const sorted = [...evidence].sort(
      (a, b) =>
        (b.scope?.length ?? 0) - (a.scope?.length ?? 0) || b.order - a.order,
    );
    const out: ScoredCand[] = [];
    for (const c of sorted) {
      const len = (c.text ?? "").length;
      if (out.length && used + len > maxChars) continue;
      used += len;
      out.push(c);
    }
    return out;
  }
  return [...evidence].slice(0, limit);
}

export interface PackOptions {
  limit?: number;
  highlights?: boolean;
  /** Passages that gave up their place after the decision, and who took it. The lane shows the one who took it. */
  stead?: ReadonlyMap<number, ScoredCand>;
}

export interface PackedRecall {
  status: DecisionResult["status"];
  covered: string[];
  missing: string[];
  lanes: RecallLanes;
  independent_origins: number;
}

/**
 * Stage 5 (Pack, pure & I/O-free):
 * - Applies shape-specific selection and ordering.
 * - Attaches `auto:<writer> c<commitId>` provenance to auto-applied rows.
 * - Quotes external-source rows inside `<memory>...</memory>` with `untrusted: true`.
 * - Preserves lane labels and counts independent origins without double-counting copies.
 */
export function pack(
  plan: RecallPlan,
  decision: DecisionResult,
  opts: PackOptions = {},
): PackedRecall {
  const limit = opts.limit ?? 8;
  const highlights = opts.highlights ?? false;
  const facetUnits = plan.facets
    .filter((f) => f.kind === "content")
    .map((f) => f.units);

  const chosenEvidence =
    plan.shape === "infer" && !decision.directProof
      ? []
      : selectByShape(plan, decision.evidence, limit);
  const chosenIds = new Set(chosenEvidence.map((c) => c.id));
  const demoted =
    plan.shape === "infer" && !decision.directProof
      ? decision.evidence
      : decision.evidence.filter((c) => !chosenIds.has(c.id));

  const gave = new Map<number, ScoredCand>(),
    relieve = (list: ScoredCand[], present: ReadonlySet<number>) =>
      list.map((c) => {
        const to = opts.stead?.get(c.id);
        if (!to || present.has(to.id)) return c;
        gave.set(to.id, c);
        return to;
      }),
    evidence = relieve(chosenEvidence, chosenIds),
    rest = [...demoted, ...decision.context].slice(0, limit),
    context = relieve(
      rest.map((c) => gave.get(c.id) ?? c),
      new Set([...evidence, ...rest].map((c) => c.id)),
    );

  const packedEvidence = evidence.map((c) =>
    toPackedItem(c, "evidence", facetUnits, { highlights }),
  );
  const packedContext = context.map((c) =>
    toPackedItem(c, "context", facetUnits, { highlights: false }),
  );
  const packedScheduled = decision.scheduled.map((c) =>
    toPackedItem(c, "scheduled", facetUnits, { highlights: false }),
  );
  const packedOpen = decision.open.map((c) =>
    toPackedItem(c, "open", facetUnits, { highlights: false }),
  );
  const packedStanding = decision.standing.map((c) =>
    toPackedItem(c, "standing", facetUnits, { highlights }),
  );

  const origins = unique(chosenEvidence.map((c) => c.origin));

  return {
    status: decision.status,
    covered: decision.covered,
    missing: decision.missing,
    lanes: {
      evidence: packedEvidence,
      context: packedContext,
      scheduled: packedScheduled,
      open: packedOpen,
      standing: packedStanding,
      conflicts: decision.conflicts,
    },
    independent_origins: origins.length,
  };
}
