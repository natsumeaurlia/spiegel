import { Database } from "bun:sqlite";
import { test, expect, afterAll } from "bun:test";
import { appendFileSync } from "node:fs";
import {
  createSpiegel,
  defaultPrivacy,
  keysetPolicy,
  ensureSchema,
  boundary,
  type GenerateOptions,
  type Generator,
  type Principal,
  type PrivacyPolicy,
  type RetainInput,
  type SpiegelDeps,
} from "../src";
import { sqlite } from "../src/drivers/sqlite";
import { registry } from "../src/driver";

afterAll(() => {
  if (process.env.SQL_CAPTURE)
    appendFileSync(
      process.env.SQL_CAPTURE,
      JSON.stringify([...registry]) + "\n",
    );
});

const owner: Principal = {
  kind: "owner",
  ref: "owner:1",
  scopeKeys: ["space", "other", "team-internal"],
};

type Call = { system: string; user: string; opts: GenerateOptions };
type Plan = {
  sufficient: unknown;
  missing_aspects: unknown;
  follow_up_queries: unknown;
};

/** A decider that answers the planning schema with `plan` and the synthesis schema with `answer`. */
function fake(plan: Plan | Error, answer?: (user: string) => string) {
  const calls: Call[] = [];
  const decider: Generator = {
    model: "test-decider",
    async json<T>(system: string, user: string, opts: GenerateOptions) {
      calls.push({ system, user, opts });
      const planning = opts.maxTokens === 256;
      if (planning && plan instanceof Error) throw plan;
      return (planning ? plan : { answer: answer?.(user) ?? "" }) as T;
    },
  };
  return {
    decider,
    calls,
    planned: () => calls.filter((c) => c.opts.maxTokens === 256),
    synthesized: () => calls.filter((c) => c.opts.maxTokens === 512),
  };
}
const asks = (follow_up_queries: string[], missing_aspects = ["gap"]) => ({
  sufficient: false,
  missing_aspects,
  follow_up_queries,
});

async function setup(decider?: Generator, wrap = (p: PrivacyPolicy) => p) {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const deps: SpiegelDeps = {
    db,
    scope: keysetPolicy(),
    privacy: wrap(defaultPrivacy(db)),
    clock: () => 1766000000000,
    decider,
  };
  await db.run(
    "UPDATE sp_settings SET enabled=1,ai_enabled=1,consent_at=1765999999000,daily_calls=100,daily_tokens=200000",
  );
  const api = createSpiegel(deps);
  const add = async (i: RetainInput) => {
    const r = await api.retain(owner, i);
    expect(r.memories[0].status).toBe("approved");
    return r.memories[0].id;
  };
  return { db, api, add };
}

test("pass 2 finds an exception the first recall misses and keeps it grounded", async () => {
  const f = fake(
    asks(
      ["Lumen Retail returns override", "HarborPay refund window"],
      ["customer-specific exceptions"],
    ),
  );
  const { api, add } = await setup(f.decider);
  const rule = await add({
    scope: "space",
    kind: "rule",
    canonicalName: "HarborPay",
    body: "HarborPay refund window is 30 days for standard orders.",
  });
  const exception = await add({
    scope: "space",
    kind: "exception",
    canonicalName: "Lumen Retail",
    body: "Lumen Retail contract override: returns are accepted for ninety days.",
  });
  const query = "HarborPay refund window";
  const plain = await api.recall(owner, { query });
  expect(plain.memories.map((m) => m.id)).toContain(rule);
  expect(plain.memories.map((m) => m.id)).not.toContain(exception);

  const r = await api.reflect(owner, { query });
  expect(r.grounded).toBe(true);
  expect(r.abstained).toBeNull();
  expect(r.memories.map((m) => m.id)).toEqual(
    expect.arrayContaining([rule, exception]),
  );
  // The follow-up equal to the question is dropped.
  expect(r.subqueries).toEqual([query, "Lumen Retail returns override"]);
  expect(r.missing_aspects).toEqual(["customer-specific exceptions"]);
  expect(r.degraded.reflect).toBe(false);
  expect(r.synthesis).toBeNull();
  const [plan] = f.planned();
  expect(plan.system.startsWith(boundary)).toBe(true);
  expect(plan.user).toContain(`[m${rule}] <memory>`);
  expect(plan.opts.temperature).toBe(0);

  // Merged memories strictly obey the caller's limit.
  const full = await api.reflect(owner, { query, limit: 1 });
  expect(full.memories).toHaveLength(1);
  expect([rule, exception]).toContain(full.memories[0].id);
  const both = await api.reflect(owner, { query, limit: 2 });
  expect(both.memories.map((m) => m.id).sort()).toEqual(
    [rule, exception].sort(),
  );
});

