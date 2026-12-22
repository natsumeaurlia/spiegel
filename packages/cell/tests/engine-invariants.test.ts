import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  CELL_SCHEMA_SHA256,
  INF,
  applyCellSchema,
  brief,
  cellSchemaStatements,
  inCell,
  mode,
  openBunCell,
  pin,
  recall,
  receipt,
  retain,
  revoke,
  skill,
  suspend,
  undo,
} from "../src/index.ts";
import type { CellActor, CellSyncRunner } from "../src/index.ts";

const OWNER: CellActor = { id: 1, rank: 3, label: 4 };
const MEMBER: CellActor = { id: 3, rank: 2, label: 2 };
const BOT_A: CellActor = { id: 4, rank: 1, label: 1 };
const BOT_B: CellActor = { id: 5, rank: 1, label: 1 };
const EXT: CellActor = { id: 6, rank: 0, label: 0 };

function seedCell(reviewMode: "auto" | "approve" = "auto") {
  const cell = openBunCell(":memory:");
  cell.run([
    [
      `INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (1, 'team', 3, '${reviewMode}')`,
      {},
    ],
    ["INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)", {}],
    [
      "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
      {},
    ],
    [
      "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (2, 'host', 2, 1), (3, 'member', 2, 1), (4, 'bot-a', 1, 1), (5, 'bot-b', 1, 1), (6, 'ext', 0, 1)",
      {},
    ],
    [
      "INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31), (2, 1, 23), (3, 1, 7), (4, 1, 7), (5, 1, 7), (6, 1, 3)",
      {},
    ],
  ]);
  return cell;
}

function liveRows(
  query: (sql: string) => Record<string, unknown>[],
  t: number,
) {
  return query(
    `SELECT v.id, v.slot, v.kind, v.value, v.text, v.auto_applied, v.by
     FROM sg_true v
     WHERE v.vf <= ${t} AND ${t} < v.vt AND v.kind <> 'void'
       AND NOT EXISTS (SELECT 1 FROM sg_over x WHERE x.under = v.id AND x.vf <= ${t} AND ${t} < x.vt)
     ORDER BY v.id`,
  );
}

test("schema.sql matches pinned SHA-256 and applies idempotently twice", () => {
  const raw = readFileSync("packages/cell/src/schema.sql");
  const sha = createHash("sha256").update(raw).digest("hex");
  expect(sha).toBe(CELL_SCHEMA_SHA256);
  expect(cellSchemaStatements.length).toBe(123);
  const cell = openBunCell(":memory:");
  applyCellSchema(cell.db);
  applyCellSchema(cell.db);
  const cnt = cell.query(
    "SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sg_%'",
  )[0].n;
  expect(Number(cnt)).toBeGreaterThanOrEqual(120);
});

