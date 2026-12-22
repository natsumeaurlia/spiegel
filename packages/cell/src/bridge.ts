import { bindNamedToPositional } from "./drivers/named.ts";
import {
  INF,
  mode,
  onD1,
  pin,
  retain,
  revoke,
  forget,
  skill,
  suspend,
  undo,
} from "./engine.ts";
import type {
  CellActor,
  CellAsyncBatch,
  CellRow,
  CellStatement,
  ClaimKind,
  ReviewMode,
} from "./types.ts";

export type BridgeSqlValue = string | number | null | Uint8Array;
export interface BridgeStatement {
  name: string;
  sql: string;
  binds: readonly BridgeSqlValue[];
}
export interface BridgeBatchResult {
  rows: unknown[];
  changes: number;
  lastRowId: number;
}
export interface BridgeSqlDriver {
  all<T>(sql: string, binds?: readonly BridgeSqlValue[]): Promise<T[]>;
  run(
    sql: string,
    binds?: readonly BridgeSqlValue[],
  ): Promise<{ changes: number; lastRowId: number }>;
  batch(statements: readonly BridgeStatement[]): Promise<BridgeBatchResult[]>;
}

export type BridgeCellMode =
  "off" | "shadow_write" | "shadow_read" | "read" | "write";

export interface BridgeShadowCompare {
  surface: "recall" | "brief";
  at: number;
  v3Only: number[];
  cellOnly: number[];
  diffCount: number;
}

export interface BridgePrincipal {
  ref: string;
  kind: "owner" | "member" | "agent" | "link";
  scopeKeys?: readonly string[];
  grants?: readonly string[];
}

export interface BridgeMemoryLike {
  id: number;
  scope: string;
  status: string;
  privacy_state: string;
  authority: string;
  origin: string;
}

export interface BridgeSkillLike {
  id: number;
  scope: string;
  name: string;
  title: string;
  status: string;
  version?: {
    version: number;
    description: string;
    body: string;
    state: string;
    sources: { memory_id: number; memory_version: number }[];
  };
}

export interface BridgeRetainResultLike {
  memories: { id: number; status: string; scope: string }[];
  commit_id?: number;
}

export interface BridgeUndoResultLike {
  undone: { commit: number; type: "memory" | "skill"; id: number }[];
}

export interface CellBridge {
  ensureSeeded(now: number): Promise<void>;
  onRetain(
    p: BridgePrincipal,
    input: { scope: string; source?: { ref: string } },
    result: BridgeRetainResultLike,
    now: number,
  ): Promise<void>;
  onRevise(
    p: BridgePrincipal,
    view: BridgeMemoryLike,
    now: number,
  ): Promise<void>;
  onDecide(
    p: BridgePrincipal,
    id: number,
    action: "approve" | "reject" | "retire" | "revoke",
    view: BridgeMemoryLike,
    now: number,
  ): Promise<void>;
  onForget(
    p: BridgePrincipal,
    target: { id: number } | { sourceRef: string },
    now: number,
  ): Promise<void>;
  onUndo(
    p: BridgePrincipal,
    target:
      | { commit: number }
      | { memory: number }
      | { skill: number }
      | { run: string },
    result: BridgeUndoResultLike,
    now: number,
  ): Promise<void>;
  onScopeMode(
    p: BridgePrincipal,
    scope: string,
    reviewMode: ReviewMode,
    now: number,
  ): Promise<void>;
  onPrincipalState(
    ref: string,
    action: "suspend" | "resume",
    now: number,
  ): Promise<void>;
  onRevokeWrites(
    p: BridgePrincipal,
    memoryIds: readonly number[],
    now: number,
  ): Promise<void>;
  onSkill(p: BridgePrincipal, s: BridgeSkillLike, now: number): Promise<void>;
  visibleMemoryIds(
    p: BridgePrincipal,
    scopes: readonly string[] | undefined,
    now: number,
    opts?: {
      includeHistorical?: boolean;
      includeSuperseded?: boolean;
      asOf?: number | null;
    },
  ): Promise<Set<number>>;
  mappedMemoryIds(ids: readonly number[]): Promise<Set<number>>;
  recordShadowCompare(cmp: BridgeShadowCompare): Promise<void>;
  shadowStats(): Promise<{
    comparisons: number;
    totalDiffs: number;
    lastDiff: BridgeShadowCompare | null;
  }>;
}

const KIND_MAP: Record<string, ClaimKind> = {
  rule: "rule",
  denial: "rule",
  decision: "rule",
  exception: "rule",
  preference: "pref",
  fact: "fact",
  observation: "event",
  handoff: "event",
};

function toBridgeValue(v: unknown): BridgeSqlValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" || typeof v === "number" || v instanceof Uint8Array)
    return v;
  return String(v);
}

