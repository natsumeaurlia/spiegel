import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { ensureSchema, read, sql, stmt } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import {
  setup,
  verifyToken,
  issue,
  revoke,
  session,
  signOut,
} from "../src/auth";
const secret = "s".repeat(32);
async function base() {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const { token } = await setup(db, secret, secret, false, "ip:a");
  return { db, owner: await verifyToken(db, token, "ip:a"), token };
}
const fails = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: Error) => e.message,
  );
test("a short setup secret is refused before any comparison", async () => {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  expect(await fails(setup(db, "short", "short", false, "ip:a"))).toBe(
    "FORBIDDEN",
  );
});
test("a flood of wrong secrets blocks even the right one", async () => {
  const { db } = await base();
  for (let i = 0; i < 6; i++)
    expect(await fails(setup(db, secret, "wrong", true, "ip:b"))).toBe(
      "UNAUTHORIZED",
    );
  expect(await fails(setup(db, secret, secret, true, "ip:b"))).toBe(
    "RATE_LIMIT",
  );
  expect(await fails(setup(db, secret, secret, true, "ip:c"))).toBe("ok");
});
test("recovery revokes every token, not only the owner's", async () => {
  const { db, owner, token } = await base();
  const agent = await issue(db, owner, { grants: ["read"] });
  const cookie = await session(db, owner.tokenId);
  await setup(db, secret, secret, true, "ip:a");
  for (const value of [token, agent.token, cookie])
    expect(await fails(verifyToken(db, value, "ip:d"))).toBe("UNAUTHORIZED");
});
test("tokens take only a future millisecond expiry and a short label", async () => {
  const { db, owner } = await base();
  for (const input of [
    { expiresAt: "2099-01-01" as unknown as number },
    { expiresAt: 1.5 },
    { expiresAt: Date.now() - 1000 },
    { label: "x".repeat(129) },
    { label: 7 as unknown as string },
    { label: "dashboard" },
  ])
    expect(await fails(issue(db, owner, input))).toBe("INVALID_INPUT");
});
test("the dashboard cookie is its own token, capped by the one it came from and revoked on sign out", async () => {
  const { db, owner } = await base();
  const short = await issue(db, owner, {
    grants: ["read"],
    expiresAt: Date.now() + 60000,
  });
  const p = await verifyToken(db, short.token, "ip:a");
  const cookie = await session(db, p.tokenId);
  expect(cookie).not.toBe(short.token);
  const [row] = await read<{ expires_at: number }>(
    db,
    stmt(
      "test.session",
      sql`SELECT expires_at FROM sp_tokens WHERE label='dashboard'`,
    ),
  );
  expect(row.expires_at).toBeLessThanOrEqual(Date.now() + 60000);
  await signOut(db, cookie);
  expect(await fails(verifyToken(db, cookie, "ip:a"))).toBe("UNAUTHORIZED");
  expect(await fails(verifyToken(db, short.token, "ip:a"))).toBe("ok");
  await revoke(db, owner, short.id);
  const actions = await read<{ action: string }>(
    db,
    stmt(
      "test.audit",
      sql`SELECT action FROM sp_audit_log WHERE action LIKE 'token.%' ORDER BY id`,
    ),
  );
  expect(actions.map((x) => x.action)).toEqual([
    "token.create",
    "token.revoke",
  ]);
});
test("revoking a token also ends the dashboard sessions made from it", async () => {
  const { db, owner, token } = await base();
  const agent = await issue(db, owner, { grants: ["read"] });
  const p = await verifyToken(db, agent.token, "ip:a");
  const cookie = await session(db, p.tokenId);
  await revoke(db, owner, agent.id);
  expect(await fails(verifyToken(db, cookie, "ip:a"))).toBe("UNAUTHORIZED");
  expect(await fails(verifyToken(db, token, "ip:a"))).toBe("ok");
  await session(db, owner.tokenId);
  const rows = await read<{ n: number }>(
    db,
    stmt("t", sql`SELECT count(*) n FROM sp_tokens WHERE label='dashboard'`),
  );
  expect(rows[0].n).toBe(1);
});
test("wrong tokens from many addresses stop writing at a shared limit", async () => {
  const { db, token } = await base();
  const failures = () =>
    read<{ n: number }>(
      db,
      stmt("t", sql`SELECT coalesce(sum(count),0) n FROM sp_auth_failures`),
    );
  for (let i = 0; i < 60; i++)
    expect(await fails(verifyToken(db, "wrong", "ip:" + i))).toBe(
      "UNAUTHORIZED",
    );
  const before = (await failures())[0].n;
  expect(await fails(verifyToken(db, "wrong", "ip:x"))).toBe("RATE_LIMIT");
  expect((await failures())[0].n).toBe(before);
  expect(await fails(verifyToken(db, token, "ip:y"))).toBe("ok");
  expect(await fails(verifyToken(db, "", "ip:z"))).toBe("UNAUTHORIZED");
});
test("requests without credentials are not counted", async () => {
  const { db, token } = await base();
  for (let i = 0; i < 70; i++)
    expect(await fails(verifyToken(db, "", "ip:" + (i % 3)))).toBe(
      "UNAUTHORIZED",
    );
  const rows = await read<{ n: number }>(
    db,
    stmt("t", sql`SELECT count(*) n FROM sp_auth_failures`),
  );
  expect(rows[0].n).toBe(0);
  expect(await fails(verifyToken(db, token, "ip:0"))).toBe("ok");
});
