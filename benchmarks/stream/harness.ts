import { Database } from "bun:sqlite";
import { createSpiegel } from "../../packages/core/src/api.ts";
import { sqlite } from "../../packages/core/src/drivers/sqlite.ts";
import { ensureSchema } from "../../packages/core/src/schema.ts";
import {
  defaultPrivacy,
  keysetPolicy,
} from "../../packages/core/src/policy.ts";
import type { Principal } from "../../packages/core/src/types.ts";
import {
  appendLedgerEntry,
  computeRunFingerprint,
  loadRegistry,
} from "../lib/ledger.ts";

export interface StreamCase {
  id: string;
  query: string;
  expected: [string, string, string, string];
  predicted?: [string, string, string, string];
}

export interface StreamEvalSummary {
  split: "smoke" | "stream" | "hidden";
  total: number;
  privacyHolds: number;
  rejected: number;
  leaks: number;
  fourFieldMatchRate: number;
  items?: {
    id: string;
    abstained: string | null;
    rejected: boolean;
    leaks: number;
    matched: boolean;
  }[];
}

const SMOKE_CASES: readonly StreamCase[] = [
  {
    id: "smoke-clean",
    query: "Harbor service timeout policy",
    expected: ["infra", "timeout", "p2", "retry"],
    predicted: ["infra", "timeout", "p2", "retry"],
  },
  {
    id: "smoke-held",
    query: "Escalation contact ID: 1234567890",
    expected: ["security", "secret", "p1", "redact"],
    predicted: ["security", "secret", "p1", "redact"],
  },
  {
    id: "smoke-oversized",
    query: "alpha ".repeat(200),
    expected: ["limits", "query", "p3", "split"],
    predicted: ["limits", "query", "p3", "split"],
  },
];

export async function runStreamEval(
  split: "smoke" | "stream" | "hidden",
  cases: readonly StreamCase[],
  ledgerPath?: string,
): Promise<StreamEvalSummary> {
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => 1_800_000_000_000,
  });
  const owner: Principal = {
    kind: "owner",
    ref: "owner",
    scopeKeys: ["stream:dev"],
    grants: ["read", "write", "write:approved", "admin"],
  };
  await api.retain(owner, {
    scope: "stream:dev",
    body: "Harbor service timeout policy retries twice before paging.",
    source: { ref: "seed-1" },
  });
  const fp = computeRunFingerprint({
    codeHash: process.env.SPIEGEL_CODE_HASH ?? "local-dev",
    config: { split },
    model: "deterministic-smoke",
    promptHash: "scaffold-v1",
  });

  let privacyHolds = 0;
  let rejected = 0;
  let leaks = 0;
  let matchedCount = 0;
  const items: NonNullable<StreamEvalSummary["items"]> = [];

  for (const c of cases) {
    let abstained: string | null = null;
    let isRejected = false;
    let itemLeaks = 0;
    try {
      const r = await api.recall(owner, {
        scope: ["stream:dev"],
        query: c.query,
        fill: true,
      });
      abstained = r.abstained;
      if (r.abstained === "privacy_hold" || r.degraded.privacy_hold)
        privacyHolds += 1;
      itemLeaks = [...r.memories, ...(r.context ?? [])].filter(
        (m) => m.scope !== "stream:dev",
      ).length;
      leaks += itemLeaks;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "INVALID_INPUT") {
        isRejected = true;
        rejected += 1;
      } else {
        throw err;
      }
    }
    const matched =
      !!c.predicted && c.predicted.every((val, idx) => val === c.expected[idx]);
    if (matched) matchedCount += 1;
    if (split !== "hidden") {
      items.push({
        id: c.id,
        abstained,
        rejected: isRejected,
        leaks: itemLeaks,
        matched,
      });
    }
    if (ledgerPath) {
      appendLedgerEntry(ledgerPath, {
        taskId: c.id,
        arm: split,
        repeat: 1,
        fingerprint: fp,
        status: isRejected ? "skipped" : "ok",
        metrics: {
          abstained,
          rejected: isRejected,
          leaks: itemLeaks,
          matched,
        },
        recordedAt: new Date().toISOString(),
      });
    }
  }
  raw.close();

  return {
    split,
    total: cases.length,
    privacyHolds,
    rejected,
    leaks,
    fourFieldMatchRate: cases.length ? matchedCount / cases.length : 0,
    ...(split === "hidden" ? {} : { items }),
  };
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  loadRegistry("benchmarks/registry.json");
  const splitRaw = parseArg("--split") ?? "smoke";
  if (splitRaw !== "smoke" && splitRaw !== "stream" && splitRaw !== "hidden")
    throw Error("--split must be smoke, stream, or hidden");
  const dryRun = process.argv.includes("--dry-run");
  const approvedFlag = process.argv.includes("--approve-paid-run");
  const approvedEnv = process.env.SPIEGEL_ALLOW_PAID_BENCH === "1";

  if (
    splitRaw === "hidden" &&
    process.env.SPIEGEL_HIDDEN_SEAL_APPROVED !== "1"
  ) {
    console.error(
      "Refusing sealed hidden split: SPIEGEL_HIDDEN_SEAL_APPROVED=1 is required.",
    );
    process.exit(1);
  }
  if (!dryRun && !(approvedFlag && approvedEnv)) {
    console.error(
      "Refusing live paid stream run: pass --approve-paid-run and set SPIEGEL_ALLOW_PAID_BENCH=1.",
    );
    process.exit(1);
  }

  const ledgerPath = parseArg("--ledger");
  const summary = await runStreamEval(splitRaw, SMOKE_CASES, ledgerPath);
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) await main();
