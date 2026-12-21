import { test, expect, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";
import { sqlite } from "../src/drivers/sqlite";
import { ensureSchema } from "../src/schema";
import { createSpiegel } from "../src/api";
import { defaultPrivacy, keysetPolicy } from "../src/policy";
import { flushDueSessions } from "../src/session-store";
import { extractAtomicFacts } from "../src/extract";
import { settings } from "../src/settings";
import { store } from "../src/store";
import { registry } from "../src/driver";
import type { Generator, Principal } from "../src/types";

afterAll(() => {
  if (process.env.SQL_CAPTURE)
    appendFileSync(
      process.env.SQL_CAPTURE,
      JSON.stringify([...registry]) + "\n",
    );
});

const owner: Principal = {
  kind: "owner",
  ref: "owner",
  scopeKeys: ["space"],
  grants: ["read", "write", "write:approved", "admin"],
};
const bot: Principal = {
  kind: "agent",
  ref: "agent:bot",
  scopeKeys: ["space", "agent:bot"],
  grants: ["read", "write"],
};
const peer: Principal = {
  kind: "agent",
  ref: "agent:peer",
  scopeKeys: ["space", "agent:peer"],
  grants: ["read", "write"],
};

async function boot(auto = true) {
  let t = 1_800_000_000_000;
  const raw = new Database(":memory:"),
    db = sqlite(raw);
  await ensureSchema(db);
  const deps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => t,
  };
  const api = createSpiegel(deps);
  await api.admin.updateSettings(owner, {
    enabled: true,
    ai_enabled: true,
    consent_at: t,
    auto_approve_agent_writes: auto,
  } as any);
  const get = (id: number) =>
    raw
      .query(
        "SELECT id,kind,status,authority,owner_ref,proposed_by,approved_by,lifecycle,superseded_by FROM sp_memories WHERE id=?",
      )
      .get(id) as any;
  return {
    raw,
    db,
    deps,
    api,
    get,
    tick: (ms: number) => (t += ms),
    now: () => t,
  };
}

const save = async (
  f: Awaited<ReturnType<typeof boot>>,
  p: Principal,
  body: string,
  kind = "observation",
  extra: any = {},
) => {
  f.tick(1000);
  const r = await f.api.retain(p, {
    scope: "space",
    body,
    kind: kind as any,
    ...extra,
  });
  return { ...r, id: r.memories[0].id };
};

test("only descriptive kinds take effect without a person", async () => {
  const f = await boot();
  for (const k of ["rule", "denial", "decision", "exception", "preference"])
    expect(
      f.get((await save(f, bot, `The ${k} entry for cobalt gate`, k)).id),
    ).toMatchObject({
      status: "proposed",
      authority: "candidate",
      owner_ref: null,
    });
  for (const k of ["observation", "fact", "handoff"])
    expect(
      f.get((await save(f, bot, `The ${k} entry for amber gate`, k)).id),
    ).toMatchObject({
      status: "approved",
      authority: "observed",
      owner_ref: null,
      proposed_by: "agent:bot",
    });
});

test("a person's approval, edit and suspension", async () => {
  const f = await boot();
  const a = await save(f, bot, "The amber beacon listens on port 9443"),
    b = await save(f, bot, "Never deploy the amber beacon on Friday", "denial"),
    c = await save(f, bot, "The amber beacon runs in Osaka");
  await f.api.decide(owner, b.id, "approve");
  expect(f.get(b.id)).toMatchObject({
    status: "approved",
    authority: "stated",
    owner_ref: null,
  });
  await f.api.decide(owner, c.id, "approve");
  expect(f.get(c.id)).toMatchObject({
    authority: "stated",
    owner_ref: null,
    approved_by: "owner",
  });
  await f.api.protect.principal("agent:bot", "suspend");
  const seen = async () =>
    (await f.api.recall(owner, { query: "amber beacon" })).memories
      .map((m) => m.id)
      .sort();
  expect(await seen()).toEqual([b.id, c.id].sort());
  await f.api.protect.principal("agent:bot", "resume");
  expect(await seen()).toEqual([a.id, b.id, c.id].sort());
});

