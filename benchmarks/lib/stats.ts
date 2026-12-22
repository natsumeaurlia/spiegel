export interface PairedObservation {
  id: string;
  clusterId: string;
  baseline: number;
  candidate: number;
}

export interface ClusterBootstrapOptions {
  iterations?: number;
  seed?: number;
  alpha?: number;
  variants?: number;
}

export interface ClusterBootstrapResult {
  nPairs: number;
  nClusters: number;
  baselineMean: number;
  candidateMean: number;
  delta: number;
  se: number;
  ciLow: number;
  ciHigh: number;
  effectiveAlpha: number;
  exceedsVariantCap: boolean;
  improved: boolean;
  nonInferior: boolean;
  sufficientPower: boolean;
}

export interface WilsonIntervalResult {
  hits: number;
  total: number;
  rate: number;
  low: number;
  high: number;
}

export interface TrajectoryTrace {
  id: string;
  hasRequiredMemory?: boolean;
  deliveredBeforeFirstEdit?: boolean;
  injectedCount?: number;
  irrelevantInjectedCount?: number;
  rulesDelivered?: number;
  rulesComplied?: number;
  correctionOccurred?: boolean;
  correctionRecalledNextSession?: boolean;
  topicPreviouslyCorrected?: boolean;
  isRuleChange?: boolean;
  casesUntilFiveConsecutiveCorrect?: number | null;
  isRenameQuery?: boolean;
  reachedPreRenameRecord?: boolean;
  isTwoHopQuery?: boolean;
  twoHopCorrect?: boolean;
}

export interface LeakageMetricsSummary {
  deliveryRate: number | null;
  irrelevantInjectionRate: number | null;
  complianceRate: number | null;
  writebackRate: number | null;
  recurrenceRate: number | null;
  casesToRecover: number | null;
  renameTrackingRate: number | null;
  twoHopAccuracy: number | null;
}

export const MIN_NON_INFERIORITY_PAIRS = 982;
export const MIN_CLUSTERS = 20;
export const NON_INFERIORITY_MARGIN = -0.02;
export const MAX_VARIANTS_PER_CHANGE = 3;

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, p));
  const idx = clamped * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

export function pairedClusterBootstrap(
  pairs: readonly PairedObservation[],
  opts: ClusterBootstrapOptions = {},
): ClusterBootstrapResult {
  if (!pairs.length) throw Error("pairedClusterBootstrap requires >= 1 pair");
  const iterations = opts.iterations ?? 2000;
  const seed = opts.seed ?? 20261222;
  const alpha = opts.alpha ?? 0.05;
  const variants = Math.max(1, opts.variants ?? 1);
  if (!Number.isInteger(iterations) || iterations < 10)
    throw Error("iterations must be an integer >= 10");
  if (!(alpha > 0 && alpha < 1)) throw Error("alpha must be in (0, 1)");

  const clusters = new Map<string, { count: number; sumDiff: number }>();
  let baseSum = 0;
  let candSum = 0;
  for (const p of pairs) {
    baseSum += p.baseline;
    candSum += p.candidate;
    const diff = p.candidate - p.baseline;
    const prev = clusters.get(p.clusterId);
    if (prev) {
      prev.count += 1;
      prev.sumDiff += diff;
    } else {
      clusters.set(p.clusterId, { count: 1, sumDiff: diff });
    }
  }
  const clusterList = [...clusters.values()];
  const k = clusterList.length;
  const nPairs = pairs.length;
  const baselineMean = baseSum / nPairs;
  const candidateMean = candSum / nPairs;
  const delta = candidateMean - baselineMean;

  const rng = mulberry32(seed);
  const boot: number[] = [];
  let meanBoot = 0;
  for (let b = 0; b < iterations; b++) {
    let diffTotal = 0;
    let countTotal = 0;
    for (let j = 0; j < k; j++) {
      const c = clusterList[Math.floor(rng() * k)];
      diffTotal += c.sumDiff;
      countTotal += c.count;
    }
    const val = countTotal > 0 ? diffTotal / countTotal : 0;
    boot[b] = val;
    meanBoot += val;
  }
  meanBoot /= iterations;
  let varSum = 0;
  for (let b = 0; b < iterations; b++) {
    const d = boot[b] - meanBoot;
    varSum += d * d;
  }
  const se = iterations > 1 ? Math.sqrt(varSum / (iterations - 1)) : 0;
  boot.sort((a, b) => a - b);

  // Bonferroni-adjusted two-sided alpha across variants tested for one change.
  const effectiveAlpha = alpha / variants;
  const ciLow = quantile(boot, effectiveAlpha / 2);
  const ciHigh = quantile(boot, 1 - effectiveAlpha / 2);

  const exceedsVariantCap = variants > MAX_VARIANTS_PER_CHANGE;
  const enoughClusters = k >= MIN_CLUSTERS;
  return {
    nPairs,
    nClusters: k,
    baselineMean,
    candidateMean,
    delta,
    se,
    ciLow,
    ciHigh,
    effectiveAlpha,
    exceedsVariantCap,
    improved:
      !exceedsVariantCap &&
      enoughClusters &&
      nPairs >= MIN_CLUSTERS &&
      ciLow > 0,
    nonInferior:
      !exceedsVariantCap && enoughClusters && ciLow > NON_INFERIORITY_MARGIN,
    sufficientPower: nPairs >= MIN_NON_INFERIORITY_PAIRS && enoughClusters,
  };
}

