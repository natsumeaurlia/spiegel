import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { sqlite } from "../src/drivers/sqlite";
import { ensureSchema } from "../src/schema";
import { createSpiegel } from "../src/api";
import { defaultPrivacy, keysetPolicy } from "../src/policy";
import type { Principal } from "../src/types";

const owner: Principal = {
  kind: "owner",
  ref: "owner",
  scopeKeys: ["space"],
  grants: ["read", "write", "write:approved", "admin"],
};
const bot: Principal = {
  kind: "agent",
  ref: "token:a",
  scopeKeys: ["space", "agent:token:a"],
  grants: ["read", "write"],
};

async function boot(
  cfg: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  let t = 1_800_000_000_000;
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const deps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => t,
    config: cfg,
    ...extra,
  };
  const api = createSpiegel(deps as any);
  const tick = (ms = 1000) => (t += ms);
  const now = () => t;
  return { raw, db, deps, api, tick, now };
}

test("T0-01: valid range rejects 0, negative, and reversed bounds in retain and revise", async () => {
  const f = await boot();
  for (const valid of [
    { from: 5, until: 0 },
    { from: 0, until: -1 },
    { from: 5, until: 4 },
  ]) {
    await expect(
      f.api.retain(owner, { scope: "space", body: "Range test", valid }),
    ).rejects.toThrow("INVALID_INPUT");
  }
  const saved = await f.api.retain(owner, {
    scope: "space",
    body: "Initial valid range",
  });
  for (const valid of [
    { from: 5, until: 0 },
    { from: 0, until: -1 },
    { from: 5, until: 4 },
  ]) {
    await expect(
      f.api.revise(owner, saved.memories[0].id, { valid }),
    ).rejects.toThrow("INVALID_INPUT");
  }
});

test("T0-02: idempotencyKey returns unchanged on same body or after revise, CONFLICT on different body", async () => {
  const f = await boot();
  const r1 = await f.api.retain(owner, {
    scope: "space",
    body: "First body.",
    idempotencyKey: "k1",
  });
  const r2 = await f.api.retain(owner, {
    scope: "space",
    body: "First body.",
    idempotencyKey: "k1",
  });
  expect(r2.unchanged).toBe(1);
  await expect(
    f.api.retain(owner, {
      scope: "space",
      body: "Second different body.",
      idempotencyKey: "k1",
    }),
  ).rejects.toThrow("CONFLICT");
  await f.api.revise(owner, r1.memories[0].id, { body: "Revised body." });
  const r3 = await f.api.retain(owner, {
    scope: "space",
    body: "First body.",
    idempotencyKey: "k1",
  });
  expect(r3.unchanged).toBe(1);
});

test("T0-03: supersedes enforces single successor, version objects, and chunk-0 only", async () => {
  const f = await boot();
  const a = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Quartzgate timeout is 10 seconds.",
    })
  ).memories[0].id;
  await f.api.retain(owner, {
    scope: "space",
    kind: "rule",
    body: "Quartzgate timeout is 20 seconds.",
    supersedes: [{ id: a, version: 1 }],
  });
  await expect(
    f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Quartzgate timeout is 30 seconds.",
      supersedes: [a],
    }),
  ).rejects.toThrow("CONFLICT");
  const b = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Cache size v1",
    })
  ).memories[0].id;
  await f.api.revise(owner, b, { body: "Cache size v2" });
  await expect(
    f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Cache size v3",
      supersedes: [{ id: b, version: 1 }],
    }),
  ).rejects.toThrow("CONFLICT");
  // Chunked retain supersedes only once on chunk 0.
  const c = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "fact",
      body: "Old multi-chunk summary",
    })
  ).memories[0].id;
  const longText = "Paragraph one.\n\n".repeat(400) + "Paragraph end.";
  const chunked = await f.api.retain(owner, {
    scope: "space",
    kind: "fact",
    body: longText,
    chunk: "auto",
    supersedes: [c],
  });
  expect(chunked.memories.length).toBeGreaterThan(1);
  expect(chunked.superseded).toBe(1);
  // Unmanageable ID is silently ignored.
  const ig = await f.api.retain(owner, {
    scope: "space",
    kind: "fact",
    body: "Harmless note",
    supersedes: [99999],
  });
  expect(ig.created).toBe(1);
});