test("a chunk keeps its writer when the cron flushes it", async () => {
  const f = await boot();
  await f.api.sessions.append(bot, {
    scope: "space",
    sessionId: "s1",
    messages: [
      {
        id: "a",
        role: "user",
        content: "The amber beacon listens on port 9443",
      },
    ],
  });
  await f.api.sessions.append(peer, {
    scope: "space",
    sessionId: "s1",
    messages: [
      {
        id: "b",
        role: "user",
        content: "The cobalt gate listens on port 9555",
      },
    ],
  });
  await f.api.sessions.append(peer, {
    scope: "space",
    sessionId: "s1",
    messages: [
      { id: "c", role: "user", content: "The cobalt gate is in Kyoto" },
    ],
  });
  expect(
    f.raw.query("SELECT seq_from,ref FROM sp_session_authors").all(),
  ).toEqual([
    { seq_from: 1, ref: "agent:bot" },
    { seq_from: 2, ref: "agent:peer" },
  ]);
  f.tick(3600_000);
  await (flushDueSessions as any)(f.deps, 20);
  const rows = f.raw
    .query(
      "SELECT authority,owner_ref,proposed_by,approved_by,source_seq,body FROM sp_memories ORDER BY id",
    )
    .all() as any[];
  expect(rows.map((r) => [r.authority, r.owner_ref, r.proposed_by])).toEqual([
    ["observed", null, "agent:bot"],
    ["observed", null, "agent:peer"],
  ]);
  await f.api.protect.principal("agent:bot", "suspend");
  expect(
    (await f.api.recall(owner, { query: "amber beacon port" })).memories.length,
  ).toBe(0);
  expect(
    (await f.api.recall(owner, { query: "cobalt gate port" })).memories.length,
  ).toBe(1);
});

test("stopping a writer or a scope owner hides rows, facts, digests and copies, and starting again restores them", async () => {
  const f = await boot();
  f.raw.run(
    "INSERT INTO sp_scopes(scope_key,kind,owner_ref) VALUES('agent:bot','agent','user:alice')",
  );
  f.tick(1000);
  const own = (
      await f.api.retain(bot, {
        scope: "agent:bot",
        kind: "observation",
        body: "Marmot note in the agent scope",
      })
    ).memories[0].id,
    shared = (await save(f, bot, "Marmot note in the shared scope")).id,
    person = (await save(f, owner, "Marmot note from a person", "decision")).id;
  const make = (origin: string, member: number, by: string) => {
    const authority = origin === "ai" ? "observed" : "candidate";
    f.raw.run(
      "INSERT INTO sp_memories(scope_key,origin,authority,status,privacy_state,content_hash,body,kind,proposed_by,approved_by) VALUES('space',?,?,'approved','clean',?,'Marmot derived text','fact',?,'owner')",
      [origin, authority, origin + member, by],
    );
    const id = (f.raw.query("SELECT last_insert_rowid() i").get() as any).i;
    f.raw.run(
      "INSERT INTO sp_digest_members(digest_id,memory_id,memory_version) VALUES(?,?,1)",
      [id, member],
    );
    f.raw.run(
      "INSERT INTO sp_memory_sources(memory_id,source_type,source_ref) VALUES(?,'memory',?)",
      [id, "m" + member],
    );
    return id as number;
  };
  const fact = make("ai", shared, "agent:bot"),
    dream = make("dream", shared, "system"),
    clean = make("dream", person, "system");
  const admin: Principal = { ...owner, scopeKeys: ["space", "agent:bot"] };
  const left = async () => {
    const out: number[] = [];
    for (const id of [own, shared, person, fact, dream, clean])
      if ((await f.api.get(admin, id)) !== null) out.push(id);
    return out;
  };
  f.raw.run("UPDATE sp_memories SET vector_id='v'||id WHERE id IN (?,?)", [
    shared,
    person,
  ]);
  const vectors = () =>
    f.raw
      .query("SELECT id FROM sp_memories WHERE vector_id IS NOT NULL")
      .all()
      .map((x: any) => x.id);
  expect(await left()).toEqual([own, shared, person, fact, dream, clean]);
  await f.api.protect.principal("user:alice", "suspend");
  expect(await left()).toEqual([shared, person, fact, dream, clean]);
  await f.api.protect.principal("user:alice", "resume");
  f.raw.run("DELETE FROM sp_queue");
  await f.api.protect.principal("agent:bot", "suspend");
  expect(await left()).toEqual([person, clean]);
  expect(vectors()).toEqual([person]);
  expect(
    f.raw.query("SELECT target,ref FROM sp_external_deletes").all().length,
  ).toBeGreaterThan(0);
  await f.api.protect.principal("agent:bot", "resume");
  expect(await left()).toEqual([own, shared, person, fact, dream, clean]);
  expect(
    f.raw
      .query("SELECT target_id FROM sp_queue WHERE task='sync'")
      .all()
      .map((x: any) => x.target_id),
  ).toContain(String(shared));
  await f.api.decide(owner, shared, "approve");
  await f.api.protect.principal("agent:bot", "suspend");
  expect(await left()).toEqual([shared, person, fact, dream, clean]);
});

