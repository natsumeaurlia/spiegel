import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { sqlite } from "../src/drivers/sqlite";
import { ensureSchema } from "../src/schema";
import { createSpiegel } from "../src/api";
import { defaultPrivacy, keysetPolicy, visible } from "../src/policy";
import { and } from "../src/driver";
import { clean } from "../src/store";
import {
  imprintRowsQuery,
  imprintLeg,
  type ProfileRow,
} from "../src/recall/imprint";
import { defaults } from "../src/settings";
import type { Principal, SpiegelDeps } from "../src/types";

const owner: Principal = {
  kind: "owner",
  ref: "owner",
  scopeKeys: ["space", "team", "user:secret"],
  grants: ["read", "write", "write:approved", "admin"],
};
const agent: Principal = {
  kind: "agent",
  ref: "token:a",
  scopeKeys: ["space", "team"],
  grants: ["read", "write"],
};
const writer: Principal = {
  kind: "agent",
  ref: "token:w",
  scopeKeys: ["space"],
  grants: ["read", "write"],
};

async function boot(cfg: Record<string, unknown> = {}) {
  let t = 1_800_000_000_000;
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const deps: SpiegelDeps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => t,
    config: cfg as any,
  };
  const api = createSpiegel(deps);
  return { raw, db, deps, api, tick: (ms = 1000) => (t += ms) };
}

test("S5 imprintRowsQuery + imprintLeg matches full scan exactly with visible unit counts", async () => {
  const f = await boot();
  const words = ["amber", "quartz", "cedar", "beacon", "cobalt"];
  for (let i = 0; i < 60; i++) {
    await f.api.retain(owner, {
      scope: i % 5 === 0 ? "team" : "space",
      body:
        words.filter((_, w) => (i * (w + 3)) % (w + 2) === 0).join(" ") +
        " item" +
        i,
      source: { ref: "doc-" + (i % 7) },
      chunk: "none",
    });
  }
  const units = ["amber", "quartz", "cedar", "beacon", "cobalt"];
  const where = and(visible(f.deps, owner), clean);
  const stats = { docs: 60, sources: 7 };
  const rows = await f.db.all<ProfileRow>(
    `SELECT j.key k,m.id id,coalesce(m.source_ref,'#'||m.id) s FROM json_each(?) j CROSS JOIN sp_memory_fts f CROSS JOIN sp_memories m ON m.id=f.rowid WHERE sp_memory_fts MATCH j.value AND ${where.sql}`,
    [JSON.stringify(units.map((u) => `"${u}"`)), ...where.binds],
  );
  const expected = imprintLeg(rows, stats, 25);
  const stmt = imprintRowsQuery(units, where, 10000);
  const actualRows = await f.db.all<ProfileRow>(stmt.sql, stmt.binds);
  const actual = imprintLeg(actualRows, stats, 25);
  expect(actual.map((x) => x.id)).toEqual(expected.map((x) => x.id));
  const maxDiff = Math.max(
    0,
    ...actual.map((x, i) => Math.abs(x.score - expected[i].score)),
  );
  expect(maxDiff).toBeLessThanOrEqual(1e-12);
  const dfExpected = new Map<number, number>();
  for (const r of rows) dfExpected.set(r.k, (dfExpected.get(r.k) ?? 0) + 1);
  const dfActual = new Map<number, number>();
  for (const r of actualRows) dfActual.set(r.k, (dfActual.get(r.k) ?? 0) + 1);
  expect(dfActual).toEqual(dfExpected);
});

test("S5 legacyReads rollback flag matches default S5 results", async () => {
  const fDefault = await boot();
  const fLegacy = await boot({
    runtime: { ...defaults.runtime, legacyReads: true },
  });
  for (const f of [fDefault, fLegacy]) {
    for (let i = 0; i < 20; i++) {
      await f.api.retain(owner, {
        scope: "space",
        body:
          i === 7
            ? "Northstar turbine calibration protocol for harbor unit seven."
            : `Routine harbor log entry ${i} covering mooring checks.`,
        source: { ref: "log-" + i },
      });
    }
  }
  const rNew = await fDefault.api.recall(owner, {
    query: "Northstar turbine calibration protocol",
    fill: true,
    explain: true,
  });
  const rOld = await fLegacy.api.recall(owner, {
    query: "Northstar turbine calibration protocol",
    fill: true,
    explain: true,
  });
  expect(rNew.memories.map((m) => m.id)).toEqual(
    rOld.memories.map((m) => m.id),
  );
  expect(rNew.explain!.d1_round_trips).toBeLessThan(
    rOld.explain!.d1_round_trips,
  );
});

test("S5 default path preserves ACL, suspension, internal, held, superseded, and source-visibility isolation", async () => {
  const f = await boot({ autoApproveAgentWrites: true });
  for (let i = 0; i < 12; i++) {
    await f.api.retain(owner, {
      scope: "space",
      body: `Unrelated harbor inventory log ${i} covering rope and paint stock.`,
      source: { ref: "filler-" + i },
    });
  }
  const visibleId = (
    await f.api.retain(owner, {
      scope: "space",
      body: "Orchid valve pressure limit is 42 psi.",
      source: { ref: "manual-1" },
    })
  ).memories[0].id;
  // Superseded memory
  await f.api.retain(owner, {
    scope: "space",
    body: "Orchid valve pressure limit is 99 psi old version.",
    supersedes: [visibleId],
  });
  const replacement = (
    await f.api.retain(owner, {
      scope: "space",
      body: "Orchid valve pressure limit is 55 psi current.",
    })
  ).memories[0].id;
  // Internal scope (agent must never see)
  await f.api.retain(owner, {
    scope: "user:secret",
    body: "Orchid valve internal secret calibration note.",
  });
  // Held memory
  await f.api.retain(owner, {
    scope: "space",
    body: "Orchid valve contact ID: 1234567890",
  });
  // Suspended writer's observed memory
  await f.api.retain(writer, {
    scope: "space",
    kind: "observation",
    body: "Orchid valve observation from suspended writer.",
  });
  await f.api.protect.principal("token:w", "suspend");
  // Restricted source visibility key outside agent scopes
  await f.api.retain(owner, {
    scope: "space",
    body: "Orchid valve restricted doc note.",
    source: { ref: "restricted-1", visibilityKey: "user:secret" },
  });
  // Suspended owner memory
  await f.api.retain(
    {
      kind: "member",
      ref: "user:gone",
      scopeKeys: ["user:gone"],
      grants: ["read", "write", "write:approved"],
    },
    { scope: "user:gone", body: "Orchid valve gone owner note." },
  );
  await f.api.protect.principal("user:gone", "suspend");

  const r = await f.api.recall(agent, {
    query: "Orchid valve pressure limit calibration restricted",
    fill: true,
    limit: 50,
  });
  const all = [...r.memories, ...(r.context ?? [])];
  expect(all.map((m) => m.id)).toContain(replacement);
  expect(all.some((m) => m.id === visibleId)).toBe(false);
  expect(all.some((m) => m.body.includes("42 psi"))).toBe(false);
  expect(all.some((m) => m.body.includes("internal secret"))).toBe(false);
  expect(all.some((m) => m.body.includes("suspended writer"))).toBe(false);
  expect(all.some((m) => m.body.includes("restricted doc"))).toBe(false);
  expect(all.some((m) => m.body.includes("gone owner"))).toBe(false);
  expect(all.some((m) => m.privacy_state === "held")).toBe(false);
});
