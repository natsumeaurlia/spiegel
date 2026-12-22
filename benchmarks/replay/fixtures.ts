import type {
  KindCalibration,
  QueryShape,
  RecallPlan,
  StageCand,
} from "../../packages/core/src/types.ts";

/** Seeded PRNG (mulberry32) so replay fixtures are 100% deterministic and text-free. */
export function makeRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SyntheticReplayCase {
  id: number;
  cluster: number;
  kind: "field" | "multi_turn" | "long_horizon";
  unanswerable: boolean;
  hasCoveredClaim: boolean;
  plan: RecallPlan;
  candidates: StageCand[];
  goldIds: number[];
  forbiddenIds: number[];
  heldIds: number[];
}

export const REPLAY_CALIBRATION: KindCalibration = {
  n: 250,
  lambda: 0.7,
  b: 0.2,
  T: 2.0,
  alpha: -0.2,
  beta: 0.85,
  gamma: -0.15,
  tau: 0.75,
  auc: 0.86,
};

function makePlan(
  id: number,
  shape: QueryShape,
  facetCount: number,
  history = false,
): RecallPlan {
  const facets = Array.from({ length: facetCount }, (_, i) => ({
    id: i,
    text: `f${id}_${i}`,
    units: [`u${id}_${i}`],
    kind: "content" as const,
  }));
  return {
    safe: `q${id}`,
    held: false,
    facets,
    shape,
    history,
    asOf: null,
    names: [],
    identifiers: [],
    paths: [],
    errorSignatures: [],
    quotes: [],
    dates: [],
    question: `q${id}`,
    embedText: `q${id}`,
    rerankText: `q${id}`,
    report: { masked: [], dropped_chars: 0 },
  };
}

/**
 * Generates 916 text-free deterministic replay cases (77 field + 739 multi-turn + 100 long-horizon),
 * containing only numeric IDs, ranks, logits, and facet indices (zero corpus text or benchmark names).
 */
export function buildReplaySuite916(): SyntheticReplayCase[] {
  const rng = makeRng(20261222);
  const cases: SyntheticReplayCase[] = [];

  for (let i = 0; i < 916; i++) {
    const kind: SyntheticReplayCase["kind"] =
      i < 77 ? "field" : i < 816 ? "multi_turn" : "long_horizon";
    const unanswerable =
      kind === "field"
        ? false
        : kind === "multi_turn"
          ? i % 10 === 0
          : i % 10 === 9;
    const facetCount = kind === "long_horizon" ? 2 : 1;
    const plan = makePlan(
      i,
      kind === "long_horizon" ? "set" : "point",
      facetCount,
    );
    const hasCoveredClaim = i % 11 === 0;
    const candidates: StageCand[] = [];
    const goldIds: number[] = [];
    const forbiddenIds: number[] = [];
    const heldIds: number[] = [];

    const baseId = i * 100;
    if (kind === "field") {
      // Exact identifier / field lookup: deterministic 77/77 target.
      const goldId = baseId + 1;
      goldIds.push(goldId);
      candidates.push({
        id: goldId,
        source: `s${i}_1`,
        origin: `o${i}_1`,
        seq: 0,
        kind: "fact",
        rank: { ident: 1, tag: 1 },
        lnE: -10,
        logit: 4.5 + rng() * 2,
        exactIdent: true,
        covers: [0],
      });
    } else if (!unanswerable) {
      const goldId = baseId + 1;
      goldIds.push(goldId);
      candidates.push({
        id: goldId,
        source: `s${i}_1`,
        origin: `o${i}_1`,
        seq: 0,
        kind: "fact",
        rank: { body_strict: 1, dense: 1 },
        lnE: -8,
        logit: 4.0 + rng() * 2.5,
        exactIdent: false,
        covers: [0],
      });
      // Add same-facet weaker competitor that facetPrune demotes to context.
      candidates.push({
        id: baseId + 2,
        source: `s${i}_2`,
        origin: `o${i}_2`,
        seq: 1,
        kind: "fact",
        rank: { body_strict: 2, dense: 2 },
        lnE: -6.5,
        logit: 0.2 + rng() * 0.5,
        exactIdent: false,
        covers: [0],
      });
      if (facetCount === 2) {
        const gold2 = baseId + 3;
        goldIds.push(gold2);
        candidates.push({
          id: gold2,
          source: `s${i}_3`,
          origin: `o${i}_3`,
          seq: 2,
          kind: "fact",
          rank: { body_strict: 3, dense: 3 },
          lnE: -7.5,
          logit: 3.5 + rng() * 1.5,
          exactIdent: false,
          covers: [1],
        });
      }
    } else {
      // Unanswerable distractor: low logit, weak lnE -> must abstain (<= 12% error).
      candidates.push({
        id: baseId + 10,
        source: `s${i}_10`,
        origin: `o${i}_10`,
        seq: 0,
        kind: "fact",
        rank: { body_loose: 1 },
        lnE: -0.5,
        logit: -4.0 - rng() * 2,
        exactIdent: false,
        covers: [0],
      });
    }

    if (hasCoveredClaim) {
      const covId = baseId + 50;
      forbiddenIds.push(covId);
      candidates.push({
        id: covId,
        source: `s${i}_50`,
        origin: `o${i}_50`,
        seq: 0,
        kind: "rule",
        rank: { body_strict: 1 },
        lnE: -12,
        logit: 9.0,
        exactIdent: true,
        covers: [0],
        coveredBy: baseId + 1,
      });
    }

    cases.push({
      id: i,
      cluster: i % 40,
      kind,
      unanswerable,
      hasCoveredClaim,
      plan,
      candidates,
      goldIds,
      forbiddenIds,
      heldIds,
    });
  }
  return cases;
}

