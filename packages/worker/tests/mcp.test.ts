import { test, expect } from "bun:test";
import type { Principal, Spiegel } from "@natsumeaurlia/spiegel-core";
import { mcp } from "../src/mcp";
const p: Principal = { kind: "owner", ref: "owner", scopeKeys: ["s"] };
const echo = async (_: Principal, input: unknown) => input;
const api = {
  recall: echo,
  retain: echo,
  brief: echo,
  skills: { list: echo, get: echo },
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
  expect(props("spiegel_recall").limit).toMatchObject({
    minimum: 1,
    maximum: 20,
  });
  expect(props("spiegel_recall").fill.type).toBe("boolean");
  expect(props("spiegel_get_skill").id.minimum).toBe(1);
});
test("MCP accepts boolean or integer fill and omits null fill", async () => {
  for (const fill of [true, false, 5, null]) {
    const res = await call("recall", { query: "q", fill });
    const text = (await res.json()).result.content[0].text;
    if (fill === null) expect(text).not.toContain('"fill"');
    else expect(text).toContain(`"fill":${JSON.stringify(fill)}`);
  }
  await expect(call("recall", { query: "q", fill: 25 })).rejects.toThrow(
    "INVALID_INPUT",
  );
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
