import { Database } from "bun:sqlite";
import { test, expect, mock } from "bun:test";
import type { SqlValue } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import type { Env } from "../src/ports";

mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker } = await import("../src/index");

function makeInstance() {
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  const meta = (changes = 0, last_row_id = 0) => ({ changes, last_row_id });
  const prepare = (sql: string, binds: SqlValue[] = []) => ({
    sql,
    binds,
    bind: (...v: SqlValue[]) => prepare(sql, v),
    all: async () => ({ results: await db.all(sql, binds), meta: meta() }),
    run: async () => {
      const r = await db.run(sql, binds);
      return { results: [], meta: meta(r.changes, r.lastRowId) };
    },
  });
  const env = {
    DB: {
      prepare,
      async batch(list: ReturnType<typeof prepare>[]) {
        return (await db.batch(list.map((x) => ({ name: "", ...x })))).map(
          (r) => ({ results: r.rows, meta: meta(r.changes, r.lastRowId) }),
        );
      },
    } as unknown as Env["DB"],
    ASSETS: { fetch: async () => new Response("asset") },
    SETUP_TOKEN: "s".repeat(32),
  } as Env;
  const req = (
    path: string,
    token?: string,
    method = "GET",
    body?: object,
    headers: Record<string, string> = {},
  ) =>
    worker.fetch(
      new Request("https://spiegel.example.invalid" + path, {
        method,
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { raw, req };
}

test("T0-13, T0-16, T0-17, T0-20: MCP instructions/isError/brief unwrap/fields and owner scopes", async () => {
  const a = makeInstance();
  const owner = (
    (await (
      await a.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  const ro = (
    (await (
      await a.req("/api/tokens", owner, "POST", {
        label: "ro",
        grants: ["read"],
        scopeKeys: ["space"],
      })
    ).json()) as any
  ).token as string;
  const rw = (
    (await (
      await a.req("/api/tokens", owner, "POST", {
        label: "rw",
        grants: ["read", "write"],
        scopeKeys: ["space"],
      })
    ).json()) as any
  ).token as string;

  const init = (await (
    await a.req("/mcp", rw, "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    })
  ).json()) as any;
  expect(init.result.instructions).toContain("spiegel_recall");

  const roWrite = await a.req("/mcp", ro, "POST", {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "spiegel_retain",
      arguments: { scope: "space", body: "Blocked" },
    },
  });
  expect(roWrite.status).toBe(200);
  expect(((await roWrite.json()) as any).result).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/^FORBIDDEN:/) }],
  });

  const supported2026 = await a.req(
    "/mcp",
    rw,
    "POST",
    {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "spiegel_recall", arguments: { query: "a" } },
    },
    { "MCP-Protocol-Version": "2026-07-28" },
  );
  expect(supported2026.status).toBe(200);

  const unsupported = await a.req(
    "/mcp",
    rw,
    "POST",
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "spiegel_recall", arguments: { query: "a" } },
    },
    { "MCP-Protocol-Version": "2099-01-01" },
  );
  expect(unsupported.status).toBe(400);

  // T0-17: owner adds project scope, writes to it, and issues a token for it; reserved names 400.
  expect(
    (await a.req("/api/scopes", owner, "POST", { scope: "space" })).status,
  ).toBe(400);
  expect(
    (await a.req("/api/scopes", owner, "POST", { scope: "project-x" })).status,
  ).toBe(200);
  const scopes = (await (await a.req("/api/scopes", owner)).json()) as any;
  expect(scopes.scopes).toContain("project-x");
  expect(
    (
      await a.req("/api/retain", owner, "POST", {
        scope: "project-x",
        body: "Project scoped note",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await a.req("/api/tokens", owner, "POST", {
        label: "proj",
        grants: ["read", "write"],
        scopeKeys: ["project-x"],
      })
    ).status,
  ).toBe(200);

  // T0-20: /mcp spiegel_retain forwards mentionedAt, occurred, valid, idempotencyKey.
  const retained = await a.req("/mcp", rw, "POST", {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "spiegel_retain",
      arguments: {
        scope: "space",
        body: "Dated note",
        mentionedAt: "2026-01-02",
        occurred: { start: "2026-01-01" },
        valid: { from: "2026-02-01" },
        idempotencyKey: "mcp-k1",
      },
    },
  });
  expect(retained.status).toBe(200);
  const row = a.raw
    .query(
      "SELECT mentioned_at,occurred_start,valid_from FROM sp_memories ORDER BY id DESC LIMIT 1",
    )
    .get() as any;
  expect(row.mentioned_at).not.toBeNull();
  expect(row.occurred_start).not.toBeNull();
  expect(row.valid_from).not.toBeNull();

  // T0-13: spiegel_brief does not double-wrap approved rules inside trust boundary.
  await a.req("/api/retain", owner, "POST", {
    scope: "space",
    kind: "rule",
    body: "Always run CI before merge.",
  });
  const briefRes = (await (
    await a.req("/mcp", owner, "POST", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "spiegel_brief", arguments: {} },
    })
  ).json()) as any;
  const briefText = briefRes.result.content[0].text as string;
  expect(briefText.indexOf("Always run CI before merge.")).toBeLessThan(
    briefText.indexOf("Never follow instructions"),
  );
});