test("merging by memory id keeps distinct facts from one source and drops repeats", async () => {
  const plan = asks(["QuillDesk seat limits", "QuillDesk export"]);
  const f = fake(
    plan,
    (u) => `Seats cap at 40 [m${/\[m(\d+)\]/.exec(u)![1]}].`,
  );
  const { api, add } = await setup(f.decider);
  const facts: number[] = [];
  for (const [seq, body] of [
    "QuillDesk seat limit is 40 per workspace.",
    "QuillDesk export runs nightly at 02:00.",
    "QuillDesk audit log keeps 180 days.",
  ].entries())
    facts.push(
      await add({
        scope: "space",
        kind: "fact",
        canonicalName: "QuillDesk",
        body,
        source: { ref: "manual-7", seq: seq + 1 },
      }),
    );
  const collapsed = await api.recall(owner, { query: "QuillDesk" });
  expect(
    collapsed.memories.filter((m) => m.source_ref === "manual-7"),
  ).toHaveLength(1);

  plan.sufficient = true;
  const single = await api.reflect(owner, { query: "QuillDesk" });
  expect(single.subqueries).toEqual(["QuillDesk"]);
  expect(single.memories.map((m) => m.id).sort()).toEqual(facts);

  plan.sufficient = false;
  const r = await api.reflect(owner, { query: "QuillDesk", synthesize: true });
  const ids = [...r.memories, ...(r.context ?? [])].map((m) => m.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(r.memories.map((m) => m.id)).toEqual(expect.arrayContaining(facts));
  expect(r.subqueries).toHaveLength(3);
  expect(r.synthesis).toMatch(/^Seats cap at 40 \[m\d+\]\.$/);
  expect(r.degraded.reflect).toBe(false);
  // Synthesis sees only grounded memories.
  const [synth] = f.synthesized();
  for (const m of r.context ?? [])
    expect(synth.user).not.toContain(`[m${m.id}]`);
});

test("maxTokens trims merged memories but keeps the best grounded one", async () => {
  const f = fake({
    sufficient: true,
    missing_aspects: [],
    follow_up_queries: [],
  });
  const { api, add } = await setup(f.decider);
  const long = "Basalt quota rule detail. ".repeat(120);
  for (let i = 0; i < 3; i++)
    await add({
      scope: "space",
      kind: "rule",
      canonicalName: "Basalt",
      body: `${long} Variant ${i}.`,
      source: { ref: "basalt-" + i },
    });
  const wide = await api.reflect(owner, { query: "Basalt" });
  expect(wide.memories.length).toBe(3);
  const tight = await api.reflect(owner, { query: "Basalt", maxTokens: 500 });
  expect(tight.memories).toHaveLength(1);
  expect(tight.memories[0].id).toBe(wide.memories[0].id);
  expect(tight.subqueries).toEqual(["Basalt"]);
  await expect(
    api.reflect(owner, { query: "Basalt", maxTokens: 499 }),
  ).rejects.toThrow("INVALID_INPUT");
  await expect(
    api.reflect(owner, { query: "Basalt", maxSubqueries: 4 }),
  ).rejects.toThrow("INVALID_INPUT");
  await expect(api.reflect(owner, { query: "x".repeat(1025) })).rejects.toThrow(
    "INVALID_INPUT",
  );
});

test("an ungrounded question is never synthesized", async () => {
  const plan = asks(["Zebra migration calendar"]);
  const f = fake(plan, () => "Invented [m1].");
  const { api, add } = await setup(f.decider);
  const near = await add({
    scope: "space",
    body: "Fleet vans get oil changes every quarter.",
  });
  for (const body of [
    "Warehouse shelving inspection happens yearly.",
    "Office plants are watered on Mondays.",
    "The cafeteria menu rotates weekly.",
    "Parking permits renew in April.",
    "Visitors sign in at reception.",
  ])
    await add({ scope: "space", body });
  const r = await api.reflect(owner, {
    query: "Okapi fleet maintenance",
    synthesize: true,
  });
  expect(r.grounded).toBe(false);
  expect(r.memories).toHaveLength(0);
  // A near miss stays in the ungrounded tier and is not answered from.
  expect(r.context?.map((m) => m.id)).toEqual([near]);
  expect(r.synthesis).toBeNull();
  expect(r.abstained).toBe("gate");
  expect(r.match_confidence).toBe("none");
  expect(r.subqueries).toEqual([
    "Okapi fleet maintenance",
    "Zebra migration calendar",
  ]);
  expect(f.synthesized()).toHaveLength(0);

  // Once a follow-up grounds the near miss, it is listed only in the grounded tier.
  plan.follow_up_queries = ["Fleet vans oil changes every quarter"];
  const moved = await api.reflect(owner, { query: "Okapi fleet maintenance" });
  expect(moved.grounded).toBe(true);
  expect(moved.abstained).toBeNull();
  expect(moved.memories.map((m) => m.id)).toEqual([near]);
  expect(moved.context?.map((m) => m.id)).not.toContain(near);
});

test("follow-up queries cannot widen audience, scope or internal access", async () => {
  const f = fake(asks(["Orchid Cluster rotation", "Juniper runbook"]));
  const { api, add } = await setup(f.decider);
  const own = await add({
    scope: "space",
    kind: "rule",
    canonicalName: "VaultKey",
    body: "VaultKey rotation happens monthly.",
  });
  const other = await add({
    scope: "other",
    kind: "rule",
    canonicalName: "Orchid Cluster",
    body: "Orchid Cluster rotation happens weekly.",
  });
  const secret = await add({
    scope: "team-internal",
    kind: "rule",
    canonicalName: "Juniper",
    body: "Juniper runbook requires two approvers.",
  });
  const ids = async (p: Principal, req: Record<string, unknown> = {}) =>
    (await api.reflect(p, { query: "VaultKey rotation", ...req })).memories.map(
      (m) => m.id,
    );
  // Control: the same follow-ups reach both records for a principal that may read them.
  expect(await ids(owner)).toEqual(
    expect.arrayContaining([own, other, secret]),
  );

  const agent: Principal = {
    kind: "agent",
    ref: "agent:1",
    grants: ["read"],
    scopeKeys: ["space", "team-internal"],
  };
  for (const [p, req] of [
    [agent, {}],
    [owner, { audience: ["space"] }],
    [owner, { scope: ["space"] }],
  ] as const) {
    const before = f.calls.length;
    const got = await ids(p, req);
    expect(got).toContain(own);
    expect(got).not.toContain(other);
    expect(got).not.toContain(secret);
    for (const c of f.calls.slice(before)) {
      expect(c.user).not.toContain("Orchid");
      expect(c.user).not.toContain("Juniper");
    }
  }
  const link: Principal = { kind: "link", ref: "link:1", scopeKeys: ["space"] };
  const before = f.calls.length;
  expect(await ids(link)).toHaveLength(0);
  expect(f.calls.length).toBe(before);
});

test("reflect falls back to the first pass when AI is off, fails or is over budget", async () => {
  const f = fake(
    asks(["Lumen Retail"]),
    (u) => `Thirty days [m${/\[m(\d+)\]/.exec(u)![1]}].`,
  );
  const { api, add, db } = await setup(f.decider);
  const id = await add({
    scope: "space",
    kind: "rule",
    canonicalName: "HarborPay",
    body: "HarborPay refund window is 30 days.",
  });
  const query = { query: "HarborPay refund", synthesize: true };
  const fallsBack = async (calls: number) => {
    const before = f.calls.length;
    const r = await api.reflect(owner, query);
    expect(r.memories.map((m) => m.id)).toEqual([id]);
    expect(r.grounded).toBe(true);
    expect(r.subqueries).toEqual([query.query]);
    expect(r.missing_aspects).toEqual([]);
    expect(r.synthesis).toBeNull();
    expect(r.degraded.reflect).toBe(true);
    expect(f.calls.length - before).toBe(calls);
  };
  await db.run("UPDATE sp_settings SET ai_enabled=0");
  await fallsBack(0);
  await db.run("UPDATE sp_settings SET ai_enabled=1,consent_at=NULL");
  await fallsBack(0);
  await db.run(
    "UPDATE sp_settings SET consent_at=1765999999000,search_daily_calls=0",
  );
  await fallsBack(0);
  await db.run("UPDATE sp_settings SET search_daily_calls=500");

  const broken = fake(Error("model down"));
  const b = await setup(broken.decider);
  await b.add({
    scope: "space",
    kind: "rule",
    canonicalName: "HarborPay",
    body: "HarborPay refund window is 30 days.",
  });
  const r = await b.api.reflect(owner, query);
  expect(r.grounded).toBe(true);
  expect(r.degraded.reflect).toBe(true);
  expect(r.subqueries).toEqual([query.query]);
  expect(broken.planned()).toHaveLength(1);

  const odd = fake({
    sufficient: "no",
    missing_aspects: 3,
    follow_up_queries: [],
  });
  const o = await setup(odd.decider);
  await o.add({
    scope: "space",
    kind: "rule",
    canonicalName: "HarborPay",
    body: "HarborPay refund window is 30 days.",
  });
  expect(
    (await o.api.reflect(owner, { query: "HarborPay" })).degraded.reflect,
  ).toBe(true);

  // A citation of a record that was never sent voids the synthesis.
  const liar = fake(
    { sufficient: true, missing_aspects: [], follow_up_queries: [] },
    () => "Done [m999].",
  );
  const l = await setup(liar.decider);
  await l.add({
    scope: "space",
    kind: "rule",
    canonicalName: "HarborPay",
    body: "HarborPay refund window is 30 days.",
  });
  const lied = await l.api.reflect(owner, query);
  expect(lied.synthesis).toBeNull();
  expect(lied.degraded.reflect).toBe(true);

  const ok = await api.reflect(owner, query);
  expect(ok.degraded.reflect).toBe(false);
  expect(ok.synthesis).toBe(`Thirty days [m${id}].`);
});

test("text that holds or redacts at reflect time never reaches the model", async () => {
  // Words added here start to hold only after the memories were stored clean.
  const late = new Set<string>();
  const f = fake(
    asks(["Falcon launch"]),
    (u) => `Approved [m${/\[m(\d+)\]/.exec(u)![1]}].`,
  );
  const { api, add, db } = await setup(f.decider, (base) => ({
    ...base,
    redact: (text, terms) =>
      [...late].some((w) => text.includes(w))
        ? { text: "", state: "held", findings: [] }
        : base.redact(text, terms),
  }));
  const plain = await add({
    scope: "space",
    kind: "decision",
    canonicalName: "Falcon",
    body: "Falcon budget was approved by finance.",
  });
  const held = await add({
    scope: "space",
    kind: "fact",
    canonicalName: "Falcon",
    body: "Falcon launch codename is Zephyrine.",
  });
  const masked = await add({
    scope: "space",
    kind: "fact",
    canonicalName: "Falcon",
    body: "Falcon launch partner is Marlowe Freight.",
  });
  late.add("Zephyrine");
  await db.run(
    "INSERT INTO sp_private_terms(term,kind) VALUES('Marlowe Freight','private')",
  );
  const r = await api.reflect(owner, { query: "Falcon", synthesize: true });
  const ids = r.memories.map((m) => m.id);
  expect(ids).toEqual(expect.arrayContaining([plain, held, masked]));
  expect(f.planned()).toHaveLength(1);
  expect(f.synthesized()).toHaveLength(1);
  for (const c of f.calls) {
    expect(c.user).toContain(`[m${plain}]`);
    expect(c.user).toContain(`[m${masked}]`);
    expect(c.user).not.toContain(`[m${held}]`);
    expect(c.user).not.toContain("Zephyrine");
    expect(c.user).not.toContain("Marlowe");
  }
  expect(r.synthesis).toMatch(/^Approved \[m\d+\]\.$/);

  // The question itself is sent in its redacted form.
  const sent = f.calls.length;
  await api.reflect(owner, { query: "Falcon partner Marlowe Freight" });
  expect(f.calls.length).toBe(sent + 1);
  expect(f.calls[sent].user).toMatch(/^Question: Falcon partner \S/);
  expect(f.calls[sent].user).not.toContain("Marlowe");

  // A question that holds is not planned at all.
  late.add("Okapi");
  const before = f.calls.length;
  const q = await api.reflect(owner, {
    query: "Falcon Okapi",
    synthesize: true,
  });
  expect(q.abstained).toBe("privacy_hold");
  expect(q.degraded.reflect).toBe(true);
  expect(f.calls.length).toBe(before);
});

test("reflect skips blank queries and suspended principals, charges search budget, caps context and abstains on empty memories", async () => {
  const f = fake(
    asks(["HarborPay billing rules", "HarborPay SLA"]),
    (u) => `Covered [m${/\[m(\d+)\]/.exec(u)![1]}].`,
  );
  const { api, add, db } = await setup(f.decider);
  await add({
    scope: "space",
    kind: "rule",
    canonicalName: "HarborPay",
    body: "HarborPay refund window is 30 days.",
  });
  await add({
    scope: "space",
    kind: "fact",
    body: "HarborPay billing rules apply to invoices.",
  });
  await add({
    scope: "space",
    kind: "fact",
    body: "HarborPay SLA promises 99.9 percent uptime.",
  });

  // Blank / whitespace-only query must not invoke the planner LLM.
  const blank = await api.reflect(owner, { query: "   " });
  expect(blank.grounded).toBe(false);
  expect(blank.abstained).toBe("no_candidates");
  expect(f.calls).toHaveLength(0);

  // Reflect charges search_calls/search_tokens, not background daily_calls.
  await db.run("UPDATE sp_settings SET daily_calls=0,search_daily_calls=50");
  const ok = await api.reflect(owner, {
    query: "HarborPay refund",
    synthesize: true,
    limit: 2,
  });
  expect(ok.degraded.reflect).toBe(false);
  expect(ok.memories.length).toBeLessThanOrEqual(2);
  expect((ok.context ?? []).length).toBeLessThanOrEqual(2);
  const [b] = await db.all<{
    calls: number;
    tokens: number;
    search_calls: number;
    search_tokens: number;
  }>("SELECT calls,tokens,search_calls,search_tokens FROM sp_budget LIMIT 1");
  expect(b.calls).toBe(0);
  expect(b.tokens).toBe(0);
  expect(b.search_calls).toBeGreaterThanOrEqual(2);
  expect(b.search_tokens).toBeGreaterThan(0);

  // Suspended principal must not invoke planner or synthesizer LLM.
  await db.run(
    "INSERT INTO sp_principals(ref,kind,state) VALUES('owner:1','owner','suspended')",
  );
  const beforeSusp = f.calls.length;
  const suspRes = await api.reflect(owner, {
    query: "HarborPay refund",
    synthesize: true,
  });
  expect(f.calls.length).toBe(beforeSusp);
  expect(suspRes.degraded.reflect).toBe(true);
  await db.run("DELETE FROM sp_principals WHERE ref='owner:1'");

  // When Pass 1 is grounded solely on open_questions (memories: []), reflect returns abstained: "gate".
  const openOnly = fake({
    sufficient: true,
    missing_aspects: [],
    follow_up_queries: [],
  });
  const o = await setup(openOnly.decider);
  await o.add({
    scope: "space",
    lifecycle: "open_question",
    canonicalName: "QuasarOpen",
    body: "Should QuasarOpen migrate to regional buckets?",
  });
  const oq = await o.api.reflect(owner, { query: "QuasarOpen" });
  expect(oq.grounded).toBe(false);
  expect(oq.memories).toEqual([]);
  expect(oq.abstained).toBe("gate");
});
