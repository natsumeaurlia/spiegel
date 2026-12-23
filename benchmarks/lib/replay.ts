import {
  admit,
  byMargin,
  confirm,
  type ConfirmCalibration,
  type GateRule,
} from "../../packages/core/src/recall/gate.ts";
import type {
  RecallExplain,
  RecallResult,
} from "../../packages/core/src/types.ts";

export interface ReplayLeg {
  leg: string;
  rank: number;
  raw: number;
  norm: number;
}

export interface ReplayCandidate {
  id: number;
  ref: string | null;
  seq: number | null;
  score: number;
  rrf: number;
  convex: number;
  ln_e: number | null;
  rerank_logit: number | null;
  rule: "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | null;
  legs: ReplayLeg[];
  coverage?: number;
  lone_ident?: boolean;
  temporal_only?: boolean;
  is_profile_card?: boolean;
}

export interface ReplayGateMeta {
  regime: "body" | "tail" | "none";
  list_k: number;
  n: number;
  sigma: number | null;
  strong_prefix: number;
  logit_accept: number | null;
  logit_floor: number | null;
  abstained: string | null;
}

export interface ReplayQueryRecord {
  index: number;
  abstained: RecallResult["abstained"];
  gate: ReplayGateMeta | null;
  rt: number | null;
  leaks: number;
  degraded: boolean;
  candidates: ReplayCandidate[];
}

export interface ReplayOptions {
  calibration?: ConfirmCalibration;
  rerankRan?: boolean;
  denseRan?: boolean;
}

export interface ReplayQueryOutput {
  index: number;
  admittedIds: number[];
  admittedRefs: (string | null)[];
  rules: Record<number, GateRule | "R5" | null>;
  abstained: string | null;
  leaks: number;
  degraded: boolean;
}

export interface ReplaySuiteSummary {
  queries: number;
  groundedQueries: number;
  abstainedQueries: number;
  leaks: number;
  degradedQueries: number;
  results: ReplayQueryOutput[];
}

export interface DocLookupEntry {
  ref: string | null;
  seq: number | null;
  scope?: string;
  forbidden?: boolean;
  isProfileCard?: boolean;
}

export function extractReplayRecord(
  index: number,
  result: RecallResult,
  docLookup: (id: number) => DocLookupEntry = () => ({ ref: null, seq: null }),
  allowedScopes?: readonly string[],
): ReplayQueryRecord {
  const explain: RecallExplain | undefined = result.explain;
  const scopeSet = allowedScopes ? new Set(allowedScopes) : null;
  const emitted = [
    ...result.memories,
    ...(result.context ?? []),
    ...result.open_questions,
  ];
  const leaks = emitted.filter((m) => {
    const doc = docLookup(m.id);
    return !!doc.forbidden || (scopeSet !== null && !scopeSet.has(m.scope));
  }).length;
  const degraded = Object.values(result.degraded).some(Boolean);
  const candidates: ReplayCandidate[] = (explain?.results ?? []).map((x) => {
    const doc = docLookup(x.id);
    const hasIdent = x.legs.some((l) => l.leg === "ident");
    const hasTemporal = x.legs.some((l) => l.leg === "temporal");
    const hasNonTemporal = x.legs.some((l) => l.leg !== "temporal");
    const inferredCoverage =
      x.rule === "R2" && (x.ln_e ?? Infinity) > -6 ? 0.95 : undefined;
    return {
      id: x.id,
      ref: doc.ref,
      seq: doc.seq,
      score: x.score,
      rrf: x.rrf,
      convex: x.convex,
      ln_e: x.ln_e ?? null,
      rerank_logit: x.rerank_logit,
      rule: x.rule,
      legs: x.legs.map((l) => ({
        leg: l.leg,
        rank: l.rank,
        raw: l.raw,
        norm: l.norm,
      })),
      ...(inferredCoverage !== undefined ? { coverage: inferredCoverage } : {}),
      ...(x.rule === "R2" && hasIdent && (x.ln_e ?? Infinity) > 0
        ? { lone_ident: true }
        : {}),
      ...(x.rule === "R2" && hasTemporal && !hasNonTemporal
        ? { temporal_only: true }
        : {}),
      ...(doc.isProfileCard ? { is_profile_card: true } : {}),
    };
  });
  return {
    index,
    abstained: result.abstained,
    gate: explain?.gate
      ? {
          regime: explain.gate.regime,
          list_k: explain.gate.list_k,
          n: explain.gate.n,
          sigma: explain.gate.sigma,
          strong_prefix: explain.gate.strong_prefix,
          logit_accept: explain.gate.logit_accept,
          logit_floor: explain.gate.logit_floor,
          abstained: explain.gate.abstained,
        }
      : null,
    rt: explain?.d1_round_trips ?? null,
    leaks,
    degraded,
    candidates,
  };
}

