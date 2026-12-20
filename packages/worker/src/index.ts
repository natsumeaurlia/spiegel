import { WorkerEntrypoint } from "cloudflare:workers";
import {
  sql,
  stmt,
  read,
  write,
  check,
  can,
  ensureSchema,
  hash,
  type PrincipalClaim,
  type SpiegelRpcStub,
  type RetainInput,
  type RecallRequest,
  type BriefRequest,
  type SourceChange,
  type MemoryKind,
  type MemoryStatus,
  type ListRequest,
  type Principal,
  type Settings,
} from "@natsumeaurlia/spiegel-core";
import { service, type Env } from "./ports";
import { setup, initialized, verifyToken, issue, revoke } from "./auth";
import { mcp } from "./mcp";
const versions = new WeakMap<Env["DB"], Promise<void>>();
async function open(e: Env) {
  const ctx = service(e);
  let init = versions.get(e.DB);
  if (!init) {
    init = ensureSchema(ctx.db);
    versions.set(e.DB, init);
  }
  try {
    await init;
  } catch (error) {
    versions.delete(e.DB);
    throw error;
  }
  return ctx;
}
const codes: Record<string, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRIVACY_HOLD: 409,
  INJECTION_REVIEW: 409,
  GONE: 410,
  RATE_LIMIT: 429,
  INVALID_INPUT: 400,
  TOO_LARGE: 413,
  UNSUPPORTED: 415,
};
const json = (value: unknown, headers: Record<string, string> = {}) =>
  Response.json(value, {
    headers: { "Cache-Control": "no-store", ...headers },
  });
