import {
  createSpiegel,
  defaultPrivacy,
  keysetPolicy,
  internal,
  raw,
  and,
  can,
  check,
  keys,
  type ScopePolicy,
  type TasklogPrincipal,
  type PrivacyTerms,
  type RedactResult,
  type SqlFragment,
  type SqlDriver,
  type SpiegelDeps,
  type SpiegelRpcStub,
  type TasklogRemote,
  type PrincipalClaim,
  type SourceChange,
} from "@natsumeaurlia/spiegel-core";
export interface TasklogHost {
  audienceSql(p: TasklogPrincipal, alias: string): SqlFragment;
  sourceVisibleSql(p: TasklogPrincipal, alias: string): SqlFragment;
  audienceKeys(p: TasklogPrincipal): Promise<string[]>;
  scopeKeyOf(input: {
    scopeType: "personal" | "org" | "project" | "bot";
    projectId?: number;
    userId?: number;
    grantId?: number;
    internal: boolean;
  }): string;
  redact(text: string, terms: PrivacyTerms): RedactResult;
  privacyTerms(): Promise<PrivacyTerms>;
}
async function claim(
  p: TasklogPrincipal,
  host?: Pick<TasklogHost, "audienceKeys">,
  agent = false,
): Promise<PrincipalClaim> {
  const kind =
    p.kind === "link" ? "link" : p.connector || agent ? "agent" : p.kind;
  const scopeKeys = keys({
    ...p,
    kind,
    scopeKeys: host ? await host.audienceKeys(p) : p.scopeKeys,
  });
  return {
    ref: p.connector ? `${p.ref}/connector:${p.connector.grantId}` : p.ref,
    kind,
    scopeKeys: [...scopeKeys],
    grants: (p.grants ?? []).filter(
      (g) => kind !== "agent" || ["read", "write"].includes(g),
    ),
  };
}
export function tasklogScopePolicy(
  host: TasklogHost,
): ScopePolicy<TasklogPrincipal> {
  const base = keysetPolicy();
  const readable = (p: TasklogPrincipal, a: string) =>
    p.kind === "link"
      ? raw("0")
      : and(
          host.audienceSql(p, a),
          p.connector || p.kind === "agent"
            ? raw(a + ".is_internal=0")
            : raw("1"),
        );
  return {
    readable,
    sourceReadable: (p, a) => host.sourceVisibleSql(p, a),
    manageable: (p, a) =>
      can(p, "write:approved") && p.kind !== "agent" && !p.connector
        ? readable(p, a)
        : raw("0"),
    writable: async (p, k, i) => base.writable(await claim(p, host), k, i),
    partitionOf: base.partitionOf,
  };
}
export function tasklogPrivacyPolicy(host: TasklogHost) {
  return {
    ...defaultPrivacy(),
    terms: () => host.privacyTerms(),
    redact: (s: string, t: PrivacyTerms) => host.redact(s, t),
  };
}
/** Passes every principal-taking method through `map` first; jobs and protection calls take no principal. */
function mapped<T extends object>(
  o: T,
  map: (p: TasklogPrincipal) => Promise<TasklogPrincipal>,
): T {
  return new Proxy(o, {
    get(t, k) {
      const v = Reflect.get(t, k);
      if (k === "jobs" || k === "protect") return v;
      if (typeof v === "function")
        return async (p: TasklogPrincipal, ...rest: unknown[]) =>
          v.call(t, await map(p), ...rest);
      return v && typeof v === "object" ? mapped(v, map) : v;
    },
  });
}
export function createTasklogSdk({
  db,
  host,
  ports,
}: {
  db: SqlDriver;
  host: TasklogHost;
  ports?: Omit<SpiegelDeps, "db" | "scope" | "privacy">;
}) {
  // Core decides admin rights and the origin of a write by kind, so a connector reaches it as the agent it is.
  return mapped(
    createSpiegel({
      ...ports,
      db,
      scope: tasklogScopePolicy(host),
      privacy: tasklogPrivacyPolicy(host),
    }),
    async (p) => ({ ...p, ...(await claim(p, host)) }),
  );
}
type Options = (
  { binding: SpiegelRpcStub } | { url: string; token: string }
) & { host?: Pick<TasklogHost, "audienceKeys"> };
export function createTasklogRemote(opts: Options): TasklogRemote {
  const binding = "binding" in opts ? opts.binding : null;
  const principal = (p: TasklogPrincipal) => claim(p, opts.host, !binding);
  async function call<T>(name: string, input: object) {
    check(
      "url" in opts && new URL(opts.url).protocol === "https:",
      "FORBIDDEN",
    );
    const r = await fetch(new URL("/mcp", opts.url), {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + opts.token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/call",
        params: { name: "spiegel_" + name, arguments: input },
      }),
    });
    check(r.ok, "FORBIDDEN");
    const data = (await r.json()) as {
      result?: { content: { text: string }[]; isError?: boolean };
    };
    check(!data.result?.isError, "FORBIDDEN");
    const raw = data.result?.content[0]?.text ?? "";
    if (name === "brief") {
      const idx = raw.lastIndexOf('{"segments":');
      check(idx >= 0, "FORBIDDEN");
      return { text: raw.slice(0, idx), ...JSON.parse(raw.slice(idx)) } as T;
    }
    const text = raw.match(/<memory>([\s\S]*)<\/memory>$/)?.[1];
    check(text, "FORBIDDEN");
    return JSON.parse(
      text
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&"),
    ) as T;
  }
  return {
    async retain(p, i) {
      const c = await principal(p);
      check(
        c.scopeKeys.includes(i.scope) &&
          (!i.source?.visibilityKey ||
            c.scopeKeys.includes(i.source.visibilityKey)),
        "FORBIDDEN",
      );
      if (binding) return binding.retain(c, i);
      check(!internal(i.scope), "FORBIDDEN");
      // The scope's mode on the server decides whether this applies at once or waits.
      return call("retain", i);
    },
    async undo(p, target) {
      const c = await principal(p);
      return binding ? binding.undo(c, target) : call("undo", target);
    },
    async recall(p, i) {
      const c = await principal(p);
      return binding
        ? binding.recall(c, i)
        : call("recall", {
            ...i,
            // The MCP tool adds the exchange around a hit unless told otherwise; the binding does not.
            frame: i.frame ?? false,
            scope: c.scopeKeys.filter((k) => !i.scope || i.scope.includes(k)),
            audience: c.scopeKeys,
          });
    },
    async brief(p, i) {
      const c = await principal(p);
      return binding
        ? binding.brief(c, i)
        : call("brief", {
            ...i,
            scope: c.scopeKeys.filter((k) => !i.scope || i.scope.includes(k)),
            audience: c.scopeKeys,
          });
    },
    async protectSource(c) {
      check(binding, "FORBIDDEN");
      await binding.protectSource(c);
    },
    async protectPrincipal(ref, a) {
      check(binding, "FORBIDDEN");
      await binding.protectPrincipal(ref, a);
    },
    async forgetSource(ref) {
      check(binding, "FORBIDDEN");
      return binding.forgetSource(ref);
    },
  };
}
export async function changeSource(
  remote: TasklogRemote,
  c: SourceChange,
  commit: () => Promise<void>,
) {
  if (c.kind !== "widened") await remote.protectSource(c);
  await commit();
}
export async function changePrincipal(
  remote: TasklogRemote,
  ref: string,
  action: "suspend" | "resume",
  commit: () => Promise<void>,
) {
  if (action === "suspend") await remote.protectPrincipal(ref, action);
  await commit();
  if (action === "resume") await remote.protectPrincipal(ref, action);
}
export const tasklogTriggersSql = [
  `CREATE TRIGGER IF NOT EXISTS sp_tasklog_user_state AFTER UPDATE OF status ON users
 WHEN OLD.status IS NOT NEW.status BEGIN
 INSERT OR IGNORE INTO sp_principals(ref,kind) VALUES ('user:'||NEW.id,'member');
 UPDATE sp_principals SET state=iif(NEW.status='active','active','suspended') WHERE ref='user:'||NEW.id;
 UPDATE sp_memories SET scope_generation=scope_generation+1 WHERE owner_ref='user:'||NEW.id;
 INSERT OR IGNORE INTO sp_queue(task,target_type,target_id,generation)
 SELECT 'sync','memory',id,scope_generation FROM sp_memories WHERE owner_ref='user:'||NEW.id AND NEW.status='active' AND status='approved';
 UPDATE sp_queue SET state='pending',attempts=0,run_after=0,generation=(SELECT scope_generation FROM sp_memories WHERE id=target_id)
 WHERE task='sync' AND target_type='memory' AND target_id IN (SELECT id FROM sp_memories WHERE owner_ref='user:'||NEW.id) AND NEW.status='active';
 END`,
  `CREATE TRIGGER IF NOT EXISTS sp_tasklog_user_removed BEFORE DELETE ON users BEGIN
 INSERT OR IGNORE INTO sp_principals(ref,kind) VALUES ('user:'||OLD.id,'member');
 UPDATE sp_principals SET state='suspended' WHERE ref='user:'||OLD.id;
 END`,
] as const;
