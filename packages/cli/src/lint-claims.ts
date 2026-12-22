import { flat } from "@natsumeaurlia/spiegel-core";

export const MAX_LINT_CLAIMS = 30;

export type ClaimVerdict =
  "supported" | "outdated" | "contradicted" | "not_found";

export interface LintClaimInput {
  id: string;
  subject: string;
  claim: string;
  sourceUrl: string;
  expectedValue?: string;
  version?: string;
  date?: string;
}

export interface PrimarySourceDoc {
  url: string;
  text: string;
  currentVersion?: string;
  asOfDate?: string;
}

export interface LintClaimProposal {
  id: string;
  verdict: ClaimVerdict;
  sourceUrl: string;
  reason: string;
  proposalOnly: true;
  mutatesRules: false;
}

export interface LintClaimsReport {
  checked: number;
  truncated: boolean;
  proposals: LintClaimProposal[];
  skippedDisallowed: {
    id: string;
    sourceUrl: string;
    reason: "not_allowlisted";
  }[];
}

/**
 * Parses URLs/prefixes from an owner-maintained `sources.md` allowlist file.
 */
export function parseSourcesAllowlist(markdown: string): string[] {
  const urls: string[] = [];
  for (const line of markdown.split("\n")) {
    const match = line.match(/https:\/\/[^\s)>\]"'`]+/i);
    if (match) urls.push(match[0].replace(/\/+$/, ""));
  }
  return [...new Set(urls)];
}

export function isAllowlistedUrl(
  url: string,
  allowlist: readonly string[],
): boolean {
  const clean = url.trim().replace(/\/+$/, "");
  if (!clean.startsWith("https://")) return false;
  return allowlist.some(
    (allowed) => clean === allowed || clean.startsWith(allowed + "/"),
  );
}

const NEG_RE =
  /\b(?:not|never|no|deprecated|removed|disabled|forbidden|cannot|won't|don't)\b|廃止|禁止|削除|無効|不可|使わない|非推奨/;
const VERSION_RE = /\bv?\d+\.\d+(?:\.\d+)?\b/g;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
const NUM_RE = /\b\d+(?:\.\d+)?\b/g;

export function classifyClaim(
  item: LintClaimInput,
  doc: PrimarySourceDoc | undefined,
): { verdict: ClaimVerdict; reason: string } {
  if (!doc || !doc.text.trim()) {
    return { verdict: "not_found", reason: "source_missing" };
  }
  const src = flat(doc.text);
  const subj = flat(item.subject);
  if (!subj || !src.includes(subj)) {
    return { verdict: "not_found", reason: "subject_not_in_source" };
  }

  // Extract local sentence/line window containing the subject.
  const lines = doc.text
    .split(/[\n.!?;。]+/)
    .map((l) => l.trim())
    .filter((l) => flat(l).includes(subj));
  const local = flat(lines.join(" ") || doc.text);
  const claimFlat = flat(item.claim);

  // Check explicit version mismatch first -> outdated.
  const claimVersions: string[] = claimFlat.match(VERSION_RE) ?? [];
  const docVersion = doc.currentVersion
    ? flat(doc.currentVersion)
    : (local.match(VERSION_RE) ?? [])[0];
  if (item.version && docVersion && flat(item.version) !== docVersion) {
    return { verdict: "outdated", reason: `version_mismatch:${docVersion}` };
  }
  if (
    claimVersions.length &&
    docVersion &&
    !claimVersions.includes(docVersion)
  ) {
    return { verdict: "outdated", reason: `version_outdated:${docVersion}` };
  }

  // Check explicit ISO date staleness -> outdated.
  if (item.date && doc.asOfDate && item.date < doc.asOfDate) {
    return { verdict: "outdated", reason: `date_older_than:${doc.asOfDate}` };
  }
  const claimDates: string[] = claimFlat.match(DATE_RE) ?? [];
  const docDates: string[] = local.match(DATE_RE) ?? [];
  if (
    claimDates.length &&
    docDates.length &&
    claimDates[0]! < docDates[docDates.length - 1]!
  ) {
    return { verdict: "outdated", reason: `date_outdated:${docDates.at(-1)}` };
  }

  // Check polarity flip -> contradicted.
  const claimNeg = NEG_RE.test(claimFlat);
  const localNeg = NEG_RE.test(local);
  if (claimNeg !== localNeg) {
    return { verdict: "contradicted", reason: "polarity_mismatch" };
  }

  // Check explicit expected value or numeric mismatch -> contradicted.
  if (item.expectedValue) {
    const exp = flat(item.expectedValue);
    if (!local.includes(exp)) {
      return { verdict: "contradicted", reason: "expected_value_mismatch" };
    }
  } else {
    const claimNums: string[] = claimFlat.match(NUM_RE) ?? [];
    const localNums: string[] = local.match(NUM_RE) ?? [];
    if (
      claimNums.length &&
      localNums.length &&
      claimNums.some((n) => !localNums.includes(n))
    ) {
      return { verdict: "contradicted", reason: "numeric_value_mismatch" };
    }
  }

  return { verdict: "supported", reason: "subject_and_value_match" };
}

/**
 * Checks up to MAX_LINT_CLAIMS (30) claims strictly against owner-allowlisted primary sources.
 * Outputs proposals only — never modifies or closes live rules.
 */
export function lintClaims(
  claims: readonly LintClaimInput[],
  sources: ReadonlyMap<string, PrimarySourceDoc>,
  allowlist: readonly string[],
  maxClaims = MAX_LINT_CLAIMS,
): LintClaimsReport {
  const cap = Math.max(1, Math.min(maxClaims, MAX_LINT_CLAIMS));
  const slice = claims.slice(0, cap);
  const proposals: LintClaimProposal[] = [];
  const skippedDisallowed: {
    id: string;
    sourceUrl: string;
    reason: "not_allowlisted";
  }[] = [];

  for (const item of slice) {
    if (!isAllowlistedUrl(item.sourceUrl, allowlist)) {
      skippedDisallowed.push({
        id: item.id,
        sourceUrl: item.sourceUrl,
        reason: "not_allowlisted",
      });
      continue;
    }
    const { verdict, reason } = classifyClaim(
      item,
      sources.get(item.sourceUrl),
    );
    proposals.push({
      id: item.id,
      verdict,
      sourceUrl: item.sourceUrl,
      reason,
      proposalOnly: true,
      mutatesRules: false,
    });
  }

  return {
    checked: proposals.length,
    truncated: claims.length > cap,
    proposals,
    skippedDisallowed,
  };
}
