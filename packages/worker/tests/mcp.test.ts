import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import {
  createSpiegel,
  defaultPrivacy,
  ensureSchema,
  keysetPolicy,
  type Principal,
  type Spiegel,
} from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import { mcp } from "../src/mcp";
import { pageInputs } from "../src/wiki";
const p: Principal = { kind: "owner", ref: "owner", scopeKeys: ["s"] };
const echo = async (_: Principal, input: unknown) => input;
const api = {
  recall: echo,
  retain: echo,
  brief: echo,
  reflect: echo,
  undo: echo,
  reportUse: echo,
  skills: { list: echo, get: echo },
  decisions: { auditTrajectory: echo, distill: echo },
  sessions: {
    list: echo,
    search: echo,
    append: echo,
    get: async (_: Principal, id: string, opts: object) => ({ id, opts }),
  },
  get: echo,
} as unknown as Spiegel;
function call(name: string, args: Record<string, unknown>, who: Principal = p) {
  return mcp(api, who, {
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "spiegel_" + name, arguments: args },
  });
}
const text = async (r: Promise<Response>) =>
  (await (await r).json()).result.content[0].text as string;
test("MCP omits null options only at the top level and requires IDs", async () => {
  for (const [name, args] of Object.entries({
    recall: { query: "query", focus: null },
    retain: {
      scope: "s",
      body: "note",
      tags: null,
      source: { ref: "s", visibilityKey: null },
    },
    brief: { tokens: null },
    list_skills: { scope: null },
    get_skill: { id: "4", version: null },
  })) {
    const text = (await (await call(name, args)).json()).result.content[0].text;
    expect(text).not.toMatch(/"(focus|tags|tokens|scope|version)":null/);
    if (name === "retain") expect(text).toContain('"visibilityKey":null');
  }
  for (const name of ["get_memory", "get_skill"]) {
    const err = await (await call(name, { id: null })).json();
    expect(err.result.isError).toBe(true);
    expect(err.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  }
  const badRecall = await (await call("recall", { query: null })).json();
  expect(badRecall.result.isError).toBe(true);
  expect(badRecall.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  const badBrief = await (
    await call("brief", [] as unknown as Record<string, unknown>)
  ).json();
  expect(badBrief.result.isError).toBe(true);
  expect(badBrief.result.content[0].text).toMatch(/^INVALID_INPUT:/);
});
test("MCP schemas omit unconstrained object flags and implementation limits", async () => {
  const { result } = await (
    await mcp(
      api,
      p,
      { jsonrpc: "2.0", method: "tools/list" },
      { toolset: "full" },
    )
  ).json();
  const json = JSON.stringify(result);
  expect(json).not.toMatch(/additionalProperties|9007199254740991|"type":\[/);
  const props = (name: string) =>
    result.tools.find((t: { name: string }) => t.name === name).inputSchema
      .properties;
  expect(props("spiegel_recall").referenceTime.type).toBe("string");
  expect(props("spiegel_recall").limit).toEqual({
    type: "integer",
    minimum: 1,
    maximum: 50,
  });
  expect(props("spiegel_recall").fill).toEqual({
    anyOf: [{ type: "boolean" }, { type: "integer", minimum: 1, maximum: 50 }],
  });
  expect(props("spiegel_get_skill").id.minimum).toBe(1);
  expect(props("spiegel_get_memory").id).toEqual({
    type: "integer",
    minimum: 1,
  });
  expect(props("spiegel_get_skill").version).toEqual({
    type: "integer",
    minimum: 1,
  });
  expect(props("spiegel_retain").source.properties.version).toEqual({
    type: "string",
  });
  const recallTool = result.tools.find(
    (t: { name: string }) => t.name === "spiegel_recall",
  );
  expect(recallTool.description).toContain("fill");
  expect(recallTool.description).toContain("frame");
  expect(recallTool.description).toContain("UTF-16");
  const reflectTool = result.tools.find(
    (t: { name: string }) => t.name === "spiegel_reflect",
  );
  expect(reflectTool.description).toContain("UTF-16");
  const searchSessionsTool = result.tools.find(
    (t: { name: string }) => t.name === "spiegel_search_sessions",
  );
  expect(searchSessionsTool.description).toContain("UTF-16");
  const distillTool = result.tools.find(
    (t: { name: string }) => t.name === "spiegel_distill",
  );
  expect(distillTool.description).toContain("spiegel_undo");
});
test("MCP accepts boolean or counted fill, strict integer IDs and omits null options", async () => {
  for (const fill of [true, false, 5, 50, null]) {
    const res = await call("recall", { query: "q", fill });
    const text = (await res.json()).result.content[0].text;
    expect(text).toContain(`"fill":${JSON.stringify(fill ?? true)}`);
  }
  for (const fill of [0, 51, 1.5, "5"]) {
    const err = await (await call("recall", { query: "q", fill })).json();
    expect(err.result.isError).toBe(true);
    expect(err.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  }
  for (const good of [1, "4"]) {
    const res = await call("get_memory", { id: good });
    expect((await res.json()).result.content[0].text).toContain(
      String(Number(good)),
    );
  }
  for (const bad of [true, [1], " 1 ", "1e0", "01", 0, -1, 1.5, null]) {
    const err = await (await call("get_memory", { id: bad })).json();
    expect(err.result.isError).toBe(true);
    expect(err.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  }
  const okRetain = await call("retain", {
    scope: "s",
    body: "note",
    source: { ref: "s", version: "r7" },
  });
  expect((await okRetain.json()).result.content[0].text).toContain(
    '"version":"r7"',
  );
  const badVer = await (
    await call("retain", {
      scope: "s",
      body: "note",
      source: { ref: "s", version: 1 },
    })
  ).json();
  expect(badVer.result.isError).toBe(true);
  expect(badVer.result.content[0].text).toMatch(/^INVALID_INPUT:/);
});
test("a recall with contextTokens reads as text, each body once and inside the quote", async () => {
  const h = new Database(":memory:"),
    db = sqlite(h);
  await ensureSchema(db);
  const real = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
  });
  for (const [day, n] of [
    ["2024-05-15", 20],
    ["2024-05-13", 10],
  ] as const)
    await real.retain(p, {
      scope: "s",
      body: `user: The parser limit is ${n} lines since yesterday.`,
      mentionedAt: day,
    });
  const args = { query: "parser limit", abstain: "off" },
    ask = (more: object) =>
      text(
        mcp(real, p, {
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            name: "spiegel_recall",
            arguments: { ...args, ...more },
          },
        }),
      );
  const out = await ask({ contextTokens: 2000 }),
    [before, quoted] = out.split("<memory>");
  expect(before).toContain("the later one holds");
  expect(quoted.match(/limit is \d+ lines/g)).toEqual([
    "limit is 10 lines",
    "limit is 20 lines",
  ]);
  expect(quoted).toContain('(Dates: "yesterday" = 2024-05-12)');
  expect(quoted).toContain('"passage_ids":[2,1]');
  expect(await ask({})).toContain('"memories":[');
});
test("MCP accepts frame and frameTokens and omits null options", async () => {
  const res = await call("recall", {
    query: "q",
    frame: true,
    frameTokens: 600,
  });
  const text = (await res.json()).result.content[0].text;
  expect(text).toContain('"frame":true');
  expect(text).toContain('"frameTokens":600');
  const omitted = await call("recall", {
    query: "q",
    frame: null,
    frameTokens: null,
  });
  const omittedText = (await omitted.json()).result.content[0].text;
  // An agent gets the exchange around a hit unless it says otherwise.
  expect(omittedText).toContain('"frame":"exchange"');
  // It also gets what the gate was unsure of, unless it says otherwise.
  expect(omittedText).toContain('"fill":true');
  const bare = await call("recall", { query: "q", fill: false });
  expect((await bare.json()).result.content[0].text).toContain('"fill":false');
  const off = await call("recall", { query: "q", frame: false });
  expect((await off.json()).result.content[0].text).toContain('"frame":false');
  expect(omittedText).not.toContain('"frameTokens"');
  const ftHigh = await (
    await call("recall", { query: "q", frameTokens: 4001 })
  ).json();
  expect(ftHigh.result.isError).toBe(true);
  expect(ftHigh.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  const ftZero = await (
    await call("recall", { query: "q", frameTokens: 0 })
  ).json();
  expect(ftZero.result.isError).toBe(true);
  expect(ftZero.result.content[0].text).toMatch(/^INVALID_INPUT:/);
});
test("MCP exposes audit_trajectory and distill with strict schemas", async () => {
  const { result } = await (
    await mcp(
      api,
      p,
      { jsonrpc: "2.0", method: "tools/list" },
      { toolset: "full" },
    )
  ).json();
  const names = result.tools.map((t: { name: string }) => t.name);
  expect(names).toContain("spiegel_audit_trajectory");
  expect(names).toContain("spiegel_distill");
  const distillTool = result.tools.find(
    (t: { name: string }) => t.name === "spiegel_distill",
  );
  expect(distillTool.inputSchema.properties.source.properties.version).toEqual({
    type: "string",
  });
  const auditRes = await call("audit_trajectory", {
    query: "How do we deploy?",
    memoryIds: [1],
    trajectory: [{ role: "assistant", content: "Check migrations first." }],
    recordUse: true,
  });
  expect((await auditRes.json()).result.content[0].text).toContain(
    '"recordUse":true',
  );
  const distillRes = await call("distill", {
    scope: "s",
    transcript: "user: Always verify migrations before deploy.",
    maxWindows: 4,
    source: { ref: "chat-1", version: "v2" },
  });
  expect((await distillRes.json()).result.content[0].text).toContain(
    '"version":"v2"',
  );
});
type Schema = {
  type?: string;
  anyOf?: Schema[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
};
type Key = string | number;
/** Whether a value fits the published subset of JSON Schema. */
function fits(s: Schema, v: unknown): boolean {
  if (s.anyOf) return s.anyOf.some((x) => fits(x, v));
  if (s.enum && !s.enum.includes(v)) return false;
  switch (s.type) {
    case "integer":
      return (
        Number.isInteger(v) &&
        (s.minimum === undefined || (v as number) >= s.minimum) &&
        (s.maximum === undefined || (v as number) <= s.maximum)
      );
    case "number":
      return typeof v === "number";
    case "boolean":
      return typeof v === "boolean";
    case "string":
      return (
        typeof v === "string" &&
        (s.minLength === undefined || v.length >= s.minLength) &&
        (s.maxLength === undefined || v.length <= s.maxLength) &&
        (!s.pattern || new RegExp(s.pattern).test(v))
      );
    case "array":
      return (
        Array.isArray(v) &&
        (s.minItems === undefined || v.length >= s.minItems) &&
        (s.maxItems === undefined || v.length <= s.maxItems) &&
        v.every((x) => fits(s.items!, x))
      );
    case "object": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      const o = v as Record<string, unknown>;
      return (
        (s.required ?? []).every((k) => k in o) &&
        Object.entries(s.properties ?? {}).every(
          ([k, x]) => !(k in o) || fits(x, o[k]),
        )
      );
    }
  }
  return false;
}
/** The smallest value that fits: required fields only, one item per array. */
function sample(s: Schema): unknown {
  if (s.anyOf) return sample(s.anyOf[0]);
  if (s.enum) return s.enum[0];
  if (s.type === "array") return [sample(s.items!)];
  if (s.type === "object")
    return Object.fromEntries(
      (s.required ?? []).map((k) => [k, sample(s.properties![k])]),
    );
  return { integer: s.minimum ?? 1, number: 1, boolean: true }[s.type!] ?? "x";
}
/** A sample of s with v placed at the path, taking the branch of a union the path goes through. */
function place(s: Schema, path: Key[], v: unknown): unknown {
  if (!path.length) return v;
  const [k, ...rest] = path;
  if (s.anyOf)
    return place(
      s.anyOf.find(
        (x) => x.type === (typeof k === "number" ? "array" : "object"),
      )!,
      path,
      v,
    );
  if (typeof k === "number") return [place(s.items!, rest, v)];
  return {
    ...(sample(s) as object),
    [k]: place(s.properties![k], rest, v),
  };
}
/** Every property and array item, at any depth and in every branch of a union. */
function* paths(s: Schema, at: Key[] = []): Generator<[Key[], Schema]> {
  for (const b of s.anyOf ?? []) yield* paths(b, at);
  const next: [Key, Schema][] =
    s.type === "array" ? [[0, s.items!]] : Object.entries(s.properties ?? {});
  for (const [k, x] of next) {
    yield [[...at, k], x];
    yield* paths(x, [...at, k]);
  }
}
test("every tool accepts exactly what tools/list publishes, at every depth", async () => {
  const { result } = await (
    await mcp(
      api,
      p,
      { jsonrpc: "2.0", method: "tools/list" },
      { toolset: "full" },
    )
  ).json();
  // Every type and enum the schemas publish, with each bound and the value either side of it.
  const pool: unknown[] = [
    true,
    false,
    "",
    " ",
    "!bad",
    "x",
    "a b",
    ".",
    "..",
    "1",
    "true",
    "open",
    "x".repeat(65),
    "x".repeat(129),
    "x".repeat(201),
    "x".repeat(1025),
  ];
  pool.push(
    "named",
    "exchange",
    "fact",
    "viewed",
    "exact",
    "user",
    "tool",
    "scan",
  );
  pool.push(0, 1, 2, 3, 4, 5, 6, 20, 21, 50, 51, 100, 101, 200, 201);
  pool.push(499, 500, 4000, 4001, 32000, 32001, 36500, 36501);
  pool.push(-1, 1.5, [], ["a"], [1], {});
  const names = result.tools.map((t: { name: string }) => t.name);
  expect(names).toEqual(
    expect.arrayContaining([
      "spiegel_list_sessions",
      "spiegel_search_sessions",
      "spiegel_get_session",
      "spiegel_append_session",
    ]),
  );
  for (const tool of result.tools as { name: string; inputSchema: Schema }[]) {
    // spiegel_observe is a union of { undo } and { scope, body }; tested explicitly in events.test.ts.
    if (tool.name === "spiegel_observe") continue;
    const s = tool.inputSchema;
    expect(fits(s, sample(s))).toBe(true);
    for (const [path, leaf] of paths(s)) {
      const key = String(path.at(-1));
      for (const value of pool) {
        // Timestamps are published as strings and IDs as integers for simple clients;
        // numbers and digit strings stay accepted.
        if (
          (["referenceTime", "after", "before", "createdAt"].includes(key) &&
            typeof value === "number") ||
          (leaf.type === "integer" && value === "1")
        )
          continue;
        const args = place(s, path, value) as Record<string, unknown>;
        const name = tool.name.slice(8);
        // Page operations consult real scope grants, path availability and
        // revisions after parsing. Compare their actual parser to discovery
        // here. wiki.test.ts exercises calls against an authenticated store.
        const ok = Object.hasOwn(pageInputs, name)
          ? pageInputs[name as keyof typeof pageInputs].safeParse(args).success
          : await call(name, args).then(
              async (r) => !(await r.json()).result?.isError,
              () => false,
            );
        expect([tool.name, path, value, ok]).toEqual([
          tool.name,
          path,
          value,
          fits(s, args),
        ]);
      }
    }
  }
});
test("session tools pass their arguments on and need the matching grant", async () => {
  expect(
    await text(
      call("get_session", {
        sessionId: "chat.1",
        afterSeq: 2,
        limit: null,
        scope: ["s"],
      }),
    ),
  ).toContain('{"id":"chat.1","opts":{"scope":["s"],"afterSeq":2}}');
  const searched = await text(
    call("search_sessions", {
      query: "deploy",
      role: "tool",
      after: 1700000000000,
      before: "2026-12-01",
      contextTurns: 0,
      sessionId: null,
    }),
  );
  expect(searched).toContain('"role":"tool"');
  expect(searched).toContain('"after":1700000000000');
  expect(searched).not.toContain("sessionId");
  const append = {
    scope: "s",
    sessionId: "chat.1",
    turnEnd: true,
    session: { document: false, chunking: "scan", metadata: { app: "cli" } },
    messages: [
      {
        id: "m1",
        role: "assistant",
        toolCalls: [{ name: "read_file", arguments: { path: "a.md" } }],
      },
      { id: "m2", role: "tool", content: "output", toolCallId: "c1" },
    ],
  };
  const appended = await text(call("append_session", append));
  expect(appended).toContain('"arguments":{"path":"a.md"}');
  expect(appended).toContain('"status":"proposed"');
  for (const bad of [
    { sessionId: "." },
    { sessionId: ".." },
    { sessionId: "a/b" },
    { sessionId: "x".repeat(129) },
    { messages: [{ id: "m1", role: "robot" }] },
    { messages: [{ role: "user", content: "no id" }] },
    { session: { chunking: "words" } },
    { session: { retentionDays: -1 } },
  ]) {
    const err = await (
      await call("append_session", { ...append, ...bad })
    ).json();
    expect(err.result.isError).toBe(true);
    expect(err.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  }
  const badLim = await (await call("list_sessions", { limit: 101 })).json();
  expect(badLim.result.isError).toBe(true);
  expect(badLim.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  const reader: Principal = {
    kind: "agent",
    ref: "agent",
    scopeKeys: ["s"],
    grants: ["read"],
  };
  const listed = await mcp(
    api,
    reader,
    {
      jsonrpc: "2.0",
      method: "tools/list",
    },
    { toolset: "full" },
  );
  const names = (await listed.json()).result.tools.map(
    (t: { name: string }) => t.name,
  );
  expect(names).toEqual(
    expect.arrayContaining([
      "spiegel_list_sessions",
      "spiegel_search_sessions",
      "spiegel_get_session",
    ]),
  );
  expect(names).not.toContain("spiegel_append_session");
  const denied = await (await call("append_session", append, reader)).json();
  expect(denied.result.isError).toBe(true);
  expect(denied.result.content[0].text).toMatch(/^FORBIDDEN:/);
  expect(await text(call("list_sessions", { limit: 100 }, reader))).toContain(
    '"limit":100',
  );
});
test("MCP reflect passes its options on and rejects out-of-range budgets", async () => {
  const res = await call("reflect", {
    query: "What changed in the deploy plan?",
    maxSubqueries: 3,
    maxTokens: 4000,
    synthesize: true,
    includeProfile: true,
    limit: 50,
    explain: null,
  });
  const text = (await res.json()).result.content[0].text;
  for (const part of [
    '"maxSubqueries":3',
    '"maxTokens":4000',
    '"synthesize":true',
    '"includeProfile":true',
    '"limit":50',
  ])
    expect(text).toContain(part);
  expect(text).not.toContain('"explain"');
  for (const bad of [
    { maxSubqueries: 4 },
    { maxTokens: 499 },
    { limit: 51 },
    { query: 1 },
  ]) {
    const err = await (await call("reflect", { query: "q", ...bad })).json();
    expect(err.result.isError).toBe(true);
    expect(err.result.content[0].text).toMatch(/^INVALID_INPUT:/);
  }
  const reader = await mcp(
    api,
    { kind: "agent", ref: "agent", scopeKeys: ["s"], grants: ["read"] },
    { jsonrpc: "2.0", method: "tools/list" },
    { toolset: "full" },
  );
  expect(
    (await reader.json()).result.tools.map((t: { name: string }) => t.name),
  ).toContain("spiegel_reflect");
});
test("MCP published schemas match real SQLite-backed core boundaries", async () => {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const realApi = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
  });
  const owner: Principal = { kind: "owner", ref: "owner", scopeKeys: ["s"] };
  const listed = (await (
    await mcp(
      realApi,
      owner,
      { jsonrpc: "2.0", method: "tools/list" },
      { toolset: "full" },
    )
  ).json()) as {
    result: { tools: { name: string; inputSchema: Schema }[] };
  };
  const schemaOf = (name: string) =>
    listed.result.tools.find((t) => t.name === name)!.inputSchema;
  const appendSchema = schemaOf("spiegel_append_session");
  const searchSchema = schemaOf("spiegel_search_sessions");
  const recallSchema = schemaOf("spiegel_recall");
  const reflectSchema = schemaOf("spiegel_reflect");
  expect(appendSchema.properties!.messages).toMatchObject({
    type: "array",
    minItems: 1,
    maxItems: 100,
  });
  expect(searchSchema.properties!.query).toMatchObject({
    type: "string",
    minLength: 1,
    maxLength: 1024,
    pattern: "\\S",
  });
  expect(recallSchema.properties!.query).toMatchObject({
    type: "string",
    maxLength: 1024,
  });
  expect(reflectSchema.properties!.query).toMatchObject({
    type: "string",
    maxLength: 1024,
  });
  const invoke = (name: string, args: Record<string, unknown>) =>
    mcp(realApi, owner, {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name, arguments: args },
    });
  const emptyAppend = { scope: "s", sessionId: "chat.1", messages: [] };
  expect(fits(appendSchema, emptyAppend)).toBe(false);
  expect(
    (await (await invoke("spiegel_append_session", emptyAppend)).json()).result,
  ).toMatchObject({ isError: true });
  const overAppend = {
    scope: "s",
    sessionId: "chat.1",
    messages: Array.from({ length: 101 }, (_, i) => ({
      id: "m" + i,
      role: "user",
      content: "hi",
    })),
  };
  expect(fits(appendSchema, overAppend)).toBe(false);
  expect(
    (await (await invoke("spiegel_append_session", overAppend)).json()).result,
  ).toMatchObject({ isError: true });
  for (const badQuery of ["", " ", "\t\n", "x".repeat(1025)]) {
    const args = { query: badQuery };
    expect(fits(searchSchema, args)).toBe(false);
    expect(
      (await (await invoke("spiegel_search_sessions", args)).json()).result,
    ).toMatchObject({ isError: true });
  }
  const okAppend = {
    scope: "s",
    sessionId: "chat.1",
    messages: [{ id: "m1", role: "user", content: "orchard release note" }],
  };
  expect(fits(appendSchema, okAppend)).toBe(true);
  expect(await text(invoke("spiegel_append_session", okAppend))).toContain(
    '"inserted":1',
  );
  const okSearch = { query: "orchard" };
  expect(fits(searchSchema, okSearch)).toBe(true);
  expect(await text(invoke("spiegel_search_sessions", okSearch))).toContain(
    '"sessionId":"chat.1"',
  );
  // recall and reflect abstain on whitespace queries (core behavior) and reject >1024 chars.
  for (const toolName of ["spiegel_recall", "spiegel_reflect"] as const) {
    const toolSchema = schemaOf(toolName);
    expect(fits(toolSchema, { query: " " })).toBe(true);
    expect(await text(invoke(toolName, { query: " " }))).toContain(
      '"abstained":"no_candidates"',
    );
    expect(fits(toolSchema, { query: "x".repeat(1025) })).toBe(false);
    expect(
      (await (await invoke(toolName, { query: "x".repeat(1025) })).json())
        .result,
    ).toMatchObject({ isError: true });
  }
  const acceptedQueries = [
    "a".repeat(1024),
    "あ".repeat(341),
    "あ".repeat(342),
    "あ".repeat(1024),
    "𠮷".repeat(512),
  ];
  const rejectedQueries = [
    "a".repeat(1025),
    "あ".repeat(1025),
    "𠮷".repeat(513),
  ];
  for (const toolName of [
    "spiegel_search_sessions",
    "spiegel_recall",
    "spiegel_reflect",
  ] as const) {
    const toolSchema = schemaOf(toolName);
    for (const query of acceptedQueries) {
      expect(fits(toolSchema, { query })).toBe(true);
      const res = await invoke(toolName, { query });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result: { content: { text: string }[] };
      };
      expect(typeof body.result.content[0].text).toBe("string");
    }
    for (const query of rejectedQueries) {
      expect(fits(toolSchema, { query })).toBe(false);
      expect(
        (await (await invoke(toolName, { query })).json()).result,
      ).toMatchObject({
        isError: true,
      });
    }
  }
});

test("MCP write tools whitelist published fields and strip undocumented options (AA4)", async () => {
  const autoCall = (name: string, args: Record<string, unknown>) =>
    mcp(
      api,
      p,
      {
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "spiegel_" + name, arguments: args },
      },
      { autoApprove: true },
    );

  const retText = await text(
    autoCall("retain", {
      scope: "s",
      body: "whitelisted body",
      title: "t",
      supersedes: [{ id: 1, version: 2, extra: "drop" }],
      confirmPrivacy: true,
      extractFacts: true,
      chunk: "none",
      status: "approved",
      source: { ref: "doc-1", seq: 0, extra: "drop" },
    }),
  );
  const { ignored, ...stored } = JSON.parse(
    retText.slice(
      retText.indexOf("<memory>") + 8,
      retText.lastIndexOf("</memory>"),
    ),
  ) as Record<string, unknown>;
  const retInput = JSON.stringify(stored);
  expect(retInput).toContain('"body":"whitelisted body"');
  expect(retInput).toContain('"ref":"doc-1"');
  expect(retInput).toContain('"supersedes":[{"id":1,"version":2}]');
  expect(retInput).not.toMatch(
    /confirmPrivacy|extractFacts|chunk|extra|"status":"approved"/,
  );
  expect(ignored).toEqual(
    expect.arrayContaining([
      "confirmPrivacy",
      "extractFacts",
      "chunk",
      "status",
    ]),
  );

  const retProposed = await text(
    autoCall("retain", {
      scope: "s",
      body: "keep proposed",
      status: "proposed",
    }),
  );
  expect(retProposed).toContain('"status":"proposed"');

  const appText = await text(
    autoCall("append_session", {
      scope: "s",
      sessionId: "sess-1",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "hi",
          extraMsg: "drop",
          toolCalls: [{ name: "fn", extraTc: "drop" }],
        },
      ],
      turnEnd: true,
      session: { document: true, extraSess: "drop" },
      extraTop: true,
      status: "approved",
    }),
  );
  expect(appText).toContain('"sessionId":"sess-1"');
  expect(appText).not.toMatch(
    /extraMsg|extraTc|extraSess|extraTop|"status":"approved"/,
  );

  const appProposed = await text(
    autoCall("append_session", {
      scope: "s",
      sessionId: "sess-1",
      messages: [{ id: "m2", role: "user", content: "hi" }],
      status: "proposed",
    }),
  );
  expect(appProposed).toContain('"status":"proposed"');

  const distText = await text(
    autoCall("distill", {
      scope: "s",
      transcript: [{ role: "user", content: "decision", extraLine: "drop" }],
      maxWindows: 2,
      propose: true,
      source: { ref: "chat-1", seq: 3, extraSrc: "drop" },
      extraTop: true,
    }),
  );
  expect(distText).toContain('"ref":"chat-1"');
  expect(distText).not.toMatch(/extraLine|extraSrc|extraTop|"seq"/);
});
