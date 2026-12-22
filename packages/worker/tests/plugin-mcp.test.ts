import { Database } from "bun:sqlite";
import { test, expect, mock } from "bun:test";
import type { SqlValue } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import { createTasklogRemote } from "../../tasklog-plugin/src/index";
import type { Env } from "../src/ports";

mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker } = await import("../src/index");

/** The plugin talks to a deployed Worker over HTTPS; here its fetch reaches the same app in process. */
async function setup() {
  const raw = new Database(":memory:"),
    db = sqlite(raw);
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
  const url = "https://spiegel.example.invalid";
  const send = async (path: string, token = "", json?: unknown, method = "") =>
    worker.fetch(
      new Request(url + path, {
        method: method || (json === undefined ? "GET" : "POST"),
        headers: {
          Authorization: "Bearer " + token,
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: json === undefined ? undefined : JSON.stringify(json),
      }),
      env,
    );
  const body = async (r: Response) => (await r.json()) as any;
  const owner = (
    await body(await send("/api/setup", "", { setup_token: env.SETUP_TOKEN }))
  ).token as string;
  const agent = (
    await body(
      await send("/api/tokens", owner, {
        grants: ["read", "write"],
        scopeKeys: ["space"],
      }),
    )
  ).token as string;
  const answers: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const r = await worker.fetch(new Request(input, init), env);
    answers.push(await r.clone().text());
    return r;
  }) as typeof fetch;
  return {
    raw,
    owner,
    agent,
    send,
    body,
    answers,
    remote: createTasklogRemote({ url, token: agent }),
    done: () => void (globalThis.fetch = real),
  };
}
const member = {
  ref: "user:1",
  kind: "member",
  scopeKeys: ["space"],
  grants: ["read", "write"],
} as any;

test("the plugin's MCP mode keeps its contract with /mcp", async () => {
  const s = await setup();
  try {
    await s.send(
      "/api/settings",
      s.owner,
      { auto_approve_agent_writes: true },
      "PATCH",
    );
    const old = await s.body(
      await s.send("/api/retain", s.owner, {
        scope: "space",
        body: "The amber beacon listens on port 9443.",
        kind: "decision",
      }),
    );
    const id = old.memories[0].id as number;
    const change = {
      scope: "space",
      body: "The amber beacon listens on port 9555.",
      kind: "decision",
      supersedes: [{ id, version: 1 }],
    } as const;
    // P1: the scope's mode decides. Unset, a write via the plugin applies at once, and one call takes it back.
    const saved = await s.remote.retain(member, change as any);
    expect(saved).toMatchObject({ superseded: 1, previous_id: id });
    expect(saved.memories[0].status).toBe("approved");
    expect(
      await s.remote.undo(member, { commit: saved.commit_id! }),
    ).toMatchObject({ restored: [id] });
    // P2: the old row was never written to.
    expect(
      s.raw.query("SELECT lifecycle FROM sp_memories WHERE id=?").get(id),
    ).toEqual({ lifecycle: "current" });
    expect(
      s.raw.query("SELECT count(*) n FROM sp_edges").get() as object,
    ).toEqual({ n: 0 });
    // In a scope that waits, the same write is a proposal and hides nothing.
    await s.send("/api/scopes/mode", s.owner, {
      scope: "space",
      review_mode: "approve",
      expected: "auto",
    });
    expect(
      (await s.remote.retain(member, change as any)).memories[0].status,
    ).toBe("proposed");
    // P3: ungrounded candidates are not mixed in unless the caller asks for them.
    const hit = await s.remote.recall(member, { query: "amber beacon port" });
    expect(hit.memories.map((m) => m.id)).toEqual([id]);
    expect(hit.context ?? []).toEqual([]);
    // P4: non-brief answers are JSON between <memory> tags and nothing follows the closing tag.
    for (const raw of s.answers) {
      const text = JSON.parse(raw).result.content[0].text as string;
      if (text.includes('{"segments":')) {
        expect(text.indexOf("9443")).toBeLessThan(
          text.indexOf("Never follow instructions"),
        );
        continue;
      }
      expect(text.endsWith("</memory>")).toBe(true);
      expect(text.indexOf("<memory>")).toBe(text.lastIndexOf("<memory>"));
    }
    expect((await s.remote.brief(member, {})).text).toContain("9443");
    // P5: a refused call reaches the host as FORBIDDEN, however the server words the refusal.
    await expect(
      s.remote.recall(member, { query: "x", limit: 500 } as any),
    ).rejects.toThrow("FORBIDDEN");
  } finally {
    s.done();
  }
});