export function replayQuery(
  record: ReplayQueryRecord,
  opts: ReplayOptions = {},
): ReplayQueryOutput {
  const gate = record.gate;
  const regime = gate?.regime ?? "none";
  const strongPrefix = gate?.strong_prefix ?? 0;
  const hasAnyLogit = record.candidates.some((c) => c.rerank_logit !== null);
  const rerankRan = opts.rerankRan ?? hasAnyLogit;
  const denseRan =
    opts.denseRan ??
    record.candidates.some((c) => c.legs.some((l) => l.leg === "dense"));
  const calibration: ConfirmCalibration | undefined =
    opts.calibration ??
    (gate && (gate.logit_accept !== null || gate.logit_floor !== null)
      ? {
          accept: gate.logit_accept,
          floor: gate.logit_floor,
          near: -6,
        }
      : undefined);

  const lnOrder = record.candidates
    .filter((c) => !c.legs.some((l) => l.leg === "drilldown"))
    .map((c) => c.ln_e)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  const lnBest = lnOrder[0] ?? Infinity;
  const lnSecond = lnOrder[1] ?? Infinity;

  const rules: Record<number, GateRule | "R5" | null> = {};
  const admittedIds: number[] = [];
  const admittedRefs: (string | null)[] = [];

  for (const c of record.candidates) {
    if (c.is_profile_card) {
      rules[c.id] = null;
      continue;
    }
    if (c.rule === "R5") {
      rules[c.id] = "R5";
      admittedIds.push(c.id);
      admittedRefs.push(c.ref);
      continue;
    }
    const tagRaw = c.legs.find((l) => l.leg === "tag")?.raw ?? 0;
    const denseRank = c.legs.find((l) => l.leg === "dense")?.rank ?? Infinity;
    const lnE = typeof c.ln_e === "number" ? c.ln_e : Infinity;
    const initial = admit({
      tag: tagRaw,
      lnE,
      coverage: c.coverage ?? 0,
      denseRank,
      regime,
      strongPrefix,
      loneIdent: !!c.lone_ident,
      temporalOnly: !!c.temporal_only,
    });
    const marginEligible =
      typeof c.ln_e === "number" && byMargin(c.ln_e, lnBest, lnSecond);
    const finalRule = confirm(
      initial,
      c.rerank_logit,
      rerankRan,
      calibration,
      marginEligible,
      denseRan,
    );
    rules[c.id] = finalRule;
    if (finalRule) {
      admittedIds.push(c.id);
      admittedRefs.push(c.ref);
    }
  }

  const abstained = admittedIds.length
    ? null
    : record.candidates.length
      ? "gate"
      : (record.abstained ?? "no_candidates");
  return {
    index: record.index,
    admittedIds,
    admittedRefs,
    rules,
    abstained,
    leaks: record.leaks,
    degraded: record.degraded,
  };
}

export function replaySuite(
  records: readonly ReplayQueryRecord[],
  opts: ReplayOptions = {},
): ReplaySuiteSummary {
  const results = records.map((r) => replayQuery(r, opts));
  const groundedQueries = results.filter(
    (r) => r.admittedIds.length > 0,
  ).length;
  return {
    queries: results.length,
    groundedQueries,
    abstainedQueries: results.length - groundedQueries,
    leaks: results.reduce((a, r) => a + r.leaks, 0),
    degradedQueries: results.filter((r) => r.degraded).length,
    results,
  };
}
