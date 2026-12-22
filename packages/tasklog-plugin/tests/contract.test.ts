import { Database } from "bun:sqlite";
import { afterEach, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  d1,
  defaultPrivacy,
  ensureSchema,
  createSpiegel,
  keysetPolicy,
  ids,
  sql,
  raw,
  type TasklogPrincipal,
  type SpiegelRpcStub,
} from "@natsumeaurlia/spiegel-core";
import { runScopePolicyContract } from "@natsumeaurlia/spiegel-core/testing";
import {
  createTasklogSdk,
  createTasklogRemote,
  changeSource,
  tasklogTriggersSql,
  type TasklogHost,
} from "../src";
const root = new URL("../../../", import.meta.url).pathname;
beforeAll(() => execFileSync("bun", ["run", "build:worker"], { cwd: root }));
const open: Miniflare[] = [];
afterEach(async () => {
  for (const mf of open.splice(0)) await mf.dispose();
});
/**
 * Both modes run on Miniflare D1. The SDK shares the database in process; RPC calls reach the Worker's
 * SpiegelRpc entrypoint over a binding, so the claim check and the Worker's own policy are tested too.
 */
async function setup(local: boolean, kind: "owner" | "member") {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "host",
          modules: true,
          compatibilityDate: "2026-03-27",
          script: "export default {fetch(){return new Response()}}",
          serviceBindings: {
            RPC: { name: "spiegel", entrypoint: "SpiegelRpc" },
          },
        },
        {
          name: "spiegel",
          modules: true,
          compatibilityDate: "2026-03-27",
          script: readFileSync(
            join(root, "packages", "worker", "dist", "index.js"),
            "utf8",
          ),
          d1Databases: ["DB"],
          bindings: { SETUP_TOKEN: "s".repeat(32) },
        },
      ],
    }),
  );
  open.push(mf);
  const db = d1(await mf.getD1Database("DB", "spiegel"));
  await ensureSchema(db);
  const as = (scopeKeys: string[]): TasklogPrincipal => ({
    scopeKeys,
    userId: 1,
    ref: "user:1",
    kind,
    grants: ["read", "write", "write:approved"],
  });
  const privacy = defaultPrivacy(db);
  const host: TasklogHost = {
    audienceSql: (p, a) =>
      sql`${raw(a)}.scope_key IN ${ids(p.scopeKeys ?? [])}`,
    sourceVisibleSql: (p, a) =>
      sql`(${raw(a)}.visibility_key IS NULL OR ${raw(a)}.visibility_key IN ${ids(p.scopeKeys ?? [])})`,
    audienceKeys: async (p) => [...(p.scopeKeys ?? [])],
    scopeKeyOf: () => "",
    privacyTerms: () => privacy.terms(),
    redact: privacy.redact,
  };
  const api = local
    ? createTasklogSdk({ db, host })
    : createSpiegel({ db, privacy, scope: keysetPolicy() });
  const binding = (await mf.getBindings<{ RPC: SpiegelRpcStub }>("host")).RPC;
  const client = local
    ? {
        ...api,
        protectPrincipal: api.protect.principal,
        protectSource: async (c: Parameters<typeof api.protect.source>[0]) => {
          await db.batch(api.protect.source(c));
        },
        forgetSource: binding.forgetSource,
      }
    : createTasklogRemote({ binding, host });
  return {
    db,
    api,
    client,
    as,
    restrict: (
      c: Parameters<typeof changeSource>[1],
      commit: () => Promise<void>,
    ) => changeSource(client, c, commit),
  };
}
for (const local of [true, false])
  for (const kind of ["owner", "member"] as const)
    test(`${local ? "SDK" : "Service binding"} as ${kind} C1-C7`, async () => {
      expect(await runScopePolicyContract(() => setup(local, kind))).toEqual([
        "C1",
        "C2",
        "C3",
        "C4",
        "C5",
        "C6",
        "C7",
      ]);
    }, 30000);

