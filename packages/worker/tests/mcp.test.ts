import { test, expect } from "bun:test";
import type { Principal, Spiegel } from "@natsumeaurlia/spiegel-core";
import { mcp } from "../src/mcp";
const p: Principal = { kind: "owner", ref: "owner", scopeKeys: ["s"] };
const echo = async (_: Principal, input: unknown) => input;
const api = {
  recall: echo,
  retain: echo,
  brief: echo,
  reflect: echo,
  skills: { list: echo, get: echo },
  decisions: { auditTrajectory: echo, distill: echo },
  get: echo,
} as unknown as Spiegel;
function call(name: string, args: Record<string, unknown>) {
  return mcp(api, p, {
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "spiegel_" + name, arguments: args },
  });
}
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
  for (const name of ["get_memory", "get_skill"])
    await expect(call(name, { id: null })).rejects.toThrow("INVALID_INPUT");
  await expect(call("recall", { query: null })).rejects.toThrow(
    "INVALID_INPUT",
  );
  await expect(
    call("brief", [] as unknown as Record<string, unknown>),
  ).rejects.toThrow("INVALID_INPUT");
});
test("MCP schemas omit unconstrained object flags and implementation limits", async () => {
  const { result } = await (
    await mcp(api, p, { jsonrpc: "2.0", method: "tools/list" })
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
});
test("MCP accepts boolean or counted fill, strict integer IDs and omits null options", async () => {
  for (const fill of [true, false, 5, 50, null]) {
    const res = await call("recall", { query: "q", fill });
    const text = (await res.json()).result.content[0].text;
    if (fill === null) expect(text).not.toContain('"fill"');
    else expect(text).toContain(`"fill":${JSON.stringify(fill)}`);
  }
  for (const fill of [0, 51, 1.5, "5"])
    await expect(call("recall", { query: "q", fill })).rejects.toThrow(
      "INVALID_INPUT",
    );
  for (const good of [1, "4"]) {
    const res = await call("get_memory", { id: good });
    expect((await res.json()).result.content[0].text).toContain(
      String(Number(good)),
    );
  }
  for (const bad of [true, [1], " 1 ", "1e0", "01", 0, -1, 1.5, null])
    await expect(call("get_memory", { id: bad })).rejects.toThrow(
      "INVALID_INPUT",
    );
  const okRetain = await call("retain", {
    scope: "s",
    body: "note",
    source: { ref: "s", version: "r7" },
  });
  expect((await okRetain.json()).result.content[0].text).toContain(
    '"version":"r7"',
  );
  await expect(
    call("retain", {
      scope: "s",
      body: "note",
      source: { ref: "s", version: 1 },
    }),
  ).rejects.toThrow("INVALID_INPUT");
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
  expect(omittedText).not.toContain('"frame"');
  expect(omittedText).not.toContain('"frameTokens"');
  await expect(
    call("recall", { query: "q", frameTokens: 4001 }),
  ).rejects.toThrow("INVALID_INPUT");
  await expect(call("recall", { query: "q", frameTokens: 0 })).rejects.toThrow(
    "INVALID_INPUT",
  );
});
test("MCP exposes audit_trajectory and distill with strict schemas", async () => {
  const { result } = await (
    await mcp(api, p, { jsonrpc: "2.0", method: "tools/list" })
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
  items?: Schema;
};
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
      return typeof v === "string";
    case "array":
      return Array.isArray(v) && v.every((x) => fits(s.items!, x));
    case "object":
      return !!v && typeof v === "object" && !Array.isArray(v);
  }
  return false;
}
test("recall and reflect accept exactly what tools/list publishes", async () => {
  const { result } = await (
    await mcp(api, p, { jsonrpc: "2.0", method: "tools/list" })
  ).json();
  // Every type the schemas publish, with each bound and the value either side of it.
  const pool: unknown[] = [true, false, "x", "open", "named", "1", "true"];
  pool.push(0, 1, 2, 3, 4, 20, 21, 50, 51, 499, 500, 4000, 4001, 32000, 32001);
  pool.push(-1, 1.5, [], ["a"], [1], {});
  for (const name of ["spiegel_recall", "spiegel_reflect"]) {
    const tool = result.tools.find((t: { name: string }) => t.name === name);
    expect(tool.inputSchema.required).toEqual(["query"]);
    for (const [key, schema] of Object.entries(
      tool.inputSchema.properties as Record<string, Schema>,
    ))
      for (const value of pool) {
        const ok = await call(name.slice(8), { query: "q", [key]: value }).then(
          () => true,
          () => false,
        );
        // Timestamps are published as strings for simple clients; numbers stay accepted.
        if (key === "referenceTime" && typeof value === "number") continue;
        expect([name, key, value, ok]).toEqual([
          name,
          key,
          value,
          fits(schema, value),
        ]);
      }
  }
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
  ])
    await expect(call("reflect", { query: "q", ...bad })).rejects.toThrow(
      "INVALID_INPUT",
    );
  const reader = await mcp(
    api,
    { kind: "agent", ref: "agent", scopeKeys: ["s"], grants: ["read"] },
    { jsonrpc: "2.0", method: "tools/list" },
  );
  expect(
    (await reader.json()).result.tools.map((t: { name: string }) => t.name),
  ).toContain("spiegel_reflect");
});