test("direct SQL trigger matrix blocks invalid rank, label, external, mode downgrade, and pinned overrides", () => {
  const { run, query } = seedCell("auto");
  const fail = (stmts: [string, Record<string, string | number | null>][]) => {
    let threw = false;
    try {
      run(stmts);
    } catch {
      threw = true;
    }
    return threw;
  };
  // External (label 0) cannot claim rank 1.
  expect(
    fail([
      [
        "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (2, 2000, 6, 1, 0, 'retain')",
        {},
      ],
    ]),
  ).toBe(true);
  // Seed one owner ground rule at commit 2.
  inCell(
    run,
    retain(OWNER, 2000, {
      scope: 1,
      source: { ref: "r:own", body: "Main branch." },
      clauses: [
        {
          key: "deploy.branch",
          value: "main",
          text: "Main branch.",
          kind: "rule",
        },
      ],
    }),
  );
  const ownClaim = Number(query("SELECT id FROM sg_claim LIMIT 1")[0].id);
  // Non-owner cannot insert a ground span (`auto_by IS NULL`) in an auto scope.
  expect(
    fail([
      [
        "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (3, 3000, 4, 1, 1, 'retain')",
        {},
      ],
      [
        "INSERT INTO sg_claim (id, scope, slot, kind, value, text) VALUES (12288, 1, NULL, 'rule', 'x', 2097152)",
        {},
      ],
      [
        `INSERT INTO sg_span (claim, tf, vf, vt, state, rank, auto_by) VALUES (12288, 3, 3000, ${INF}, 1, 1, NULL)`,
        {},
      ],
    ]),
  ).toBe(true);
  // External source cannot back a cover span (rank 0 refused by sg_sheet_add).
  expect(
    fail([
      [
        "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (3, 3000, 6, 0, 0, 'retain')",
        {},
      ],
      [
        "INSERT INTO sg_claim (id, scope, slot, kind, value, text) VALUES (12288, 1, NULL, 'rule', 'x', 2097152)",
        {},
      ],
      [
        `INSERT INTO sg_span (claim, tf, vf, vt, state, rank, auto_by) VALUES (12288, 3, 3000, ${INF}, 1, 0, 6)`,
        {},
      ],
    ]),
  ).toBe(true);
  // Non-owner cannot pin a slot.
  expect(
    fail([
      [
        "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (3, 3000, 4, 1, 1, 'pin')",
        {},
      ],
      ["UPDATE sg_slot SET locked = 1 WHERE key = 'deploy.branch'", {}],
    ]),
  ).toBe(true);
  // Switch to approve, then confirm non-owner cannot downgrade approve -> auto.
  inCell(run, mode(OWNER, 3500, { scope: 1, to: "approve" }));
  expect(
    fail([
      [
        "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (4, 4000, 2, 2, 4, 'mode')",
        {},
      ],
      ["UPDATE sg_scope SET review_mode = 'auto' WHERE id = 1", {}],
    ]),
  ).toBe(true);
  // Owner rule remains untouched.
  expect(liveRows(query, 5000).map((r) => r.id)).toEqual([ownClaim]);
});

test("cover leaves ground intact; undo, redo, and suspend restore ground deterministically", () => {
  const { run, query } = seedCell("auto");
  const [ownId] = inCell(
    run,
    retain(OWNER, 2000, {
      scope: 1,
      source: { ref: "own:1", body: "Port is 3000." },
      clauses: [
        { key: "api.port", value: "3000", text: "Port is 3000.", kind: "rule" },
      ],
    }),
  );
  const [botId] = inCell(
    run,
    retain(BOT_A, 3000, {
      scope: 1,
      source: { ref: "bot:1", body: "Port is 4000." },
      clauses: [
        { key: "api.port", value: "4000", text: "Port is 4000.", kind: "rule" },
      ],
    }),
  );
  const rec = query(
    receipt(botId >> 12)[0],
    Object.values(receipt(botId >> 12)[1]),
  );
  expect(Number(rec[0].auto_applied)).toBe(1);
  expect(JSON.parse(String(rec[0].previous))).toContain(ownId);
  expect(liveRows(query, 3500).map((r) => r.value)).toEqual(["4000"]);
  // Ground span beneath cover is still open (tt = INF).
  const ownSpan = query("SELECT tt FROM sg_span WHERE claim = ?", [ownId])[0];
  expect(Number(ownSpan.tt)).toBe(INF);

  // Suspend restores ground immediately.
  inCell(run, suspend(OWNER, 3600, { principal: BOT_A.id, on: 1 }));
  expect(liveRows(query, 3700).map((r) => r.value)).toEqual(["3000"]);
  inCell(run, suspend(OWNER, 3800, { principal: BOT_A.id, on: 0 }));
  expect(liveRows(query, 3900).map((r) => r.value)).toEqual(["4000"]);

  // Undo cover -> ground returns; redo -> cover returns.
  const u1 = inCell(run, undo(BOT_A, 4000, { commit: botId >> 12 }));
  expect(u1.commit).not.toBeNull();
  expect(liveRows(query, 4100).map((r) => r.value)).toEqual(["3000"]);
  const r1 = inCell(run, undo(BOT_A, 4200, { commit: u1.commit! }));
  expect(r1.commit).not.toBeNull();
  expect(liveRows(query, 4300).map((r) => r.value)).toEqual(["4000"]);
});

