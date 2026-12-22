import type { KindCalibration, ScoredCand, StageCand } from "../types.ts";

export const DEFAULT_RANK_WEIGHTS: Readonly<Record<string, number>> = {
  ident: 1.2,
  body_strict: 1.0,
  body_loose: 0.5,
  tag: 1.2,
  temporal: 1.0,
  dense: 1.0,
  imprint: 0.9,
  agent_memory: 0.7,
  graph: 0.25,
};

export const GLOBAL_CALIBRATION_DEFAULT: KindCalibration = {
  n: 0,
  lambda: 0.7,
  b: 0.223,
  T: 3.472,
  alpha: 0,
  beta: 0.5,
  gamma: -0.25,
  tau: 0.65,
  auc: 0.8,
};

/** Numerically stable logistic sigmoid. */
export function sigmoid(x: number): number {
  if (x >= 35) return 1;
  if (x <= -35) return 0;
  return 1 / (1 + Math.exp(-x));
}

/**
 * Empirical-Bayes shrinkage toward the global calibration parameters:
 * `θ(kind) = (n * θ_hat(kind) + priorN * θ(global)) / (n + priorN)`.
 */
export function shrinkParams(
  kindStats: Partial<KindCalibration> & { n: number },
  globalStats: KindCalibration = GLOBAL_CALIBRATION_DEFAULT,
  priorN = 200,
): KindCalibration {
  const n = Math.max(0, kindStats.n);
  const w = n / (n + priorN);
  const mix = (k: keyof Omit<KindCalibration, "n">) =>
    kindStats[k] === undefined
      ? globalStats[k]
      : w * kindStats[k]! + (1 - w) * globalStats[k];
  return {
    n,
    lambda: mix("lambda"),
    b: mix("b"),
    T: Math.max(1e-4, mix("T")),
    alpha: mix("alpha"),
    beta: mix("beta"),
    gamma: mix("gamma"),
    tau: mix("tau"),
    auc: mix("auc"),
  };
}

/** Reciprocal-rank fusion using per-leg ranks only (`Σ w / (60 + rank)`). */
export function fusedRankScore(
  rank: Readonly<Record<string, number>>,
  weights: Readonly<Record<string, number>> = DEFAULT_RANK_WEIGHTS,
  k = 60,
): number {
  let sum = 0;
  for (const [leg, r] of Object.entries(rank)) {
    if (!Number.isFinite(r) || r <= 0) continue;
    sum += (weights[leg] ?? 0) / (k + r);
  }
  return sum;
}

/** Within-query ordering score combining normalized fused rank and reranker probability. */
export function calibratedOrder(
  fused: number,
  maxFused: number,
  logit: number | null,
  params: Pick<KindCalibration, "lambda" | "b" | "T">,
): number {
  const normFused = maxFused > 0 ? fused / maxFused : 0;
  if (logit === null || !Number.isFinite(logit)) return normFused;
  const prob = sigmoid((logit - params.b) / Math.max(1e-4, params.T));
  return (1 - params.lambda) * normFused + params.lambda * prob;
}

/**
 * Calibrated correctness probability `sigmoid(α + β·logit + γ·lnE)`.
 * Returns `null` when calibration is absent so uncalibrated rerankers only reorder.
 */
export function calibratedProb(
  logit: number | null,
  lnE: number,
  params: KindCalibration | null,
): number | null {
  if (!params || logit === null || !Number.isFinite(logit)) return null;
  const safeLnE = Number.isFinite(lnE) ? Math.max(-30, Math.min(10, lnE)) : 0;
  return sigmoid(params.alpha + params.beta * logit + params.gamma * safeLnE);
}

export interface ScoreOptions {
  weights?: Readonly<Record<string, number>>;
  rrfK?: number;
  calibration?: KindCalibration | null;
  byKind?: Readonly<Record<string, Partial<KindCalibration> & { n: number }>>;
}

/**
 * Stage 3 (Score, pure & I/O-free): separates within-query `order` from calibrated correctness `p`.
 * Never mixes raw cross-scope scores and returns `p: null` without a valid calibration.
 */
export function scoreCandidates(
  cands: readonly StageCand[],
  opts: ScoreOptions = {},
): ScoredCand[] {
  const weights = opts.weights ?? DEFAULT_RANK_WEIGHTS;
  const k = opts.rrfK ?? 60;
  const baseCal = opts.calibration ?? null;

  const fusedList = cands.map((c) => fusedRankScore(c.rank, weights, k));
  const maxFused = fusedList.reduce((a, b) => (b > a ? b : a), 0);

  return cands
    .map((c, idx): ScoredCand => {
      const fused = fusedList[idx];
      const kindOverride = opts.byKind?.[c.kind];
      const effectiveCal = baseCal
        ? kindOverride
          ? shrinkParams(kindOverride, baseCal)
          : baseCal
        : null;
      const orderParams = effectiveCal ?? GLOBAL_CALIBRATION_DEFAULT;
      const order = calibratedOrder(fused, maxFused, c.logit, orderParams);
      const p = calibratedProb(c.logit, c.lnE, effectiveCal);
      return {
        ...c,
        fused,
        order,
        p,
        calibrated: effectiveCal !== null,
      };
    })
    .sort((a, b) => b.order - a.order || a.id - b.id);
}
