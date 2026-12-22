import {
  computeRunFingerprint,
  loadRegistry,
  pendingTasks,
  readLedger,
  verifySeal,
} from "../lib/ledger.ts";

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface SpiegelHttpResponse<T = unknown> {
  status: number;
  ok: boolean;
  conflict: boolean;
  body: T | null;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Authenticated HTTP helper with bounded 429 retry/backoff and explicit 409 handling. */
export async function spiegelFetch<T = unknown>(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<SpiegelHttpResponse<T>> {
  const maxRetries = opts.maxRetries ?? 4;
  const baseDelayMs = opts.baseDelayMs ?? 250;
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleepImpl ?? defaultSleep;
  const url = baseUrl.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await doFetch(url, {
      ...init,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (res.status === 429 && attempt < maxRetries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const wait =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : baseDelayMs * 2 ** attempt;
      await sleep(Math.min(10_000, wait));
      continue;
    }
    const text = await res.text();
    let body: T | null = null;
    if (text) {
      try {
        body = JSON.parse(text) as T;
      } catch {
        body = null;
      }
    }
    return {
      status: res.status,
      ok: res.ok,
      conflict: res.status === 409,
      body,
    };
  }
  throw Error("spiegelFetch exceeded retry budget");
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

export function buildTaskIds(total: number): string[] {
  return Array.from(
    { length: total },
    (_, i) => `task-${String(i + 1).padStart(2, "0")}`,
  );
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const approvedFlag = process.argv.includes("--approve-paid-run");
  const approvedEnv = process.env.SPIEGEL_ALLOW_PAID_BENCH === "1";
  const ledgerPath =
    parseArg("--ledger") ?? "benchmarks/coding/.local/ledger.jsonl";
  const model = parseArg("--model") ?? "unspecified";

  const registry = loadRegistry("benchmarks/registry.json");
  const suite = registry.suites["coding-sdebench"];
  if (!suite)
    throw Error("coding-sdebench missing from benchmarks/registry.json");

  const totalTasks = Number(suite.splits?.total ?? 61);
  const repeats = suite.repeats ?? 3;
  const arms = ["memory-off", "v3"] as const;
  const taskIds = buildTaskIds(totalTasks);
  const fingerprint = computeRunFingerprint({
    codeHash: process.env.SPIEGEL_CODE_HASH ?? "local-dev",
    config: { suite: "coding-sdebench", upstream: suite.upstream_commit },
    model,
    promptHash: process.env.SPIEGEL_PROMPT_HASH ?? "scaffold-v1",
  });
  const entries = readLedger(ledgerPath);
  const seal = verifySeal(entries, fingerprint);

  const plan = arms.flatMap((arm) =>
    Array.from({ length: repeats }, (_, r) => {
      const repeat = r + 1;
      const remaining = pendingTasks(
        taskIds,
        entries,
        fingerprint,
        arm,
        repeat,
      );
      return { arm, repeat, total: taskIds.length, pending: remaining.length };
    }),
  );

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          suite: "coding-sdebench",
          upstream_commit: suite.upstream_commit,
          est_usd_per_run: suite.est_usd_per_run,
          fingerprint,
          ledgerPath,
          seal,
          arms: plan,
          paid_guard_satisfied: approvedFlag && approvedEnv,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!(approvedFlag && approvedEnv)) {
    console.error(
      "Refusing live paid execution: pass --approve-paid-run and set SPIEGEL_ALLOW_PAID_BENCH=1 after owner approval.",
    );
    process.exit(1);
  }
  console.error(
    "Live Docker task runner is intentionally deferred until Phase 3 owner approval.",
  );
  process.exit(1);
}

if (import.meta.main) await main();
