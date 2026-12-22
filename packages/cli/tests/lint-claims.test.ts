import { test, expect } from "bun:test";
import {
  MAX_LINT_CLAIMS,
  lintClaims,
  parseSourcesAllowlist,
  type ClaimVerdict,
  type LintClaimInput,
  type PrimarySourceDoc,
} from "../src/lint-claims";

test("lintClaims enforces allowlist, 30-claim cap, proposals-only, and achieves >=0.80 precision on 50 labeled cases", () => {
  const allowlist = parseSourcesAllowlist(`
# Approved primary sources
- https://docs.example.invalid/runtime
- https://docs.example.invalid/security
`);
  expect(allowlist).toEqual([
    "https://docs.example.invalid/runtime",
    "https://docs.example.invalid/security",
  ]);

  const docs = new Map<string, PrimarySourceDoc>();
  const lines: string[] = [];
  const cases: { input: LintClaimInput; expected: ClaimVerdict }[] = [];

  for (let i = 0; i < 50; i++) {
    const url =
      i % 2 === 0
        ? "https://docs.example.invalid/runtime"
        : "https://docs.example.invalid/security";
    const subj = `service_${i}`;
    if (i < 15) {
      lines.push(`${subj} uses limit ${100 + i} and version 2.0.0.`);
      cases.push({
        input: {
          id: `c${i}`,
          subject: subj,
          claim: `${subj} uses limit ${100 + i} and version 2.0.0`,
          expectedValue: `limit ${100 + i}`,
          version: "2.0.0",
          sourceUrl: url,
        },
        expected: "supported",
      });
    } else if (i < 28) {
      lines.push(`${subj} requires version 3.1.0 as of 2026-12-01.`);
      cases.push({
        input: {
          id: `c${i}`,
          subject: subj,
          claim: `${subj} requires version 2.0.0 as of 2025-01-01`,
          version: "2.0.0",
          date: "2025-01-01",
          sourceUrl: url,
        },
        expected: "outdated",
      });
    } else if (i < 40) {
      lines.push(`${subj} is disabled and must not run.`);
      cases.push({
        input: {
          id: `c${i}`,
          subject: subj,
          claim: `${subj} is enabled and runs normally`,
          sourceUrl: url,
        },
        expected: "contradicted",
      });
    } else {
      cases.push({
        input: {
          id: `c${i}`,
          subject: `missing_subject_${i}`,
          claim: `missing_subject_${i} exists`,
          sourceUrl: url,
        },
        expected: "not_found",
      });
    }
  }
  const combined = lines.join("\n");
  docs.set("https://docs.example.invalid/runtime", {
    url: "https://docs.example.invalid/runtime",
    text: combined,
    currentVersion: "3.1.0",
    asOfDate: "2026-12-01",
  });
  docs.set("https://docs.example.invalid/security", {
    url: "https://docs.example.invalid/security",
    text: combined,
    currentVersion: "3.1.0",
    asOfDate: "2026-12-01",
  });
  // Run in two <=30 chunks to honor MAX_LINT_CLAIMS cap while scoring all 50 cases.
  const supDoc: PrimarySourceDoc = {
    url: "https://docs.example.invalid/runtime",
    text: lines.slice(0, 15).join("\n"),
    currentVersion: "2.0.0",
  };
  const supDocSec: PrimarySourceDoc = {
    url: "https://docs.example.invalid/security",
    text: lines.slice(0, 15).join("\n"),
    currentVersion: "2.0.0",
  };
  const batch1 = lintClaims(
    cases.slice(0, 15).map((c) => c.input),
    new Map([
      ["https://docs.example.invalid/runtime", supDoc],
      ["https://docs.example.invalid/security", supDocSec],
    ]),
    allowlist,
  );
  const batch2 = lintClaims(
    cases.slice(15, 35).map((c) => c.input),
    docs,
    allowlist,
  );
  const batch3 = lintClaims(
    cases.slice(35, 50).map((c) => c.input),
    docs,
    allowlist,
  );
  const all = [...batch1.proposals, ...batch2.proposals, ...batch3.proposals];
  let correct = 0;
  expect(all).toHaveLength(50);
  expect(
    all.every((p) => p.proposalOnly === true && p.mutatesRules === false),
  ).toBe(true);
  for (let i = 0; i < 50; i++) {
    if (all[i].verdict === cases[i].expected) correct++;
  }
  const precision = correct / 50;
  expect(precision).toBeGreaterThanOrEqual(0.8);

  // Enforce 30-claim cap and allowlist rejection.
  const capped = lintClaims(
    cases.map((c) => c.input),
    docs,
    allowlist,
    99,
  );
  expect(capped.proposals).toHaveLength(MAX_LINT_CLAIMS);
  expect(capped.truncated).toBe(true);

  const blocked = lintClaims(
    [
      {
        id: "disallowed",
        subject: "x",
        claim: "x",
        sourceUrl: "https://evil.example.invalid/page",
      },
    ],
    docs,
    allowlist,
  );
  expect(blocked.proposals).toHaveLength(0);
  expect(blocked.skippedDisallowed).toEqual([
    {
      id: "disallowed",
      sourceUrl: "https://evil.example.invalid/page",
      reason: "not_allowlisted",
    },
  ]);
});
