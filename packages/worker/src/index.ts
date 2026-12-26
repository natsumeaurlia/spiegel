import { WorkerEntrypoint } from "cloudflare:workers";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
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
  ms,
  settings,
  store,
  validPrincipalRef,
  type PrincipalClaim,
  type SpiegelRpcStub,
  type RetainInput,
  type RetainResult,
  type RecallRequest,
  type BriefRequest,
  type UndoTarget,
  type SourceChange,
  type MemoryKind,
  type MemoryStatus,
  type Authority,
  type MediaAttachmentInput,
  type MediaMimeType,
  type MemoryExchange,
  type Principal,
  type Spiegel,
} from "@natsumeaurlia/spiegel-core";
import { service, type Env } from "./ports";
import {
  setup,
  initialized,
  verifyToken,
  addScope,
  issue,
  revoke,
  session as signIn,
  signOut,
  pruneSessions,
  audit,
} from "./auth";
import { wikiIndex, readWiki, saveWiki, compileWiki } from "./wiki";
import { bankEndpoint } from "./hindsight";
import { mcp, versions } from "./mcp";
import { handleEvents } from "./events";
const schemas = new WeakMap<Env["DB"], Promise<void>>();
async function open(e: Env, key: Env["DB"] = e.DB) {
  const ctx = service(e);
  let init = schemas.get(key);
  if (!init) {
    init = ensureSchema(ctx.db);
    schemas.set(key, init);
  }
  try {
    await init;
  } catch (error) {
    schemas.delete(key);
    throw error;
  }
  return ctx;
}
function countD1(rawDb: Env["DB"]) {
  let calls = 0;
  const native = new WeakMap<object, ReturnType<Env["DB"]["prepare"]>>();
  const wrapPrepared = (
    p: ReturnType<Env["DB"]["prepare"]>,
  ): ReturnType<Env["DB"]["prepare"]> => {
    const wrapped: ReturnType<Env["DB"]["prepare"]> = {
      bind(...v) {
        return wrapPrepared(p.bind(...v));
      },
      all() {
        calls++;
        return p.all();
      },
      run() {
        calls++;
        return p.run();
      },
    };
    native.set(wrapped, p);
    return wrapped;
  };
  const db: Env["DB"] = {
    prepare(s) {
      return wrapPrepared(rawDb.prepare(s));
    },
    batch(ss) {
      if (ss.length) calls++;
      return rawDb.batch(ss.map((s) => native.get(s) ?? s));
    },
  };
  return { db, calls: () => calls };
}
type P = Principal & { tokenId: number };
type App = {
  Bindings: Env;
  Variables: Awaited<ReturnType<typeof open>> & {
    ip: string;
    // Parsed JSON; core validates each request type.
    body: any;
    p: P;
    id: number;
    sid: string;
  };
};
type C = Context<App>;
const codes: Record<string, ContentfulStatusCode> = {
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
const cookie = {
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "Strict",
} as const;
const id = z.coerce.number().pipe(z.int().positive());
const sid = z.string().regex(/^(?!\.{1,2}$)[a-zA-Z0-9._:@-]{1,128}$/);
const term = z.string().max(64).trim().min(1);
// Same limits as the privacy policy reads: 4096 terms of up to 64 characters.
const terms = z
  .object({
    names: z.array(term).default([]),
    private: z.array(term).default([]),
  })
  .refine((t) => t.names.length + t.private.length <= 4096);
// Import checks only what it uses itself: retain() validates the rest of each row.
const rows = z
  .array(
    z
      .looseObject({
        scope: z.string(),
        body: z.string(),
        internal: z.boolean().optional(),
        authority: z.enum(["stated", "candidate", "observed"]).optional(),
        proposedBy: z.string().max(128).nullable().optional(),
        exchange: z
          .object({
            thread: z.string().min(1),
            exchange: z.number().int(),
            turn: z.number().int(),
            piece: z.number().int().min(0),
            part: z.enum(["whole", "ask", "work", "answer"]),
          })
          .optional(),
      })
      .refine(
        (r) => r.internal === undefined || r.internal === internal(r.scope),
      ),
  )
  .max(100);
const RESERVED = ["sql", "binds", "__proto__", "prototype", "constructor"];
/**
 * An object holding `sql` and `binds` would be read as a piece of a statement, so no field may have these names.
 * Tool arguments are the exception: core turns them into JSON text before anything else sees them.
 */
function valid(
  value: unknown,
  depth = 0,
  toolArguments: ReadonlySet<unknown> = new Set(),
  inside = false,
) {
  if (!value || typeof value !== "object") return;
  check(depth <= (inside ? 32 : 12));
  for (const [k, v] of Object.entries(value)) {
    check(inside || !RESERVED.includes(k));
    const entering = !inside && toolArguments.has(v);
    valid(v, entering ? 0 : depth + 1, toolArguments, inside || entering);
  }
}
/** Argument objects on tool calls inside a session append, over REST or MCP. */
function argumentsOf(body: any): ReadonlySet<unknown> {
  const list = (x: any): any[] => (Array.isArray(x) ? x : []);
  return new Set(
    [body, body?.params?.arguments]
      .flatMap((x) => list(x?.messages))
      .flatMap((m) => [
        ...list(m?.toolCalls),
        ...list(m?.tool_calls).map((c) => c?.function ?? c),
      ])
      .map((c) => c?.arguments)
      .filter((x) => x && typeof x === "object"),
  );
}
const type = (c: C) =>
  c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
const lines = (c: C) =>
  c.req.path === "/api/import" &&
  ["application/x-ndjson", "application/jsonl"].includes(type(c));
/** The one route that takes images, as JSON or as a form, under its own size limit. */
const uploading = (c: C) =>
  c.req.path === "/api/retain/media" && c.req.method === "POST";
const limit = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw Error("TOO_LARGE");
    },
  });
