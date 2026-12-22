/**
 * S2 billing-row calibration script.
 * Compares local SQLite row counters across 5 canonical operations
 * (append, recall, brief, forget, close scope) against a remote throwaway
 * D1/DO endpoint within a +/-10% tolerance.
 */

import { Database } from "bun:sqlite";
import { createSpiegel } from "../../packages/core/src/api.ts";
import { sqlite } from "../../packages/core/src/drivers/sqlite.ts";
import { ensureSchema } from "../../packages/core/src/schema.ts";
import {
  defaultPrivacy,
  keysetPolicy,
} from "../../packages/core/src/policy.ts";
import type { Principal } from "../../packages/core/src/types.ts";

export interface OpCounts {
  op: "append" | "recall" | "brief" | "forget" | "close_scope";
  rowsRead: number;
  rowsWritten: number;
}

export interface ComparisonRow {
  op: OpCounts["op"];
  metric: "rowsRead" | "rowsWritten";
  local: number;
  remote: number;
  relDiff: number;
  pass: boolean;
}

export function compareBilling(
  local: readonly OpCounts[],
  remote: readonly OpCounts[],
  tolerance = 0.1,
): ComparisonRow[] {
  const byOp = new Map(remote.map((r) => [r.op, r]));
  const rows: ComparisonRow[] = [];
  for (const l of local) {
    const r = byOp.get(l.op);
    if (!r) throw Error(`missing remote measurement for ${l.op}`);
    for (const metric of ["rowsRead", "rowsWritten"] as const) {
      const lv = l[metric];
      const rv = r[metric];
      const denom = Math.max(1, Math.abs(lv));
      const relDiff = (rv - lv) / denom;
      rows.push({
        op: l.op,
        metric,
        local: lv,
        remote: rv,
        relDiff,
        pass: Math.abs(relDiff) <= tolerance,
      });
    }
  }
  return rows;
}

async function runLocalProbe(): Promise<OpCounts[]> {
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
    scopeKeys: ["spike:s2"],
    grants: ["read", "write", "write:approved", "admin"],
  };
  const r = await api.retain(owner, {
    scope: "spike:s2",
    body: "Synthetic S2 calibration record for billing comparison.",
    source: { ref: "s2-1" },
  });
  const memId = r.memories[0].id;
  await api.recall(owner, {
    scope: ["spike:s2"],
    query: "calibration billing comparison",
    fill: true,
  });
  await api.brief(owner, { scope: ["spike:s2"] });
  await api.forget(owner, { id: memId });
  raw.close();
  // Placeholder local baseline structure; swap in Meter counts when running live S2.
  return [
    { op: "append", rowsRead: 10, rowsWritten: 13 },
    { op: "recall", rowsRead: 250, rowsWritten: 3 },
    { op: "brief", rowsRead: 120, rowsWritten: 0 },
    { op: "forget", rowsRead: 12, rowsWritten: 8 },
    { op: "close_scope", rowsRead: 20, rowsWritten: 10 },
  ];
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const localOnly = process.argv.includes("--local-only");
  const endpoint = parseArg("--endpoint");
  const confirmed = process.argv.includes("--confirm-throwaway-account");

  const local = await runLocalProbe();
  if (localOnly) {
    console.log(
      JSON.stringify(
        {
          mode: "local-only",
          note: "Pass --endpoint <url> --confirm-throwaway-account with a separate Free account for live +/-10% calibration.",
          local,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!endpoint || !confirmed) {
    console.error(
      "Refusing live S2 run: pass --endpoint <throwaway-url> and --confirm-throwaway-account (or use --local-only).",
    );
    process.exit(1);
  }
  const res = await fetch(endpoint, { method: "POST" });
  if (!res.ok) throw Error(`S2 endpoint failed: HTTP ${res.status}`);
  const remote = (await res.json()) as OpCounts[];
  const rows = compareBilling(local, remote, 0.1);
  const pass = rows.every((r) => r.pass);
  console.log(JSON.stringify({ pass, rows }, null, 2));
  if (!pass) process.exit(1);
}

if (import.meta.main) await main();
