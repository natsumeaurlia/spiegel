import {
  hash,
  sql,
  stmt,
  read,
  write,
  check,
  internal,
  type Principal,
  type SqlDriver,
} from "@natsumeaurlia/spiegel-core";
export function token(kind: string) {
  const alphabet =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let s = "";
  while (s.length < 43)
    for (const n of crypto.getRandomValues(new Uint8Array(64)))
      if (n < 248 && s.length < 43) s += alphabet[n % 62];
  return "sp_" + kind + "_" + s;
}
export const audit = (actor: string, action: string, target: unknown) =>
  stmt(
    "audit." + action,
    sql`INSERT INTO sp_audit_log(actor_ref,action,target) VALUES(${actor},${action},${String(target)})`,
    "write",
  );
function equal(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
/** Adds `step` to a one-minute bucket and fails once it passes `max`. */
export async function limit(
  db: SqlDriver,
  bucket: string,
  max: number,
  step = 1,
) {
  const time = Date.now();
  const rows = await read<{ count: number }>(
    db,
    stmt(
      "auth.count",
      sql`INSERT INTO sp_auth_failures(bucket,window_start,count) VALUES(${bucket},${time},${step}) ON CONFLICT(bucket) DO UPDATE SET count=iif(window_start<=${time - 60000},${step},count+${step}),window_start=iif(window_start<=${time - 60000},${time},window_start) RETURNING count`,
    ),
  );
  check(rows[0].count <= max, "RATE_LIMIT");
}
/** Refuses before any comparison once a bucket has reached its limit, so a correct guess cannot follow a flood. */
async function open(db: SqlDriver, buckets: [string, number][]) {
  const rows = await read<{ bucket: string; count: number }>(
    db,
    stmt(
      "auth.open",
      sql`SELECT bucket,count FROM sp_auth_failures WHERE bucket IN (${buckets[0][0]},${buckets.at(-1)![0]}) AND window_start>${Date.now() - 60000}`,
    ),
  );
  const count = (bucket: string) =>
    rows.find((x) => x.bucket === bucket)?.count ?? 0;
  for (const [bucket, max] of buckets) check(count(bucket) < max, "RATE_LIMIT");
  return count;
}
const SECRET_FAILURES = 6,
  TOKEN_FAILURES = 10,
  ALL_FAILURES = 60;
export async function initialized(db: SqlDriver) {
  return !!(
    await read(
      db,
      stmt(
        "auth.ready",
        sql`SELECT 1 FROM sp_setup WHERE id=1 AND completed_at IS NOT NULL LIMIT 1`,
      ),
    )
  ).length;
}
export async function setup(
  db: SqlDriver,
  secret: string,
  input: string,
  recover: boolean,
  ip: string,
) {
  const ready = await initialized(db);
  if (!recover && ready) throw Error("GONE");
  if (recover && !ready) throw Error("NOT_FOUND");
  // A short setup secret could be guessed, so the Worker refuses to use it.
  check(typeof secret === "string" && secret.length >= 32, "FORBIDDEN");
  await open(db, [
    [ip, SECRET_FAILURES],
    ["secret", ALL_FAILURES],
  ]);
  if (
    typeof input !== "string" ||
    !equal(await hash(secret), await hash(input))
  ) {
    await limit(db, "secret", ALL_FAILURES);
    await limit(db, ip, SECRET_FAILURES);
    throw Error("UNAUTHORIZED");
  }
  const value = token("owner"),
    time = Date.now();
  const list = [
    stmt(
      "auth.owner",
      sql`INSERT OR IGNORE INTO sp_principals(ref,kind) VALUES('owner','owner')`,
    ),
  ];
  // Recovery assumes the owner token leaked, so every token it could have created goes too.
  if (recover)
    list.push(
      stmt(
        "auth.revoke",
        sql`UPDATE sp_tokens SET revoked_at=${time} WHERE revoked_at IS NULL`,
      ),
    );
  else
    list.push(
      stmt(
        "auth.setup",
        sql`INSERT INTO sp_setup(id,completed_at,owner_principal_id) SELECT 1,${time},id FROM sp_principals WHERE ref='owner'`,
      ),
    );
  list.push(
    stmt(
      "auth.issue",
      sql`INSERT INTO sp_tokens(principal_id,token_hash,grants,scope_keys) SELECT id,${await hash(value)},'["read","write","write:approved","admin"]','["space","user:owner"]' FROM sp_principals WHERE ref='owner'`,
    ),
    stmt(
      "audit.setup",
      sql`INSERT INTO sp_audit_log(actor_ref,action) VALUES('owner',${recover ? "recover" : "setup"})`,
    ),
  );
  try {
    await db.batch(list);
  } catch (error) {
    if (!recover && (await initialized(db))) throw Error("GONE");
    throw error;
  }
  return { token: value };
}
export async function verifyToken(
  db: SqlDriver,
  value: string,
  ip: string,
): Promise<Principal & { tokenId: number }> {
  // A request with no credentials is not a guess, so it neither touches D1 nor fills the shared bucket.
  if (!value) throw Error("UNAUTHORIZED");
  const count = await open(db, [
    [ip, TOKEN_FAILURES],
    ["token", Infinity],
  ]);
  const digest = await hash(value);
  const r = (
    await read<{
      ref: string;
      kind: Principal["kind"];
      scope_keys: string;
      grants: string;
      token_hash: string;
      added: string;
      id: number;
    }>(
      db,
      stmt(
        "auth.verify",
        sql`SELECT p.ref,p.kind,t.id,t.scope_keys,t.grants,t.token_hash,iif(p.kind='owner',(SELECT json_group_array(sp_scopes.scope_key) FROM sp_scopes WHERE sp_scopes.owner_ref=p.ref AND sp_scopes.kind IN ('project','project_internal')),'[]') added FROM sp_tokens t CROSS JOIN sp_principals p ON p.id=t.principal_id WHERE t.token_hash=${digest} AND p.state='active' AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR (typeof(t.expires_at)='integer' AND t.expires_at>${Date.now()})) LIMIT 1`,
      ),
    )
  )[0];
  if (!r || !equal(digest, r.token_hash)) {
    // Past the shared limit a wrong token is refused without a write, so many addresses cannot use up D1 writes. Valid tokens still pass.
    check(count("token") < ALL_FAILURES, "RATE_LIMIT");
    await limit(db, "token", ALL_FAILURES);
    await limit(db, ip, TOKEN_FAILURES);
    throw Error("UNAUTHORIZED");
  }
  await spend(db, r.id, r.token_hash);
  return {
    tokenId: r.id,
    ref: r.ref,
    kind: r.kind,
    scopeKeys: [...JSON.parse(r.scope_keys), ...JSON.parse(r.added)],
    grants: JSON.parse(r.grants),
  };
}
/** Only scopes the owner adds here join the owner's keys. Scopes a host app writes to stay with that app. */
export async function addScope(db: SqlDriver, p: Principal, scope: unknown) {
  check(
    typeof scope === "string" &&
      /^(?!(space|user:.*|agent:.*|personal-.*|bot-.*)$)[\w.:-]{1,64}$/.test(
        scope,
      ),
  );
  const [made] = await db.batch([
    stmt(
      "scope.add",
      sql`INSERT INTO sp_scopes(scope_key,kind,is_internal,owner_ref) VALUES(${scope},${internal(scope) ? "project_internal" : "project"},${+internal(scope)},${p.ref}) ON CONFLICT(scope_key) DO UPDATE SET owner_ref=excluded.owner_ref WHERE owner_ref=excluded.owner_ref RETURNING scope_key`,
    ),
    audit(p.ref, "scope.add", scope),
  ]);
  check(made.rows.length, "CONFLICT");
  return { scope };
}
const used = new Map<string, { window: number; count: number }>();
/**
 * Counts requests with a valid token in memory and adds them to D1 thirty at a time, so most requests write nothing.
 * The limit of 120 a minute per token is shared across isolates in those steps.
 */
async function spend(db: SqlDriver, id: number, key: string) {
  const window = Math.floor(Date.now() / 60000),
    u = used.get(key),
    count = u?.window === window ? u.count + 1 : 1;
  if (used.size > 1000) used.clear();
  used.set(key, { window, count });
  check(count <= 120, "RATE_LIMIT");
  if (count % 30 === 0) await limit(db, "token:" + id, 120, 30);
}
export async function issue(
  db: SqlDriver,
  p: Principal,
  input: {
    scopeKeys?: string[];
    grants?: string[];
    label?: string;
    expiresAt?: number;
  },
) {
  const value = token("agent"),
    ref = "token:" + crypto.randomUUID();
  const grants = input.grants ?? ["read"],
    scope = input.scopeKeys ?? ["space"];
  check(
    (input.expiresAt === undefined ||
      input.expiresAt === null ||
      (Number.isSafeInteger(input.expiresAt) &&
        input.expiresAt > Date.now())) &&
      (input.label === undefined ||
        (typeof input.label === "string" &&
          input.label.length <= 128 &&
          input.label !== "dashboard")) &&
      Array.isArray(grants) &&
      Array.isArray(scope),
  );
  check(
    (grants.every((x) => ["read", "write", "write:approved"].includes(x)) ||
      (grants.includes("wiki:read") &&
        grants.every((x) => x === "wiki:read" || x === "wiki:draft"))) &&
      scope.every(
        (x) =>
          typeof x === "string" &&
          p.scopeKeys?.includes(x) &&
          !x.startsWith("!") &&
          !internal(x),
      ),
  );
  const [, , created] = await db.batch([
    stmt(
      "agent.create",
      sql`INSERT INTO sp_principals(ref,kind) VALUES(${ref},'agent')`,
    ),
    stmt(
      "agent.scope",
      sql`INSERT INTO sp_scopes(scope_key,kind,owner_ref) VALUES(${"agent:" + ref},'agent',${p.ref})`,
    ),
    stmt(
      "agent.token",
      sql`INSERT INTO sp_tokens(principal_id,token_hash,grants,scope_keys,label,expires_at) SELECT id,${await hash(value)},${JSON.stringify(grants)},${JSON.stringify([...scope, "agent:" + ref])},${input.label ?? ""},${input.expiresAt ?? null} FROM sp_principals WHERE ref=${ref} RETURNING id`,
    ),
    audit(p.ref, "token.create", ref),
  ]);
  return { token: value, id: (created.rows[0] as { id: number }).id };
}
export async function revoke(db: SqlDriver, p: Principal, id: number) {
  const [, r] = await db.batch([
    // Dashboard sessions copy the rights of the token they came from, so they end with it.
    stmt(
      "agent.revoke.sessions",
      sql`UPDATE sp_tokens SET revoked_at=${Date.now()} WHERE label='dashboard' AND revoked_at IS NULL AND principal_id=(SELECT principal_id FROM sp_tokens WHERE id=${id} AND revoked_at IS NULL)`,
    ),
    stmt(
      "agent.revoke",
      sql`UPDATE sp_tokens SET revoked_at=${Date.now()} WHERE id=${id} AND revoked_at IS NULL`,
    ),
    audit(p.ref, "token.revoke", id),
  ]);
  return r;
}
export const pruneSessions = () =>
  stmt(
    "session.prune",
    sql`DELETE FROM sp_tokens WHERE label='dashboard' AND (revoked_at IS NOT NULL OR expires_at<=${Date.now()})`,
  );
/** A short-lived token for the dashboard cookie, revoked when the user signs out. A principal keeps its 20 newest. */
export async function session(db: SqlDriver, tokenId: number) {
  const value = token("session"),
    time = Date.now();
  const [, issued] = await db.batch([
    pruneSessions(),
    stmt(
      "session.issue",
      sql`INSERT INTO sp_tokens(principal_id,token_hash,grants,scope_keys,label,expires_at) SELECT principal_id,${await hash(value)},grants,scope_keys,'dashboard',min(coalesce(expires_at,${time + 43200000}),${time + 43200000}) FROM sp_tokens WHERE id=${tokenId} AND label IS NOT 'dashboard' RETURNING id`,
    ),
    stmt(
      "session.cap",
      sql`UPDATE sp_tokens SET revoked_at=${time} WHERE id IN (SELECT id FROM sp_tokens WHERE label='dashboard' AND revoked_at IS NULL AND principal_id=(SELECT principal_id FROM sp_tokens WHERE id=${tokenId}) ORDER BY id DESC LIMIT -1 OFFSET 20)`,
    ),
  ]);
  check(issued.rows.length > 0, "FORBIDDEN");
  return value;
}
export async function signOut(db: SqlDriver, value: string) {
  await write(
    db,
    stmt(
      "session.revoke",
      sql`UPDATE sp_tokens SET revoked_at=${Date.now()} WHERE token_hash=${await hash(value)} AND label='dashboard' AND revoked_at IS NULL`,
    ),
  );
}