export function wilsonInterval(
  hits: number,
  total: number,
  z = 1.96,
): WilsonIntervalResult {
  if (total < 0 || hits < 0 || hits > total)
    throw Error("wilsonInterval requires 0 <= hits <= total");
  if (total === 0) return { hits, total, rate: 0, low: 0, high: 1 };
  const p = hits / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    hits,
    total,
    rate: p,
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
  };
}

const ratio = (num: number, den: number): number | null =>
  den > 0 ? num / den : null;

export function leakageMetrics(
  traces: readonly TrajectoryTrace[],
): LeakageMetricsSummary {
  let reqMem = 0;
  let delivered = 0;
  let injected = 0;
  let irrelevant = 0;
  let rulesDeliv = 0;
  let rulesComp = 0;
  let corrections = 0;
  let writebacks = 0;
  let recurrences = 0;
  let recoverySum = 0;
  let recoveryCount = 0;
  let renameTotal = 0;
  let renameHit = 0;
  let twoHopTotal = 0;
  let twoHopHit = 0;

  for (const t of traces) {
    if (t.hasRequiredMemory) {
      reqMem += 1;
      if (t.deliveredBeforeFirstEdit) delivered += 1;
    }
    if ((t.injectedCount ?? 0) > 0) {
      injected += t.injectedCount ?? 0;
      irrelevant += t.irrelevantInjectedCount ?? 0;
    }
    if ((t.rulesDelivered ?? 0) > 0) {
      rulesDeliv += t.rulesDelivered ?? 0;
      rulesComp += t.rulesComplied ?? 0;
    }
    if (t.correctionOccurred) {
      corrections += 1;
      if (t.correctionRecalledNextSession) writebacks += 1;
      if (t.topicPreviouslyCorrected) recurrences += 1;
    }
    if (
      t.isRuleChange &&
      typeof t.casesUntilFiveConsecutiveCorrect === "number"
    ) {
      recoverySum += t.casesUntilFiveConsecutiveCorrect;
      recoveryCount += 1;
    }
    if (t.isRenameQuery) {
      renameTotal += 1;
      if (t.reachedPreRenameRecord) renameHit += 1;
    }
    if (t.isTwoHopQuery) {
      twoHopTotal += 1;
      if (t.twoHopCorrect) twoHopHit += 1;
    }
  }

  return {
    deliveryRate: ratio(delivered, reqMem),
    irrelevantInjectionRate: ratio(irrelevant, injected),
    complianceRate: ratio(rulesComp, rulesDeliv),
    writebackRate: ratio(writebacks, corrections),
    recurrenceRate: ratio(recurrences, corrections),
    casesToRecover: ratio(recoverySum, recoveryCount),
    renameTrackingRate: ratio(renameHit, renameTotal),
    twoHopAccuracy: ratio(twoHopHit, twoHopTotal),
  };
}
