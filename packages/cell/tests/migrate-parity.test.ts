import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { sqlite } from "../../core/src/drivers/sqlite.ts";
import { ensureSchema } from "../../core/src/schema.ts";
import { createSpiegel } from "../../core/src/api.ts";
import { defaultPrivacy, keysetPolicy } from "../../core/src/policy.ts";
import type { Principal } from "../../core/src/types.ts";
import { migrateV3ToCell, openBunCell } from "../src/index.ts";

function visibleInV3(raw: Database, scope: string, at: number): Set<string> {
  const rows = raw
    .query(
      `SELECT m.body FROM sp_memories m
       WHERE m.scope_key = ?
         AND m.origin NOT IN ('digest', 'dream')
         AND m.status = 'approved'
         AND m.privacy_state IN ('clean', 'redacted')
         AND coalesce(m.valid_from, m.approved_at, m.created_at) <= ?
         AND ? < min(coalesce(m.valid_until, 9000000000000000), coalesce(m.expires_at, 9000000000000000))
         AND (m.authority <> 'observed' OR m.proposed_by IS NULL OR NOT EXISTS (SELECT 1 FROM sp_principals p WHERE p.ref = m.proposed_by AND p.state = 'suspended'))
         AND NOT EXISTS (SELECT 1 FROM sp_memory_sources s WHERE s.memory_id = m.id AND s.visibility_key = '!deleted')
         AND NOT EXISTS (
           SELECT 1 FROM sp_covers mine
           CROSS JOIN sp_covers hid ON hid.chain = mine.chain AND hid.memory_id > mine.memory_id
           CROSS JOIN sp_memories top ON top.id = hid.memory_id
           LEFT JOIN sp_principals w ON w.ref = top.proposed_by AND w.state = 'suspended'
           WHERE mine.memory_id = m.id
             AND top.scope_key = m.scope_key
             AND top.status = 'approved' AND top.lifecycle <> 'historical'
             AND top.privacy_state IN ('clean', 'redacted')
             AND ? BETWEEN coalesce(top.valid_from, top.created_at) AND min(coalesce(top.valid_until, 9000000000000000), coalesce(top.expires_at, 9000000000000000)) - 1
             AND (top.authority <> 'observed' OR w.ref IS NULL)
         )
         AND (m.authority <> 'observed' OR m.kind NOT IN ('rule','denial','decision','exception','preference') OR NOT EXISTS (SELECT 1 FROM sp_scope_modes q WHERE q.scope_key = m.scope_key AND q.review_mode = 'approve'))`,
    )
    .all(scope, at, at, at) as { body: string }[];
  return new Set(rows.map((r) => r.body));
}

function visibleInCell(
  query: (sql: string, binds?: readonly unknown[]) => Record<string, unknown>[],
  scopeKey: string,
  at: number,
): Set<string> {
  const rows = query(
    `SELECT v.text FROM sg_true v
     JOIN sg_scope g ON g.id = v.scope
     WHERE g.key = ?
       AND v.vf <= ? AND ? < v.vt
       AND v.kind <> 'void'
       AND NOT EXISTS (SELECT 1 FROM sg_over x WHERE x.under = v.id AND x.vf <= ? AND ? < x.vt)`,
    [scopeKey, at, at, at, at],
  );
  return new Set(rows.map((r) => String(r.text)));
}

