import type { KindCalibration, RecallPlan, ScoredCand } from "../types.ts";

export interface DecideOptions {
  facetPrune?: boolean;
  anchorSwap?: boolean;
  nameRescue?: boolean;
  nearBest?: boolean;
  calibration?: KindCalibration | null;
  byKind?: Readonly<Record<string, KindCalibration>>;
  rerankRan?: boolean;
  /** Thresholds in logit units for anchor swap / same-facet competitor pruning. */
  pruneGapLogits?: number;
  swapGapLogits?: number;
}

export interface DecisionResult {
  status: "grounded" | "partial" | "abstained";
  anchor: ScoredCand | null;
  evidence: ScoredCand[];
  context: ScoredCand[];
  scheduled: ScoredCand[];
  open: ScoredCand[];
  standing: ScoredCand[];
  conflicts: [number, number][];
  prunedIds: number[];
  covered: string[];
  missing: string[];
  directProof: boolean;
}

function logitOrOrder(c: ScoredCand, rerankRan: boolean): number {
  if (rerankRan && c.logit !== null && Number.isFinite(c.logit)) return c.logit;
  return c.order;
}

/**
 * Stage 4 (Decide, pure & I/O-free):
 * 1) Pre-filters covered claims on present queries (Z1 §3.5 invariant #1).
 * 2) Separates existence (`ok`) from selection (`facetPrune` / `anchorSwap` / `nearBest`).
 * 3) Routes survivors into typed lanes and reports covered/missing content facets.
 */
