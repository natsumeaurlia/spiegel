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
