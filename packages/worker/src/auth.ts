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
function equal(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export async function limit(db: SqlDriver, bucket: string, max: number) {
  const time = Date.now();
  const rows = await read<{ count: number }>(
    db,
    stmt(
      "auth.count",
      sql`INSERT INTO sp_auth_failures(bucket,window_start,count) VALUES(${bucket},${time},1) ON CONFLICT(bucket) DO UPDATE SET count=iif(window_start<=${time - 60000},1,count+1),window_start=iif(window_start<=${time - 60000},${time},window_start) RETURNING count`,
    ),
  );
  check(rows[0].count <= max, "RATE_LIMIT");
}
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
  if (
    !secret ||
    typeof input !== "string" ||
    !equal(await hash(secret), await hash(input))
  ) {
    await limit(db, ip, 6);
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
  if (recover)
    list.push(
      stmt(
        "auth.revoke",
        sql`UPDATE sp_tokens SET revoked_at=${time} WHERE principal_id=(SELECT id FROM sp_principals WHERE ref='owner')`,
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
): Promise<Principal> {
  const digest = await hash(value);
  const r = (
    await read<{
      ref: string;
      kind: Principal["kind"];
      scope_keys: string;
      grants: string;
      token_hash: string;
      id: number;
    }>(
      db,
      stmt(
        "auth.verify",
        sql`SELECT p.ref,p.kind,t.id,t.scope_keys,t.grants,t.token_hash FROM sp_tokens t CROSS JOIN sp_principals p ON p.id=t.principal_id WHERE t.token_hash=${digest} AND p.state='active' AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>${Date.now()}) LIMIT 1`,
      ),
    )
  )[0];
  if (!r || !equal(digest, r.token_hash)) {
    await limit(db, ip, 10);
    throw Error("UNAUTHORIZED");
  }
  await limit(db, "token:" + r.id, 120);
  return {
    ref: r.ref,
    kind: r.kind,
    scopeKeys: JSON.parse(r.scope_keys),
    grants: JSON.parse(r.grants),
  };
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
    grants.every((x) => ["read", "write", "write:approved"].includes(x)) &&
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
  ]);
  return { token: value, id: (created.rows[0] as { id: number }).id };
}
export async function revoke(db: SqlDriver, id: number) {
  return write(
    db,
    stmt(
      "agent.revoke",
      sql`UPDATE sp_tokens SET revoked_at=${Date.now()} WHERE id=${id} AND revoked_at IS NULL`,
    ),
  );
}