/**
 * Adapts a positional `SqlDriver` (from core or Worker D1) to `packages/cell`'s named-parameter batch interface.
 * Contains zero `bun:` or `node:` imports so it bundles cleanly for Cloudflare Workers.
 */
export function createSqlCellDriver(db: BridgeSqlDriver): {
  batch: CellAsyncBatch;
} {
  const batch: CellAsyncBatch = async (
    statements: readonly CellStatement[],
  ) => {
    const converted: BridgeStatement[] = statements.map(([sql, params]) => {
      const { sql: posSql, binds } = bindNamedToPositional(sql, params);
      return {
        name: "cell",
        sql: posSql,
        binds: binds.map(toBridgeValue),
      };
    });
    const out = await db.batch(converted);
    return out.map((r) => (r.rows ?? []) as CellRow[]);
  };
  return { batch };
}

interface V3MemoryRow {
  id: number;
  scope_key: string;
  title: string | null;
  body: string;
  kind: string;
  origin: string;
  authority: string;
  status: string;
  lifecycle: string;
  privacy_state: string;
  content_hash: string;
  source_ref: string | null;
  proposed_by: string | null;
  approved_by: string | null;
  approved_at: number | null;
  created_at: number | null;
  updated_at: number | null;
  valid_from: number | null;
  valid_until: number | null;
  expires_at: number | null;
  superseded_by: number | null;
  pinned: number | null;
  prev: string | null;
  covers: string | null;
}

const SHADOW_KEY = "bridge_shadow_stats";
const SEED_KEY = "bridge_seeded";

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table/i.test(msg);
}