function parse(text: string) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw Error("INVALID_INPUT");
  }
  check(body && typeof body === "object");
  valid(body, 0, argumentsOf(body));
  return body;
}
const fileToAttachment = async (f: File): Promise<MediaAttachmentInput> => ({
  bytes: new Uint8Array(await f.arrayBuffer()),
  mimeType: f.type.toLowerCase() as MediaMimeType,
});
const rasters = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** A form carries a `payload` JSON field and up to four `image` or `file` parts, each a raster of at most 5 MB. */
async function upload(c: C) {
  if (type(c) !== "multipart/form-data") return parse(await c.req.text());
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    throw Error("INVALID_INPUT");
  }
  const payload = form.get("payload"),
    files = [...form.getAll("image"), ...form.getAll("file")];
  check((payload === null || typeof payload === "string") && files.length <= 4);
  for (const f of files) {
    check(typeof f !== "string");
    check(rasters.includes(f.type.toLowerCase()), "UNSUPPORTED");
    check(f.size <= 5242880, "TOO_LARGE");
    check(f.size > 0);
  }
  const body = payload ? parse(payload) : {};
  check(body.media === undefined || Array.isArray(body.media));
  const media = await Promise.all((files as File[]).map(fileToAttachment));
  return { ...body, media: [...(body.media ?? []), ...media] };
}
const bodied = (c: C) =>
  !["GET", "HEAD", "DELETE"].includes(c.req.method) && !!c.req.raw.body;
