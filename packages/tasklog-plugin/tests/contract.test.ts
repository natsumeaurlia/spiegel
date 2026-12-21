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