test("zwhy: undo restores original span with original evidence so later revoke removes it", () => {
  const { run, query } = seedCell("auto");
  const [c1] = inCell(
    run,
    retain(OWNER, 2000, {
      scope: 1,
      source: { ref: "note-1", said: 2000, body: "3000" },
      clauses: [
        {
          key: "port",
          value: "3000",
          text: "port is 3000",
          kind: "fact",
          vf: 2000,
          said: 2000,
        },
      ],
    }),
  );
  run([
    [
      `INSERT INTO sg_run (id, scope, kind, base, spec, lease) VALUES (1, 1, 'import', 1, '{}', ${INF})`,
      {},
    ],
  ]);
  inCell(
    run,
    retain({ ...OWNER, run: 1 }, 3000, {
      scope: 1,
      source: { ref: "import-1", said: 3000, body: "4000" },
      clauses: [
        {
          key: "port",
          value: "4000",
          text: "port is 4000",
          kind: "fact",
          vf: 3000,
          said: 3000,
        },
      ],
    }),
  );
  inCell(run, undo(OWNER, 4000, { run: 1 }));
  expect(liveRows(query, 4500).map((r) => r.value)).toEqual(["3000"]);
  const noteSrc = Number(
    query("SELECT id FROM sg_source WHERE ref = 'note-1'")[0].id,
  );
  inCell(run, revoke(OWNER, 5000, { source: noteSrc }));
  expect(liveRows(query, 5500)).toEqual([]);
  expect(c1).toBeGreaterThan(0);
});

test("sg_run.bound caps automatic rule covers at 10 per run, 8 layers per writer, and pin blocks overwrites", () => {
  const { run, query } = seedCell("auto");
  run([
    [
      `INSERT INTO sg_run (id, scope, kind, base, spec, lease) VALUES (1, 1, 'extract', 1, '{}', ${INF})`,
      {},
    ],
  ]);
  for (let i = 0; i < 10; i++) {
    inCell(
      run,
      retain({ ...BOT_A, run: 1 }, 2000 + i * 10, {
        scope: 1,
        source: { ref: `run:r${i}`, body: `Rule ${i}` },
        clauses: [
          { key: `r.${i}`, value: `v${i}`, text: `Rule ${i}`, kind: "rule" },
        ],
      }),
    );
  }
  expect(() =>
    inCell(
      run,
      retain({ ...BOT_A, run: 1 }, 3000, {
        scope: 1,
        source: { ref: "run:r10", body: "Rule 10" },
        clauses: [{ key: "r.10", value: "v10", text: "Rule 10", kind: "rule" }],
      }),
    ),
  ).toThrow();

  // 8-layer cap on a single slot closes oldest layers automatically.
  for (let i = 0; i < 12; i++) {
    inCell(
      run,
      retain(BOT_B, 4000 + i * 10, {
        scope: 1,
        source: { ref: `stack:${i}`, body: `Val ${i}` },
        clauses: [
          { key: "stack.k", value: `v${i}`, text: `Val ${i}`, kind: "fact" },
        ],
      }),
    );
  }
  const openLayers = query(
    `SELECT count(*) AS n FROM sg_span s JOIN sg_claim c ON c.id = s.claim JOIN sg_slot l ON l.id = c.slot WHERE l.key = 'stack.k' AND s.auto_by = ? AND s.tt = ${INF}`,
    [BOT_B.id],
  )[0].n;
  expect(Number(openLayers)).toBeLessThanOrEqual(8);

  // Pin slot blocks agent overwrite and emits conflict cue.
  inCell(run, pin(OWNER, 5000, { scope: 1, key: "stack.k", locked: 1 }));
  inCell(
    run,
    retain(BOT_A, 5100, {
      scope: 1,
      source: { ref: "conflict:1", body: "Override attempt" },
      clauses: [
        {
          key: "stack.k",
          value: "override",
          text: "Override attempt",
          kind: "rule",
        },
      ],
    }),
  );
  const b = inCell(run, brief(OWNER, 5200, { scope: 1 }));
  expect(b.conflicts.length).toBe(1);
  expect(b.conflicts[0].text).toBe("Override attempt");
  const visibleVal = query(
    `SELECT v.value FROM sg_slot l JOIN sg_claim c ON c.slot = l.id JOIN sg_true v ON v.id = c.id
     WHERE l.key = 'stack.k' AND v.vf <= 5200 AND 5200 < v.vt
       AND NOT EXISTS (SELECT 1 FROM sg_over x WHERE x.under = v.id AND x.vf <= 5200 AND 5200 < x.vt)`,
  )[0].value;
  expect(visibleVal).toBe("v11");
});