async function safeAll<T>(
  db: BridgeSqlDriver,
  sql: string,
  binds: readonly BridgeSqlValue[] = [],
): Promise<T[]> {
  try {
    return await db.all<T>(sql, binds);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

export function createCellBridge(db: BridgeSqlDriver): CellBridge {
  const { batch } = createSqlCellDriver(db);

  async function getState(key: string): Promise<string | null> {
    const rows = await db.all<{ v: string }>(
      "SELECT v FROM sg_state WHERE k = ? LIMIT 1",
      [key],
    );
    return rows[0]?.v ?? null;
  }

  async function setState(entries: readonly [string, string][]): Promise<void> {
    if (!entries.length) return;
    await db.batch(
      entries.map(([k, v]) => ({
        name: "cell.state",
        sql: "INSERT INTO sg_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        binds: [k, v],
      })),
    );
  }

  async function nextTime(now: number): Promise<number> {
    const rows = await db.all<{ at: number | null }>(
      "SELECT max(at) AS at FROM sg_commit",
    );
    const last = Number(rows[0]?.at ?? 0);
    return Math.max(now, last + 1);
  }

  async function ensureOwnerAndInit(at: number): Promise<void> {
    const existing = await db.all<{ id: number }>(
      "SELECT id FROM sg_principal WHERE id = 1 LIMIT 1",
    );
    if (!existing.length) {
      await db.run(
        "INSERT OR IGNORE INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)",
      );
    }
    const commits = await db.all<{ seq: number }>(
      "SELECT seq FROM sg_commit WHERE seq = 1 LIMIT 1",
    );
    if (!commits.length) {
      await db.run(
        "INSERT OR IGNORE INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, ?, 1, 3, 4, 'migrate')",
        [at],
      );
    }
  }

  async function ensurePrincipal(
    ref: string,
    ceil = 1,
    now = 0,
  ): Promise<number> {
    const cleanRef = ref || "system";
    if (cleanRef === "owner") {
      const hasOwner = await db.all<{ id: number }>(
        "SELECT id FROM sg_principal WHERE id = 1 LIMIT 1",
      );
      if (!hasOwner.length) {
        await db.run(
          "INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)",
        );
      }
      return 1;
    }
    const existing = await db.all<{ id: number; ceil: number }>(
      "SELECT id, ceil FROM sg_principal WHERE ref = ? LIMIT 1",
      [cleanRef],
    );
    if (existing.length) return Number(existing[0].id);
    await ensureOwnerAndInit(now);
    const [head] = await db.all<{ seq: number; at: number }>(
      "SELECT max(seq) AS seq, max(at) AS at FROM sg_commit",
    );
    const nextSeq = Number(head?.seq ?? 0) + 1;
    const nextAt = Math.max(now, Number(head?.at ?? 0) + 1);
    await db.batch([
      {
        name: "cell.principal.commit",
        sql: "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (?, ?, 1, 3, 4, 'principal')",
        binds: [nextSeq, nextAt],
      },
      {
        name: "cell.principal.add",
        sql: "INSERT OR IGNORE INTO sg_principal (ref, ceil, ctl) VALUES (?, ?, ?)",
        binds: [cleanRef, Math.max(0, Math.min(3, ceil)), nextSeq],
      },
    ]);
    const created = await db.all<{ id: number }>(
      "SELECT id FROM sg_principal WHERE ref = ? LIMIT 1",
      [cleanRef],
    );
    return Number(created[0].id);
  }

  async function ensureScope(key: string): Promise<number> {
    const existing = await db.all<{ id: number }>(
      "SELECT id FROM sg_scope WHERE key = ? LIMIT 1",
      [key],
    );
    if (existing.length) {
      const sid = Number(existing[0].id);
      await db.run(
        "INSERT OR IGNORE INTO sg_grant (principal, scope, can) VALUES (1, ?, 31)",
        [sid],
      );
      return sid;
    }
    await db.run(
      "INSERT OR IGNORE INTO sg_scope (key, strict, review_mode) VALUES (?, 3, 'auto')",
      [key],
    );
    const created = await db.all<{ id: number }>(
      "SELECT id FROM sg_scope WHERE key = ? LIMIT 1",
      [key],
    );
    const sid = Number(created[0].id);
    await db.run(
      "INSERT OR IGNORE INTO sg_grant (principal, scope, can) VALUES (1, ?, 31)",
      [sid],
    );
    return sid;
  }

  async function ensureGrant(
    pid: number,
    sid: number,
    canMask: number,
  ): Promise<void> {
    await db.run(
      "INSERT INTO sg_grant (principal, scope, can) VALUES (?, ?, ?) ON CONFLICT(principal, scope) DO UPDATE SET can = can | excluded.can",
      [pid, sid, canMask],
    );
  }

  async function readV3Memory(id: number): Promise<V3MemoryRow | null> {
    const rows = await db.all<V3MemoryRow>(
      `SELECT m.*,
        (SELECT json_group_array(e.dst_id) FROM sp_edges e
         WHERE e.src_id = m.id AND e.relation = 'supersedes' AND e.state = 'accepted') AS prev,
        (SELECT json_group_array(c.replaced) FROM sp_covers c
         WHERE c.memory_id = m.id AND c.replaced IS NOT NULL) AS covers
       FROM sp_memories m WHERE m.id = ? LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  }

  async function mirrorSourceRef(
    sourceRef: string | null,
    memId: number,
    sourceId: number,
  ): Promise<void> {
    if (!sourceRef) return;
    const key = `v3ref:${sourceRef}`;
    const raw = await getState(key);
    let list: { memId: number; sourceId: number }[] = [];
    if (raw) {
      try {
        list = JSON.parse(raw) as { memId: number; sourceId: number }[];
      } catch {
        list = [];
      }
    }
    if (!list.some((x) => x.memId === memId && x.sourceId === sourceId)) {
      list.push({ memId, sourceId });
      await setState([[key, JSON.stringify(list)]]);
    }
  }

  async function mirrorMemoryRow(
    m: V3MemoryRow,
    now: number,
    opts: {
      seedMode?: boolean;
      overrideOldClaim?: number | null;
      overrideSlotKey?: string | null;
      roots?: Map<string, { id: number; said: number }>;
      pinnedGround?: { scope: number; key: string; at: number }[];
    } = {},
  ): Promise<number | null> {
    const oldId = Number(m.id);
    const privacyState = String(m.privacy_state ?? "clean");
    if (privacyState === "held" || privacyState === "unchecked") return null;

    const scopeId = await ensureScope(String(m.scope_key));
    const at = await nextTime(
      opts.seedMode ? Number(m.approved_at ?? m.created_at ?? now) : now,
    );
    const createdAt = Number(m.created_at ?? at);
    const prevAll = JSON.parse(String(m.prev ?? "[]")) as number[];
    const coverRefs = JSON.parse(String(m.covers ?? "[]")) as number[];
    const allPrev = [...new Set([...prevAll, ...coverRefs])];

    let slotKey = opts.overrideSlotKey ?? null;
    const overClaimIds: number[] = [];
    if (opts.overrideOldClaim !== undefined && opts.overrideOldClaim !== null) {
      overClaimIds.push(opts.overrideOldClaim);
    }
    for (const prevId of allPrev) {
      const mappedSlot = await getState(`v3slot:${prevId}`);
      if (!slotKey && mappedSlot) slotKey = mappedSlot;
      const mappedClaim = await getState(`v3m:${prevId}`);
      if (mappedClaim) overClaimIds.push(Number(mappedClaim));
    }
    if (!slotKey) slotKey = `v3:${oldId}`;

    const ok = String(m.status) === "approved";
    const isCover =
      ok && (String(m.authority) === "observed" || String(m.origin) === "ai");
    const writerRef = m.proposed_by ? String(m.proposed_by) : "system";
    const writerId = await ensurePrincipal(writerRef, 1);

    let actor: CellActor;
    let sourceLabel: number;
    let sourceAuthor: number;
    if (!ok) {
      actor = { id: 1, rank: 0, label: 1 };
      sourceLabel = 1;
      sourceAuthor = writerId;
    } else if (isCover) {
      await ensureGrant(writerId, scopeId, 7);
      actor = { id: writerId, rank: 1, label: 1 };
      sourceLabel = 1;
      sourceAuthor = writerId;
    } else {
      actor = { id: 1, rank: 3, label: 4 };
      sourceLabel = 4;
      sourceAuthor = m.approved_by
        ? await ensurePrincipal(String(m.approved_by), 2)
        : 1;
    }

    const vf =
      m.valid_from !== null && m.valid_from !== undefined
        ? Number(m.valid_from)
        : at;
    const validUntil =
      m.valid_until !== null && m.valid_until !== undefined
        ? Number(m.valid_until)
        : null;
    const expiresAt =
      m.expires_at !== null && m.expires_at !== undefined
        ? Number(m.expires_at)
        : null;
    const vt =
      m.superseded_by !== null && m.superseded_by !== undefined
        ? validUntil !== null
          ? Math.min(validUntil, expiresAt ?? INF)
          : (expiresAt ?? Number(m.updated_at ?? INF))
        : Math.min(validUntil ?? INF, expiresAt ?? INF);

    const overLifecycle =
      String(m.lifecycle) === "superseded" &&
      (m.superseded_by === null || m.superseded_by === undefined);
    const skipSpan = overLifecycle || vf >= vt;

    const sourceRef = m.source_ref ? String(m.source_ref) : null;
    const root =
      sourceRef && opts.roots ? (opts.roots.get(sourceRef) ?? null) : null;
    const said = Math.min(at, root?.said ?? INF);

    const uniqueRef = `v3:m${oldId}:t${at}:${crypto.randomUUID().slice(0, 8)}`;
    const out = await onD1(batch, () =>
      retain(actor, at, {
        scope: scopeId,
        source: {
          ref: opts.seedMode ? `v3:m${oldId}` : uniqueRef,
          fp: opts.seedMode ? `v3:m${oldId}` : uniqueRef,
          body: String(m.body ?? ""),
          title: m.title ? String(m.title) : null,
          said,
          attest: actor.rank,
          label: sourceLabel,
          ...(root ? { root: root.id } : {}),
          author: sourceAuthor,
          ev: JSON.stringify([[1, m.proposed_by ?? "system", createdAt, 0]]),
        },
        clauses: skipSpan
          ? []
          : [
              {
                key: slotKey,
                value: String(m.content_hash ?? ""),
                text: String(m.body ?? ""),
                head: String(m.title ?? ""),
                kind: KIND_MAP[String(m.kind)] ?? "event",
                vf,
                vt,
                said,
                over: [...new Set(overClaimIds)],
              },
            ],
      }),
    );

    const [seqRow] = await db.all<{ seq: number }>(
      "SELECT max(seq) AS seq FROM sg_commit",
    );
    const seq = Number(seqRow.seq);
    if (sourceRef && opts.roots && !root) {
      opts.roots.set(sourceRef, { id: seq, said });
    }
    const claimId = out[0];
    if (claimId === undefined) return null;

    await setState([
      [`v3m:${oldId}`, String(claimId)],
      [`sgm:${claimId}`, String(oldId)],
      [`v3slot:${oldId}`, slotKey],
      [`v3src:${oldId}`, String(seq)],
      [`v3c_mem:${oldId}`, String(seq)],
    ]);
    await mirrorSourceRef(sourceRef, oldId, seq);

    if (!isCover && ok) {
      if (
        opts.pinnedGround &&
        Number(m.pinned) === 1 &&
        (m.superseded_by === null || m.superseded_by === undefined) &&
        String(m.lifecycle) === "current"
      ) {
        opts.pinnedGround.push({ scope: scopeId, key: slotKey, at });
      }
      // Close cross-slot ground targets when a single ground memory replaced multiple slots.
      for (const prevId of allPrev) {
        const prevSlot = await getState(`v3slot:${prevId}`);
        const prevClaim = await getState(`v3m:${prevId}`);
        if (prevSlot && prevSlot !== slotKey && prevClaim) {
          await db.batch([
            {
              name: "cell.cross_close",
              sql: `UPDATE sg_span SET tt = ?, by = ? WHERE claim = ? AND tt = ${INF} AND state = 1 AND auto_by IS NULL`,
              binds: [seq, claimId, Number(prevClaim)],
            },
            {
              name: "cell.cross_prefix",
              sql: "INSERT INTO sg_span (claim, tf, vf, vt, state, rank) SELECT claim, ?, vf, min(vt, ?), 1, rank FROM sg_span WHERE claim = ? AND tt = ? AND auto_by IS NULL AND vf < ?",
              binds: [seq, vf, Number(prevClaim), seq, vf],
            },
          ]);
        }
      }
    }
    return claimId;
  }

  async function ensureSeeded(now: number): Promise<void> {
    if ((await getState(SEED_KEY)) === "1") return;
    await ensureOwnerAndInit(now);

    const principals = await safeAll<{ ref: string; kind: string | null }>(
      db,
      `SELECT ref, max(kind) AS kind FROM (
         SELECT ref, kind FROM sp_principals
         UNION ALL SELECT proposed_by, NULL FROM sp_memories
         UNION ALL SELECT owner_ref, NULL FROM sp_memories
         UNION ALL SELECT approved_by, NULL FROM sp_memories WHERE status = 'approved'
         UNION ALL SELECT 'system', 'agent'
       ) WHERE ref IS NOT NULL AND ref <> 'owner' GROUP BY ref ORDER BY ref`,
    );
    for (const pr of principals) {
      const ceil = pr.kind === "owner" ? 3 : pr.kind === "member" ? 2 : 1;
      await ensurePrincipal(String(pr.ref), ceil);
    }

    const scopes = await safeAll<{ key: string }>(
      db,
      `SELECT scope_key AS key FROM sp_scopes
       UNION
       SELECT DISTINCT scope_key AS key FROM sp_memories
       ORDER BY key`,
    );
    for (const s of scopes) {
      await ensureScope(String(s.key));
    }

    const memRows = await safeAll<V3MemoryRow>(
      db,
      `SELECT m.*,
        (SELECT json_group_array(e.dst_id) FROM sp_edges e
         WHERE e.src_id = m.id AND e.relation = 'supersedes' AND e.state = 'accepted') AS prev,
        (SELECT json_group_array(c.replaced) FROM sp_covers c
         WHERE c.memory_id = m.id AND c.replaced IS NOT NULL) AS covers
       FROM sp_memories m
       WHERE m.origin NOT IN ('digest', 'dream') AND m.status IN ('approved', 'proposed')
       ORDER BY coalesce(m.approved_at, m.created_at), m.id`,
    );

    const roots = new Map<string, { id: number; said: number }>();
    const pinnedGround: { scope: number; key: string; at: number }[] = [];
    for (const m of memRows) {
      await mirrorMemoryRow(m, now, { seedMode: true, roots, pinnedGround });
    }

    for (const p of pinnedGround) {
      const at = await nextTime(p.at + 1);
      try {
        await onD1(batch, () =>
          pin({ id: 1, rank: 3, label: 4 }, at, {
            scope: p.scope,
            key: p.key,
            locked: 1,
          }),
        );
      } catch {
        // Ignore stale pins whose ground claim was already covered or closed.
      }
    }

    const activeSkills = await safeAll<{
      id: number;
      scope_key: string;
      name: string;
      body: string;
      deps: string;
    }>(
      db,
      `SELECT s.id, s.scope_key, s.name, v.body,
         (SELECT json_group_array(x.memory_id)
          FROM sp_skill_sources x WHERE x.version_id = v.id) AS deps
       FROM sp_skills s
       JOIN sp_skill_versions v ON v.skill_id = s.id AND v.version = s.current_version
       WHERE s.status = 'active'`,
    );
    for (const sk of activeSkills) {
      const scopeId = await ensureScope(sk.scope_key);
      const depMems = JSON.parse(String(sk.deps ?? "[]")) as number[];
      const depClaims: number[] = [];
      for (const mid of depMems) {
        const cid = await getState(`v3m:${mid}`);
        if (cid) depClaims.push(Number(cid));
      }
      if (!depClaims.length) {
        const pat = await nextTime(now);
        const [premiseId] = await onD1(batch, () =>
          retain({ id: 1, rank: 3, label: 4 }, pat, {
            scope: scopeId,
            source: {
              ref: `v3:skill-premise:${sk.id}`,
              body: `Premise for active skill ${sk.name}`,
              kind: "decision",
              said: pat,
            },
            clauses: [
              {
                key: `v3:skill:${sk.id}`,
                value: `skill:${sk.name}`,
                text: `Active skill premise: ${sk.name}`,
                kind: "rule",
                vf: 0,
                said: pat,
              },
            ],
          }),
        );
        if (premiseId !== undefined) depClaims.push(premiseId);
      }
      if (depClaims.length) {
        const sat = await nextTime(now);
        const artId = await onD1(batch, () =>
          skill({ id: 1, rank: 3, label: 4 }, sat, {
            scope: scopeId,
            kind: "skill",
            name: sk.name,
            body: sk.body,
            deps: depClaims,
          }),
        );
        await setState([[`v3sk:${sk.id}`, String(artId)]]);
      }
    }

    const deletedSources = await safeAll<{ memory_id: number }>(
      db,
      "SELECT DISTINCT memory_id FROM sp_memory_sources WHERE visibility_key = '!deleted'",
    );
    for (const s of deletedSources) {
      const srcId = await getState(`v3src:${s.memory_id}`);
      if (srcId) {
        await db.run("UPDATE sg_source SET open = 0 WHERE id = ?", [
          Number(srcId),
        ]);
      }
    }

    // Apply `approve` modes last so initial ground/cover seeding behaves identically to `migrateV3ToCell`.
    const settingsRows = await safeAll<{ config_json: string }>(
      db,
      "SELECT config_json FROM sp_settings WHERE id = 1 LIMIT 1",
    );
    let globalAutoApprove = true;
    if (settingsRows[0]?.config_json) {
      try {
        const cfg = JSON.parse(settingsRows[0].config_json) as {
          autoApproveAgentWrites?: boolean;
        };
        if (cfg.autoApproveAgentWrites === false) globalAutoApprove = false;
      } catch {
        /* Keep default true on unparseable JSON. */
      }
    }
    const approveScopes = new Set(
      (
        await safeAll<{ scope_key: string }>(
          db,
          "SELECT scope_key FROM sp_scope_modes WHERE review_mode = 'approve'",
        )
      ).map((r) => String(r.scope_key)),
    );
    const allScopes = await db.all<{ id: number; key: string }>(
      "SELECT id, key FROM sg_scope",
    );
    for (const sc of allScopes) {
      if (!globalAutoApprove || approveScopes.has(sc.key)) {
        const mat = await nextTime(now);
        await onD1(batch, () =>
          mode({ id: 1, rank: 3, label: 4 }, mat, {
            scope: Number(sc.id),
            to: "approve",
          }),
        );
      }
    }

    const suspended = await safeAll<{ ref: string }>(
      db,
      "SELECT ref FROM sp_principals WHERE state = 'suspended'",
    );
    for (const sp of suspended) {
      if (sp.ref === "owner" || sp.ref === "system") continue;
      const pid = await ensurePrincipal(sp.ref, 1);
      const sat = await nextTime(now);
      await onD1(batch, () =>
        suspend({ id: 1, rank: 3, label: 4 }, sat, { principal: pid, on: 1 }),
      );
    }

    await setState([[SEED_KEY, "1"]]);
  }

  async function revokeMappedMemory(id: number, now: number): Promise<void> {
    const srcRaw = await getState(`v3src:${id}`);
    if (!srcRaw) return;
    const srcId = Number(srcRaw);
    const [openRow] = await db.all<{ open: number }>(
      "SELECT open FROM sg_source WHERE id = ? LIMIT 1",
      [srcId],
    );
    if (!openRow || Number(openRow.open) === 0) return;
    const at = await nextTime(now);
    await onD1(batch, () =>
      revoke({ id: 1, rank: 3, label: 4 }, at, { source: srcId }),
    );
  }

  async function forgetMappedSource(
    sourceId: number,
    now: number,
  ): Promise<void> {
    const [exists] = await db.all<{ id: number }>(
      "SELECT id FROM sg_source WHERE id = ? LIMIT 1",
      [sourceId],
    );
    if (!exists) return;
    const at = await nextTime(now);
    await onD1(batch, () =>
      forget({ id: 1, rank: 3, label: 4 }, at, { source: sourceId }),
    );
  }

  return {
    ensureSeeded,

    async onRetain(_p, _input, result, now) {
      for (const m of result.memories) {
        const row = await readV3Memory(m.id);
        if (!row) continue;
        if (await getState(`v3m:${m.id}`)) continue;
        await mirrorMemoryRow(row, now);
      }
    },

    async onRevise(_p, view, now) {
      const row = await readV3Memory(view.id);
      if (!row) return;
      if (
        row.privacy_state === "held" ||
        row.privacy_state === "unchecked" ||
        row.status !== "approved"
      ) {
        await revokeMappedMemory(view.id, now);
        return;
      }
      const oldClaim = await getState(`v3m:${view.id}`);
      const oldSlot = await getState(`v3slot:${view.id}`);
      await mirrorMemoryRow(row, now, {
        overrideOldClaim: oldClaim ? Number(oldClaim) : null,
        overrideSlotKey: oldSlot,
      });
    },

    async onDecide(_p, id, action, view, now) {
      if (action === "approve") {
        const row = await readV3Memory(id);
        if (!row) return;
        if (view.privacy_state === "held" || row.privacy_state === "held") {
          await revokeMappedMemory(id, now);
          return;
        }
        const oldClaim = await getState(`v3m:${id}`);
        const oldSlot = await getState(`v3slot:${id}`);
        await mirrorMemoryRow(row, now, {
          overrideOldClaim: oldClaim ? Number(oldClaim) : null,
          overrideSlotKey: oldSlot,
        });
        return;
      }
      await revokeMappedMemory(id, now);
    },

    async onForget(_p, target, now) {
      if ("id" in target) {
        const srcRaw = await getState(`v3src:${target.id}`);
        if (srcRaw) await forgetMappedSource(Number(srcRaw), now);
        return;
      }
      const refRaw = await getState(`v3ref:${target.sourceRef}`);
      if (!refRaw) return;
      const entries = JSON.parse(refRaw) as {
        memId: number;
        sourceId: number;
      }[];
      for (const e of entries) {
        await forgetMappedSource(e.sourceId, now);
      }
      await setState([[`v3ref:${target.sourceRef}`, "[]"]]);
    },

    async onUndo(_p, _target, result, now) {
      for (const entry of result.undone) {
        const stateKey =
          entry.type === "skill" ? `v3sk:${entry.id}` : `v3c_mem:${entry.id}`;
        const raw = await getState(stateKey);
        if (!raw) continue;
        const seq =
          entry.type === "skill" ? Math.floor(Number(raw) / 4096) : Number(raw);
        if (!Number.isSafeInteger(seq) || seq <= 1) continue;
        const at = await nextTime(now);
        try {
          await onD1(batch, () =>
            undo({ id: 1, rank: 3, label: 4 }, at, { commit: seq }),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/409|404/.test(msg)) throw err;
        }
      }
    },

    async onScopeMode(_p, scope, reviewMode, now) {
      const sid = await ensureScope(scope);
      const at = await nextTime(now);
      await onD1(batch, () =>
        mode({ id: 1, rank: 3, label: 4 }, at, { scope: sid, to: reviewMode }),
      );
    },

    async onPrincipalState(ref, action, now) {
      if (ref === "owner" || ref === "system") return;
      const pid = await ensurePrincipal(ref, 1);
      const at = await nextTime(now);
      await onD1(batch, () =>
        suspend({ id: 1, rank: 3, label: 4 }, at, {
          principal: pid,
          on: action === "suspend" ? 1 : 0,
        }),
      );
    },

    async onRevokeWrites(_p, memoryIds, now) {
      for (const id of memoryIds) {
        await revokeMappedMemory(id, now);
      }
    },

    async onSkill(p, s, now) {
      const prevArt = await getState(`v3sk:${s.id}`);
      if (s.status !== "active" || s.version?.state !== "approved") {
        if (prevArt) {
          await db.run("UPDATE sg_artifact SET state = 2 WHERE id = ?", [
            Number(prevArt),
          ]);
        }
        return;
      }
      const scopeId = await ensureScope(s.scope);
      const depClaims: number[] = [];
      for (const src of s.version.sources) {
        const cid = await getState(`v3m:${src.memory_id}`);
        if (cid) depClaims.push(Number(cid));
      }
      if (!depClaims.length) {
        const pat = await nextTime(now);
        const [premiseId] = await onD1(batch, () =>
          retain({ id: 1, rank: 3, label: 4 }, pat, {
            scope: scopeId,
            source: {
              ref: `v3:skill-premise:${s.id}:${s.version!.version}`,
              body: `Premise for active skill ${s.name}`,
              kind: "decision",
              said: pat,
            },
            clauses: [
              {
                key: `v3:skill:${s.id}`,
                value: `skill:${s.name}:v${s.version!.version}`,
                text: `Active skill premise: ${s.name}`,
                kind: "rule",
                vf: 0,
                said: pat,
              },
            ],
          }),
        );
        if (premiseId !== undefined) depClaims.push(premiseId);
      }
      if (!depClaims.length) return;
      const writerId = p.kind === "owner" ? 1 : await ensurePrincipal(p.ref, 1);
      if (writerId !== 1) await ensureGrant(writerId, scopeId, 7);
      const actor: CellActor =
        p.kind === "owner"
          ? { id: 1, rank: 3, label: 4 }
          : { id: writerId, rank: 1, label: 1 };
      const sat = await nextTime(now);
      const artId = await onD1(batch, () =>
        skill(actor, sat, {
          scope: scopeId,
          kind: "skill",
          name: s.name,
          body: s.version!.body,
          deps: depClaims,
        }),
      );
      await setState([[`v3sk:${s.id}`, String(artId)]]);
    },

    async mappedMemoryIds(ids) {
      const out = new Set<number>();
      if (!ids.length) return out;
      const keys = ids.map((id) => `v3m:${id}`);
      const rows = await db.all<{ k: string }>(
        "SELECT k FROM sg_state WHERE k IN (SELECT value FROM json_each(?))",
        [JSON.stringify(keys)],
      );
      for (const r of rows) out.add(Number(r.k.slice(4)));
      return out;
    },

    async visibleMemoryIds(p, scopes, now, opts = {}) {
      const out = new Set<number>();
      if (p.kind === "link") return out;
      const effectiveScopes = (p.scopeKeys ?? []).filter(
        (k) => !scopes || scopes.includes(k),
      );
      if (!effectiveScopes.length) return out;
      const pid = await ensurePrincipal(
        p.ref,
        p.kind === "owner" ? 3 : p.kind === "member" ? 2 : 1,
      );
      const [prRow] = await db.all<{ open: number }>(
        "SELECT open FROM sg_principal WHERE id = ? LIMIT 1",
        [pid],
      );
      if (!prRow || Number(prRow.open) !== 1) return out;
      // Ensure the principal holds read grants matching its current host scope keys.
      const scopeRows = await db.all<{ id: number; key: string }>(
        "SELECT id, key FROM sg_scope WHERE key IN (SELECT value FROM json_each(?))",
        [JSON.stringify(effectiveScopes)],
      );
      if (!scopeRows.length) return out;
      const scopeIds = scopeRows.map((s) => Number(s.id));
      const existingGrants = await db.all<{ scope: number; can: number }>(
        "SELECT scope, can FROM sg_grant WHERE principal = ? AND scope IN (SELECT value FROM json_each(?))",
        [pid, JSON.stringify(scopeIds)],
      );
      const grantMap = new Map(
        existingGrants.map((g) => [Number(g.scope), Number(g.can)]),
      );
      for (const sid of scopeIds) {
        if (((grantMap.get(sid) ?? 0) & 1) === 0) {
          await ensureGrant(pid, sid, 1);
        }
      }
      const t = opts.asOf ?? now;
      if (opts.includeSuperseded) {
        const rows = await db.all<{ v: string }>(
          `SELECT st.v FROM sg_span s
           CROSS JOIN sg_claim c ON c.id = s.claim
           CROSS JOIN sg_state st ON st.k = 'sgm:' || c.id
           WHERE s.state = 1 AND c.scope IN (SELECT value FROM json_each(?))
             AND EXISTS (SELECT 1 FROM sg_evidence e JOIN sg_open_source o ON o.id = e.text >> 20 WHERE e.claim = c.id AND e.stance = 1 AND o.scope = c.scope AND e.attest > 0)
             AND (s.auto_by IS NULL OR EXISTS (SELECT 1 FROM sg_principal w WHERE w.id = s.auto_by AND w.authored = 1))
             AND EXISTS (SELECT 1 FROM sg_grant g JOIN sg_principal pr ON pr.id = g.principal AND pr.open = 1 WHERE g.principal = ? AND g.scope = c.scope AND g.can & 1)`,
          [JSON.stringify(scopeIds), pid],
        );
        for (const r of rows) out.add(Number(r.v));
        return out;
      }
      const rows = await db.all<{ v: string }>(
        `SELECT st.v FROM sg_true v LEFT JOIN sg_slot l ON l.id = v.slot CROSS JOIN sg_state st ON st.k = 'sgm:' || v.id WHERE v.scope IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM sg_grant g JOIN sg_principal pr ON pr.id = g.principal AND pr.open = 1 WHERE g.principal = ? AND g.scope = v.scope AND g.can & 1) AND v.vf <= ? AND ? < v.vt AND v.kind <> 'void' AND NOT EXISTS (SELECT 1 FROM sg_over x WHERE x.under = v.id AND x.vf <= ? AND ? < x.vt) AND (l.id IS NULL OR l.many = 1 OR v.id = (SELECT d.id FROM sg_claim d CROSS JOIN sg_true u ON u.id = d.id AND u.vf <= ? AND ? < u.vt WHERE d.slot = v.slot ORDER BY d.id DESC LIMIT 1))`,
        [JSON.stringify(scopeIds), pid, t, t, t, t, t, t],
      );
      for (const r of rows) out.add(Number(r.v));
      return out;
    },

    async recordShadowCompare(cmp) {
      const stats = await this.shadowStats();
      stats.comparisons++;
      stats.totalDiffs += cmp.diffCount;
      if (cmp.diffCount > 0) stats.lastDiff = cmp;
      await setState([[SHADOW_KEY, JSON.stringify(stats)]]);
    },

    async shadowStats() {
      const raw = await getState(SHADOW_KEY);
      if (!raw) return { comparisons: 0, totalDiffs: 0, lastDiff: null };
      try {
        return JSON.parse(raw) as {
          comparisons: number;
          totalDiffs: number;
          lastDiff: BridgeShadowCompare | null;
        };
      } catch {
        return { comparisons: 0, totalDiffs: 0, lastDiff: null };
      }
    },
  };
}