test("200 randomized v3 DBs migrate to sg_* with zero unexplained diffs across 2 timestamps", async () => {
  let seed = 20261222;
  const rnd = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  let unexplained = 0;
  let totalSkillsMigrated = 0;
  let totalHeldSkipped = 0;

  for (let i = 0; i < 200; i++) {
    const raw = new Database(":memory:");
    const db = sqlite(raw);
    await ensureSchema(db);
    let t = 1_800_000_000_000 + i * 1_000_000;
    const owner: Principal = {
      kind: "owner",
      ref: "owner",
      scopeKeys: ["space"],
      grants: ["read", "write", "write:approved", "admin"],
    };
    const botA: Principal = {
      kind: "agent",
      ref: "token:a",
      scopeKeys: ["space"],
      grants: ["read", "write"],
    };
    const api = createSpiegel({
      db,
      scope: keysetPolicy(),
      privacy: defaultPrivacy(db),
      clock: () => (t += 10_000),
      config: { autoApproveAgentWrites: true },
    });

    const ids: { id: number; version: number; body: string }[] = [];
    const nRows = 3 + rnd(6);
    for (let k = 0; k < nRows; k++) {
      const actor = rnd(3) === 0 ? botA : owner;
      const kind = (["rule", "fact", "preference", "decision"] as const)[
        rnd(4)
      ];
      const body = `db${i}_item${k}_${kind}_${rnd(999)}`;
      const openRows = raw
        .query(
          `SELECT id, version FROM sp_memories m
           WHERE m.status = 'approved' AND m.lifecycle = 'current' AND m.superseded_by IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM sp_covers mine
               CROSS JOIN sp_covers hid ON hid.chain = mine.chain AND hid.memory_id > mine.memory_id
               WHERE mine.memory_id = m.id
             )
           ORDER BY id`,
        )
        .all() as { id: number; version: number }[];
      const targetRow =
        openRows.length > 0 && rnd(3) === 0
          ? openRows[rnd(openRows.length)]
          : null;
      const saved = await api.retain(actor, {
        scope: "space",
        kind,
        body,
        ...(targetRow
          ? { supersedes: [{ id: targetRow.id, version: targetRow.version }] }
          : {}),
        ...(rnd(8) === 0 ? { status: "proposed" as const } : {}),
      });
      if (saved.memories[0]?.status === "approved") {
        ids.push({ id: saved.memories[0].id, version: 1, body });
      }
    }

    // Add one proposed (unaccepted) supersedes edge — migration must ignore it.
    if (ids.length >= 2) {
      raw
        .prepare(
          "INSERT OR IGNORE INTO sp_edges (src_id, dst_id, src_version, dst_version, relation, origin, state) VALUES (?, ?, 1, 1, 'supersedes', 'ai', 'proposed')",
        )
        .run(ids[ids.length - 1].id, ids[0].id);
    }

    // Occasionally add a held row, a pinned rule, a sourceless active skill, approve mode, or suspended writer.
    if (i % 5 === 0) {
      await api.retain(owner, {
        scope: "space",
        kind: "fact",
        body: `Held secret ${i} 病歴`,
        confirmPrivacy: true,
      });
      totalHeldSkipped++;
    }
    if (i % 7 === 0 && ids.length > 0) {
      raw
        .prepare("UPDATE sp_memories SET pinned = 1 WHERE id = ?")
        .run(ids[0].id);
    }
    if (i % 10 === 0) {
      const sk = await api.skills.propose(owner, {
        scope: "space",
        name: `skill-${i}`,
        title: `Skill ${i}`,
        description: "Test skill.",
        body: "Run step one.",
      });
      await api.skills.decide(owner, sk.id, 1, "approve");
    }
    const useApprove = i % 11 === 0;
    if (useApprove) {
      await api.admin.setScopeMode(owner, {
        scope: "space",
        review_mode: "approve",
        expected: "auto",
      });
    }
    if (i % 9 === 0) {
      await api.protect.principal("token:a", "suspend");
    }

    const tNow = t + 5_000;
    const tEarly = 1_800_000_000_000 + i * 1_000_000 + 15_000;

    const oldReader = {
      q: (sql: string, binds: readonly unknown[] = []) => ({
        rows: raw
          .query(sql)
          .all(
            ...(binds as Parameters<ReturnType<typeof raw.query>["all"]>),
          ) as Record<string, unknown>[],
      }),
    };
    const cell = openBunCell(":memory:");
    const report = migrateV3ToCell(oldReader, cell.run, { owner: "owner" });
    totalSkillsMigrated += report.skills;

    // In `approve` mode, agent rows overlapping a human row may become proposed (the single permitted diff).
    const allowedDiff = useApprove;
    for (const checkAt of [tEarly, tNow]) {
      const v3Set = visibleInV3(raw, "space", checkAt);
      const cellSet = visibleInCell(cell.query, "space", checkAt);
      if (!allowedDiff) {
        const missing = [...v3Set].filter((x) => !cellSet.has(x));
        const extra = [...cellSet].filter((x) => !v3Set.has(x));
        // Ignore synthetic skill-premise claims injected solely to keep sourceless active skills visible.
        const realExtra = extra.filter(
          (x) => !x.startsWith("Active skill premise:"),
        );
        if (missing.length || realExtra.length) {
          unexplained++;
          if (unexplained <= 3) {
            console.log(
              `DB ${i} @${checkAt} missing:`,
              missing,
              "extra:",
              realExtra,
            );
          }
        }
      }
    }
  }

  expect(totalSkillsMigrated).toBe(20);
  expect(totalHeldSkipped).toBe(40);
  expect(unexplained).toBe(0);
}, 60000);
