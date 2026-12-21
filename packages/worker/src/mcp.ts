import {
  check,
  boundary,
  quote,
  can,
  type Principal,
  type Spiegel,
  type RetainInput,
  type RecallRequest,
  type BriefRequest,
} from "@natsumeaurlia/spiegel-core";
const string = { type: "string" },
  integer = { type: "integer" },
  strings = { type: "array", items: string };
const definitions: Record<string, [object, string[]]> = {
  recall: [
    {
      query: string,
      referenceTime: string,
      timeZone: string,
      scope: strings,
      filter: { type: "object" },
      limit: integer,
      explain: { type: "boolean" },
      focus: string,
      audience: strings,
    },
    ["query"],
  ],
  retain: [
    {
      scope: string,
      body: string,
      title: string,
      kind: string,
      tags: strings,
      canonicalName: string,
      aliases: strings,
      source: { type: "object" },
    },
    ["scope", "body"],
  ],
  brief: [
    { scope: strings, topic: string, tokens: integer, audience: strings },
    [],
  ],
  get_memory: [{ id: integer }, ["id"]],
  report_use: [
    {
      ids: { type: "array", items: integer },
      event: { enum: ["viewed", "used"] },
    },
    ["ids", "event"],
  ],
  list_skills: [{ scope: strings }, []],
  get_skill: [{ id: integer, version: integer }, ["id"]],
};
const tools = Object.entries(definitions).map(
  ([name, [properties, required]]) => ({
    name: "spiegel_" + name,
    description: name.replaceAll("_", " ") + " in authorized scopes",
    inputSchema: { type: "object", properties, required },
  }),
);
export async function mcp(
  api: Spiegel,
  p: Principal,
  b: {
    jsonrpc: string;
    id?: number | string;
    method: string;
    params?: {
      protocolVersion?: string;
      name?: string;
      arguments?: Record<string, unknown>;
    };
  },
) {
  const base = { jsonrpc: "2.0", id: b.id ?? null },
    ok = (result: unknown) => Response.json({ ...base, result }),
    error = (code: number, message: string) =>
      Response.json({ ...base, error: { code, message } });
  if (b.jsonrpc !== "2.0" || typeof b.method !== "string")
    return error(-32600, "Invalid Request");
  if (b.method.startsWith("notifications/"))
    return new Response(null, { status: 202 });
  if (b.method === "initialize") {
    const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
    const v = b.params?.protocolVersion ?? "";
    return ok({
      protocolVersion: versions.includes(v) ? v : versions[0],
      capabilities: { tools: {} },
      serverInfo: { name: "spiegel", version: "0.1.0" },
    });
  }
  if (b.method === "ping") return ok({});
  if (b.method === "tools/list")
    return ok({
      tools: tools.filter((t) =>
        can(p, t.name === "spiegel_retain" ? "write" : "read"),
      ),
    });
  if (b.method !== "tools/call") return error(-32601, "Method not found");
  const name = b.params?.name,
    args = b.params?.arguments ?? {};
  check(can(p, name === "spiegel_retain" ? "write" : "read"), "FORBIDDEN");
  let value;
  switch (name) {
    case "spiegel_recall":
      value = await api.recall(p, args as unknown as RecallRequest);
      break;
    case "spiegel_retain":
      // An MCP client acts for the token holder unattended, so its writes wait for review even with an owner token.
      value = await api.retain(p, {
        ...(args as unknown as RetainInput),
        status: "proposed",
      });
      break;
    case "spiegel_brief":
      value = await api.brief(p, args as BriefRequest);
      break;
    case "spiegel_get_memory":
      value = await api.get(p, Number(args.id));
      break;
    case "spiegel_report_use":
      await api.reportUse(
        p,
        args as { ids: number[]; event: "viewed" | "used" },
      );
      value = { ok: true };
      break;
    case "spiegel_list_skills":
      value = await api.skills.list(p, args);
      break;
    case "spiegel_get_skill":
      value = await api.skills.get(
        p,
        Number(args.id),
        args.version ? Number(args.version) : undefined,
      );
      break;
    default:
      return error(-32602, "Unknown tool");
  }
  return ok({
    content: [
      { type: "text", text: boundary + "\n" + quote(JSON.stringify(value)) },
    ],
  });
}