async function setupMcpMode(kind: "owner" | "member") {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: "2026-03-27",
      script: readFileSync(
        join(root, "packages", "worker", "dist", "index.js"),
        "utf8",
      ),
      d1Databases: ["DB"],
      bindings: { SETUP_TOKEN: "s".repeat(32) },
    }),
  );
  open.push(mf);
  const localOrigin = (await mf.ready).origin;
  const url = "https://spiegel.example.invalid";
  const db = d1(await mf.getD1Database("DB"));
  const send = async (path: string, token = "", body?: unknown, method = "") =>
    mf.dispatchFetch(localOrigin + path, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const ownerTok = (
    (await (
      await send("/api/setup", "", { setup_token: "s".repeat(32) })
    ).json()) as { token: string }
  ).token;
  const publicScopes = [
    "project-p1-shared",
    "project-p2-shared",
    "project-p3-shared",
  ];
  const internalScopes = ["org-internal", "project-p2-internal"];
  const allScopes = [...publicScopes, ...internalScopes];
  for (const s of allScopes) {
    const sr = await send("/api/scopes", ownerTok, { scope: s });
    expect(sr.status).toBe(200);
  }
  const tokRes = await send("/api/tokens", ownerTok, {
    label: "tasklog-mcp-" + kind,
    grants: ["read", "write"],
    scopeKeys: publicScopes,
  });
  expect(tokRes.status).toBe(200);
  const token = ((await tokRes.json()) as { token: string }).token;
  const origFetch = globalThis.fetch;
  const host: TasklogHost = {
    audienceSql: (p, a) =>
      sql`${raw(a)}.scope_key IN ${ids(p.scopeKeys ?? [])}`,
    sourceVisibleSql: (p, a) =>
      sql`(${raw(a)}.visibility_key IS NULL OR ${raw(a)}.visibility_key IN ${ids(p.scopeKeys ?? [])})`,
    audienceKeys: async (p) => [...(p.scopeKeys ?? [])],
    scopeKeyOf: () => "",
    privacyTerms: async () => ({ names: [], privateTerms: [] }),
    redact: (text) => ({ text, state: "clean", findings: [] }),
  };
  const remote = createTasklogRemote({ url, token, host });
  const ownerApi = createSpiegel({
    db,
    privacy: defaultPrivacy(db),
    scope: keysetPolicy(),
  });
  const admin: TasklogPrincipal = {
    ref: "owner",
    userId: 1,
    kind: "owner",
    scopeKeys: ["space", ...allScopes],
    grants: ["read", "write", "write:approved", "admin"],
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const parsed = new URL(req.url);
    return mf.dispatchFetch(localOrigin + parsed.pathname + parsed.search, {
      method: req.method,
      headers: Object.fromEntries(req.headers.entries()),
      body:
        req.method === "GET" || req.method === "HEAD"
          ? undefined
          : await req.clone().text(),
    });
  }) as unknown as typeof fetch;
  return {
    db,
    ownerApi,
    admin,
    remote,
    send,
    ownerTok,
    token,
    done: () => void (globalThis.fetch = origFetch),
  };
}

