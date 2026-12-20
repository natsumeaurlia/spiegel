import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  defaultPrivacy,
  ensureSchema,
  createSpiegel,
  keysetPolicy,
  ids,
  sql,
  raw,
  stmt,
  write,
  type TasklogPrincipal,
  type SpiegelRpcStub,
  type TasklogRemote,
} from "@natsumeaurlia/spiegel-core";
import { sqlite } from "@natsumeaurlia/spiegel-core/sqlite";
import { runScopePolicyContract } from "@natsumeaurlia/spiegel-core/testing";
import {
  createTasklogSdk,
  createTasklogRemote,
  changeSource,
  tasklogTriggersSql,
  type TasklogHost,
} from "../src";
async function setup(local: boolean) {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const as = (scopeKeys: string[]): TasklogPrincipal => ({
    scopeKeys,
    userId: 1,
    ref: "user:1",
    kind: "owner",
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
  const binding: SpiegelRpcStub = {
    retain: api.retain,
    recall: api.recall,
    brief: api.brief,
    protectPrincipal: api.protect.principal,
    protectSource: async (c) => {
      await db.batch(api.protect.source(c));
    },
    forgetSource: async (sourceRef) => ({
      removed: (
        await write(
          db,
          stmt(
            "test.remove",
            sql`DELETE FROM sp_memories WHERE source_ref=${sourceRef}`,
          ),
        )
      ).changes,
    }),
  };
  const client: TasklogRemote = local
    ? (binding as unknown as TasklogRemote)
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
  test((local ? "SDK" : "Service binding") + " C1-C7", async () => {
    expect(await runScopePolicyContract(() => setup(local))).toEqual([
      "C1",
      "C2",
      "C3",
      "C4",
      "C5",
      "C6",
      "C7",
    ]);
  });
test("user state triggers invalidate external copies", async () => {
  const { db, api, as } = await setup(true);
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
});
