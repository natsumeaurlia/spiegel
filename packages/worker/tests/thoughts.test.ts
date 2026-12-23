import { Database } from "bun:sqlite";
import { test, expect, mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SqlValue } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import type { Env } from "../src/ports";
mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker } = await import("../src/index");

const HOOK = resolve(import.meta.dir, "../../harness/dist/hook.mjs");
const MEMORY =
  "The staging database listens on port 6543 because pgbouncer sits in front of it.";
const ASK =
  "Write the connection string for the staging database and check the port";
const say = (id: string, content: string, role = "user") => ({
  id,
  role,
  content,
});

/** The Worker on the free tier with an in-memory database and a model that always picks the first memory. */
async function setup() {
  const raw = new Database(":memory:"),
    db = sqlite(raw),
    count = { d1: 0, ai: 0 };
  const meta = (changes = 0, last_row_id = 0) => ({ changes, last_row_id });
  const prepare = (sql: string, binds: SqlValue[] = []) => ({
    sql,
    binds,
    bind: (...v: SqlValue[]) => prepare(sql, v),
    all: async () => {
      count.d1++;
      return { results: await db.all(sql, binds), meta: meta() };
    },
    run: async () => {
      count.d1++;
      const r = await db.run(sql, binds);
      return { results: [], meta: meta(r.changes, r.lastRowId) };
    },
  });
  const env = {
    DB: {
      prepare,
      async batch(list: ReturnType<typeof prepare>[]) {
        count.d1++;
        return (await db.batch(list.map((x) => ({ name: "", ...x })))).map(
          (r) => ({ results: r.rows, meta: meta(r.changes, r.lastRowId) }),
        );
      },
    } as unknown as Env["DB"],
    ASSETS: { fetch: async () => new Response("asset") },
    SETUP_TOKEN: "s".repeat(32),
    SPIEGEL_TIER: "free",
    AI: {
      async run() {
        count.ai++;
        const one = (answer: unknown) => ({
          answer,
          confidence: 0.9,
          evidence: "",
        });
        return { response: { pick: one("A"), known: one(false) } };
      },
    } as unknown as Env["AI"],
  } as Env;
  let later: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void later.push(p),
    passThroughOnException() {},
    props: {},
  };
  const settle = async () => {
    while (later.length) await Promise.all(later.splice(0));
  };
  const fetch = (r: Request) => worker.fetch(r, env, ctx as never);
  const call = async (
    path: string,
    token: string,
    json?: unknown,
    root = "/api/",
  ) => {
    const r = await fetch(
      new Request("https://spiegel.example.invalid" + root + path, {
        method: json === undefined ? "GET" : "POST",
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: json === undefined ? undefined : JSON.stringify(json),
      }),
    );
    return [r.status, await r.json()] as [number, any];
  };
  const [, { token }] = await call("setup", "", {
    setup_token: env.SETUP_TOKEN,
  });
  for (const body of [
    MEMORY,
    "The wiki theme uses a green header.",
    "Lunch orders close at eleven.",
    "The mobile app ships every second Tuesday.",
    "Invoices are archived in the cold bucket after ninety days.",
    "The meeting room is booked a day ahead.",
    "The new logo keeps its blue tone.",
    "Release notes are written in English first.",
  ])
    expect((await call("retain", token, { scope: "space", body }))[0]).toBe(
      200,
    );
  raw.run(
    "UPDATE sp_settings SET ai_enabled=1,consent_at=1,consent_by='owner'",
  );
  // Saved long before the session that follows.
  raw.run("UPDATE sp_memories SET created_at=created_at-86400000");
  return { raw, call, token, count, settle, fetch };
}

test("REST carries a thought from one append to the next within the D1 calls a free Worker may make", async () => {
  const f = await setup();
  const append = (messages: object[], extra = {}) =>
    f.call("sessions/s1/append", f.token, {
      scope: "space",
      session: { thoughts: true, document: false },
      messages,
      ...extra,
    });
  f.count.d1 = f.count.ai = 0;
  expect(await append([say("m1", ASK)])).toEqual([
    200,
    expect.objectContaining({ thoughts: [], checking: true }),
  ]);
  await f.settle();
  console.log("D1 calls of an append with its check:", f.count.d1);
  expect(f.count.d1).toBeLessThanOrEqual(20);
  expect(f.count.ai).toBe(1);
  const [, next] = await append([say("m2", "Reading it", "assistant")]);
  expect(next.thoughts).toEqual([
    expect.objectContaining({ seq: 1, quote: MEMORY }),
  ]);
  expect((await f.call("sessions/s1/thoughts", f.token))[1]).toMatchObject({
    sessionId: "s1",
    thoughts: next.thoughts,
  });
  expect(
    (await f.call("sessions/s1/thoughts", f.token, { ackedThought: 1 }))[1]
      .thoughts,
  ).toEqual([]);
  // One token serves many users, and each request names what its user may see.
  expect(
    (await f.call("sessions/s1/thoughts?audience=other", f.token))[0],
  ).toBe(404);
  expect((await f.call("sessions/none/thoughts", f.token))[0]).toBe(404);
  expect((await f.call("sessions/s1/thoughts", "wrong"))[0]).toBe(401);
  expect((await append([say("m3", "x")], { ackedThought: "1" }))[0]).toBe(400);
});

