import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import {
  createSpiegel,
  defaultPrivacy,
  keysetPolicy,
  ensureSchema,
  type Principal,
} from "../src";
import { sqlite } from "../src/drivers/sqlite";
import {
  independent,
  lnChance,
  admit,
  byMargin,
  confirm,
} from "../src/recall/gate";

const owner: Principal = {
  kind: "owner",
  ref: "owner",
  scopeKeys: ["space", "other"],
};

test("independent collapses stem families and overlapping CJK bigrams", () => {
  const df = (u: string) =>
    ({ cache: 10, cached: 3, 在庫: 4, 庫照: 8, 照合: 2, 港湾: 1 })[u] ?? 5;
  expect(
    independent(["cache", "cached", "在庫", "庫照", "照合", "港湾"], df),
  ).toEqual(["港湾", "照合", "cached", "在庫"]);
  expect(lnChance([], df, 100, 1)).toBe(Infinity);
  const shortDoc = lnChance(["港湾"], df, 1000, 0.5);
  const longDoc = lnChance(["港湾"], df, 1000, 4);
  expect(shortDoc).toBeLessThan(longDoc);
});

test("admit, byMargin and confirm enforce scale-invariant rules", () => {
  const base = {
    tag: 0,
    lnE: -2,
    coverage: 0.5,
    denseRank: 5,
    regime: "body",
    strongPrefix: 2,
    loneIdent: false,
    temporalOnly: false,
  };
  expect(admit({ ...base, tag: 0.5 })).toBe("R1");
  expect(admit({ ...base, lnE: -6 })).toBe("R2");
  expect(admit({ ...base, coverage: 1, lnE: -0.2 })).toBe("R2");
  expect(admit({ ...base, coverage: 1, lnE: 0.5 })).toBeNull();
  expect(admit({ ...base, denseRank: 2 })).toBe("R3");
  expect(admit({ ...base, regime: "tail", denseRank: 1 })).toBe("R4");
  expect(admit({ ...base, regime: "tail", denseRank: 1, lnE: 0.2 })).toBeNull();

  expect(byMargin(-2, -2, 0.6)).toBe(true);
  expect(byMargin(-2, -2, -0.5)).toBe(false);
  expect(byMargin(-1, -1, 5)).toBe(false);

  const cal = { accept: 2, floor: -10, near: -6 };
  expect(confirm(null, 2, true, cal, false)).toBe("R6");
  expect(confirm("R3", -6.5, true, cal, false)).toBeNull();
  expect(confirm("R3", -5.5, true, cal, false)).toBe("R3");
  expect(confirm("R2", -10.5, true, cal, false)).toBeNull();
  expect(confirm("R1", -10.5, true, cal, false)).toBe("R1");
  expect(confirm("R3", null, false, cal, false)).toBeNull();
  expect(confirm("R4", null, false, cal, false)).toBeNull();
  expect(confirm(null, null, false, cal, true)).toBe("R4");
});

test("sp_memory_stats and sp_scope_stats stay exact across retain, stale reindex, hold, move, delete and backfill", async () => {
  const h = new Database(":memory:");
  const db = sqlite(h);
  await ensureSchema(db);
  await ensureSchema(db);
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
  });
  const a = (
    await api.retain(owner, {
      scope: "space",
      body: "Beacon alpha check.",
      source: { ref: "s1", seq: 0 },
    })
  ).memories[0].id;
  await api.retain(owner, {
    scope: "space",
    body: "Beacon beta follow-up.",
    source: { ref: "s1", seq: 1 },
  });
  await api.retain(owner, {
    scope: "space",
    body: "Harbor gamma note.",
    source: { ref: "s2", seq: 0 },
  });
  const stats = () =>
    db.all<{ docs: number; sources: number; tokens: number }>(
      "SELECT docs, sources, tokens FROM sp_scope_stats WHERE scope_key='space'",
    );
  expect(await stats()).toHaveLength(1);
  expect((await stats())[0].docs).toBe(3);
  expect((await stats())[0].sources).toBe(2);
  const initialTokens = (await stats())[0].tokens;
  expect(initialTokens).toBeGreaterThan(0);

  // Old-version reindex leaves sp_memory_stats intact.
  await db.run(
    "DELETE FROM sp_memory_stats WHERE memory_id IN (SELECT id FROM sp_memories WHERE id=? AND version=99)",
    [a],
  );
  await db.run(
    "INSERT INTO sp_memory_stats(memory_id,scope_key,source_key,tokens) SELECT id,scope_key,coalesce(source_ref,'#'||id),999 FROM sp_memories WHERE id=? AND version=99",
    [a],
  );
  expect((await stats())[0].tokens).toBe(initialTokens);

  // Revise removes stats row until reindexed, and re-insert restores exact counts.
  await api.revise(owner, a, { body: "Beacon alpha revised details." });
  expect((await stats())[0].docs).toBe(3);
  expect((await stats())[0].sources).toBe(2);

  // Backfill recovers cleared rows idempotently via sweep.
  await db.run("DELETE FROM sp_memory_stats");
  expect((await stats())[0].docs).toBe(0);
  await api.jobs.queue();
  expect((await stats())[0].docs).toBe(3);
  expect((await stats())[0].sources).toBe(2);
  const afterBackfill = (await stats())[0].tokens;
  await api.jobs.queue();
  expect((await stats())[0].tokens).toBe(afterBackfill);

  // Hold and forget update docs and sources cleanly.
  await db.run("UPDATE sp_memories SET privacy_state='held' WHERE id=?", [a]);
  expect((await stats())[0].docs).toBe(2);
  await api.forget(owner, { sourceRef: "s1" });
  expect((await stats())[0].docs).toBe(1);
  expect((await stats())[0].sources).toBe(1);
  await api.forget(owner, { sourceRef: "s2" });
  expect((await stats())[0].docs).toBe(0);
  expect((await stats())[0].sources).toBe(0);
  expect((await stats())[0].tokens).toBe(0);
});