test("a rule a person approved in an older version still reaches the brief", async () => {
  const f = await boot(false);
  const r = await save(f, bot, "Never force push to main", "rule");
  await f.api.decide(owner, r.id, "approve");
  f.raw.run("UPDATE sp_memories SET authority='candidate' WHERE id=?", [r.id]);
  f.raw.run("UPDATE sp_settings SET brief_epoch_at=? WHERE id=1", [f.now()]);
  const ids = async () =>
    (await f.api.brief(owner, {})).segments.find((s) => s.name === "rule")?.ids;
  expect(await ids()).toEqual([r.id]);
  f.raw.run("UPDATE sp_memories SET authority='observed' WHERE id=?", [r.id]);
  expect(await ids()).toBeUndefined();
});

test("a denial no person confirmed is shown as a conflict and denies nothing", async () => {
  const f = await boot();
  const fact = await save(
    f,
    owner,
    "The export job writes to the archive bucket",
  );
  const denial = await save(
    f,
    owner,
    "Never let the export job write to the archive bucket",
    "denial",
  );
  f.raw.run(
    "INSERT INTO sp_edges(src_id,dst_id,relation,state) VALUES(?,?,'contradicts','accepted')",
    [denial.id, fact.id],
  );
  const links = async () => {
    const r = await f.api.recall(owner, {
      query: "where does the export job write",
      abstain: "off",
    } as any);
    const m = r.memories.find((x) => x.id === fact.id)!;
    return [m.conflicts, m.denied_by];
  };
  expect(await links()).toEqual([[denial.id], [denial.id]]);
  // A row the release before approved on its own.
  f.raw.run(
    "UPDATE sp_memories SET authority='observed',proposed_by='agent:bot' WHERE id=?",
    [denial.id],
  );
  expect(await links()).toEqual([[denial.id], []]);
});

test("facts extracted from an observed parent keep its writer, hold rules for review, and confirm on parent approval", async () => {
  const f = await boot();
  const gen: Generator = {
    model: "mock-extract",
    async json<T>() {
      return {
        facts: [
          {
            kind: "rule",
            title: "Freeze rule",
            body: "Never deploy the amber beacon on Mondays.",
            tags: ["ops"],
          },
          {
            kind: "fact",
            title: "Port fact",
            body: "The amber beacon uses port 9443.",
            tags: ["ops"],
          },
        ],
      } as T;
    },
  };
  const parent = await save(
    f,
    bot,
    "The amber beacon uses port 9443. Never deploy the amber beacon on Mondays.",
    "observation",
  );
  const parentRow = (await store(f.deps).row(owner, parent.id, "visible"))!;
  const s = await settings(f.deps);
  await extractAtomicFacts({ ...f.deps, generator: gen }, parentRow, s);
  const kids = f.raw
    .query(
      "SELECT id,kind,status,authority,proposed_by FROM sp_memories WHERE origin='ai' ORDER BY kind",
    )
    .all() as any[];
  expect(
    kids.map((k) => [k.kind, k.status, k.authority, k.proposed_by]),
  ).toEqual([
    ["fact", "approved", "observed", "agent:bot"],
    ["rule", "proposed", "candidate", "agent:bot"],
  ]);
  const factId = kids.find((k) => k.kind === "fact").id as number;
  await f.api.decide(owner, parent.id, "approve");
  expect(f.get(factId)).toMatchObject({
    status: "approved",
    authority: "stated",
    proposed_by: "agent:bot",
  });
});