test("T0-04: proposed and held supersedes preserve targets and surface replaces in review", async () => {
  const f = await boot();
  const a = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Lint with eslint.",
    })
  ).memories[0].id;
  const prop = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Lint with oxlint.",
      supersedes: [a],
      status: "proposed",
    })
  ).memories[0].id;
  const q = await f.api.review(owner, { types: ["memory"] });
  const item = q.items.find((x) => x.type === "memory" && x.memory.id === prop);
  expect(item?.type === "memory" && item.replaces?.[0]).toMatchObject({
    id: a,
    changed: false,
  });
  await f.api.decide(owner, prop, "approve", {});
  expect(
    (
      f.raw
        .query(
          "SELECT id FROM sp_memories WHERE lifecycle='current' AND status='approved'",
        )
        .all() as any[]
    ).map((x) => x.id),
  ).toEqual([prop]);

  const b = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Escalate incidents to lead.",
    })
  ).memories[0].id;
  const held = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Escalate incidents, acct 1234567890.",
      supersedes: [b],
    })
  ).memories[0].id;
  await expect(
    f.api.decide(owner, held, "approve", {
      confirmPrivacy: true,
      supersedes: [b],
    }),
  ).rejects.toThrow("PRIVACY_HOLD");
  expect(
    (f.raw.query("SELECT lifecycle FROM sp_memories WHERE id=?").get(b) as any)
      .lifecycle,
  ).toBe("current");

  // Overtaken target rejects approval with CONFLICT.
  const c = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Ship on Monday.",
    })
  ).memories[0].id;
  const late = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Ship on Tuesday.",
      supersedes: [c],
      status: "proposed",
    })
  ).memories[0].id;
  await f.api.retain(owner, {
    scope: "space",
    kind: "rule",
    body: "Ship on Wednesday.",
    supersedes: [c],
  });
  await expect(f.api.decide(owner, late, "approve", {})).rejects.toThrow(
    "CONFLICT",
  );
});

test("T0-05: scheduled replacement keeps old rule active until valid_from", async () => {
  const f = await boot();
  const a = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Quartzgate deploy window is Tuesday.",
    })
  ).memories[0].id;
  const future = f.now() + 30 * 86400_000;
  await f.api.retain(owner, {
    scope: "space",
    kind: "rule",
    body: "Quartzgate deploy window is Friday.",
    valid: { from: future },
    supersedes: [a],
  });
  f.tick();
  const beforeRecall = (
    await f.api.recall(owner, { query: "Quartzgate deploy window" })
  ).memories.map((m) => m.body);
  expect(beforeRecall.some((x) => x.includes("Tuesday"))).toBe(true);
  expect(beforeRecall.some((x) => x.includes("Friday"))).toBe(false);
  expect((await f.api.brief(owner, {})).text).toContain("Tuesday");
  expect((await f.api.brief(owner, {})).text).not.toContain("Friday");

  f.tick(30 * 86400_000);
  const afterRecall = (
    await f.api.recall(owner, { query: "Quartzgate deploy window" })
  ).memories.map((m) => m.body);
  expect(afterRecall.some((x) => x.includes("Friday"))).toBe(true);
  expect(afterRecall.some((x) => x.includes("Tuesday"))).toBe(false);
  expect((await f.api.brief(owner, {})).text).toContain("Friday");
});

test("T0-06: skills tied to superseded, expired, or future rules are hidden", async () => {
  const f = await boot();
  const a = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Use npm to install.",
    })
  ).memories[0].id;
  const s1 = await f.api.skills.propose(owner, {
    scope: "space",
    name: "s1",
    title: "S1",
    description: "Use npm",
    body: "npm install",
    sources: [a],
  });
  await f.api.skills.decide(owner, s1.id, 1, "approve");
  await f.api.retain(owner, {
    scope: "space",
    kind: "rule",
    body: "Use bun to install.",
    supersedes: [a],
  });
  expect((await f.api.skills.list(bot)).map((x) => x.title)).toEqual([]);

  const exp = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Temp rule.",
      valid: { until: f.now() + 5000 },
    })
  ).memories[0].id;
  const s2 = await f.api.skills.propose(owner, {
    scope: "space",
    name: "s2",
    title: "S2",
    description: "Temp skill",
    body: "temp",
    sources: [exp],
  });
  await f.api.skills.decide(owner, s2.id, 1, "approve");
  f.tick(6000);
  expect((await f.api.skills.list(bot)).map((x) => x.title)).toEqual([]);

  const fut = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Future rule.",
    })
  ).memories[0].id;
  const s3 = await f.api.skills.propose(owner, {
    scope: "space",
    name: "s3",
    title: "S3",
    description: "Future skill",
    body: "future",
    sources: [fut],
  });
  await f.api.skills.decide(owner, s3.id, 1, "approve");
  expect((await f.api.skills.list(bot)).map((x) => x.title)).toEqual(["S3"]);
  f.raw.run("UPDATE sp_memories SET valid_from=? WHERE id=?", [
    f.now() + 60_000,
    fut,
  ]);
  expect((await f.api.skills.list(bot)).map((x) => x.title)).toEqual([]);
});

