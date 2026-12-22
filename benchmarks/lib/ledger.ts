import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface RunFingerprintInput {
  codeHash: string;
  config: unknown;
  model: string;
  promptHash: string;
}

export interface LedgerEntry {
  taskId: string;
  arm: string;
  repeat: number;
  fingerprint: string;
  status: "ok" | "error" | "skipped";
  metrics: Record<string, number | boolean | string | null>;
  recordedAt: string;
}

export interface RegistryGates {
  improved_ci_lb: number;
  non_inferiority_lb: number;
  min_paired_n_for_non_inferiority: number;
  max_variants_per_change: number;
  zero_leaks: boolean;
}

export interface RegistrySuite {
  path: string;
  license: string;
  cost_tier: string;
  sealed: boolean;
  requires_owner_approval?: boolean;
  requires_owner_approval_for_paid?: boolean;
  est_usd_per_run?: [number, number];
  repeats?: number;
  upstream_commit?: string;
  seal_policy?: string;
  disclosure?: string;
  splits?: Record<string, number | string>;
  datasets?: Record<string, { dev: number; heldout: number }>;
  scale_ladder?: number[];
  forbidden_ids?: string[];
  forbidden_fragments?: string[];
}

export interface BenchmarkRegistry {
  schema_version: number;
  frozen_baseline_commit: string;
  forbidden_ids: string[];
  forbidden_fragments: string[];
  gates: RegistryGates;
  suites: Record<string, RegistrySuite>;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const next = (value as Record<string, unknown>)[key];
      if (next !== undefined) out[key] = canonicalize(next);
    }
    return out;
  }
  return value;
}

export function computeRunFingerprint(input: RunFingerprintInput): string {
  const payload = JSON.stringify(canonicalize(input));
  return createHash("sha256").update(payload).digest("hex");
}

export function appendLedgerEntry(path: string, entry: LedgerEntry): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
}

export function readLedger(path: string): LedgerEntry[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const out: LedgerEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as LedgerEntry);
  }
  return out;
}

export function pendingTasks(
  allTaskIds: readonly string[],
  entries: readonly LedgerEntry[],
  fingerprint: string,
  arm: string,
  repeat: number,
): string[] {
  const done = new Set<string>();
  for (const e of entries) {
    if (
      e.fingerprint === fingerprint &&
      e.arm === arm &&
      e.repeat === repeat &&
      e.status === "ok"
    )
      done.add(e.taskId);
  }
  return allTaskIds.filter((id) => !done.has(id));
}

export function verifySeal(
  entries: readonly LedgerEntry[],
  expectedFingerprint: string,
  expectedCount = 1,
): { valid: boolean; reason: string | null; mismatched: number } {
  if (!entries.length) {
    return expectedCount > 0
      ? { valid: false, reason: "empty ledger", mismatched: 0 }
      : { valid: true, reason: null, mismatched: 0 };
  }
  if (entries.length < expectedCount) {
    return {
      valid: false,
      reason: `incomplete ledger: ${entries.length}/${expectedCount}`,
      mismatched: 0,
    };
  }
  let mismatched = 0;
  for (const e of entries) {
    if (e.fingerprint !== expectedFingerprint) mismatched += 1;
  }
  if (mismatched > 0) {
    return {
      valid: false,
      reason: `fingerprint mismatch on ${mismatched} ledger entr${mismatched === 1 ? "y" : "ies"}`,
      mismatched,
    };
  }
  return { valid: true, reason: null, mismatched: 0 };
}

export function validateRegistry(raw: unknown): BenchmarkRegistry {
  if (!raw || typeof raw !== "object")
    throw Error("registry must be a JSON object");
  const reg = raw as Partial<BenchmarkRegistry>;
  if (reg.schema_version !== 1)
    throw Error("registry schema_version must be 1");
  if (
    typeof reg.frozen_baseline_commit !== "string" ||
    !reg.frozen_baseline_commit
  )
    throw Error("registry frozen_baseline_commit required");
  if (!Array.isArray(reg.forbidden_ids))
    throw Error("registry forbidden_ids must be an array");
  if (!Array.isArray(reg.forbidden_fragments))
    throw Error("registry forbidden_fragments must be an array");
  if (!reg.gates || typeof reg.gates !== "object")
    throw Error("registry gates required");
  if (reg.gates.zero_leaks !== true)
    throw Error("registry gates.zero_leaks must be true");
  if (
    typeof reg.gates.improved_ci_lb !== "number" ||
    !Number.isFinite(reg.gates.improved_ci_lb) ||
    reg.gates.improved_ci_lb < 0
  )
    throw Error("registry gates.improved_ci_lb must be a number >= 0");
  if (
    typeof reg.gates.non_inferiority_lb !== "number" ||
    !Number.isFinite(reg.gates.non_inferiority_lb) ||
    reg.gates.non_inferiority_lb !== -0.02
  )
    throw Error("registry gates.non_inferiority_lb must be -0.02");
  if (
    typeof reg.gates.min_paired_n_for_non_inferiority !== "number" ||
    !Number.isInteger(reg.gates.min_paired_n_for_non_inferiority) ||
    reg.gates.min_paired_n_for_non_inferiority < 982
  )
    throw Error("registry min_paired_n_for_non_inferiority must be >= 982");
  if (
    typeof reg.gates.max_variants_per_change !== "number" ||
    reg.gates.max_variants_per_change !== 3
  )
    throw Error("registry max_variants_per_change must be 3");
  if (!reg.suites || typeof reg.suites !== "object")
    throw Error("registry suites required");
  for (const [name, suite] of Object.entries(reg.suites)) {
    if (!suite || typeof suite !== "object")
      throw Error(`suite ${name} invalid`);
    if (typeof suite.path !== "string" || !suite.path)
      throw Error(`suite ${name} missing path`);
    if (typeof suite.sealed !== "boolean")
      throw Error(`suite ${name} missing boolean sealed`);
    if (typeof suite.cost_tier !== "string" || !suite.cost_tier)
      throw Error(`suite ${name} missing cost_tier`);
  }
  return reg as BenchmarkRegistry;
}

export function loadRegistry(
  path = "benchmarks/registry.json",
): BenchmarkRegistry {
  return validateRegistry(JSON.parse(readFileSync(path, "utf8")));
}
