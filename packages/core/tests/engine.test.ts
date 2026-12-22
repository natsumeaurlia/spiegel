import { Database } from "bun:sqlite";
import { test, expect, afterAll } from "bun:test";
import { appendFileSync } from "node:fs";
import {
  createSpiegel,
  defaultPrivacy,
  keysetPolicy,
  ensureSchema,
  defaults,
  sql,
  stmt,
  extractLabels,
  bodyTokens,
  identTokens,
  queryTerms,
  excerptWindows,
  classifyDense,
  enoughShare,
  splitSession,
  frameTurn,
  balancedPool,
  type SpiegelDeps,
  type VectorItem,
  type Generator,
  type Principal,
} from "../src";
import { sqlite } from "../src/drivers/sqlite";
import { registry } from "../src/driver";
import { settings, breaker } from "../src/settings";
import { settleAccepting } from "../src/dreaming";
afterAll(() => {
  if (process.env.SQL_CAPTURE)
    appendFileSync(
      process.env.SQL_CAPTURE,
      JSON.stringify([...registry]) + "\n",
    );
});
const p: Principal = {
  kind: "owner",
  ref: "user:7",
  scopeKeys: ["space", "user:7", "group:internal"],
};
async function base() {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  let clock = Date.now() + 60000;
  const deps: SpiegelDeps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => clock,
  };
  const api = createSpiegel(deps);
  return { deps, api, db, tick: (n: number) => (clock += n) };
}
test("cache prefix, access checks and maximal tag algebra", async () => {
  const { api, db } = await base();
  const tags = Array.from({ length: 8 }, (_, i) => "type:blue" + i);
  const m = await api.retain(p, {
    scope: "space",
    kind: "rule",
    body: "Use a compiler when verifying modules.",
    canonicalName: "ModuleGraph",
    aliases: ["BuildTree"],
    tags,
    mentionedAt: "2025-06-15",
    source: { ref: "design", version: "1" },
  });
  const id = m.memories[0].id;
  const prefix = await api.brief(p, { scope: ["space"] });
  await api.retain(p, {
    scope: "space",
    kind: "observation",
    body: "Another compiler.",
  });
  expect((await api.brief(p, { topic: "compiler" })).cache).toEqual(
    prefix.cache,
  );
  const filter = {
    all: tags,
    any: Array.from({ length: 6 }, () => tags),
    narrow_any: Array.from({ length: 4 }, () => ({
      tags,
      resolve: "fuzzy" as const,
    })),
    narrow: tags,
    none: ["type:black"],
  };
  const r = await api.recall(p, {
    query: "BuildTree yesterday",
    referenceTime: "2025-06-16",
    scope: ["space"],
    asOf: "2025-06-16",
    explain: true,
    filter,
  });
  expect(r.memories[0]?.id).toBe(id);
  expect(r.degraded.graph).toBe(false);
  expect(
    (
      await api.recall(p, {
        query: "ModuleGraph",
        filter: { narrow_any: [{ tags: ["color:missing"] }] },
      })
    ).abstained,
  ).toBe("no_tag_match");
  expect(
    (
      await api.recall(p, {
        query: "ModuleGraph",
        filter: { none: ["type:blue1"] },
      })
    ).memories,
  ).toHaveLength(0);
  expect(
    (
      await api.recall(p, {
        query: "ModuleGraph",
        filter: { narrow: ["color:missing"], fallback: { widen: true } },
      })
    ).grounded,
  ).toBe(true);
  const next = await api.retain(p, {
    scope: "space",
    body: "ModuleGraph compiler revision",
    valid: { from: "2025-07-01" },
    supersedes: [id],
  });
  expect((await api.get(p, id))?.superseded_by).toBe(next.memories[0].id);
  expect(
    (
      await api.recall(p, { query: "ModuleGraph", asOf: "2025-06-01" })
    ).memories.map((m) => m.id),
  ).toContain(id);
  await api.reportUse(p, { event: "used", ids: [id] });
  expect((await api.admin.stats(p, 7)).top[0].id).toBe(id);
  expect((await api.tags(p, { key: "type", q: "blue" })).length).toBe(8);
  expect((await api.graph(p, { center: id })).nodes.length).toBeGreaterThan(1);
  expect((await api.admin.backfill(p, "fts")).done).toBeGreaterThan(0);
  await db.batch(
    api.protect.source({
      kind: "changed",
      sourceType: "document",
      sourceRef: "design",
      version: "2",
    }),
  );
  expect(await api.get(p, id)).toBeNull();
  await db.batch(
    api.protect.source({
      kind: "deleted",
      sourceType: "document",
      sourceRef: "design",
    }),
  );
  await db.batch(api.protect.scope({ scopeKey: "space", kind: "restricted" }));
  expect((await api.list(p, {})).items).toHaveLength(0);
});
test("privacy provider failure closes retrieval and external writes", async () => {
  const { api, deps } = await base();
  deps.privacy.terms = async () => {
    throw Error("unavailable");
  };
  const r = await api.retain(p, {
    scope: "space",
    body: "Restricted manual",
    confirmPrivacy: true,
  });
  expect(r.privacy_state).toBe("held");
  expect(r.memories[0].status).toBe("proposed");
  expect((await api.recall(p, { query: "manual" })).abstained).toBe(
    "privacy_hold",
  );
});
test("versioned copies and consent withdrawal clean every target", async () => {
  const { db, api, deps, tick } = await base();
  const remote = new Set<string>(),
    vectors: VectorItem[] = [];
  deps.vectors = {
    upsert: async (a) => {
      vectors.push(...a);
      remote.add("v");
    },
    query: async () => vectors.map((v, i) => ({ id: v.id, score: 1 - i / 8 })),
    delete: async () => {
      remote.delete("v");
    },
  };
  deps.embedder = {
    model: "local",
    dims: 1,
    embed: async (s) => s.map(() => new Float32Array([1])),
  };
  deps.agentMemory = {
    put: async () => {
      remote.add("m");
    },
    delete: async () => {
      remote.delete("m");
    },
    search: async () => [],
  };
  deps.blobs = {
    put: async () => {
      remote.add("b");
    },
    delete: async () => {
      remote.delete("b");
    },
  };
  deps.reranker = {
    model: "local",
    rank: async (_, texts) => texts.map((_, i) => -i),
  };
  await api.admin.updateSettings(p, {
    enabled: true,
    ai_enabled: true,
    blob_enabled: true,
    vector_enabled: true,
    agent_memory_enabled: true,
    consent_at: 1,
    daily_calls: 100,
    search_daily_calls: 100,
    daily_tokens: 100000,
    search_daily_tokens: 100000,
    rerank_mode: "on",
  });
  for (const title of ["Green", "Amber", "Red"])
    await api.retain(p, {
      scope: "user:7",
      title,
      canonicalName: "SignalLamp",
      body: "SignalLamp test " + title,
    });
  expect(await api.jobs.queue()).toEqual({ failed: 0, done: 3 });
  expect(remote.size).toBe(3);
  const r = await api.recall(p, {
    query: "SignalLamp",
    rerank: "on",
    explain: true,
  });
  expect(r.degraded.dense).toBe(false);
  expect(r.explain?.results[0].rerank_logit).not.toBeNull();
  await api.protect.principal(p.ref, "suspend");
  expect(await api.get(p, 1)).toBeNull();
  await api.protect.principal(p.ref, "resume");
  expect(await api.get(p, 1)).toBeTruthy();
  await api.admin.updateSettings(p, { consent_at: null });
  tick(600000);
  expect((await api.jobs.queue()).failed).toBe(0);
  expect(remote.size).toBe(0);
  expect((await api.admin.health(p)).exhausted_external_deletes).toBe(0);
  await api.admin.overview(p);
  await api.admin.backfill(p, "copies");
  await breaker(db, Date.now(), false);
  await breaker(db, Date.now(), true);
  expect((await settings(deps)).rerank_failures).toBe(0);
});
test("calibrated reranking admits near ties of an admitted answer", async () => {
  const { api, deps } = await base();
  deps.reranker = {
    model: "local",
    scale: "logit",
    rank: async (_, texts) =>
      texts.map((t) =>
        t.includes("Quokka") ? 5 : t.includes("noon") ? 4 : -9,
      ),
  };
  deps.config = {
    calibration: {
      local: { accept: 100, floor: -50, band: 2, near: -6, shift: 0, temp: 1 },
    },
  };
  await api.admin.updateSettings(p, {
    enabled: true,
    ai_enabled: true,
    consent_at: 1,
    daily_calls: 100,
    search_daily_calls: 100,
    daily_tokens: 100000,
    search_daily_tokens: 100000,
    rerank_mode: "on",
  });
  for (const body of [
    "Quokka ferry timetable moved to Pier 4.",
    "The ferry leaves at noon on weekdays.",
    "The ferry kiosk sells snacks.",
    "Lunch is served in the atrium.",
    "Badges open the east gate.",
    "Printers live on floor two.",
  ])
    await api.retain(p, { scope: "user:7", body });
  const r = await api.recall(p, {
    query: "Quokka ferry timetable",
    fill: true,
  });
  expect(r.memories.map((m) => [m.body, m.evidence])).toEqual([
    ["Quokka ferry timetable moved to Pier 4.", "lexical"],
  ]);
  expect(r.context?.map((m) => [m.body, m.evidence])).toEqual([
    ["The ferry leaves at noon on weekdays.", "context"],
    ["The ferry kiosk sells snacks.", "context"],
  ]);
  expect(r.grounded).toBe(true);
});
test("stale remote writes and retries leave durable compensation", async () => {
  const { db, api, deps, tick } = await base();
  await api.admin.updateSettings(p, { blob_enabled: true, consent_at: 1 });
  await api.retain(p, { scope: "space", body: "Offline handbook" });
  deps.blobs = {
    put: async () => {
      await api.admin.updateSettings(p, { consent_at: null });
    },
    delete: async () => {
      throw Error("offline");
    },
  };
  expect((await api.jobs.queue()).failed).toBe(1);
  tick(600000);
  expect((await api.jobs.queue()).failed).toBeGreaterThan(0);
  expect(await db.all("SELECT id FROM sp_external_deletes")).toHaveLength(1);
  expect(
    await db.all("SELECT id FROM sp_memories WHERE blob_key IS NOT NULL"),
  ).toHaveLength(0);
});
test("nightly proposals, conflicting titles, skills, snapshot invalidation and reconciliation", async () => {
  const { db, deps, api, tick } = await base();
  await api.admin.setScopeMode(p, {
    scope: "space",
    review_mode: "approve",
    expected: "auto",
  });
  for (const [title, body] of [
    ["Transport", "Enable the backup relay"],
    ["Change window", "Never enable the backup relay"],
    ["Procedure", "Check the backup relay"],
    ["Storage", "Inspect the backup cabinet"],
  ]) {
    await api.retain(p, { scope: "space", title, body, kind: "decision" });
  }
  const job = await api.jobs.nightly();
  expect(job.cards).toBe(1);
  expect(job.digests).toBe(1);
  expect((await api.jobs.nightly()).cards).toBe(0);
  const queue = await api.review(p, {});
  const edge = queue.items.find(
    (x) => x.type === "edge" && x.relation === "contradicts",
  );
  if (edge?.type !== "edge") throw Error("No conflict");
  await api.decideEdge(p, edge.id, "accept");
  const card = queue.items.find(
    (x) => x.type === "memory" && x.memory.kind === "card",
  );
  if (card?.type !== "memory") throw Error("No card");
  await api.decide(p, card.memory.id, "approve");
  expect(await api.get(p, card.memory.id)).toBeTruthy();
  const task = queue.items.find((x) => x.type === "proposal");
  if (task?.type !== "proposal") throw Error("No task");
  deps.proposals = {
    create: async () => {
      throw Error("lost acknowledgement");
    },
    find: async () => ({ ref: "ticket" }),
  };
  await expect(
    api.decideProposal(p, task.proposal.id, "accept"),
  ).rejects.toThrow("lost acknowledgement");
  tick(700000);
  await settleAccepting(deps);
  expect(
    await db.all("SELECT id FROM sp_proposals WHERE state='accepted'"),
  ).toHaveLength(1);
  const skill = await api.skills.propose(p, {
    scope: "space",
    title: "Archive",
    name: "archive",
    description: "Save the status",
    body: "Verify the relay.",
    sources: [1],
  });
  await api.skills.decide(p, skill.id, 1, "approve");
  await api.skills.report(p, skill.id, 1, "success");
  expect((await api.skills.list(p))[0].version?.sources).toHaveLength(1);
  await api.revise(p, 1, { body: "Verify the backup relay twice" });
  expect(await api.get(p, card.memory.id)).toBeNull();
  expect(await api.skills.get(p, skill.id)).toBeNull();
});
test("Unicode, calibrated regimes, transcript framing and rule boundaries", async () => {
  expect(bodyTokens("ações", "pt")).toContain("acao");
  expect(identTokens(["getUserById"])).toContain("getuserbyid");
  expect(queryTerms("如何设置连接").body).toContain("连接");
  expect(enoughShare(16)).toBe(0.25);
  expect(
    classifyDense(
      [1, 0.55, 0.53, 0.51, 0.49, 0.48, 0.46, 0.45],
      8,
      defaults.gate,
    ).strong,
  ).toBe(1);
  expect(
    classifyDense(
      [1, 0.7, 0.69, 0.68, 0.67, 0.66, 0.65, 0.64],
      5000,
      defaults.gate,
    ).regime,
  ).toBe("tail");
  expect(
    excerptWindows("area" + " ".repeat(1800) + "unit", ["area", "unit"], {
      windows: 2,
    }),
  ).toHaveLength(2);
  const s = "user: a\\nassistant: b\\ntool: c".replaceAll("\\n", "\n");
  expect(splitSession(s, 12).join("")).toBe(s);
  expect(frameTurn("a", "b", "c")).toBe("b\na\nc");
  expect(balancedPool(["x1", "x2", "z1"], (s) => s[0], 2)).toEqual([
    "x1",
    "z1",
  ]);
  const gen: Generator = {
    model: "local",
    json: async <T>() => ({ group: ["blue", "unlisted"] }) as T,
  };
  expect(
    await extractLabels(gen, "blue", [
      { key: "group", type: "text", tag: true },
    ]),
  ).toEqual(["group:blue"]);
  expect(() =>
    stmt("oversized", sql`SELECT ${{ sql: "?", binds: Array(101).fill(1) }}`),
  ).toThrow();
});