const bearer = (c: C) =>
  c.req.header("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
const signingIn = (c: C) =>
  c.req.path === "/api/session" && c.req.method === "POST";
const verify = (c: C, fallback: unknown) => {
  const value = bearer(c) ?? fallback;
  return verifyToken(
    c.var.db,
    typeof value === "string" ? value : "",
    c.var.ip,
  );
};
const admin = (c: C) => check(can(c.var.p, "admin"), "FORBIDDEN");
const number = (v?: string) => (v === undefined ? undefined : Number(v));
const page = (c: C) => ({
  scope: c.req.queries("scope"),
  cursor: c.req.query("cursor"),
  limit: number(c.req.query("limit")),
});
/**
 * Lets the check for a thought go on after an append was answered. Only appends get it, so every other request still
 * finishes its writes before it answers.
 */
function background(c: C) {
  try {
    const ctx = c.executionCtx;
    c.var.deps.waitUntil = (promise) => ctx.waitUntil(promise);
  } catch {
    /* No execution context, as in a test: nothing runs in the background. */
  }
}
type Run = (api: Spiegel, p: P, b: any, c: C) => Promise<object | null>;
const json = (run: Run) => async (c: C) =>
  c.json(await run(c.var.api, c.var.p, c.var.body, c));
const done = (run: (...a: Parameters<Run>) => Promise<unknown>) =>
  json(async (...a) => {
    await run(...a);
    return { ok: true };
  });
const owner = (run: Run) =>
  json((...a) => {
    admin(a[3]);
    return run(...a);
  });
const app = new Hono<App>();
app.onError((err, c) => {
  const reason = err instanceof z.ZodError ? "INVALID_INPUT" : err.message;
  const code = Object.hasOwn(codes, reason) ? reason : "INTERNAL_ERROR";
  return c.json({ error: { code, message: code } }, codes[code] ?? 500, {
    "Cache-Control": "no-store",
  });
});
const isMcp = (path: string) => path === "/mcp" || path.startsWith("/mcp/");
app.use(async (c, next) => {
  const path = c.req.path;
  if (!isMcp(path) && !path.startsWith("/api/"))
    return c.env.ASSETS.fetch(c.req.raw);
  const origin = c.req.header("Origin");
  check(!origin || origin === new URL(c.req.url).origin, "FORBIDDEN");
  if (isMcp(path) && c.req.method !== "POST")
    return c.body(null, 405, { Allow: "POST", "Cache-Control": "no-store" });
  const { db, api, deps, externalRerank, models } = await open(c.env);
  c.set("db", db);
  c.set("api", api);
  c.set("deps", deps);
  c.set("externalRerank", externalRerank);
  c.set("models", models);
  if (bodied(c))
    check(
      type(c) === "application/json" ||
        lines(c) ||
        (uploading(c) && type(c) === "multipart/form-data"),
      "UNSUPPORTED",
    );
  await next();
  c.header("Cache-Control", "no-store");
});
const small = limit(262144);
app.use(
  // An upload is read by its route, after the token and grant checks.
  (c, next) => (uploading(c) ? next() : small(c, next)),
  async (c, next) => {
    let body = {};
    if (bodied(c) && !uploading(c)) {
      const text = await c.req.text();
      if (lines(c)) {
        try {
          body = text
            .split(/\r?\n/)
            .filter((s) => s.trim())
            .map((s) => JSON.parse(s));
        } catch {
          throw Error("INVALID_INPUT");
        }
        valid(body);
      } else body = parse(text);
    }
    c.set("body", body);
    c.set(
      "ip",
      await hash("ip:" + (c.req.header("cf-connecting-ip") ?? "local")),
    );
    await next();
  },
);
app.get("/api/status", async (c) =>
  c.json({ setup: await initialized(c.var.db), version: "0.1.0" }),
);
for (const path of ["/api/setup", "/api/setup/recover", "/api/recover"])
  app.post(path, async (c) =>
    c.json(
      await setup(
        c.var.db,
        c.env.SETUP_TOKEN,
        c.var.body.setup_token,
        path !== "/api/setup",
        c.var.ip,
      ),
    ),
  );
// A cookie request other than GET must come from the dashboard itself. Signing in sends the pasted token in the body.
app.use(async (c, next) => {
  if (!bearer(c) && c.req.method !== "GET" && !signingIn(c))
    check(
      c.req.header("Origin") === new URL(c.req.url).origin &&
        c.req.header("X-Spiegel") === "1",
      "FORBIDDEN",
    );
  await next();
});
// The cookie holds its own short-lived token, so signing out revokes it without touching the pasted one. A cookie that no longer verifies is cleared all the same.
app.delete("/api/session", async (c) => {
  const sent = deleteCookie(c, "spiegel", cookie);
  await verify(c, sent);
  if (sent) await signOut(c.var.db, sent);
  return c.json({ ok: true });
});
app.use(async (c, next) => {
  const sent = isMcp(c.req.path) ? "" : getCookie(c, "spiegel");
  const principal = await verify(c, signingIn(c) ? c.var.body.token : sent);
  // A published-wiki client cannot sign in to the dashboard or switch to
  // memory tools, session history, AI compilation or any other route.
  if (principal.kind === "agent" && principal.grants?.includes("wiki:read")) {
    const page =
      c.req.method === "GET" && /^\/api\/wiki(?:\/[1-9]\d*)?$/.test(c.req.path);
    const kb =
      c.req.method === "POST" &&
      c.req.path.startsWith("/mcp/kb/") &&
      bankEndpoint(c.req.path)?.knowledge === true;
    check((page || kb) && !!bearer(c), "FORBIDDEN");
    c.set("p", {
      ...principal,
      grants:
        kb && principal.grants.includes("wiki:draft")
          ? ["read", "write"]
          : ["read"],
    });
  } else c.set("p", principal);
  await next();
});
app.post("/api/session", async (c) => {
  const value = await signIn(c.var.db, c.var.p.tokenId);
  setCookie(c, "spiegel", value, { ...cookie, maxAge: 43200 });
  return c.json({ ok: true });
});
const rpc = (c: C) => {
  if (c.var.body?.params?.name === "spiegel_append_session") background(c);
  const version = c.req.header("MCP-Protocol-Version");
  check(!version || versions.includes(version));
  return mcp(c.var.api, c.var.p, c.var.body, {
    banks: bankEndpoint(
      c.req.path,
      c.req.header("X-Bank-Id"),
      c.req.query("tools") ?? c.env.SPIEGEL_MCP_DIALECT,
      c.env.SPIEGEL_DEFAULT_BANK,
    ),
    toolset: c.req.query("tools") === "full" ? "full" : "slim",
    autoApprove: async () =>
      (await settings(c.var.deps)).auto_approve_agent_writes,
    isolateOwner: true,
    retain: (p, input, requireAutoApprove) => {
      const author = p.kind === "owner" ? p.ref + "/mcp" : undefined;
      return requireAutoApprove || author
        ? store(c.var.deps).retain(p, input, {
            requireAutoApprove,
            ...(author ? { author } : {}),
          })
        : c.var.api.retain(p, input);
    },
  });
};
app.post("/mcp", rpc);
app.post("/mcp/*", rpc);
// A resource path checks its id before the grant, so a malformed id is a 400 for every token.
for (const path of [
  "/api/memories/:id",
  "/api/memories/:id/revisions",
  "/api/memories/:id/media",
  "/api/media/:id",
  "/api/edges/:id/decision",
  "/api/proposals/:id/decision",
  "/api/skills/:id",
  "/api/skills/:id/decision",
  "/api/skills/:id/report",
  "/api/tokens/:id",
])
  app.use(path, async (c, next) => {
    c.set("id", id.parse(c.req.param("id")));
    await next();
  });
for (const path of ["/api/sessions/:sessionId", "/api/sessions/:sessionId/*"])
  app.use(path, async (c, next) => {
    c.set("sid", sid.parse(c.req.param("sessionId")));
    await next();
  });
app.use(async (c, next) => {
  const reads =
    c.req.method === "GET" ||
    [
      "/api/brief",
      "/api/recall",
      "/api/reflect",
      "/api/wiki/compile",
      "/api/usage",
      "/api/decide",
      "/api/audit-trajectory",
      "/api/sessions/search",
    ].includes(c.req.path);
  check(can(c.var.p, reads ? "read" : "write"), "FORBIDDEN");
  // HEAD is routed like GET, so it would run GET handlers with their audit writes.
  check(c.req.method !== "HEAD", "NOT_FOUND");
  await next();
});
// retain() stored the held candidate, so the caller gets its ID to review or forget it.
const held = (c: C, result: RetainResult, b: RetainInput) =>
  result.privacy_state === "held" && !b.confirmPrivacy
    ? c.json(
        {
          error: { code: "PRIVACY_HOLD", message: "PRIVACY_HOLD" },
          memory: result,
        },
        409,
      )
    : c.json(result);
app.post("/api/retain", async (c) =>
  held(c, await c.var.api.retain(c.var.p, c.var.body), c.var.body),
);
app.post("/api/retain/media", limit(8 * 1024 * 1024), async (c) => {
  const b = await upload(c);
  return held(c, await c.var.api.media.retainWithMedia(c.var.p, b), b);
});
app.get(
  "/api/memories/:id/media",
  json((api, p, _, c) => api.media.list(p, c.var.id)),
);
app.get("/api/media/:id", async (c) => {
  const r = await c.var.api.media.getBytes(c.var.p, c.var.id);
  check(r, "NOT_FOUND");
  return c.body(new Uint8Array(r.data), 200, {
    "Content-Type": r.mimeType,
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
});
app.post(
  "/api/recall",
  json((api, p, b) => api.recall(p, b)),
);
app.post(
  "/api/reflect",
  json((api, p, b) => api.reflect(p, b)),
);
app.post(
  "/api/brief",
  json((api, p, b) => api.brief(p, b)),
);
app.post(
  "/api/decide",
  json((api, p, b) => api.decisions.decide(p, b)),
);
app.post(
  "/api/audit-trajectory",
  json((api, p, b) => api.decisions.auditTrajectory(p, b)),
);
app.post(
  "/api/distill",
  json((api, p, b) => api.decisions.distill(p, b)),
);
app.get(
  "/api/sessions",
  json((api, p, _, c) => api.sessions.list(p, page(c))),
);
// Before the :sessionId routes, so "search" is never read as a session ID.
app.post(
  "/api/sessions/search",
  json((api, p, b) => {
    if (b?.sessionId !== undefined) sid.parse(b.sessionId);
    return api.sessions.search(p, b);
  }),
);
app.post(
  "/api/sessions/:sessionId/append",
  json((api, p, b, c) => {
    background(c);
    return api.sessions.append(p, { ...b, sessionId: c.var.sid });
  }),
);
app.get(
  "/api/sessions/:sessionId/thoughts",
  json(async (api, p, _, c) => {
    const r = await api.sessions.thoughts(p, c.var.sid, {
      scope: c.req.queries("scope"),
      audience: c.req.queries("audience"),
    });
    check(r, "NOT_FOUND");
    return r;
  }),
);
app.post(
  "/api/sessions/:sessionId/thoughts",
  json(async (api, p, b, c) => {
    const r = await api.sessions.thoughts(p, c.var.sid, b);
    check(r, "NOT_FOUND");
    return r;
  }),
);
app.get(
  "/api/sessions/:sessionId",
  json(async (api, p, _, c) => {
    const s = await api.sessions.get(p, c.var.sid, {
      scope: c.req.queries("scope"),
      afterSeq: number(c.req.query("afterSeq")),
      limit: number(c.req.query("limit")),
    });
    check(s, "NOT_FOUND");
    return s;
  }),
);
app.post(
  "/api/sessions/:sessionId/flush",
  json((api, p, b, c) => api.sessions.flush(p, c.var.sid, b)),
);
app.delete(
  "/api/sessions/:sessionId",
  json((api, p, _, c) =>
    api.sessions.remove(p, c.var.sid, { scope: c.req.queries("scope") }),
  ),
);
app.get(
  "/api/wiki",
  json((api, p, _, c) =>
    wikiIndex(
      api,
      p,
      c.req.query("scope") ?? "space",
      c.req.query("cursor"),
      c.req.query("q"),
    ),
  ),
);
app.get(
  "/api/wiki/:id",
  json((api, p, _, c) =>
    readWiki(
      api,
      p,
      c.req.query("scope") ?? "space",
      id.parse(c.req.param("id")),
    ),
  ),
);
app.post("/api/wiki", owner(saveWiki));
app.post("/api/wiki/compile", json(compileWiki));
app.get(
  "/api/memories",
  json((api, p, _, c) =>
    api.list(p, {
      ...page(c),
      kind: c.req.query("kind") as MemoryKind | undefined,
      status: c.req.query("status") as MemoryStatus | undefined,
      authority: c.req.query("authority") as Authority | undefined,
    }),
  ),
);
app.get(
  "/api/memories/:id",
  json(async (api, p, _, c) => {
    const around = c.req.query("around");
    const m = await api.get(p, c.var.id, {
      around: around === undefined ? undefined : Number(around),
    });
    check(m, "NOT_FOUND");
    return m;
  }),
);
app.get(
  "/api/memories/:id/revisions",
  json((api, p, _, c) => api.revisions(p, c.var.id)),
);
app.patch(
  "/api/memories/:id",
  json((api, p, b, c) =>
    b.action
      ? api.decide(p, c.var.id, b.action, b)
      : api.revise(p, c.var.id, b),
  ),
);
app.delete(
  "/api/memories/:id",
  json((api, p, _, c) => api.forget(p, { id: c.var.id })),
);
app.post(
  "/api/undo",
  json((api, p, b) => api.undo(p, b)),
);
app.get(
  "/api/commits",
  json((api, p, _, c) =>
    api.commits(p, {
      ...page(c),
      run: c.req.query("run"),
      changes: c.req.query("changes") === "1",
    }),
  ),
);
app.get(
  "/api/tags",
  json((api, p, _, c) =>
    api.tags(p, {
      key: c.req.query("key"),
      q: c.req.query("q"),
      limit: number(c.req.query("limit")),
    }),
  ),
);
app.get(
  "/api/graph",
  json((api, p, _, c) =>
    api.graph(p, {
      scope: c.req.queries("scope"),
      limit: number(c.req.query("limit")),
      center: Number(c.req.query("center")) || undefined,
      relations: c.req.queries("relation"),
    }),
  ),
);
app.get(
  "/api/review",
  json((api, p, _, c) => {
    check(can(p, "write"), "FORBIDDEN");
    return api.review(p, page(c));
  }),
);
app.post(
  "/api/edges/:id/decision",
  done((api, p, b, c) =>
    api.decideEdge(p, c.var.id, b.action, { replace: b.replace }),
  ),
);
app.post(
  "/api/proposals/:id/decision",
  json((api, p, b, c) => api.decideProposal(p, c.var.id, b.action)),
);
app.get(
  "/api/skills",
  json((api, p, _, c) => api.skills.list(p, { scope: c.req.queries("scope") })),
);
app.post(
  "/api/skills",
  json((api, p, b) => api.skills.propose(p, b)),
);
app.get(
  "/api/skills/:id",
  json((api, p, _, c) =>
    api.skills.get(p, c.var.id, Number(c.req.query("version")) || undefined),
  ),
);
app.post(
  "/api/skills/:id/decision",
  json((api, p, b, c) => api.skills.decide(p, c.var.id, b.version, b.action)),
);
app.post(
  "/api/skills/:id/report",
  done((api, p, b, c) =>
    api.skills.report(p, c.var.id, b.version, b.outcome, b.note),
  ),
);
app.post(
  "/api/usage",
  done((api, p, b) => api.reportUse(p, b)),
);
app.post(
  "/api/events",
  json((api, p, b, c) => handleEvents(api, c.var.deps, p, b)),
);
app.get(
  "/api/stats",
  json((api, p, _, c) => api.admin.stats(p, Number(c.req.query("days") ?? 7))),
);
app.get(
  "/api/health",
  json((api, p) => api.admin.health(p)),
);
app.get(
  "/api/dreaming",
  owner(async (api, p, _, c) => ({
    state: (
      await read(
        c.var.db,
        stmt(
          "night.status",
          sql`SELECT * FROM sp_consolidation_state WHERE id=1 LIMIT 1`,
        ),
      )
    )[0],
    cards: (await api.list(p, { scope: c.req.queries("scope"), kind: "card" }))
      .items,
  })),
);
app.post(
  "/api/dream",
  owner((api) => api.jobs.nightly()),
);
app.get(
  "/api/settings",
  json(async (api, p, _, c) => {
    const summary = await api.admin.overview(p);
    return {
      settings: await api.admin.settings(p),
      ...summary,
      models: c.var.models,
      bindings: {
        ...summary.bindings,
        EXTERNAL_RERANKER: c.var.externalRerank,
        SETUP_TOKEN: c.env.SETUP_TOKEN ? "ok" : "missing",
        ASSETS: c.env.ASSETS ? "ok" : "missing",
      },
    };
  }),
);
app.get(
  "/api/settings/terms",
  owner((_a, _p, _b, c) =>
    read(
      c.var.db,
      stmt(
        "terms.list",
        sql`SELECT term,kind FROM sp_private_terms ORDER BY kind,term LIMIT 4096`,
      ),
    ),
  ),
);
app.put(
  "/api/settings/terms",
  owner(async (_, p, b, c) => {
    const t = terms.parse(b);
    await c.var.db.batch([
      stmt("terms.clear", sql`DELETE FROM sp_private_terms`),
      stmt(
        "terms.names",
        sql`INSERT OR IGNORE INTO sp_private_terms(term,kind) SELECT value,'name' FROM json_each(${JSON.stringify(t.names)})`,
      ),
      stmt(
        "terms.private",
        sql`INSERT OR IGNORE INTO sp_private_terms(term,kind) SELECT value,'private' FROM json_each(${JSON.stringify(t.private)})`,
      ),
      audit(p.ref, "settings.terms", ""),
    ]);
    return { ok: true };
  }),
);
app.patch(
  "/api/settings",
  json((api, p, b) => api.admin.updateSettings(p, b)),
);
app.get(
  "/api/tokens",
  owner((_a, _p, _b, c) =>
    read(
      c.var.db,
      stmt(
        "tokens.list",
        sql`SELECT sp_tokens.id,sp_tokens.label,sp_tokens.scope_keys,sp_tokens.grants,sp_tokens.expires_at,sp_tokens.revoked_at,sp_tokens.created_at,p.ref principal,p.state FROM sp_tokens CROSS JOIN sp_principals p ON p.id=sp_tokens.principal_id WHERE sp_tokens.label<>'dashboard' ORDER BY sp_tokens.id DESC LIMIT 100`,
      ),
    ),
  ),
);
app.get("/api/principals", async (c) => {
  admin(c);
  const { api, p } = c.var;
  const cursor = c.req.query("cursor");
  const after = c.req.query("after");
  const lim = number(c.req.query("limit"));
  const res = await api.admin.principals(p, {
    ...(cursor !== undefined ? { cursor } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(lim !== undefined ? { limit: lim } : {}),
  });
  return c.json(res, 200, {
    "Cache-Control": "no-store",
    ...(res.next_cursor ? { "X-Next-Cursor": res.next_cursor } : {}),
    ...(res.truncated ? { "X-Truncated": "1" } : {}),
  });
});
app.post(
  "/api/principals/:ref/suspend",
  owner((api, p, _, c) =>
    api.admin.principalState(p, c.req.param("ref") ?? "", "suspend"),
  ),
);
app.post(
  "/api/principals/:ref/resume",
  owner((api, p, _, c) =>
    api.admin.principalState(p, c.req.param("ref") ?? "", "resume"),
  ),
);
app.post(
  "/api/revoke",
  owner((api, p, b) => api.admin.revokeWrites(p, b)),
);
app.get(
  "/api/scopes",
  owner(async (api, p) => ({
    scopes: p.scopeKeys,
    modes: await api.admin.scopeModes(p),
  })),
);
app.post(
  "/api/scopes/mode",
  owner((api, p, b) => api.admin.setScopeMode(p, b)),
);
app.post(
  "/api/scopes",
  owner((_, p, b, c) => addScope(c.var.db, p, b.scope)),
);
app.post(
  "/api/tokens",
  owner((_, p, b, c) => issue(c.var.db, p, b)),
);
app.delete(
  "/api/tokens/:id",
  owner((_, p, _b, c) => revoke(c.var.db, p, c.var.id)),
);
// Revoking a token leaves what it wrote in place. Suspending its principal also hides the records it approved itself.
app.post(
  "/api/principals",
  owner(async (api, p, b) => {
    const { ref, action } = z
      .object({
        ref: z.string().min(1).max(200),
        action: z.enum(["suspend", "resume"]),
      })
      .parse(b);
    const res = await api.admin.principalState(p, ref, action);
    return { ok: true, ...res };
  }),
);
app.post(
  "/api/sync",
  owner((api, p, b) =>
    b.what ? api.admin.backfill(p, b.what, b) : api.admin.processNow(p, b),
  ),
);
app.get("/api/export", async (c) => {
  admin(c);
  const { api, p, db } = c.var;
  const list = await api.list(p, { ...page(c), limit: 100 });
  const ids = JSON.stringify(list.items.map((m) => m.id));
  const exchanges = await read<MemoryExchange & { memory_id: number }>(
    db,
    stmt(
      "export.exchanges",
      sql`SELECT memory_id,thread,exchange,turn,piece,part FROM sp_memory_exchange WHERE memory_id IN (SELECT value FROM json_each(${ids}))`,
    ),
  );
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
      sql`SELECT memory_id,source_type,source_ref,source_version,visibility_key FROM sp_memory_sources WHERE memory_id IN (SELECT value FROM json_each(${ids}))`,
    ),
  );
  // A line can carry one source, and import sets is_internal by the scope name. Memories that
  // need more (held text, several sources, an internal flag set by a source change) are counted, not widened.
  const items = list.items.filter(
    (m) =>
      m.privacy_state !== "held" &&
      sources.filter((x) => x.memory_id === m.id).length <= 1 &&
      m.is_internal === internal(m.scope),
  );
  await write(db, audit(p.ref, "export", items.length));
  const asking = (await api.admin.scopeModes(p)).filter(
    (x) => x.review_mode === "approve",
  );
  return c.body(
    items
      .map((m) => {
        const s = sources.find((x) => x.memory_id === m.id),
          { memory_id: _id, ...exchange } =
            exchanges.find((x) => x.memory_id === m.id) ?? {};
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
            authority: m.authority,
            proposedBy: m.proposed_by ?? undefined,
            // The source keeps its visibility key, so an import stays as narrow as the original.
            source: s && {
              ref: s.source_ref,
              seq: m.source_seq ?? undefined,
              type: s.source_type,
              version: s.source_version ?? undefined,
              visibilityKey: s.visibility_key,
            },
            exchange: _id === undefined ? undefined : exchange,
            idempotencyKey: "export:" + m.id + ":" + m.version,
          }) + "\n"
        );
      })
      .join(""),
    200,
    {
      "Content-Type": "application/x-ndjson",
      "X-Next-Cursor": list.next_cursor ?? "",
      "X-Skipped": String(list.items.length - items.length),
      // No line carries the mode of its scope, so whoever imports this file sets these first.
      "X-Approve-Scopes": asking.map((x) => encodeURIComponent(x.scope)).join(),
    },
  );
});
app.post("/api/import", async (c) => {
  admin(c);
  const { api, p, db } = c.var;
  // All rows and dates are validated before any row is saved.
  const list = rows.parse(c.var.body);
  const maxMentioned = Date.now() + 86400000;
  for (const [idx, row] of list.entries()) {
    if (
      row.proposedBy !== undefined &&
      row.proposedBy !== null &&
      !validPrincipalRef(row.proposedBy, true)
    )
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "proposedBy is invalid",
            row: idx,
          },
        },
        400,
        { "Cache-Control": "no-store" },
      );
    if (row.mentionedAt === undefined || row.mentionedAt === null) continue;
    let stamp: number | null;
    try {
      stamp = ms(row.mentionedAt as string | number);
    } catch {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "mentionedAt is invalid or ahead of tomorrow",
            row: idx,
          },
        },
        400,
        { "Cache-Control": "no-store" },
      );
    }
    if (stamp !== null && stamp > maxMentioned)
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "mentionedAt is invalid or ahead of tomorrow",
            row: idx,
          },
        },
        400,
        { "Cache-Control": "no-store" },
      );
  }
  const results = [];
  try {
    for (const {
      internal: _flag,
      authority,
      proposedBy,
      exchange,
      ...i
    } of list)
      results.push(
        await api.admin.importMemory(p, i, { authority, proposedBy, exchange }),
      );
  } finally {
    await write(db, audit(p.ref, "import", results.length));
  }
  return c.json(results);
});
app.all("*", () => {
  throw Error("NOT_FOUND");
});
async function scheduled(controller: { cron: string }, e: Env) {
  const counted = countD1(e.DB);
  const { api, db } = await open({ ...e, DB: counted.db }, e.DB);
  if (controller.cron === "0 18 * * *") return void (await api.jobs.nightly());
  const errors: { task: string; reason: unknown }[] = [];
  try {
    await write(db, pruneSessions());
  } catch (reason) {
    errors.push({ task: "pruneSessions", reason });
  }
  const freeBudget =
    e.SPIEGEL_TIER === "free" ? 46 - counted.calls() : undefined;
  if (freeBudget === undefined || freeBudget >= 12) {
    try {
      await api.jobs.queue(
        freeBudget !== undefined ? { d1Budget: freeBudget } : undefined,
      );
    } catch (reason) {
      errors.push({ task: "queue", reason });
    }
  }
  for (const err of errors)
    console.error("scheduled task failed:", err.task, err.reason);
  if (errors.length) throw errors[0].reason;
}
export default { fetch: app.fetch, scheduled };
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
  async undo(p: PrincipalClaim, i: UndoTarget) {
    valid(i);
    return (await open(this.env)).api.undo(claim(p), i);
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
    const { db, deps } = await open(this.env);
    const [r] = await db.batch([
      stmt(
        "rpc.forget",
        sql`DELETE FROM sp_memories WHERE source_ref=${ref} RETURNING id`,
      ),
      audit("host", "memory.forget", ref),
    ]);
    if (r.rows.length && deps.cell) {
      const s = await settings(deps);
      if ((s.config.runtime?.cellMode ?? "off") !== "off") {
        const t = Date.now();
        await deps.cell.ensureSeeded(t);
        await deps.cell.onForget(
          { ref: "host", kind: "owner", scopeKeys: [], grants: ["write"] },
          { sourceRef: ref },
          t,
        );
      }
    }
    return { removed: r.rows.length };
  }
}
