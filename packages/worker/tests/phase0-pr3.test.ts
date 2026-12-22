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

test("T0-32 and T0-34: MCP ignored names, REST strict retain, token principal listing and POST /api/principals", async () => {
  const a = makeInstance();
  const owner = (
    (await (
      await a.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  const rw = (
    (await (
      await a.req("/api/tokens", owner, "POST", {
        label: "worker",
        grants: ["read", "write"],
        scopeKeys: ["space"],
      })
    ).json()) as any
  ).token as string;

  // T0-32: REST rejects unknown fields with 400
  const badRest = await a.req("/api/retain", owner, "POST", {
    scope: "space",
    body: "Misspelt field.",
    sourceRef: "doc:3",
  });
  expect(badRest.status).toBe(400);

  // T0-32: MCP saves valid fields and names stripped fields in ignored
  const mcpRes = await a.req("/mcp", rw, "POST", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "spiegel_retain",
      arguments: {
        scope: "space",
        body: "MCP note with typo.",
        sourceRef: "doc:3",
      },
    },
  });
  expect(mcpRes.status).toBe(200);
  const mcpText = ((await mcpRes.json()) as any).result.content[0]
    .text as string;
  const mcpBody = JSON.parse(
    mcpText.slice(
      mcpText.indexOf("<memory>") + 8,
      mcpText.lastIndexOf("</memory>"),
    ),
  ) as {
    created: number;
    ignored?: string[];
  };
  expect(mcpBody.created).toBe(1);
  expect(mcpBody.ignored).toEqual(["sourceRef"]);

  // T0-34: enable auto-approve, write an observed memory, suspend/resume via POST /api/principals
  await a.req("/api/settings", owner, "PATCH", {
    auto_approve_agent_writes: true,
  });
  const written = await a.req("/api/retain", rw, "POST", {
    scope: "space",
    kind: "observation",
    body: "Harbor crane inspection complete.",
  });
  expect(written.status).toBe(200);

  const tokens = (await (await a.req("/api/tokens", owner)).json()) as {
    label: string;
    principal: string;
    state: string;
  }[];
  expect(tokens.length).toBe(2);
  const workerTok = tokens.find((t) => t.label === "worker")!;
  expect(workerTok.principal).toMatch(/^token:/);
  expect(workerTok.state).toBe("active");

  expect(
    (
      await (
        await a.req("/api/recall", owner, "POST", { query: "Harbor crane" })
      ).json()
    ).memories.length,
  ).toBe(1);

  // Non-owner cannot suspend
  expect(
    (
      await a.req("/api/principals", rw, "POST", {
        ref: workerTok.principal,
        action: "suspend",
      })
    ).status,
  ).toBe(403);

  // Owner cannot suspend self
  expect(
    (
      await a.req("/api/principals", owner, "POST", {
        ref: "owner",
        action: "suspend",
      })
    ).status,
  ).toBe(403);

  // Invalid body returns 400
  expect(
    (
      await a.req("/api/principals", owner, "POST", {
        ref: "",
        action: "suspend",
      })
    ).status,
  ).toBe(400);

  // Suspend hides observed memory and updates GET /api/tokens state
  const stop = await a.req("/api/principals", owner, "POST", {
    ref: workerTok.principal,
    action: "suspend",
  });
  expect(stop.status).toBe(200);
  expect(await stop.json()).toMatchObject({
    ok: true,
    ref: workerTok.principal,
    state: "suspended",
  });
  const tokensAfter = (await (await a.req("/api/tokens", owner)).json()) as {
    label: string;
    principal: string;
    state: string;
  }[];
  expect(tokensAfter.find((t) => t.label === "worker")!.state).toBe(
    "suspended",
  );
  expect(
    (
      await (
        await a.req("/api/recall", owner, "POST", { query: "Harbor crane" })
      ).json()
    ).memories.length,
  ).toBe(0);

  // Resume restores visibility
  const resume = await a.req("/api/principals", owner, "POST", {
    ref: workerTok.principal,
    action: "resume",
  });
  expect(resume.status).toBe(200);
  expect(
    (
      await (
        await a.req("/api/recall", owner, "POST", { query: "Harbor crane" })
      ).json()
    ).memories.length,
  ).toBe(1);
});