export function decide(
  plan: RecallPlan,
  scored: readonly ScoredCand[],
  opts: DecideOptions = {},
): DecisionResult {
  const facetPrune = opts.facetPrune ?? true;
  const anchorSwap = opts.anchorSwap ?? true;
  const nameRescue = opts.nameRescue ?? false;
  const nearBest = opts.nearBest ?? false;
  const pruneGap = opts.pruneGapLogits ?? 3;
  const swapGap = opts.swapGapLogits ?? 3;
  const rerankRan =
    opts.rerankRan ??
    scored.some((c) => c.logit !== null && Number.isFinite(c.logit));
  const asOf = plan.asOf;

  // Z1 §3.5 invariant #1: never expose covered claims in present-time answers.
  const eligible = scored.filter(
    (c) => plan.history || c.coveredBy === undefined || c.coveredBy === null,
  );

  const scheduled: ScoredCand[] = [];
  const open: ScoredCand[] = [];
  const standing: ScoredCand[] = [];
  const active: ScoredCand[] = [];

  for (const c of eligible) {
    if (
      asOf !== null &&
      c.validFrom !== null &&
      c.validFrom !== undefined &&
      c.validFrom > asOf
    ) {
      scheduled.push(c);
      continue;
    }
    if (c.lifecycle === "open_question" || c.stance === "open") {
      open.push(c);
      continue;
    }
    if (
      plan.shape === "standing" &&
      (c.kind === "rule" || c.kind === "pref" || c.kind === "preference")
    ) {
      standing.push(c);
    }
    active.push(c);
  }

  const calOf = (c: ScoredCand): KindCalibration | null =>
    opts.byKind?.[c.kind] ?? opts.calibration ?? null;

  // Step 1: existence admission (`ok`). Uncalibrated rerankers (`p === null`) never ground alone.
  const okSet = new Set<ScoredCand>();
  for (const c of active) {
    if (c.floorDrop || c.drilled) continue;
    const cal = calOf(c);
    const probOk = cal !== null && c.p !== null && c.p >= cal.tau;
    const existingOk =
      c.existingRule !== undefined &&
      c.existingRule !== null &&
      c.existingRule !== "R6"
        ? true
        : c.existingRule === "R6" && (cal === null || probOk || c.p === null);
    if (c.exactIdent || c.lnE <= -6 || probOk || existingOk) {
      okSet.add(c);
    }
  }

  const ok = active.filter((c) => okSet.has(c));
  const best = active.length
    ? active.reduce((a, b) =>
        logitOrOrder(b, rerankRan) > logitOrOrder(a, rerankRan) ? b : a,
      )
    : null;

  let anchor: ScoredCand | null = ok.length
    ? ok.reduce((a, b) =>
        logitOrOrder(b, rerankRan) > logitOrOrder(a, rerankRan) ? b : a,
      )
    : null;

  // The judge admits (R7) what the reranker scored low, so where it did, logits neither swap nor prune.
  const byJudge = (c: ScoredCand) => c.existingRule === "R7";

  // Anchor swap: if a non-admitted candidate leads by >= 3 logits AND covers a facet, swap to it.
  if (
    anchor &&
    best &&
    best !== anchor &&
    anchorSwap &&
    !ok.some(byJudge) &&
    rerankRan &&
    best.logit !== null &&
    anchor.logit !== null &&
    best.logit - anchor.logit >= swapGap &&
    best.covers.length > 0 &&
    !best.floorDrop
  ) {
    anchor = best;
    okSet.add(best);
    if (!ok.includes(best)) ok.push(best);
  }

  // Optional name rescue (default OFF per B1 §3.4).
  if (!anchor && nameRescue && plan.names.length > 0) {
    const rescue = active.find(
      (c) => !c.floorDrop && c.exactIdent && c.covers.length > 0,
    );
    if (rescue) {
      anchor = rescue;
      okSet.add(rescue);
      ok.push(rescue);
    }
  }

  const contentFacets = plan.facets.filter((f) => f.kind === "content");
  if (!anchor) {
    const ctx = active.filter((c) => !c.floorDrop && !c.drilled);
    return {
      status: "abstained",
      anchor: null,
      evidence: [],
      context: ctx,
      scheduled,
      open,
      standing,
      conflicts: [],
      prunedIds: [],
      covered: [],
      missing: contentFacets.map((f) => f.text),
      directProof: false,
    };
  }

  // Step 2: same-facet competitor pruning (demote to `context`, never drop silently).
  const anchorSet = new Set(anchor.covers);
  const kept: ScoredCand[] = [];
  const pruned: ScoredCand[] = [];
  const prunedIds: number[] = [];

  for (const c of ok) {
    if (
      !facetPrune ||
      !rerankRan ||
      c === anchor ||
      byJudge(c) ||
      anchor.logit === null ||
      c.logit === null
    ) {
      kept.push(c);
      continue;
    }
    const close = anchor.logit - c.logit < pruneGap;
    const addsNewFacet = c.covers.some((f) => !anchorSet.has(f));
    if (close || addsNewFacet) kept.push(c);
    else {
      pruned.push(c);
      prunedIds.push(c.id);
    }
  }

  // Optional near-best expansion (default OFF, gated on AUC >= 0.85).
  const anchorCal = calOf(anchor);
  if (
    nearBest &&
    rerankRan &&
    best &&
    best.logit !== null &&
    anchorCal &&
    anchorCal.auc >= 0.85
  ) {
    const keptIds = new Set(kept.map((c) => c.id));
    for (const c of active) {
      if (
        !keptIds.has(c.id) &&
        !c.floorDrop &&
        !c.drilled &&
        c.logit !== null &&
        best.logit - c.logit <= 1 &&
        c.logit >= -6
      ) {
        kept.push(c);
        keptIds.add(c.id);
      }
    }
  }

  kept.sort((a, b) => b.order - a.order || a.id - b.id);
  const keptIds = new Set(kept.map((c) => c.id));
  const context = [
    ...pruned,
    ...active.filter(
      (c) =>
        !keptIds.has(c.id) &&
        !prunedIds.includes(c.id) &&
        !c.floorDrop &&
        !c.drilled,
    ),
  ];

  // Collect explicit conflict pairs among surviving items.
  const conflicts: [number, number][] = [];
  const seenPairs = new Set<string>();
  for (const c of kept) {
    for (const otherId of c.conflicts ?? []) {
      const a = Math.min(c.id, otherId);
      const b = Math.max(c.id, otherId);
      const key = `${a}:${b}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        conflicts.push([a, b]);
      }
    }
  }

  const coveredFacetIds = new Set<number>();
  for (const c of kept) {
    for (const fid of c.covers) coveredFacetIds.add(fid);
  }
  const covered = contentFacets
    .filter((f) => coveredFacetIds.has(f.id))
    .map((f) => f.text);
  const missing = contentFacets
    .filter((f) => !coveredFacetIds.has(f.id))
    .map((f) => f.text);

  const directProof =
    kept.some((c) => c.directProof ?? (c.exactIdent || c.lnE <= -6)) ||
    plan.shape !== "infer";
  const allCovered =
    contentFacets.length === 0 ||
    missing.length === 0 ||
    (plan.shape === "point" && kept.length > 0 && covered.length > 0);
  const status: DecisionResult["status"] =
    plan.shape === "infer" && !directProof
      ? "partial"
      : allCovered
        ? "grounded"
        : "partial";

  return {
    status,
    anchor,
    evidence: kept,
    context,
    scheduled,
    open,
    standing,
    conflicts,
    prunedIds,
    covered,
    missing,
    directProof,
  };
}
