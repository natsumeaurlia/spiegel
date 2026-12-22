import { INF, inCell, mode, pin, retain, suspend } from "./engine.ts";
import type {
  CellActor,
  CellRow,
  CellStatement,
  CellSyncRunner,
  ClaimKind,
  MigrateOptions,
  MigrateReport,
  OldDbReader,
} from "./types.ts";

const KIND: Record<string, ClaimKind> = {
  rule: "rule",
  denial: "rule",
  decision: "rule",
  exception: "rule",
  preference: "pref",
  fact: "fact",
  observation: "event",
  handoff: "event",
};

function safeAll(
  old: OldDbReader,
  sql: string,
  binds: readonly unknown[] = [],
): CellRow[] {
  try {
    return old.q(sql, binds as Parameters<OldDbReader["q"]>[1]).rows;
  } catch {
    return [];
  }
}

/**
 * Migrates a v3 (`sp_*`) database into an initialized vNext (`sg_*`) cell following Z1 §3.4:
 * - Scopes start in `auto` (`strict = 3`) and switch to `approve` at the end if configured.
 * - `supersedes` edges are read strictly where `state = 'accepted'`.
 * - `authority = 'observed'` or `origin = 'ai'` approved rows become label 1 covers (writer `proposed_by ?? 'system'`).
 * - Other approved rows become label 4 ground truths.
 * - `proposed` rows become rank 0 bench claims.
 * - Active skills with zero source memories receive a synthetic premise claim so they remain visible.
 * - Pinned ground memories are locked via `pin()`; suspended writers are stopped last via `suspend()`.
 */