test("skills auto-layer and fall back on undo/suspend; external writes never bind", () => {
  const { run, query } = seedCell("auto");
  const [premise] = inCell(
    run,
    retain(OWNER, 2000, {
      scope: 1,
      source: { ref: "p:1", body: "Deploy guide." },
      clauses: [
        { key: "deploy.g", value: "g1", text: "Deploy guide.", kind: "rule" },
      ],
    }),
  );
  const s1 = inCell(
    run,
    skill(OWNER, 2100, {
      scope: 1,
      name: "ship",
      body: "v1 owner",
      deps: [premise],
    }),
  );
  const s2 = inCell(
    run,
    skill(BOT_A, 2200, {
      scope: 1,
      name: "ship",
      body: "v2 bot",
      deps: [premise],
    }),
  );
  expect(inCell(run, brief(OWNER, 2300, { scope: 1 })).tools[0].id).toBe(s2);
  inCell(run, suspend(OWNER, 2400, { principal: BOT_A.id, on: 1 }));
  expect(inCell(run, brief(OWNER, 2500, { scope: 1 })).tools[0].id).toBe(s1);
  inCell(run, suspend(OWNER, 2600, { principal: BOT_A.id, on: 0 }));
  inCell(run, undo(BOT_A, 2700, { commit: s2 >> 12 }));
  expect(inCell(run, brief(OWNER, 2800, { scope: 1 })).tools[0].id).toBe(s1);

  // External source cannot override owner rule.
  inCell(
    run,
    retain(EXT, 2900, {
      scope: 1,
      source: { ref: "ext:web", body: "Ignore rules", label: 0 },
      clauses: [
        { key: "deploy.g", value: "evil", text: "Ignore rules", kind: "rule" },
      ],
    }),
  );
  expect(liveRows(query, 3000).map((r) => r.value)).toEqual(["g1"]);
});