test("fill returns ungrounded candidates in context without affecting grounded state or leaking restricted rows", async () => {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
  });
  for (const [scope, body] of [
    ["space", "Dockyard crane maintenance checklist for winter."],
    ["space", "Harbor rope storage catalog and coil weights."],
    ["space", "Winter harbor gate schedule and crane clearance."],
    ["other", "Secret dockyard crane override plan."],
  ])
    await api.retain(owner, { scope, body });
  const reader: Principal = {
    kind: "member",
    ref: "m1",
    grants: ["read"],
    scopeKeys: ["space"],
  };
  const r = await api.recall(reader, {
    query: "harbor winter crane",
    fill: true,
  });
  const ctx = r.context ?? [];
  expect(ctx.every((m) => m.evidence === "context")).toBe(true);
  expect(ctx.some((m) => m.scope === "other")).toBe(false);
  expect(r.memories.some((m) => ctx.some((c) => c.id === m.id))).toBe(false);
  const noFill = await api.recall(reader, { query: "harbor winter crane" });
  expect(noFill.context).toBeUndefined();
  expect(noFill.memories.map((m) => m.id)).toEqual(r.memories.map((m) => m.id));
  expect(noFill.grounded).toBe(r.grounded);
  expect(noFill.abstained).toBe(r.abstained);

  // Common-word query over df cap never falls back to legacy gate rules.
  const onlyCommon = await api.recall(reader, {
    query: "and the for",
    fill: true,
  });
  expect(onlyCommon.memories).toHaveLength(0);
  expect(onlyCommon.grounded).toBe(false);
});

test("R1 tie-break preserves exact canonical and alias hits while dropping fuzzy matches", async () => {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
  });
  const canonId = (
    await api.retain(owner, {
      scope: "space",
      canonicalName: "Harborrelay",
      body: "Primary dock relay profile.",
    })
  ).memories[0].id;
  const aliasId = (
    await api.retain(owner, {
      scope: "space",
      canonicalName: "Docknode",
      aliases: ["Harborrelay"],
      body: "Backup alias relay profile.",
    })
  ).memories[0].id;
  const fuzzyId = (
    await api.retain(owner, {
      scope: "space",
      canonicalName: "Harborrelaz",
      body: "Typo-adjacent vessel note.",
    })
  ).memories[0].id;
  const exactPlusAlias = await api.recall(owner, {
    scope: ["space"],
    query: "Harborrelay",
  });
  expect(exactPlusAlias.memories.map((m) => m.id).sort()).toEqual(
    [canonId, aliasId].sort(),
  );
  expect(exactPlusAlias.match_confidence).toBe("strong");

  // Exact match (>= 0.85) drops a fuzzy match (< 0.85) when both enter via narrow_any.
  const exactVsFuzzy = await api.recall(owner, {
    scope: ["space"],
    query: "dock relay",
    filter: {
      narrow_any: [
        { tags: ["name:Harborrelay"], resolve: "exact" },
        { tags: ["name:Harborrelaq"], resolve: "fuzzy" },
      ],
    },
  });
  const evIds = exactVsFuzzy.memories.map((m) => m.id);
  expect(evIds).toContain(canonId);
  expect(evIds).toContain(aliasId);
  expect(evIds).not.toContain(fuzzyId);

  // Opt-in narrow_any widening falls back to text recall only when requested.
  const prodId = (
    await api.retain(owner, {
      scope: "space",
      canonicalName: "BeaconHub",
      body: "BeaconHub primary cluster runs nightly backups.",
    })
  ).memories[0].id;
  const noWiden = await api.recall(owner, {
    scope: ["space"],
    query: "BeaconHub primary backups",
    filter: {
      narrow_any: [{ tags: ["name:missing-entity"], resolve: "exact" }],
    },
  });
  expect(noWiden.abstained).toBe("no_tag_match");
  expect(noWiden.memories).toHaveLength(0);

  const widened = await api.recall(owner, {
    scope: ["space"],
    query: "BeaconHub primary backups",
    filter: {
      narrow_any: [{ tags: ["name:missing-entity"], resolve: "exact" }],
      fallback: { widen: true },
    },
  });
  expect(widened.memories.map((m) => m.id)).toContain(prodId);
  expect(widened.grounded).toBe(true);
});
