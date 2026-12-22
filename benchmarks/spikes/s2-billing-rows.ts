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
  if (!local.length || !remote.length) {
    return [
      {
        op: "append",
        metric: "rowsRead",
        local: 0,
        remote: 0,
        relDiff: 1,
        pass: false,
      },
    ];
  }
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
  const base = sqlite(raw);
  let rowsRead = 0;
  let rowsWritten = 0;
  const reset = () => {
    rowsRead = 0;
    rowsWritten = 0;
  };
  const take = (op: OpCounts["op"]): OpCounts => {
    const out = { op, rowsRead, rowsWritten };
    reset();
    return out;
  };
  const db: typeof base = {
    async all<T>(
      sqlText: string,
      binds?: readonly import("../../packages/core/src/types.ts").SqlValue[],
    ) {
      const res = await base.all<T>(sqlText, binds);
      rowsRead += res.length;
      return res;
    },
    async run(
      sqlText: string,
      binds?: readonly import("../../packages/core/src/types.ts").SqlValue[],
    ) {
      const res = await base.run(sqlText, binds);
      rowsWritten += res.changes;
      return res;
    },
    async batch(statements) {
      const res = await base.batch(statements);
      for (const r of res) {
        rowsRead += r.rows.length;
        rowsWritten += r.changes;
      }
      return res;
    },
  };
  await ensureSchema(base);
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
  reset();
  const r = await api.retain(owner, {
    scope: "spike:s2",
    body: "Synthetic S2 calibration record for billing comparison.",
    source: { ref: "s2-1" },
  });
  const append = take("append");
  const memId = r.memories[0].id;
  await api.recall(owner, {
    scope: ["spike:s2"],
    query: "calibration billing comparison",
    fill: true,
  });
  const recall = take("recall");
  await api.brief(owner, { scope: ["spike:s2"] });
  const brief = take("brief");
  await api.forget(owner, { id: memId });
  const forget = take("forget");
  await db.batch(
    api.protect.scope({ scopeKey: "spike:s2", kind: "restricted" }),
  );
  const close_scope = take("close_scope");
  raw.close();
  return [append, recall, brief, forget, close_scope];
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