test("MCP passes the choice, the acknowledgement and the known memories on", async () => {
  const f = await setup();
  const tool = async (name: string, args: object) => {
    const [, r] = await f.call(
      "mcp",
      f.token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "spiegel_" + name, arguments: args },
      },
      "/",
    );
    return r.result.content[0].text as string;
  };
  const base = {
    scope: "space",
    sessionId: "s1",
    session: { thoughts: true, document: false },
  };
  expect(
    await tool("append_session", { ...base, messages: [say("m1", ASK)] }),
  ).toContain('"checking":true');
  await f.settle();
  expect(await tool("session_thoughts", { sessionId: "s1" })).toContain(
    "port 6543",
  );
  expect(
    await tool("append_session", {
      ...base,
      messages: [say("m1b", "go on")],
      audience: ["other"],
    }),
  ).toContain('"thoughts":[]');
  await f.settle();
  const known = await tool("append_session", {
    ...base,
    messages: [say("m2", "go on")],
    knownMemories: [1],
  });
  expect(known).toContain('"thoughts":[]');
  expect(
    await tool("session_thoughts", { sessionId: "s1", ackedThought: 1 }),
  ).toContain('"thoughts":[]');
  expect(
    f.raw.query("SELECT seq,known FROM sp_session_thoughts").all(),
  ).toEqual([{ seq: 1, known: 1 }]);
});

test("an opted-in Claude Code hook receives a thought once, and one that did not opt in sends no turns", async () => {
  const f = await setup();
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      const path = new URL(r.url).pathname;
      seen.push(path);
      // Only the thought is of interest: the ordinary recall finds nothing here.
      if (path === "/api/recall") return Response.json({ memories: [] });
      const headers = new Headers(r.headers);
      return f.fetch(
        new Request("https://spiegel.example.invalid" + path, {
          method: r.method,
          headers,
          body: await r.text(),
        }),
      );
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "spiegel-thought-"));
  const hook = async (event: object, flags: string[]) => {
    const p = Bun.spawn(
      [
        "node",
        HOOK,
        "--adapter",
        "claude-code",
        "--url",
        `http://127.0.0.1:${server.port}`,
        "--state",
        join(dir, "state.json"),
        ...flags,
      ],
      {
        stdin: new Blob([JSON.stringify({ session_id: "cc-1", ...event })]),
        stdout: "pipe",
        env: { ...process.env, SPIEGEL_TOKEN: f.token },
      },
    );
    const text = await new Response(p.stdout).text();
    await p.exited;
    await f.settle();
    return JSON.parse(text);
  };
  const on = ["--thoughts", "--session-scope", "space"];
  const prompt = { hook_event_name: "UserPromptSubmit", prompt: ASK };
  const read = {
    hook_event_name: "PostToolUse",
    tool_name: "Read",
    tool_input: { file_path: "config/database.yml" },
    tool_response: { type: "text", file: { content: "adapter: postgres" } },
  };
  try {
    await hook(prompt, []);
    expect(await hook(read, [])).toEqual({});
    expect(seen).toEqual(["/api/recall"]);
    // A session that is only stored gets no thought and asks no model.
    await hook({ ...prompt, session_id: "cc-0" }, on.slice(1));
    await hook({ ...read, session_id: "cc-0" }, on.slice(1));
    expect(f.count.ai).toBe(0);
    expect(f.raw.query("SELECT * FROM sp_session_thinking").all()).toEqual([]);

    const first = await hook(prompt, on);
    expect(first.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(first.hookSpecificOutput.additionalContext).not.toContain("6543");
    // Neither a subagent nor the end of a turn takes the thought that waits for the agent.
    const stop = { hook_event_name: "Stop", last_assistant_message: "Done." };
    await hook({ ...read, agent_id: "sub", tool_use_id: "t8" }, on);
    await hook(stop, on);
    const second = await hook(read, on);
    const { hookEventName, additionalContext } = second.hookSpecificOutput;
    expect(hookEventName).toBe("PostToolUse");
    expect(additionalContext).toContain("port 6543");
    expect(additionalContext).toContain('<spiegel-context recall="th_1">');
    // The next event acknowledges it, and it does not come again.
    expect(await hook(read, on)).toEqual({});
    expect(
      f.raw.query("SELECT seq,known FROM sp_session_thoughts").all(),
    ).toEqual([{ seq: 1, known: 1 }]);
    // A subagent's turns are stored, and no thought is given to it.
    expect(
      await hook({ ...read, agent_id: "sub", tool_use_id: "t9" }, on),
    ).toEqual({});
    expect(
      JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).thoughts,
    ).toEqual({ "cc-1": { acked: 1, known: [] } });
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