for (const kind of ["owner", "member"] as const)
  test(`HTTP/MCP mode as ${kind} C1-C7`, async () => {
    const { db, ownerApi, admin, remote, done } = await setupMcpMode(kind);
    try {
      const as = (scopeKeys: string[]): TasklogPrincipal => ({
        scopeKeys,
        userId: 1,
        ref: "user:1",
        kind,
        grants: ["read", "write", "write:approved"],
      });
      const shared = "project-p2-shared";
      const secret = "project-p2-internal";
      const publicScopes = ["project-p1-shared", shared, "project-p3-shared"];
      const base = {
        body: "QuartzPanel manual",
        canonicalName: "QuartzPanel",
        scope: shared,
      };
      // C1: Audience narrowing across public scopes.
      const idsByScope: number[] = [];
      for (const s of publicScopes) {
        idsByScope.push(
          (await remote.retain(as([s]), { ...base, scope: s })).memories[0].id,
        );
      }
      for (const [i, s] of publicScopes.entries()) {
        const hits = (
          await remote.recall(as([s]), {
            query: "QuartzPanel",
            limit: 20,
            dedupe: "none",
          })
        ).memories.map((x) => x.id);
        for (const [j, id] of idsByScope.entries()) {
          expect(hits.includes(id)).toBe(i === j);
        }
      }
      // C2: Internal scope writes are blocked over HTTP/MCP and internal memories stay hidden.
      await expect(
        remote.retain(as([secret]), { ...base, scope: secret }),
      ).rejects.toThrow("FORBIDDEN");
      const internalId = (
        await ownerApi.retain(admin, {
          ...base,
          scope: secret,
          status: "approved",
        })
      ).memories[0].id;
      expect(
        (
          await remote.recall(as([shared, secret]), { query: "QuartzPanel" })
        ).memories.map((x) => x.id),
      ).not.toContain(internalId);
      // C3: Multi-source visibility narrowing & sourceless hide.
      const multiId = (
        await ownerApi.retain(admin, {
          ...base,
          scope: shared,
          status: "approved",
          source: { ref: "protected-http", visibilityKey: shared },
        })
      ).memories[0].id;
      await db.run(
        "INSERT INTO sp_memory_sources(memory_id,source_type,source_ref,visibility_key) VALUES(?, 'document','additional',?)",
        [multiId, secret],
      );
      expect(
        (
          await remote.recall(as([shared]), { query: "QuartzPanel" })
        ).memories.map((x) => x.id),
      ).not.toContain(multiId);
      await db.run("DELETE FROM sp_memory_sources WHERE memory_id=?", [
        multiId,
      ]);
      expect(
        (
          await remote.recall(as(publicScopes), { query: "QuartzPanel" })
        ).memories.map((x) => x.id),
      ).not.toContain(multiId);
      // C4: Derived card invalidation on parent revise.
      const cardId = (
        await ownerApi.retain(admin, {
          ...base,
          kind: "card",
          status: "approved",
        })
      ).memories[0].id;
      await db.run("UPDATE sp_memories SET origin='dream' WHERE id=?", [
        cardId,
      ]);
      await db.run(
        "INSERT INTO sp_digest_members(digest_id,memory_id,memory_version) VALUES(?,?,1)",
        [cardId, idsByScope[1]],
      );
      expect(
        (
          await remote.recall(as([shared]), { query: "QuartzPanel" })
        ).memories.map((x) => x.id),
      ).toContain(cardId);
      await ownerApi.revise(admin, idsByScope[1], {
        body: "Revised QuartzPanel manual",
      });
      expect(
        (
          await remote.recall(as([shared]), { query: "QuartzPanel" })
        ).memories.map((x) => x.id),
      ).not.toContain(cardId);
      // C5: auto immediate observed + undo vs approve proposed.
      const autoSaved = await remote.retain(as([shared]), {
        ...base,
        body: "QuartzPanel auto HTTP note",
      });
      expect(autoSaved.memories[0].status).toBe("approved");
      expect(
        (
          await remote.recall(as([shared]), { query: "QuartzPanel auto HTTP" })
        ).memories.map((x) => x.id),
      ).toContain(autoSaved.memories[0].id);
      await remote.undo(as([shared]), { memory: autoSaved.memories[0].id });
      expect(
        (
          await remote.recall(as([shared]), { query: "QuartzPanel auto HTTP" })
        ).memories.map((x) => x.id),
      ).not.toContain(autoSaved.memories[0].id);
      await ownerApi.admin.setScopeMode(admin, {
        scope: shared,
        review_mode: "approve",
        expected: "auto",
      });
      const propSaved = await remote.retain(as([shared]), {
        ...base,
        body: "QuartzPanel approve HTTP note",
      });
      expect(propSaved.memories[0].status).toBe("proposed");
      expect(
        (
          await remote.recall(as([shared]), {
            query: "QuartzPanel approve HTTP",
          })
        ).memories.map((x) => x.id),
      ).not.toContain(propSaved.memories[0].id);
      // C6: protectSource hides immediately; direct remote protect/forget throw FORBIDDEN.
      const docId = (
        await ownerApi.retain(admin, {
          ...base,
          status: "approved",
          source: { ref: "memo-http" },
        })
      ).memories[0].id;
      await db.batch(
        ownerApi.protect.source({
          kind: "restricted",
          sourceType: "document",
          sourceRef: "memo-http",
          visibilityKey: secret,
          internalScope: secret,
        }),
      );
      expect(
        (
          await remote.recall(as([shared]), { query: "QuartzPanel" })
        ).memories.map((x) => x.id),
      ).not.toContain(docId);
      await expect(
        remote.protectSource({
          kind: "deleted",
          sourceType: "document",
          sourceRef: "memo-http",
        }),
      ).rejects.toThrow("FORBIDDEN");
      await expect(
        remote.protectPrincipal("user:1", "suspend"),
      ).rejects.toThrow("FORBIDDEN");
      await expect(remote.forgetSource("memo-http")).rejects.toThrow(
        "FORBIDDEN",
      );
      // C7: Link principal gets 0 hits.
      expect(
        (
          await remote.recall(
            { ...as([shared]), kind: "link" },
            { query: "QuartzPanel" },
          )
        ).memories,
      ).toHaveLength(0);
    } finally {
      done();
    }
  }, 30000);

