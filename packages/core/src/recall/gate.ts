export type GateRule = "R1" | "R2" | "R3" | "R4" | "R6";

export interface AdmitInput {
  tag: number;
  lnE: number;
  coverage: number;
  denseRank: number;
  regime: string;
  strongPrefix: number;
  loneIdent: boolean;
  temporalOnly: boolean;
}

export interface ConfirmCalibration {
  accept: number | null;
  floor: number | null;
  near: number | null;
}

const cjkBigram = /^[\u3040-\u9fff\uac00-\ud7a3]{2}$/;

/** Keep one unit per stem family and per overlapping CJK bigram chain; the rarer unit stays. */
export function independent(
  shared: string[],
  df: (unit: string) => number,
): string[] {
  const kept: string[] = [];
  for (const u of [...shared].sort((a, b) => df(a) - df(b)))
    if (
      !kept.some(
        (k) =>
          u.startsWith(k) ||
          k.startsWith(u) ||
          (cjkBigram.test(u) &&
            cjkBigram.test(k) &&
            (u[1] === k[0] || k[1] === u[0])),
      )
    )
      kept.push(u);
  return kept;
}

/** Natural log of the expected number of documents sharing these units by chance in a scope. */
export function lnChance(
  shared: string[],
  df: (unit: string) => number,
  docs: number,
  ratio: number,
): number {
  const units = independent(shared, df);
  if (!units.length) return Infinity;
  const n = Math.max(1, docs);
  const scale = Math.max(ratio, 1e-6);
  let total = Math.log(n);
  for (const u of units) {
    const p = Math.min((df(u) + 0.5) / (n + 1), 1 - 1e-9);
    total += Math.log(Math.max(1 - (1 - p) ** scale, 1e-12));
  }
  return total;
}

/** Admit a candidate before reranking based on identity, chance expectation, or dense position. */
export function admit(c: AdmitInput): "R1" | "R2" | "R3" | "R4" | null {
  if (c.tag >= 0.5) return "R1";
  if (
    c.lnE <= -6 ||
    (c.coverage >= 0.95 && c.lnE <= 0) ||
    c.loneIdent ||
    c.temporalOnly
  )
    return "R2";
  if (c.denseRank <= c.strongPrefix && c.regime === "body") return "R3";
  if (c.lnE <= 0 && c.denseRank === 1) return "R4";
  return null;
}

/** Fallback rule when dense or reranker signals are unavailable: strong rare gap over the runner-up. */
export function byMargin(lnE: number, best: number, second: number): boolean {
  return (
    Number.isFinite(lnE) &&
    lnE <= -1.5 &&
    lnE <= best &&
    (!Number.isFinite(second) || second - lnE >= 2.5)
  );
}

/** Confirm or withdraw admissions after reranking (or enforce the margin rule when unavailable). */
export function confirm(
  initial: "R1" | "R2" | "R3" | "R4" | null,
  logit: number | null,
  rerankRan: boolean,
  calibration: ConfirmCalibration | undefined,
  marginEligible: boolean,
  denseRan = true,
): GateRule | null {
  let rule: GateRule | null = initial;
  if (rerankRan && calibration) {
    if (
      !rule &&
      logit !== null &&
      calibration.accept !== null &&
      logit >= calibration.accept - 1e-6
    )
      rule = "R6";
    // Without a dense leg, a margin candidate read at `near` or above stands.
    if (
      !rule &&
      marginEligible &&
      !denseRan &&
      logit !== null &&
      logit >= (calibration.near ?? -6)
    )
      rule = "R4";
    if (
      (rule === "R3" || rule === "R4") &&
      (logit === null || logit < (calibration.near ?? -6))
    )
      rule = null;
    if (
      rule &&
      rule !== "R1" &&
      logit !== null &&
      calibration.floor !== null &&
      logit < calibration.floor - 1e-6
    )
      rule = null;
    return rule;
  }
  if (rule === "R3" || (rule === "R4" && !marginEligible)) rule = null;
  if (!rule && marginEligible) rule = "R4";
  return rule;
}