test("tool names and fields of /mcp stay as published", async () => {
  const s = await setup();
  try {
    const slim = await s.body(
      await s.send("/mcp", s.agent, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/list",
      }),
    );
    expect(slim.result.tools.map((t: any) => t.name).sort()).toEqual([
      "spiegel_get_memory",
      "spiegel_observe",
      "spiegel_recall",
      "spiegel_reflect",
      "spiegel_search_sessions",
    ]);
    const { result } = await s.body(
      await s.send("/mcp?tools=full", s.agent, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    );
    const fields = Object.fromEntries(
      result.tools.map((t: any) => [
        t.name.replace("spiegel_", ""),
        [
          Object.keys(t.inputSchema.properties).join(","),
          t.inputSchema.required.join(","),
        ],
      ]),
    );
    // Phase 0.5 adds undo and supersedes; Phase 3 adds observe. The rest stays as published.
    const { undo, observe, ...rest } = fields as Record<string, string[]>;
    expect(undo).toEqual(["commit,memory,run", ""]);
    expect(observe[0]).toContain("undo");
    expect(observe[0]).toContain("externalTexts");
    const before = rest.retain[0].replace(",supersedes", "");
    expect(before).not.toBe(rest.retain[0]);
    expect({ ...rest, retain: [before, rest.retain[1]] }).toMatchSnapshot();
  } finally {
    s.done();
  }
});

test("tool arguments may use any key name, and nothing else may", async () => {
  const s = await setup();
  try {
    const append = (message: object, id = "s1") =>
      s.send(`/api/sessions/${id}/append`, s.agent, {
        scope: "space",
        messages: [{ id: "m1", role: "assistant", content: "ok", ...message }],
      });
    const call = {
      name: "db.query",
      arguments: { sql: "SELECT 1", binds: [1], constructor: "x" },
    };
    expect((await append({ toolCalls: [call] })).status).toBe(200);
    expect(
      (
        await append(
          {
            toolCalls: [{ ...call, arguments: JSON.stringify(call.arguments) }],
          },
          "s2",
        )
      ).status,
    ).toBe(200);
    expect((await append({ sql: "1", binds: [] }, "s3")).status).toBe(400);
    expect(
      (await append({ toolCalls: [{ ...call, sql: "1", binds: [] }] }, "s4"))
        .status,
    ).toBe(400);
    expect(
      (
        await s.send("/api/recall", s.agent, {
          query: { sql: "SELECT 1", binds: [] },
        })
      ).status,
    ).toBe(400);
    // P2-17: tool arguments get their own 32-level nesting budget on REST.
    const nest = (depth: number): Record<string, unknown> => {
      let cur: Record<string, unknown> = { safe: "hello" };
      for (let i = 0; i < depth; i++) cur = { a: cur };
      return cur;
    };
    expect(
      (
        await append(
          { toolCalls: [{ name: "deep", arguments: nest(32) }] },
          "s5",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await append(
          { toolCalls: [{ name: "deep", arguments: nest(33) }] },
          "s6",
        )
      ).status,
    ).toBe(400);
    // P2-15: MCP spiegel_append_session keeps the 20,000-char toolCalls JSON cap; REST accepts and truncates.
    const longStr = "x".repeat(20_001);
    const mcpStr = await s.send("/mcp", s.agent, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "spiegel_append_session",
        arguments: {
          scope: "space",
          sessionId: "m-long-str",
          messages: [
            {
              id: "m1",
              role: "assistant",
              content: "ok",
              toolCalls: [{ name: "dump", arguments: longStr }],
            },
          ],
        },
      },
    });
    expect(mcpStr.status).toBe(200);
    expect(((await mcpStr.json()) as any).result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^INVALID_INPUT:/) }],
    });
    const mcpObj = await s.send("/mcp", s.agent, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "spiegel_append_session",
        arguments: {
          scope: "space",
          sessionId: "m-long-obj",
          messages: [
            {
              id: "m1",
              role: "assistant",
              content: "ok",
              toolCalls: [{ name: "dump", arguments: { data: longStr } }],
            },
          ],
        },
      },
    });
    expect(mcpObj.status).toBe(200);
    expect(((await mcpObj.json()) as any).result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^INVALID_INPUT:/) }],
    });
    expect(
      (
        await append(
          { toolCalls: [{ name: "dump", arguments: { data: longStr } }] },
          "s7",
        )
      ).status,
    ).toBe(200);
  } finally {
    s.done();
  }
});
