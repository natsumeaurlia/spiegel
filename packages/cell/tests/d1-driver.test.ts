import { expect, test } from "bun:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  applyCellSchemaD1,
  brief,
  decide,
  gcSuspended,
  mode,
  pin,
  propose,
  recall,
  retain,
  runOnD1,
  skill,
  suspend,
  undo,
} from "../src/index.ts";

test("packages/cell runs end-to-end on real Miniflare D1 via onD1", async () => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: ["DB"],
      compatibilityDate: "2026-03-27",
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    await applyCellSchemaD1(db);
    await applyCellSchemaD1(db);

    await db.batch([
      db.prepare(
        "INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (1, 'team', 3, 'auto')",
      ),
      db.prepare(
        "INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)",
      ),
      db.prepare(
        "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
      ),
      db.prepare(
        "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (2, 'bot-a', 1, 1)",
      ),
      db.prepare(
        "INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31), (2, 1, 7)",
      ),
    ]);

    const owner = { id: 1, rank: 3, label: 4 };
    const bot = { id: 2, rank: 1, label: 1 };

    const [ownId] = await runOnD1(db, () =>
      retain(owner, 2000, {
        scope: 1,
        source: { ref: "d1:own", body: "Alpha deploy runs on main." },
        clauses: [
          {
            key: "deploy.branch",
            value: "main",
            text: "Alpha deploy runs on main.",
            kind: "rule",
          },
        ],
      }),
    );
    const [coverId] = await runOnD1(db, () =>
      retain(bot, 3000, {
        scope: 1,
        source: { ref: "d1:bot", body: "Alpha deploy runs on staging." },
        clauses: [
          {
            key: "deploy.branch",
            value: "staging",
            text: "Alpha deploy runs on staging.",
            kind: "rule",
          },
        ],
      }),
    );

    const b1 = await runOnD1(db, () => brief(owner, 3500, { scope: 1 }));
    expect(b1.rules.map((r) => r.id)).toEqual([coverId]);
    expect(b1.recent.length).toBe(1);

    const r1 = await runOnD1(db, () =>
      recall(owner, 3500, { query: "Alpha deploy" }),
    );
    expect(r1.map((x) => x.id)).toEqual([coverId]);

    const s1 = await runOnD1(db, () =>
      skill(bot, 3600, {
        scope: 1,
        name: "release",
        body: "Run release.",
        deps: [coverId],
      }),
    );
    expect(s1).toBeGreaterThan(0);
    expect(ownId).toBeGreaterThan(0);

    // Pin slot and attempt override -> conflict cue recorded.
    await runOnD1(db, () =>
      pin(owner, 3700, { scope: 1, key: "deploy.branch", locked: 1 }),
    );
    await runOnD1(db, () =>
      retain(bot, 3800, {
        scope: 1,
        source: { ref: "d1:conflict", body: "Force nightly." },
        clauses: [
          {
            key: "deploy.branch",
            value: "nightly",
            text: "Force nightly.",
            kind: "rule",
          },
        ],
      }),
    );
    const bConflict = await runOnD1(db, () => brief(owner, 3850, { scope: 1 }));
    expect(bConflict.conflicts.length).toBe(1);

    // Suspend bot + GC after 30 days + undo GC run.
    await runOnD1(db, () => suspend(owner, 4000, { principal: 2, on: 1 }));
    const gc = await runOnD1(db, () =>
      gcSuspended(owner, 4000 + 31 * 86_400_000, { scope: 1 }),
    );
    expect(gc.closed).toBeGreaterThanOrEqual(1);
    const ug = await runOnD1(db, () =>
      undo(owner, 4000 + 32 * 86_400_000, { run: gc.run }),
    );
    expect(ug.restored).toBe(gc.closed);

    // Resume bot, switch to approve mode, and test propose + decide + stale 409 (monotonic clock after GC).
    const tAfterGc = 4000 + 33 * 86_400_000;
    await runOnD1(db, () => suspend(owner, tAfterGc, { principal: 2, on: 0 }));
    await runOnD1(db, () =>
      mode(owner, tAfterGc + 100, { scope: 1, to: "approve" }),
    );
    const [propClaim] = await runOnD1(db, () =>
      retain(bot, tAfterGc + 200, {
        scope: 1,
        source: { ref: "d1:p1", body: "Alpha deploy runs on canary." },
        clauses: [
          {
            key: "deploy.branch",
            value: "canary",
            text: "Alpha deploy runs on canary.",
            kind: "rule",
          },
        ],
      }),
    );
    const [pinnedRow] = (
      await db
        .prepare(
          "SELECT c.id FROM sg_claim c JOIN sg_span s ON s.claim = c.id AND s.tt = 9000000000000000 AND s.state = 1 AND s.auto_by IS NULL ORDER BY c.id DESC LIMIT 1",
        )
        .all()
    ).results as { id: number }[];
    const { askId } = await runOnD1(db, () =>
      propose(bot, tAfterGc + 300, {
        scope: 1,
        claim: propClaim,
        over: pinnedRow.id,
      }),
    );
    const dec = await runOnD1(db, () =>
      decide(owner, tAfterGc + 400, { ask: askId, action: "approve" }),
    );
    expect(dec.state).toBe(1);
    const bFinal = await runOnD1(db, () =>
      brief(owner, tAfterGc + 500, { scope: 1 }),
    );
    expect(bFinal.rules[0].text).toContain("canary");

    // Verify retry on simulated sg_commit.seq conflict.
    let conflictInjected = false;
    const origBatch = db.batch.bind(db);
    const flakyDb = {
      prepare: db.prepare.bind(db),
      batch: async (stmts: Parameters<typeof db.batch>[0]) => {
        if (!conflictInjected) {
          conflictInjected = true;
          throw new Error("UNIQUE constraint failed: sg_commit.seq");
        }
        return origBatch(stmts);
      },
    };
    const [retried] = await runOnD1(flakyDb, () =>
      retain(owner, 6000, {
        scope: 1,
        source: { ref: "d1:retry", body: "Retried note." },
        clauses: [
          {
            key: "retry.k",
            value: "ok",
            text: "Retried note.",
            kind: "fact",
          },
        ],
      }),
    );
    expect(retried).toBeGreaterThan(0);
    expect(conflictInjected).toBe(true);
  } finally {
    await mf.dispose();
  }
}, 30000);