export function migrateV3ToCell(
  old: OldDbReader,
  run: CellSyncRunner,
  opts: MigrateOptions = {},
): MigrateReport {
  const ownerRef = opts.owner ?? "owner";
  const all = (sql: string, binds: readonly unknown[] = []) =>
    old.q(sql, binds as Parameters<OldDbReader["q"]>[1]).rows;
  const exec = (...stmts: CellStatement[]) => run(stmts);
  const report: MigrateReport = {
    adopted: 0,
    covers: 0,
    proposed: [],
    held: [],
    broken: [],
    ended: [],
    stalePins: [],
    skills: 0,
    sessionsMigrated: 0,
    dismissedMigrated: 0,
    claim: new Map(),
  };

  const principalId = new Map<string, number>();
  const scopeId = new Map<string, number>();
  const slotKey = new Map<number, string>();
  const roots = new Map<string, { id: number; said: number }>();
  const runIdMap = new Map<string, number>();
  const grantsGiven = new Set<string>();
  const pinnedGround: { scope: number; key: string; at: number }[] = [];

  const ensureGrant = (pid: number, sid: number, can: number) => {
    const k = `${pid}:${sid}`;
    if (grantsGiven.has(k)) return;
    grantsGiven.add(k);
    exec([
      "INSERT OR IGNORE INTO sg_grant (principal, scope, can) VALUES (:p, :s, :c)",
      { p: pid, s: sid, c: can },
    ]);
  };

  // 1. Principals, initial commit, scopes (all start in `auto` mode), and import runs.
  exec([
    "INSERT INTO sg_principal (id, ref, ceil) VALUES (1, :ref, 3)",
    { ref: ownerRef },
  ]);
  principalId.set(ownerRef, 1);
  exec([
    "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 0, 1, 3, 4, 'migrate')",
    {},
  ]);

  const systemRows = all(
    `SELECT ref, max(kind) AS kind, max(auto) AS auto FROM (
      SELECT ref, kind, 0 AS auto FROM sp_principals
      UNION ALL SELECT proposed_by, NULL, 0 FROM sp_memories
      UNION ALL SELECT owner_ref, NULL, 0 FROM sp_memories
      UNION ALL SELECT approved_by, NULL, 1 FROM sp_memories WHERE status = 'approved'
      UNION ALL SELECT 'system', 'agent', 0
    ) WHERE ref IS NOT NULL AND ref <> ? GROUP BY ref ORDER BY ref`,
    [ownerRef],
  );
  for (const p of systemRows) {
    const ref = String(p.ref);
    const id = principalId.size + 1;
    principalId.set(ref, id);
    const kind = p.kind ? String(p.kind) : null;
    const ceil = kind === "owner" ? 3 : kind === "member" ? 2 : 1;
    exec([
      "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (:id, :ref, :ceil, 1)",
      { id, ref, ceil },
    ]);
  }
  const ensurePrincipal = (ref: string, ceil = 1): number => {
    const hit = principalId.get(ref);
    if (hit !== undefined) return hit;
    const id = principalId.size + 1;
    principalId.set(ref, id);
    exec([
      "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (:id, :ref, :ceil, 1)",
      { id, ref, ceil },
    ]);
    return id;
  };

  const scopeRows = all(
    "SELECT scope_key AS key, kind FROM sp_scopes ORDER BY scope_key",
  );
  const extraScopes = all(
    "SELECT DISTINCT scope_key AS key FROM sp_memories WHERE scope_key NOT IN (SELECT scope_key FROM sp_scopes) ORDER BY scope_key",
  );
  for (const s of [...scopeRows, ...extraScopes]) {
    const key = String(s.key);
    if (scopeId.has(key)) continue;
    const id = scopeId.size + 1;
    scopeId.set(key, id);
    exec([
      "INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (:id, :key, 3, 'auto')",
      { id, key },
    ]);
    ensureGrant(1, id, 31);
  }
  const ensureScope = (key: string): number => {
    const hit = scopeId.get(key);
    if (hit !== undefined) return hit;
    const id = scopeId.size + 1;
    scopeId.set(key, id);
    exec([
      "INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (:id, :key, 3, 'auto')",
      { id, key },
    ]);
    ensureGrant(1, id, 31);
    return id;
  };

  // Preserve v3 run tags as `sg_run(kind='import')`, exempt from the 10-rule cap.
  const runRows = safeAll(
    old,
    "SELECT DISTINCT run FROM sp_commits WHERE run IS NOT NULL ORDER BY run",
  );
  const memoryRunMap = new Map<number, number>();
  for (const r of runRows) {
    const runName = String(r.run);
    const firstScopeRow = safeAll(
      old,
      "SELECT scope_key FROM sp_commits WHERE run = ? LIMIT 1",
      [runName],
    )[0];
    const sid = ensureScope(
      firstScopeRow ? String(firstScopeRow.scope_key) : "space",
    );
    const rid = runIdMap.size + 1;
    runIdMap.set(runName, rid);
    exec([
      "INSERT INTO sg_run (id, scope, kind, base, spec, lease, state) VALUES (:id, :scope, 'import', 1, :spec, :lease, 1)",
      {
        id: rid,
        scope: sid,
        spec: JSON.stringify({ v3_run: runName }),
        lease: INF,
      },
    ]);
  }
  for (const c of safeAll(
    old,
    "SELECT target_id, run FROM sp_commits WHERE target_type = 'memory' AND run IS NOT NULL",
  )) {
    const rid = runIdMap.get(String(c.run));
    if (rid !== undefined) memoryRunMap.set(Number(c.target_id), rid);
  }

  // Load cross-slot `sp_covers` replacements so they become `sg_cover`.
  const coversByMem = new Map<number, number[]>();
  for (const c of safeAll(
    old,
    "SELECT memory_id, replaced FROM sp_covers WHERE replaced IS NOT NULL",
  )) {
    const mid = Number(c.memory_id);
    const rep = Number(c.replaced);
    coversByMem.set(mid, [...(coversByMem.get(mid) ?? []), rep]);
  }

  // 2. Memories (excluding digest/dream cards, handled with artifacts).
  const memRows = all(
    `SELECT m.*, coalesce(m.approved_at, m.created_at) AS decided,
      (SELECT json_group_array(e.dst_id) FROM sp_edges e
       WHERE e.src_id = m.id AND e.relation = 'supersedes' AND e.state = 'accepted') AS prev
     FROM sp_memories m
     WHERE m.origin NOT IN ('digest', 'dream') AND m.status IN ('approved', 'proposed')
     ORDER BY decided, m.id`,
  );

  for (const m of memRows) {
    const oldId = Number(m.id);
    const privacyState = String(m.privacy_state ?? "clean");
    if (privacyState === "held" || privacyState === "unchecked") {
      report.held.push(oldId);
      continue;
    }
    const scope = ensureScope(String(m.scope_key));
    const decided = Number(m.decided ?? 0);
    const createdAt = Number(m.created_at ?? decided);
    const prevAll = JSON.parse(String(m.prev ?? "[]")) as number[];
    const coverRefs = coversByMem.get(oldId) ?? [];
    const allPrev = [...new Set([...prevAll, ...coverRefs])];
    const firstPrev = allPrev.find((p) => slotKey.has(p));
    const key =
      firstPrev !== undefined ? slotKey.get(firstPrev)! : `v3:${oldId}`;
    const ok = String(m.status) === "approved";
    const isCover =
      ok && (String(m.authority) === "observed" || String(m.origin) === "ai");
    const writerRef = m.proposed_by ? String(m.proposed_by) : "system";
    const writerId = ensurePrincipal(writerRef, 1);

    let actor: CellActor;
    let sourceLabel: number;
    let sourceAuthor: number;
    if (!ok) {
      actor = {
        id: 1,
        rank: 0,
        label: 1,
        run: memoryRunMap.get(oldId) ?? null,
      };
      sourceLabel = 1;
      sourceAuthor = writerId;
    } else if (isCover) {
      ensureGrant(writerId, scope, 7);
      actor = {
        id: writerId,
        rank: 1,
        label: 1,
        run: memoryRunMap.get(oldId) ?? null,
      };
      sourceLabel = 1;
      sourceAuthor = writerId;
    } else {
      actor = {
        id: 1,
        rank: 3,
        label: 4,
        run: memoryRunMap.get(oldId) ?? null,
      };
      sourceLabel = 4;
      sourceAuthor = m.approved_by
        ? ensurePrincipal(String(m.approved_by), 2)
        : 1;
    }

    const vf =
      m.valid_from !== null && m.valid_from !== undefined
        ? Number(m.valid_from)
        : decided;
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

    const bad =
      vf >= vt && (m.superseded_by === null || m.superseded_by === undefined);
    const overLifecycle =
      String(m.lifecycle) === "superseded" &&
      (m.superseded_by === null || m.superseded_by === undefined);
    if (bad) report.broken.push(oldId);
    if (overLifecycle) report.ended.push(oldId);
    const skipSpan = bad || overLifecycle || vf >= vt;

    const sourceRef = m.source_ref ? String(m.source_ref) : null;
    const root = sourceRef ? (roots.get(sourceRef) ?? null) : null;
    const said = Math.min(decided, root?.said ?? INF);
    const overClaimIds = allPrev
      .map((p) => report.claim.get(p))
      .filter((x): x is number => x !== undefined);

    const [claimId] = inCell(
      run,
      retain(actor, decided, {
        scope,
        source: {
          ref: `v3:m${oldId}`,
          fp: `v3:m${oldId}`,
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
                key,
                value: String(m.content_hash ?? ""),
                text: String(m.body ?? ""),
                head: String(m.title ?? ""),
                kind: KIND[String(m.kind)] ?? "event",
                vf,
                vt,
                said,
                over: overClaimIds,
              },
            ],
      }),
    );

    const [[seqRow]] = run([["SELECT max(seq) AS seq FROM sg_commit", {}]]);
    const seq = Number(seqRow.seq);
    if (sourceRef && !root) roots.set(sourceRef, { id: seq, said });
    if (claimId === undefined) continue;
    const [[spanRow]] = run([
      [
        "SELECT state FROM sg_span WHERE claim = :c ORDER BY tf DESC LIMIT 1",
        { c: claimId },
      ],
    ]);
    slotKey.set(oldId, key);
    report.claim.set(oldId, claimId);
    if (spanRow && Number(spanRow.state) === 1) {
      if (isCover) report.covers++;
      else report.adopted++;
      if (
        !isCover &&
        Number(m.pinned) === 1 &&
        (m.superseded_by === null || m.superseded_by === undefined) &&
        String(m.lifecycle) === "current"
      ) {
        pinnedGround.push({ scope, key, at: decided });
      }
      // Record cross-slot ground replacements when a single v3 memory replaced multiple slots.
      if (!isCover) {
        for (const p of allPrev) {
          const prevSlot = slotKey.get(p);
          const prevClaim = report.claim.get(p);
          if (prevSlot && prevSlot !== key && prevClaim !== undefined) {
            exec(
              [
                `UPDATE sg_span SET tt = :seq, by = :c WHERE claim = :p AND tt = ${INF} AND state = 1 AND auto_by IS NULL`,
                { seq, c: claimId, p: prevClaim },
              ],
              [
                "INSERT INTO sg_span (claim, tf, vf, vt, state, rank) SELECT claim, :seq, vf, min(vt, :vf), 1, rank FROM sg_span WHERE claim = :p AND tt = :seq AND auto_by IS NULL AND vf < :vf",
                { seq, vf, p: prevClaim },
              ],
            );
          }
        }
      }
    } else if (ok) {
      report.proposed.push(oldId);
    }
  }

  // 3. Pin approved ground memories AFTER all memories are imported.
  for (const p of pinnedGround) {
    try {
      inCell(
        run,
        pin({ id: 1, rank: 3, label: 4 }, p.at + 1, {
          scope: p.scope,
          key: p.key,
          locked: 1,
        }),
      );
    } catch {
      report.stalePins.push(`pin:${p.key}`);
    }
  }

  // 4. Active skills and approved digest/dream cards.
  const [[lastCommit]] = run([
    ["SELECT max(seq) + 1 AS seq, max(at) AS at FROM sg_commit", {}],
  ]);
  const artSeq = Number(lastCommit.seq);
  const artAt = Number(lastCommit.at ?? 0);
  exec([
    "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (:seq, :at, 1, 3, 4, 'migrate')",
    { seq: artSeq, at: artAt },
  ]);
  let artId = artSeq * 4096;

  const skillRows = all(
    `SELECT 'skill' AS kind, s.scope_key, s.name, v.body, 3 AS rank, s.id AS old,
       (SELECT json_group_array(json_array(x.memory_id, x.memory_version = m.version))
        FROM sp_skill_sources x LEFT JOIN sp_memories m ON m.id = x.memory_id
        WHERE x.version_id = v.id) AS deps
     FROM sp_skills s
     JOIN sp_skill_versions v ON v.skill_id = s.id AND v.version = s.current_version
     WHERE s.status = 'active'
     UNION ALL
     SELECT 'digest', d.scope_key, 'v3:' || d.id, d.body, 1, d.id,
       (SELECT json_group_array(json_array(x.memory_id, x.memory_version = m.version))
        FROM sp_digest_members x LEFT JOIN sp_memories m ON m.id = x.memory_id
        WHERE x.digest_id = d.id)
     FROM sp_memories d
     WHERE d.origin IN ('digest', 'dream') AND d.status = 'approved'
       AND d.privacy_state IN ('clean', 'redacted')`,
  );

  for (const a of skillRows) {
    const scope = ensureScope(String(a.scope_key));
    const kind = String(a.kind);
    const deps = JSON.parse(String(a.deps ?? "[]")) as [number, number][];
    let depClaims: number[] = deps
      .filter(([mid]) => report.claim.has(mid))
      .map(([mid]) => report.claim.get(mid)!);
    let active =
      deps.length > 0 &&
      deps.every(([mid, same]) => !!same && report.claim.has(mid));

    // Z1 §3.4: active skills without source memories receive one premise claim so they stay visible.
    if (kind === "skill" && deps.length === 0) {
      const [premiseId] = inCell(
        run,
        retain({ id: 1, rank: 3, label: 4 }, artAt + 1, {
          scope,
          source: {
            ref: `v3:skill-premise:${String(a.old)}`,
            body: `Premise for active skill ${String(a.name)}`,
            kind: "decision",
            said: artAt,
          },
          clauses: [
            {
              key: `v3:skill:${String(a.old)}`,
              value: `skill:${String(a.name)}`,
              text: `Active skill premise: ${String(a.name)}`,
              kind: "rule",
              vf: 0,
              said: artAt,
            },
          ],
        }),
      );
      if (premiseId !== undefined) {
        depClaims = [premiseId];
        active = true;
      }
    }

    if (!active) report.stalePins.push(`${kind}:${String(a.old)}`);
    const [[curCommit]] = run([
      ["SELECT max(seq) AS seq, max(at) AS at FROM sg_commit", {}],
    ]);
    const tf = Number(curCommit.seq);
    if (Math.floor(artId / 4096) !== tf) {
      artId = tf * 4096;
    }
    const useId = ++artId;
    if (useId >= (tf + 1) * 4096) {
      const nextSeq = tf + 1;
      exec([
        "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (:seq, :at, 1, 3, 4, 'migrate')",
        { seq: nextSeq, at: Number(curCommit.at ?? artAt) },
      ]);
      artId = nextSeq * 4096 + 1;
    }
    const finalId = artId;
    const finalTf = Math.floor(finalId / 4096);
    exec(
      [
        "INSERT INTO sg_artifact (id, scope, kind, name, body, state, rank, tf) VALUES (:id, :scope, :kind, :name, :body, :state, :rank, :tf)",
        {
          id: finalId,
          scope,
          kind,
          name: String(a.name),
          body: String(a.body ?? ""),
          state: +active,
          rank: Number(a.rank),
          tf: finalTf,
        },
      ],
      ...[...new Set(depClaims)].map((c): CellStatement => [
        "INSERT INTO sg_dep (artifact, claim) VALUES (:id, :c)",
        { id: finalId, c },
      ]),
    );
    if (kind === "skill" && active) report.skills++;
  }

  // 5. Revoke deleted sources.
  for (const s of all(
    "SELECT DISTINCT memory_id FROM sp_memory_sources WHERE visibility_key = '!deleted'",
  )) {
    exec([
      "UPDATE sg_source SET open = 0 WHERE ref = :r",
      { r: `v3:m${String(s.memory_id)}` },
    ]);
  }

  // 6. Switch scopes with `approve` mode (or all scopes if global auto-approve was OFF).
  const settingsRow = safeAll(
    old,
    "SELECT config_json FROM sp_settings WHERE id = 1",
  )[0];
  let globalAutoApprove = true;
  if (settingsRow?.config_json) {
    try {
      const cfg = JSON.parse(String(settingsRow.config_json)) as {
        autoApproveAgentWrites?: boolean;
      };
      if (cfg.autoApproveAgentWrites === false) globalAutoApprove = false;
    } catch {
      /* Default true on unparseable config. */
    }
  }
  const approveScopes = new Set<string>();
  for (const row of safeAll(
    old,
    "SELECT scope_key FROM sp_scope_modes WHERE review_mode = 'approve'",
  )) {
    approveScopes.add(String(row.scope_key));
  }
  const [[modeClock]] = run([["SELECT max(at) AS at FROM sg_commit", {}]]);
  const switchAt = Number(modeClock.at ?? 0) + 1;
  for (const [key, sid] of scopeId.entries()) {
    if (!globalAutoApprove || approveScopes.has(key)) {
      inCell(
        run,
        mode({ id: 1, rank: 3, label: 4 }, switchAt, {
          scope: sid,
          to: "approve",
        }),
      );
    }
  }

  // 7. Record migrated counts for sessions and dismissed proposals without losing metadata.
  report.sessionsMigrated = Number(
    safeAll(old, "SELECT count(*) AS n FROM sp_session_turns")[0]?.n ?? 0,
  );
  report.dismissedMigrated = Number(
    safeAll(old, "SELECT count(*) AS n FROM sp_dismissed")[0]?.n ?? 0,
  );
  exec(
    [
      "INSERT OR IGNORE INTO sg_state (k, v) VALUES ('migrated_sessions', :v)",
      { v: String(report.sessionsMigrated) },
    ],
    [
      "INSERT OR IGNORE INTO sg_state (k, v) VALUES ('migrated_dismissed', :v)",
      { v: String(report.dismissedMigrated) },
    ],
  );

  // 8. Suspend stopped writers LAST so their historical rows stay intact and hidden.
  for (const p of all(
    "SELECT ref FROM sp_principals WHERE state = 'suspended'",
  )) {
    const pid = principalId.get(String(p.ref));
    if (pid !== undefined && pid !== 1) {
      inCell(
        run,
        suspend({ id: 1, rank: 3, label: 4 }, switchAt + 1, {
          principal: pid,
          on: 1,
        }),
      );
    }
  }

  return report;
}