function valid(value: unknown, depth = 0) {
  check(depth <= 12);
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      check(
        !["sql", "binds", "__proto__", "prototype", "constructor"].includes(k),
      );
      valid(v, depth + 1);
    }
  }
}
async function input(r: Request) {
  if (["GET", "HEAD", "DELETE"].includes(r.method) || !r.body) return {};
  const type = r.headers.get("content-type")?.split(";")[0]?.trim();
  const lines =
    new URL(r.url).pathname === "/api/import" &&
    ["application/x-ndjson", "application/jsonl"].includes(type ?? "");
  check(type === "application/json" || lines, "UNSUPPORTED");
  const reader = r.body.getReader(),
    decoder = new TextDecoder();
  let size = 0,
    text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.length;
    check(size <= 262144, "TOO_LARGE");
    text += decoder.decode(chunk.value, { stream: true });
  }
  let value;
  try {
    text += decoder.decode();
    value = lines
      ? text
          .split(/\r?\n/)
          .filter((s) => s.trim())
          .map((s) => JSON.parse(s))
      : JSON.parse(text);
  } catch {
    throw Error("INVALID_INPUT");
  }
  check(value && typeof value === "object");
  valid(value);
  return value;
}
const paths = [
  "/api/memories/:id",
  "/api/memories/:id/revisions",
  "/api/edges/:id/decision",
  "/api/proposals/:id/decision",
  "/api/skills/:id",
  "/api/skills/:id/decision",
  "/api/skills/:id/report",
  "/api/tokens/:id",
].map((pathname) => ({ pathname, pattern: new URLPattern({ pathname }) }));
async function route(r: Request, e: Env) {
  const u = new URL(r.url),
    path = u.pathname,
    method = r.method,
    origin = r.headers.get("origin");
  if (path !== "/mcp" && !path.startsWith("/api/")) return e.ASSETS.fetch(r);
  if (origin && origin !== u.origin) throw Error("FORBIDDEN");
  if (path === "/mcp" && method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const { db, api } = await open(e),
    b = await input(r),
    args = u.searchParams;
  const ip = await hash("ip:" + (r.headers.get("cf-connecting-ip") ?? "local"));
  if (path === "/api/status" && method === "GET")
    return json({ setup: await initialized(db), version: "0.1.0" });
  if (
    ["/api/setup", "/api/setup/recover", "/api/recover"].includes(path) &&
    method === "POST"
  )
    return json(
      await setup(db, e.SETUP_TOKEN, b.setup_token, path !== "/api/setup", ip),
    );
  const session = path === "/api/session",
    bearer = r.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  const cookie = r.headers
    .get("Cookie")
    ?.match(/(?:^|;\s*)spiegel=([^;]+)/)?.[1];
  const value =
    bearer ??
    (session && method === "POST" ? b.token : path === "/mcp" ? "" : cookie);
  if (!bearer && method !== "GET" && (!session || method !== "POST"))
    check(
      origin === u.origin && r.headers.get("X-Spiegel") === "1",
      "FORBIDDEN",
    );
  const p = await verifyToken(db, typeof value === "string" ? value : "", ip);
  if (session && ["POST", "DELETE"].includes(method))
    return json(
      { ok: true },
      {
        "Set-Cookie": `spiegel=${method === "POST" ? value : ""}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${method === "POST" ? 43200 : 0}`,
      },
    );
  if (path === "/mcp") {
    const version = r.headers.get("MCP-Protocol-Version");
    check(
      !version || ["2025-11-25", "2025-06-18", "2025-03-26"].includes(version),
    );
    return mcp(api, p, b);
  }
  const matched = paths.find((x) => x.pattern.test(u.href));
  const id = Number(matched?.pattern.exec(u.href)?.pathname.groups.id);
  if (matched) check(Number.isSafeInteger(id) && id > 0);
  const key = method + " " + (matched?.pathname ?? path);
  const scope = args.has("scope") ? args.getAll("scope") : undefined;
  const limit = args.has("limit") ? Number(args.get("limit")) : undefined;
  const cursor = args.get("cursor") ?? undefined;
  const admin = () => check(can(p, "admin"), "FORBIDDEN");
  const grant =
    method === "GET" ||
    ["/api/brief", "/api/recall", "/api/usage"].includes(path)
      ? "read"
      : "write";
  check(can(p, grant), "FORBIDDEN");
  switch (key) {
    case "POST /api/retain": {
      const result = await api.retain(p, b);
      if (result.privacy_state === "held" && !b.confirmPrivacy)
        throw Error("PRIVACY_HOLD");
      return json(result);
    }
    case "POST /api/recall":
      return json(await api.recall(p, b));
    case "POST /api/brief":
      return json(await api.brief(p, b));
    case "GET /api/memories": {
      const req: ListRequest = {
        scope,
        limit,
        cursor,
        kind: (args.get("kind") ?? undefined) as MemoryKind | undefined,
        status: (args.get("status") ?? undefined) as MemoryStatus | undefined,
      };
      return json(await api.list(p, req));
    }
    case "GET /api/memories/:id": {
      const m = await api.get(p, id);
      check(m, "NOT_FOUND");
      return json(m);
    }
    case "GET /api/memories/:id/revisions":
      return json(await api.revisions(p, id));
    case "PATCH /api/memories/:id":
      return json(
        b.action
          ? await api.decide(p, id, b.action, b)
          : await api.revise(p, id, b),
      );
    case "DELETE /api/memories/:id":
      return json(await api.forget(p, { id }));
    case "GET /api/tags":
      return json(
        await api.tags(p, {
          key: args.get("key") ?? undefined,
          q: args.get("q") ?? undefined,
          limit,
        }),
      );
    case "GET /api/graph":
      return json(
        await api.graph(p, {
          scope,
          limit,
          center: Number(args.get("center")) || undefined,
          relations: args.has("relation") ? args.getAll("relation") : undefined,
        }),
      );
    case "GET /api/review":
      check(can(p, "write"), "FORBIDDEN");
      return json(await api.review(p, { scope, cursor, limit }));
    case "POST /api/edges/:id/decision":
      await api.decideEdge(p, id, b.action);
      return json({ ok: true });
    case "POST /api/proposals/:id/decision":
      return json(await api.decideProposal(p, id, b.action));
    case "GET /api/skills":
      return json(await api.skills.list(p, { scope }));
    case "POST /api/skills":
      return json(await api.skills.propose(p, b));
    case "GET /api/skills/:id":
      return json(
        await api.skills.get(p, id, Number(args.get("version")) || undefined),
      );
    case "POST /api/skills/:id/decision":
      return json(await api.skills.decide(p, id, b.version, b.action));
    case "POST /api/skills/:id/report":
      await api.skills.report(p, id, b.version, b.outcome);
      return json({ ok: true });
    case "POST /api/usage":
      await api.reportUse(p, b);
      return json({ ok: true });
    case "GET /api/stats":
      return json(await api.admin.stats(p, Number(args.get("days") ?? 7)));
    case "GET /api/health":
      return json(await api.admin.health(p));
    case "GET /api/dreaming":
      admin();
      return json({
        state: (
          await read(
            db,
            stmt(
              "night.status",
              sql`SELECT * FROM sp_consolidation_state WHERE id=1 LIMIT 1`,
            ),
          )
        )[0],
        cards: (await api.list(p, { scope, kind: "card" })).items,
      });
    case "POST /api/dream":
      admin();
      return json(await api.jobs.nightly());
    case "GET /api/settings": {
      const summary = await api.admin.overview(p);
      return json({
        settings: await api.admin.settings(p),
        ...summary,
        bindings: {
          ...summary.bindings,
          SETUP_TOKEN: e.SETUP_TOKEN ? "ok" : "missing",
          ASSETS: e.ASSETS ? "ok" : "missing",
        },
      });
    }
    case "PATCH /api/settings":
      return json(await api.admin.updateSettings(p, b as Partial<Settings>));
    case "GET /api/tokens":
      admin();
      return json(
        await read(
          db,
          stmt(
            "tokens.list",
            sql`SELECT id,label,scope_keys,grants,expires_at,revoked_at,created_at FROM sp_tokens ORDER BY id DESC LIMIT 100`,
          ),
        ),
      );
    case "POST /api/tokens":
      admin();
      return json(await issue(db, p, b));
    case "DELETE /api/tokens/:id":
      admin();
      return json(await revoke(db, id));
    case "POST /api/sync":
      admin();
      return json(
        b.what
          ? await api.admin.backfill(p, b.what, b)
          : await api.admin.processNow(p, b),
      );
    case "GET /api/export": {
      admin();
      const page = await api.list(p, { scope, cursor, limit: 100 });
      return new Response(
        page.items
          .filter((x) => x.privacy_state !== "held")
          .map(
            (m) =>
              JSON.stringify({
                scope: m.scope,
                title: m.title,
                body: m.body,
                kind: m.kind,
                tags: m.tags,
                aliases: m.aliases,
                canonicalName: m.canonical_name ?? undefined,
                occurred: { start: m.occurred_start, end: m.occurred_end },
                mentionedAt: m.mentioned_at,
                valid: { from: m.valid_from, until: m.valid_until },
                lifecycle:
                  m.lifecycle === "superseded" ? "historical" : m.lifecycle,
                idempotencyKey: "export:" + m.id + ":" + m.version,
              }) + "\n",
          )
          .join(""),
        {
          headers: {
            "Content-Type": "application/x-ndjson",
            "Cache-Control": "no-store",
            "X-Next-Cursor": page.next_cursor ?? "",
          },
        },
      );
    }
    case "POST /api/import": {
      admin();
      check(Array.isArray(b) && b.length <= 100);
      const results = [];
      for (const i of b) results.push(await api.retain(p, i));
      return json(results);
    }
    default:
      throw Error("NOT_FOUND");
  }
}
export default {
  async fetch(r: Request, e: Env) {
    try {
      const response = await route(r, e);
      if (new URL(r.url).pathname === "/mcp")
        response.headers.set("Cache-Control", "no-store");
      return response;
    } catch (err) {
      const reason = err instanceof Error ? err.message : "";
      const code = Object.hasOwn(codes, reason) ? reason : "INTERNAL_ERROR";
      return Response.json(
        { error: { code, message: code } },
        {
          status: codes[code] ?? 500,
          headers: { "Cache-Control": "no-store" },
        },
      );
    }
  },
  async scheduled(controller: { cron: string }, e: Env) {
    const { api } = await open(e);
    if (controller.cron === "0 18 * * *") await api.jobs.nightly();
    else await api.jobs.queue();
  },
};
function claim(p: PrincipalClaim): Principal {
  check(
    ["owner", "member", "agent", "link"].includes(p.kind) &&
      Array.isArray(p.scopeKeys) &&
      p.scopeKeys.every((k) => typeof k === "string" && !k.startsWith("!")),
    "FORBIDDEN",
  );
  return p;
}
export class SpiegelRpc
  extends WorkerEntrypoint<Env>
  implements SpiegelRpcStub
{
  async retain(p: PrincipalClaim, i: RetainInput) {
    valid(i);
    return (await open(this.env)).api.retain(claim(p), i);
  }
  async recall(p: PrincipalClaim, i: RecallRequest) {
    valid(i);
    return (await open(this.env)).api.recall(claim(p), i);
  }
  async brief(p: PrincipalClaim, i: BriefRequest) {
    valid(i);
    return (await open(this.env)).api.brief(claim(p), i);
  }
  async protectSource(c: SourceChange) {
    valid(c);
    const { api, db } = await open(this.env);
    await db.batch(api.protect.source(c));
  }
  async protectPrincipal(ref: string, a: "suspend" | "resume") {
    await (await open(this.env)).api.protect.principal(ref, a);
  }
  async forgetSource(ref: string) {
    const { db } = await open(this.env);
    const r = await write(
      db,
      stmt("rpc.forget", sql`DELETE FROM sp_memories WHERE source_ref=${ref}`),
    );
    return { removed: r.changes };
  }
}
