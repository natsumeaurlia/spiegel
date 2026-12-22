import { afterEach, expect, test } from "bun:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  applyCellSchemaD1,
  createD1CellDriver,
  type D1DatabaseLike,
  type D1StatementLike,
} from "../src/drivers/d1.ts";
import { append, brief, inCell, onD1, recall, retain } from "../src/engine.ts";
import { openBunCell } from "../src/drivers/bun.ts";
import type { CellActor, CellRow } from "../src/types.ts";

const openMf: Miniflare[] = [];
afterEach(async () => {
  for (const mf of openMf.splice(0)) await mf.dispose();
});

interface MeteredCounts {
  rowsRead: number;
  rowsWritten: number;
  calls: number;
}

interface MeteredResult {
  results: unknown[];
  meta?: { rows_read?: number; rows_written?: number };
}

function wrapMeteredD1(raw: D1DatabaseLike<D1StatementLike>) {
  const counts: MeteredCounts = { rowsRead: 0, rowsWritten: 0, calls: 0 };
  const addMeta = (r: MeteredResult) => {
    counts.rowsRead += Number(r.meta?.rows_read ?? 0);
    counts.rowsWritten += Number(r.meta?.rows_written ?? 0);
  };
  const db: D1DatabaseLike<D1StatementLike> = {
    prepare: (s) => raw.prepare(s),
    async batch(stmts) {
      counts.calls++;
      const out = (await raw.batch(stmts)) as MeteredResult[];
      for (const r of out) addMeta(r);
      return out;
    },
  };
  return {
    db,
    reset() {
      counts.rowsRead = 0;
      counts.rowsWritten = 0;
      counts.calls = 0;
    },
    snapshot(): MeteredCounts {
      return { ...counts };
    },
  };
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

test("Z1 §3.4 row budget on real Miniflare D1 (400-slot corpus, zero suspended writers)", async () => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch(){return new Response()}}",
      d1Databases: ["DB"],
      compatibilityDate: "2026-03-27",
    }),
  );
  openMf.push(mf);
  const rawD1 = (await mf.getD1Database(
    "DB",
  )) as unknown as D1DatabaseLike<D1StatementLike>;
  const metered = wrapMeteredD1(rawD1);
  await applyCellSchemaD1(rawD1);

  const initStmts = [
    "INSERT INTO sg_scope (id, key) VALUES (1, 'me')",
    "INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)",
    "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
    "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (4, 'a', 1, 1)",
    "INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31), (4, 1, 7)",
  ].map((s) => rawD1.prepare(s));
  await rawD1.batch(initStmts);

  const { batch } = createD1CellDriver(metered.db);
  const owner: CellActor = { id: 1, rank: 3, label: 4 };
  let t = 1_000_000;

  // Seed 400 slots (50 rules + 350 facts) with a shared lexical term matching Z1 `js zreads`.
  for (let k = 0; k < 400; k++) {
    const kind = k % 8 === 0 ? "rule" : "fact";
    const value = `owner-value-${k}`;
    const at = (t += 10);
    await onD1(batch, () =>
      retain(owner, at, {
        scope: 1,
        source: {
          ref: `r${at}`,
          said: at,
          body: `sharedtoken ${value}`,
        },
        clauses: [
          {
            key: `k${k}`,
            value,
            text: `sharedtoken ${value}`,
            kind,
            said: at,
            vf: at,
          },
        ],
      }),
    );
  }

  // Create a session source so we can measure append() on an existing text row (no FTS flush).
  const sessAt = (t += 10);
  await onD1(batch, () =>
    retain(owner, sessAt, {
      scope: 1,
      source: {
        ref: "session:meter-1",
        said: sessAt,
        body: "user: start\n",
        ev: JSON.stringify([[1, "user", sessAt]]),
      },
      clauses: [],
    }),
  );
  const sessSrcRows = (await rawD1.batch([
    rawD1.prepare("SELECT id FROM sg_source WHERE ref = 'session:meter-1'"),
  ])) as { results: CellRow[] }[];
  const sessSourceId = Number(sessSrcRows[0].results[0].id);
  // Seed event sequence 1 on tail row so append(n=2) updates in-place.
  await rawD1.batch([
    rawD1
      .prepare("UPDATE sg_text SET last = 1 WHERE id = ?")
      .bind(sessSourceId * 2 ** 20),
  ]);

  // 1. Single event append write count.
  const appendWrites: number[] = [];
  for (let i = 0; i < 3; i++) {
    metered.reset();
    await onD1(batch, () =>
      append(sessSourceId, 1, [
        {
          n: 2 + i,
          who: "user",
          text: `event line ${i}`,
          at: (t += 10),
        },
      ]),
    );
    appendWrites.push(metered.snapshot().rowsWritten);
  }

  // 2. Single memory retain write count (updating an existing slot).
  const retainWrites: number[] = [];
  for (let i = 0; i < 5; i++) {
    metered.reset();
    const at = (t += 10);
    await onD1(batch, () =>
      retain(owner, at, {
        scope: 1,
        source: {
          ref: `w${at}`,
          said: at,
          body: `sharedtoken updated-${i}`,
        },
        clauses: [
          {
            key: `k${i * 8 + 1}`,
            value: `updated-${i}`,
            text: `sharedtoken updated-${i}`,
            kind: "fact",
            said: at,
            vf: at,
          },
        ],
      }),
    );
    retainWrites.push(metered.snapshot().rowsWritten);
  }

  // 3. Lexical recall read count (first=100, limit=40, matching Z1 `js zreads`).
  const recallReads: number[] = [];
  for (let i = 0; i < 3; i++) {
    metered.reset();
    const hits = await onD1(batch, () =>
      recall(owner, t, {
        query: "sharedtoken",
        limit: 40,
        budget: 20_000,
        first: 100,
      }),
    );
    expect(hits.length).toBeGreaterThan(0);
    recallReads.push(metered.snapshot().rowsRead);
  }

  // 4. Brief read count (50 rules).
  const briefReads: number[] = [];
  for (let i = 0; i < 3; i++) {
    metered.reset();
    const res = await onD1(batch, () => brief(owner, t, { scope: 1 }));
    expect(res.rules.length).toBe(50);
    briefReads.push(metered.snapshot().rowsRead);
  }

  const d1AppendW = median(appendWrites);
  const d1RetainW = median(retainWrites);
  const d1RecallR = median(recallReads);
  const d1BriefR = median(briefReads);

  // Also record local bun:sqlite execution timings for comparison.
  const local = openBunCell();
  local.db.run("INSERT INTO sg_scope (id, key) VALUES (1, 'me')");
  local.db.run(
    "INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)",
  );
  local.db.run(
    "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
  );
  local.db.run(
    "INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31)",
  );
  const lt0 = 1_000_000;
  for (let k = 0; k < 400; k++) {
    inCell(
      local.run,
      retain(owner, lt0 + k * 10, {
        scope: 1,
        source: {
          ref: `lr${k}`,
          said: lt0 + k * 10,
          body: `sharedtoken val${k}`,
        },
        clauses: [
          {
            key: `k${k}`,
            value: `val${k}`,
            text: `sharedtoken val${k}`,
            kind: k % 8 === 0 ? "rule" : "fact",
            said: lt0 + k * 10,
            vf: lt0 + k * 10,
          },
        ],
      }),
    );
  }
  const localHits = inCell(
    local.run,
    recall(owner, lt0 + 5000, {
      query: "sharedtoken",
      limit: 40,
      budget: 20_000,
      first: 100,
    }),
  );
  expect(localHits.length).toBe(40);
  local.db.close();

  console.log(
    JSON.stringify({
      meter_d1_miniflare: {
        append_rows_written: d1AppendW,
        retain_rows_written: d1RetainW,
        recall_rows_read: d1RecallR,
        brief_rows_read: d1BriefR,
      },
    }),
  );

  // Z1 §3.4 thresholds: append <= 5, retain <= 13, recall <= 6,000, brief <= 5,000.
  expect(d1AppendW).toBeLessThanOrEqual(5);
  expect(d1RetainW).toBeLessThanOrEqual(13);
  expect(d1RecallR).toBeLessThanOrEqual(6_000);
  expect(d1BriefR).toBeLessThanOrEqual(5_000);
}, 60_000);