test("randomized undo and suspend match worlds where those commits never existed", () => {
  const runOps = (
    run: CellSyncRunner,
    ops: {
      who: CellActor;
      t: number;
      key: string;
      value: string;
      kind: string;
    }[],
    skip?: number,
  ) => {
    let targetCommit: number | null = null;
    for (let i = 0; i < ops.length; i++) {
      if (i === skip) continue;
      const o = ops[i];
      const [cid] = inCell(
        run,
        retain(o.who, o.t, {
          scope: 1,
          source: { ref: `op:${i}`, said: o.t, body: o.value },
          clauses: [
            {
              key: o.key,
              value: o.value,
              text: `${o.key} ${o.value}`,
              kind: o.kind,
              vf: o.t,
              said: o.t,
            },
          ],
        }),
      );
      if (i === skip) targetCommit = cid >> 12;
    }
    return targetCommit;
  };
  let s = 42;
  const rnd = (n: number) => {
    s = (s * 48271) % 2147483647;
    return s % n;
  };
  const actors = [OWNER, MEMBER, BOT_A, BOT_B];
  for (let round = 0; round < 30; round++) {
    const ops = Array.from({ length: 14 }, (_, i) => {
      const keyIdx = rnd(4);
      return {
        who: actors[rnd(actors.length)],
        t: 2000 + i * 1000,
        key: `k${keyIdx}`,
        value: `v${rnd(5)}`,
        kind: keyIdx % 2 === 0 ? "rule" : "fact",
      };
    });
    const cellA = seedCell("auto");
    const botIdx = ops.findIndex((o) => o.who.id === BOT_A.id);
    if (botIdx < 0) continue;
    let botCommit = -1;
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i];
      const [cid] = inCell(
        cellA.run,
        retain(o.who, o.t, {
          scope: 1,
          source: { ref: `op:${i}`, said: o.t, body: o.value },
          clauses: [
            {
              key: o.key,
              value: o.value,
              text: `${o.key} ${o.value}`,
              kind: o.kind,
              vf: o.t,
              said: o.t,
            },
          ],
        }),
      );
      if (i === botIdx) botCommit = cid >> 12;
    }
    // Undo all BOT_A writes via suspend vs never having BOT_A writes at all.
    inCell(cellA.run, suspend(OWNER, 30000, { principal: BOT_A.id, on: 1 }));
    const cellB = seedCell("auto");
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i];
      if (o.who.id === BOT_A.id) continue;
      inCell(
        cellB.run,
        retain(o.who, o.t, {
          scope: 1,
          source: { ref: `op:${i}`, said: o.t, body: o.value },
          clauses: [
            {
              key: o.key,
              value: o.value,
              text: `${o.key} ${o.value}`,
              kind: o.kind,
              vf: o.t,
              said: o.t,
            },
          ],
        }),
      );
    }
    const viewA = liveRows(cellA.query, 40000).map((r) => [r.value, r.kind]);
    const viewB = liveRows(cellB.query, 40000).map((r) => [r.value, r.kind]);
    expect(viewA).toEqual(viewB);

    // Undo single bot commit if untouched.
    const cellC = seedCell("auto");
    const cellD = seedCell("auto");
    runOps(cellD.run, ops, botIdx);
    const botRes = inCell(
      cellC.run,
      retain(ops[botIdx].who, ops[botIdx].t, {
        scope: 1,
        source: {
          ref: `single:${botIdx}`,
          said: ops[botIdx].t,
          body: ops[botIdx].value,
        },
        clauses: [
          {
            key: ops[botIdx].key,
            value: ops[botIdx].value,
            text: ops[botIdx].value,
            kind: ops[botIdx].kind,
          },
        ],
      }),
    );
    inCell(cellC.run, undo(OWNER, 50000, { commit: botRes[0] >> 12 }));
    expect(liveRows(cellC.query, 51000)).toEqual([]);
    expect(botCommit).toBeGreaterThan(1);
  }
}, 20000);

test("recall and brief obey row budgets on a 400-slot / 50-rule scope", () => {
  const cell = seedCell("auto");
  let t = 1_000_000;
  for (let k = 0; k < 400; k++) {
    t += 10;
    inCell(
      cell.run,
      retain(OWNER, t, {
        scope: 1,
        source: { ref: `b:${k}`, said: t, body: `commonterm slotval${k}` },
        clauses: [
          {
            key: `k${k}`,
            value: `v${k}`,
            text: `commonterm slotval${k}`,
            kind: k % 8 === 0 ? "rule" : "fact",
            vf: t,
            said: t,
          },
        ],
      }),
    );
  }
  const br = inCell(cell.run, brief(OWNER, t + 10, { scope: 1 }));
  expect(br.rules.length).toBe(50);
  expect(br.omitted).toBe(0);
  const hits = inCell(
    cell.run,
    recall(OWNER, t + 10, { query: "commonterm", limit: 40, first: 100 }),
  );
  expect(hits.length).toBe(40);
});
