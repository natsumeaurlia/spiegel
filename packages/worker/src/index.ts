import { WorkerEntrypoint } from "cloudflare:workers";
import {
  sql,
  stmt,
  read,
  write,
  check,
  can,
  internal,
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
import {
  setup,
  initialized,
  verifyToken,
  issue,
  revoke,
  session as signIn,
  signOut,
  pruneSessions,
  audit,
} from "./auth";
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
const json = (
  value: unknown,
  headers: Record<string, string> = {},
  status = 200,
) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
function failure(err: unknown, headers?: Record<string, string>) {
  const reason = err instanceof Error ? err.message : "";
  const code = Object.hasOwn(codes, reason) ? reason : "INTERNAL_ERROR";
  return json({ error: { code, message: code } }, headers, codes[code] ?? 500);
}
const cookie = (value: string, age: number) => ({
  "Set-Cookie": `spiegel=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`,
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
  const sent = r.headers.get("Cookie")?.match(/(?:^|;\s*)spiegel=([^;]+)/)?.[1];
  const value =
    bearer ??
    (session && method === "POST" ? b.token : path === "/mcp" ? "" : sent);
  if (!bearer && method !== "GET" && (!session || method !== "POST"))
    check(
      origin === u.origin && r.headers.get("X-Spiegel") === "1",
      "FORBIDDEN",
    );
  const verify = () =>
    verifyToken(db, typeof value === "string" ? value : "", ip);
  if (session && method === "DELETE") {
    // The cookie holds its own short-lived token, so signing out revokes it without touching the pasted one. A cookie that no longer verifies is cleared all the same.
    try {
      await verify();
      if (sent) await signOut(db, sent);
    } catch (error) {
      return failure(error, cookie("", 0));
    }
    return json({ ok: true }, cookie("", 0));
  }
  const p = await verify();
  if (session && method === "POST")
    return json({ ok: true }, cookie(await signIn(db, p.tokenId), 43200));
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
      // retain() stored the held candidate, so the caller gets its ID to review or forget it.
      if (result.privacy_state === "held" && !b.confirmPrivacy)
        return Response.json(
          {
            error: { code: "PRIVACY_HOLD", message: "PRIVACY_HOLD" },
            memory: result,
          },
          { status: 409, headers: { "Cache-Control": "no-store" } },
        );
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
    case "GET /api/settings/terms":
      admin();
      return json(
        await read(
          db,
          stmt(
            "terms.list",
            sql`SELECT term,kind FROM sp_private_terms ORDER BY kind,term LIMIT 4096`,
          ),
        ),
      );
    case "PUT /api/settings/terms": {
      admin();
      // Same limits as the privacy policy reads: 4096 terms of up to 64 characters.
      const list = (x: unknown = []) => {
        check(
          Array.isArray(x) &&
            x.every((t) => typeof t === "string" && t.trim() && t.length <= 64),
        );
        return JSON.stringify((x as string[]).map((t) => t.trim()));
      };
      const names = list(b.names),
        terms = list(b.private);
      check((b.names?.length ?? 0) + (b.private?.length ?? 0) <= 4096);
      await db.batch([
        stmt("terms.clear", sql`DELETE FROM sp_private_terms`),
        stmt(
          "terms.names",
          sql`INSERT OR IGNORE INTO sp_private_terms(term,kind) SELECT value,'name' FROM json_each(${names})`,
        ),
        stmt(
          "terms.private",
          sql`INSERT OR IGNORE INTO sp_private_terms(term,kind) SELECT value,'private' FROM json_each(${terms})`,
        ),
        audit(p.ref, "settings.terms", ""),
      ]);
      return json({ ok: true });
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
            sql`SELECT id,label,scope_keys,grants,expires_at,revoked_at,created_at FROM sp_tokens WHERE label<>'dashboard' ORDER BY id DESC LIMIT 100`,
          ),
        ),
      );
    case "POST /api/tokens":
      admin();
      return json(await issue(db, p, b));
    case "DELETE /api/tokens/:id":
      admin();
      return json(await revoke(db, p, id));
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
      const sources = await read<{
        memory_id: number;
        source_type: string;
        source_ref: string;
        source_version: string | null;
        visibility_key: string | null;
      }>(
        db,
        stmt(
          "export.sources",
          sql`SELECT memory_id,source_type,source_ref,source_version,visibility_key FROM sp_memory_sources WHERE memory_id IN (SELECT value FROM json_each(${JSON.stringify(page.items.map((m) => m.id))}))`,
        ),
      );
      // A line can carry one source, and import sets is_internal by the scope name. Memories that
      // need more (held text, several sources, an internal flag set by a source change) are counted, not widened.
      const items = page.items.filter(
        (m) =>
          m.privacy_state !== "held" &&
          sources.filter((x) => x.memory_id === m.id).length <= 1 &&
          m.is_internal === internal(m.scope),
      );
      await write(db, audit(p.ref, "export", items.length));
      return new Response(
        items
          .map((m) => {
            const s = sources.find((x) => x.memory_id === m.id);
            return (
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
                internal: m.is_internal,
                // The source keeps its visibility key, so an import stays as narrow as the original.
                source: s && {
                  ref: s.source_ref,
                  seq: m.source_seq ?? undefined,
                  type: s.source_type,
                  version: s.source_version ?? undefined,
                  visibilityKey: s.visibility_key,
                },
                idempotencyKey: "export:" + m.id + ":" + m.version,
              }) + "\n"
            );
          })
          .join(""),
        {
          headers: {
            "Content-Type": "application/x-ndjson",
            "Cache-Control": "no-store",
            "X-Next-Cursor": page.next_cursor ?? "",
            "X-Skipped": String(page.items.length - items.length),
          },
        },
      );
    }
    case "POST /api/import": {
      admin();
      check(Array.isArray(b) && b.length <= 100);
      // All rows are validated before any is saved. A failure part way still writes the saved count to the audit log.
      const rows = (b as unknown[]).map((x) => {
        check(!!x && typeof x === "object" && !Array.isArray(x));
        const { internal: flag, ...i } = x as RetainInput & {
          internal?: unknown;
        };
        check(
          typeof i.scope === "string" &&
            typeof i.body === "string" &&
            (flag === undefined || flag === internal(i.scope)),
        );
        return i;
      });
      const results = [];
      try {
        for (const i of rows) results.push(await api.retain(p, i));
      } finally {
        await write(db, audit(p.ref, "import", results.length));
      }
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
      return failure(err);
    }
  },
  async scheduled(controller: { cron: string }, e: Env) {
    const { api, db } = await open(e);
    if (controller.cron === "0 18 * * *") await api.jobs.nightly();
    else {
      const results = await Promise.allSettled([
        api.jobs.queue(),
        write(db, pruneSessions()),
      ]);
      const errors = results.flatMap((r, i) =>
        r.status === "rejected"
          ? [
              {
                task: i === 0 ? "queue" : "pruneSessions",
                reason: r.reason,
              },
            ]
          : [],
      );
      for (const err of errors)
        console.error("scheduled task failed:", err.task, err.reason);
      if (errors.length) throw errors[0].reason;
    }
  },
};
function claim(p: PrincipalClaim): Principal {
  check(
    ["owner", "member", "agent", "link"].includes(p.kind) &&
      typeof p.ref === "string" &&
      Array.isArray(p.scopeKeys) &&
      p.scopeKeys.every((k) => typeof k === "string" && !k.startsWith("!")) &&
      Array.isArray(p.grants) &&
      p.grants.every((g) => typeof g === "string"),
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
    check(typeof ref === "string");
    await (await open(this.env)).api.protect.principal(ref, a);
  }
  async forgetSource(ref: string) {
    check(typeof ref === "string" && ref.length > 0);
    const { db } = await open(this.env);
    const [r] = await db.batch([
      stmt("rpc.forget", sql`DELETE FROM sp_memories WHERE source_ref=${ref}`),
      audit("host", "memory.forget", ref),
    ]);
    return { removed: r.changes };
  }
}