test("T0-07: decideEdge accept supports explicit replace from/to and rejects drifted versions", async () => {
  const f = await boot();
  const a = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Timeout 10s",
    })
  ).memories[0].id;
  const b = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Timeout 20s",
    })
  ).memories[0].id;
  f.raw.run(
    "INSERT INTO sp_edges(src_id,dst_id,src_version,dst_version,relation,state) VALUES(?,?,1,1,'updates','proposed')",
    [b, a],
  );
  const edgeId = (
    f.raw.query("SELECT id FROM sp_edges WHERE src_id=?").get(b) as any
  ).id;
  await f.api.decideEdge(owner, edgeId, "accept", { replace: "to" });
  expect(
    f.raw
      .query("SELECT id,lifecycle,superseded_by FROM sp_memories ORDER BY id")
      .all() as any[],
  ).toEqual([
    { id: a, lifecycle: "superseded", superseded_by: b },
    { id: b, lifecycle: "current", superseded_by: null },
  ]);

  const c = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Retries 2",
    })
  ).memories[0].id;
  const d = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Retries 4",
    })
  ).memories[0].id;
  f.raw.run(
    "INSERT INTO sp_edges(src_id,dst_id,src_version,dst_version,relation,state) VALUES(?,?,1,1,'updates','proposed')",
    [d, c],
  );
  const e2 = (
    f.raw.query("SELECT id FROM sp_edges WHERE src_id=?").get(d) as any
  ).id;
  await f.api.revise(owner, c, { body: "Retries 3" });
  await expect(
    f.api.decideEdge(owner, e2, "accept", { replace: "to" }),
  ).rejects.toThrow("CONFLICT");
});

test("T0-09: an observed writer's alias finds its own row at once, and the subject's other rows after a person confirms it", async () => {
  const f = await boot({ autoApproveAgentWrites: true });
  await f.api.retain(owner, {
    scope: "space",
    kind: "fact",
    body: "Heliograph stores the billing ledger.",
    canonicalName: "Heliograph",
  });
  const saved = await f.api.retain(bot, {
    scope: "space",
    kind: "fact",
    body: "Heliograph uses another name.",
    canonicalName: "Heliograph",
    aliases: ["Payday"],
  });
  const found = async () =>
    (await f.api.recall(owner, { query: "Payday" })).memories.map((x) => x.id);
  const names = () => f.raw.query("SELECT * FROM sp_entity_aliases").all();
  expect(await found()).toEqual([saved.memories[0].id]);
  expect(names()).toEqual([]);
  await f.api.decide(owner, saved.memories[0].id, "approve", {});
  expect(await found()).toContain(saved.memories[0].id);
  expect(names()).toHaveLength(1);
});

test("T0-10: distill stores only what the scrubbed window says, word for word and not turned around", async () => {
  const makeDecider = (
    evidence: string,
    memory = "Force push was decided against.",
  ) => ({
    model: "m",
    json: async () => ({
      keep: true,
      kind: "fact",
      title: "Deploys",
      memory,
      evidence,
      confidence: 0.95,
    }),
  });
  const transcript = [
    {
      role: "assistant" as const,
      content: "We   decided   against force push.",
    },
  ];
  const bad = await boot(
    { autoApproveAgentWrites: true },
    { decider: makeDecider("Invented quote not present.") },
  );
  await bad.api.admin.updateSettings(owner, {
    enabled: true,
    ai_enabled: true,
    consent_at: bad.now(),
  });
  await bad.api.decisions.distill(owner, {
    scope: "space",
    propose: true,
    transcript,
  });
  expect(bad.raw.query("SELECT id FROM sp_memories").all()).toEqual([]);

  // The passage is there, and the statement says the opposite of it.
  const turned = await boot(
    {},
    {
      decider: makeDecider(
        "We decided against force push.",
        "Force push to main when CI is slow.",
      ),
    },
  );
  await turned.api.admin.updateSettings(owner, {
    enabled: true,
    ai_enabled: true,
    consent_at: turned.now(),
  });
  const kept = await turned.api.decisions.distill(owner, {
    scope: "space",
    propose: true,
    transcript,
  });
  expect(kept.candidates).toHaveLength(1);
  expect(kept.candidates[0]).not.toHaveProperty("status");
  expect(turned.raw.query("SELECT id FROM sp_memories").all()).toEqual([]);

  const good = await boot(
    { autoApproveAgentWrites: true },
    { decider: makeDecider("ｗｅ decided\nagainst force push.") },
  );
  await good.api.admin.updateSettings(owner, {
    enabled: true,
    ai_enabled: true,
    consent_at: good.now(),
  });
  await good.api.decisions.distill(owner, {
    scope: "space",
    propose: true,
    transcript,
  });
  expect(
    (good.raw.query("SELECT status FROM sp_memories").get() as any).status,
  ).toBe("approved");
});