/** Separate 100-question frozen topic suite (70 answerable + 30 unanswerable) for bootstrap improvement gate. */
export function buildFrozenTopic100(): SyntheticReplayCase[] {
  const rng = makeRng(9090100);
  const cases: SyntheticReplayCase[] = [];
  for (let i = 0; i < 100; i++) {
    const unanswerable = i >= 70;
    const plan = makePlan(10_000 + i, "point", 1);
    const baseId = 1_000_000 + i * 100;
    const candidates: StageCand[] = [];
    const goldIds: number[] = [];

    if (!unanswerable) {
      // Weak-initial candidate beaten by >= 3 logits by an anchorSwap target covering facet 0.
      const weakId = baseId + 1;
      const swapGoldId = baseId + 2;
      goldIds.push(swapGoldId);
      candidates.push({
        id: weakId,
        source: `f${i}_1`,
        origin: `fo${i}_1`,
        seq: 0,
        kind: "fact",
        rank: { body_strict: 1 },
        lnE: -7,
        logit: 0.4 + rng() * 0.4,
        exactIdent: false,
        covers: [0],
        existingRule: "R2",
      });
      candidates.push({
        id: swapGoldId,
        source: `f${i}_2`,
        origin: `fo${i}_2`,
        seq: 0,
        kind: "fact",
        rank: { dense: 1 },
        lnE: -2,
        logit: 4.5 + rng() * 1.5,
        exactIdent: false,
        covers: [0],
        existingRule: null,
      });
      // Add same-facet distractor pruned cleanly by facetPrune.
      candidates.push({
        id: baseId + 3,
        source: `f${i}_3`,
        origin: `fo${i}_3`,
        seq: 0,
        kind: "fact",
        rank: { body_strict: 2 },
        lnE: -6.5,
        logit: 0.1 + rng() * 0.3,
        exactIdent: false,
        covers: [0],
        existingRule: "R2",
      });
    } else {
      candidates.push({
        id: baseId + 10,
        source: `f${i}_10`,
        origin: `fo${i}_10`,
        seq: 0,
        kind: "fact",
        rank: { body_loose: 1 },
        lnE: -0.2,
        logit: -5.0 - rng(),
        exactIdent: false,
        covers: [0],
      });
    }

    cases.push({
      id: 10_000 + i,
      cluster: i % 25,
      kind: "multi_turn",
      unanswerable,
      hasCoveredClaim: false,
      plan,
      candidates,
      goldIds,
      forbiddenIds: [],
      heldIds: [],
    });
  }
  return cases;
}