test("audienceKeys latency stays <= 20 ms across 100 requests on realistic multi-scope schema", async () => {
  const raw = new Database(":memory:");
  raw.run(
    "CREATE TABLE projects(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL)",
  );
  raw.run(
    "CREATE TABLE memberships(user_id INTEGER NOT NULL, project_id INTEGER NOT NULL, role TEXT NOT NULL, PRIMARY KEY(user_id, project_id))",
  );
  raw.run(
    "CREATE TABLE grants(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, project_id INTEGER NOT NULL, active INTEGER NOT NULL)",
  );
  raw.run(
    "CREATE INDEX idx_memberships_user ON memberships(user_id, project_id)",
  );
  raw.run("CREATE INDEX idx_grants_user ON grants(user_id, active)");
  for (let p = 1; p <= 50; p++) {
    raw.run("INSERT INTO projects VALUES (?, 1)", [p]);
  }
  for (let u = 1; u <= 20; u++) {
    for (let j = 0; j < 5; j++) {
      raw.run("INSERT INTO memberships VALUES (?, ?, 'member')", [
        u,
        ((u * 3 + j) % 50) + 1,
      ]);
    }
  }
  for (let g = 1; g <= 200; g++) {
    raw.run("INSERT INTO grants VALUES (?, ?, ?, ?)", [
      g,
      ((g - 1) % 20) + 1,
      ((g - 1) % 50) + 1,
      g % 2,
    ]);
  }
  const stmtMem = raw.query(
    "SELECT project_id, role FROM memberships WHERE user_id = ?",
  );
  const stmtGrant = raw.query(
    "SELECT id, project_id FROM grants WHERE user_id = ? AND active = 1",
  );
  const audienceKeys = async (p: TasklogPrincipal): Promise<string[]> => {
    const out = [`personal-u${p.userId}`, "org-internal"];
    for (const m of stmtMem.all(p.userId) as {
      project_id: number;
      role: string;
    }[]) {
      out.push(`project-p${m.project_id}-shared`);
      if (m.role !== "guest") out.push(`project-p${m.project_id}-internal`);
    }
    for (const g of stmtGrant.all(p.userId) as {
      id: number;
      project_id: number;
    }[]) {
      out.push(`bot-p${g.project_id}-g${g.id}`);
    }
    return out;
  };
  const durations: number[] = [];
  for (let i = 0; i < 100; i++) {
    const userId = (i % 20) + 1;
    const t0 = performance.now();
    const res = await audienceKeys({
      ref: `user:${userId}`,
      userId,
      kind: "member",
      scopeKeys: [],
      grants: ["read"],
    });
    durations.push(performance.now() - t0);
    expect(res.length).toBeGreaterThanOrEqual(7);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[94];
  const max = durations[99];
  console.log(JSON.stringify({ audienceKeys_ms: { p95, max } }));
  expect(p95).toBeLessThanOrEqual(20);
  expect(max).toBeLessThanOrEqual(20);
  raw.close();
});
test("user state triggers invalidate external copies", async () => {
  const { db, api, as } = await setup(true, "owner");
  await db.run("CREATE TABLE users(id INTEGER PRIMARY KEY,status TEXT)");
  await db.run("INSERT INTO users VALUES(1,'active')");
  for (const s of tasklogTriggersSql) await db.run(s);
  const owner = as(["personal-u1"]);
  await api.retain(owner, {
    scope: "personal-u1",
    body: "Private compiler policy",
  });
  await db.run("UPDATE sp_memories SET blob_key='draft'");
  await db.run("UPDATE users SET status='disabled'");
  expect(await api.get(owner, 1)).toBeNull();
  expect(await db.all("SELECT * FROM sp_external_deletes")).toHaveLength(1);
  await db.run("UPDATE users SET status='active'");
  expect(await api.get(owner, 1)).toBeTruthy();
}, 30000);
test("the SDK hands core a connector as the agent it acts as", async () => {
  const { api } = await setup(true, "member");
  const person: TasklogPrincipal = {
    ref: "user:1",
    userId: 1,
    kind: "member",
    scopeKeys: ["space"],
    grants: ["read", "write", "admin"],
  };
  const outcome = (p: TasklogPrincipal) =>
    api.admin.settings(p).then(
      () => "ok",
      (e: Error) => e.message,
    );
  expect(await outcome(person)).toBe("ok");
  expect(
    await outcome({ ...person, connector: { projectId: 2, grantId: 3 } }),
  ).toBe("FORBIDDEN");
}, 30000);
for (const local of [true, false])
  test(`${local ? "SDK" : "Service binding"} fill context enforces visibility, approval, privacy hold and protectSource`, async () => {
    const { db, api, client, as, restrict } = await setup(local, "owner");
    const owner = as(["space", "secret"]);
    const reader = as(["space"]);
    const vis = async (body: string, extra = {}) =>
      (
        await api.retain(owner, {
          scope: "space",
          status: "approved",
          body,
          ...extra,
        })
      ).memories[0].id;
    const pubId = await vis("Harbor lantern duty starts at dusk.", {
      source: { ref: "doc-pub", type: "doc", visibilityKey: null },
    });
    const keep1 = await vis("Harbor lantern cable inspection checklist.");
    const keep2 = await vis("Harbor lantern glass spare storage.");
    await vis("Harbor lantern night shift notes.");
    await vis("Meadow timber seasoning guidelines.");
    await vis("Copper kettle descaling steps.");
    await vis("Linen ribbon inventory rack.");
    await vis("Granite bridge drainage survey.");
    await vis("Orchard trellis wire tension.");
    await vis("Canvas awning stitching pattern.");
    const proposedId = await vis("Harbor lantern draft procedure.", {
      status: "proposed",
    });
    const secretId = (
      await api.retain(owner, {
        scope: "secret",
        status: "approved",
        body: "Harbor lantern private override key.",
      })
    ).memories[0].id;
    const heldId = await vis("Harbor lantern register 12345678.");
    await db.run("UPDATE sp_memories SET privacy_state='held' WHERE id=?", [
      heldId,
    ]);

    const res = await client.recall(reader, {
      query: "harbor lantern calibration schedule",
      fill: true,
    });
    const ctx = res.context ?? [];
    expect(res.memories).toHaveLength(0);
    expect(res.grounded).toBe(false);
    expect(ctx.length).toBeGreaterThanOrEqual(2);
    expect(ctx.every((m) => m.evidence === "context")).toBe(true);
    const ctxIds = ctx.map((m) => m.id);
    expect(ctxIds).toContain(pubId);
    expect(ctxIds).toContain(keep1);
    expect(ctxIds).toContain(keep2);
    expect(ctxIds).not.toContain(proposedId);
    expect(ctxIds).not.toContain(secretId);
    expect(ctxIds).not.toContain(heldId);

    await restrict(
      {
        kind: "restricted",
        sourceType: "doc",
        sourceRef: "doc-pub",
        visibilityKey: "internal",
        internalScope: "secret",
      },
      async () => {},
    );
    const after = await client.recall(reader, {
      query: "harbor lantern calibration schedule",
      fill: true,
    });
    expect(after.memories.map((m) => m.id)).not.toContain(pubId);
    expect((after.context ?? []).map((m) => m.id)).not.toContain(pubId);
  }, 30000);

test("a recall over a URL asks for what the binding returns", async () => {
  const real = globalThis.fetch,
    sent: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).params.arguments.frame);
    return Response.json({
      result: { content: [{ text: '<memory>{"memories":[]}</memory>' }] },
    });
  }) as unknown as typeof fetch;
  try {
    const remote = createTasklogRemote({
        url: "https://spiegel.example.invalid",
        token: "t",
      }),
      reader: TasklogPrincipal = {
        scopeKeys: ["project-p1-shared"],
        userId: 1,
        ref: "user:1",
        kind: "member",
        grants: ["read"],
      };
    await remote.recall(reader, { query: "QuartzPanel" });
    await remote.recall(reader, { query: "QuartzPanel", frame: "exchange" });
  } finally {
    globalThis.fetch = real;
  }
  expect(sent).toEqual([false, "exchange"]);
});
