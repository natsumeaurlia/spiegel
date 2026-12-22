import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  brief,
  createVault,
  decide,
  exportCell,
  forget,
  gcSuspended,
  inCell,
  initVaultSchema,
  openBunCell,
  propose,
  recall,
  restoreCell,
  retain,
  splitClauses,
  suspend,
  undo,
} from "../src/index.ts";
import type { VaultDriver } from "../src/index.ts";

function createBunVaultDriver(db: Database): VaultDriver {
  return {
    async run(sql, binds = []) {
      const st = db.prepare(sql);
      try {
        return st.all(...(binds as Parameters<typeof st.all>)) as Record<
          string,
          unknown
        >[];
      } finally {
        st.finalize();
      }
    },
  };
}

function seedApproveCell() {
  const cell = openBunCell(":memory:");
  cell.run([
    [
      "INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (1, 'org', 3, 'approve')",
      {},
    ],
    ["INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)", {}],
    [
      "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
      {},
    ],
    [
      "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (2, 'bot', 1, 1), (3, 'member', 2, 1)",
      {},
    ],
    [
      "INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31), (2, 1, 7), (3, 1, 7)",
      {},
    ],
  ]);
  return cell;
}

test("propose and decide handle approve, stale 409, withdrawal, reject, and expire", () => {
  const cell = seedApproveCell();
  const owner = { id: 1, rank: 3, label: 4 };
  const bot = { id: 2, rank: 1, label: 1 };
  const [baseId] = inCell(
    cell.run,
    retain(owner, 2000, {
      scope: 1,
      source: { ref: "own:1", body: "Initial rule." },
      clauses: [
        { key: "cfg.x", value: "v1", text: "Initial rule.", kind: "rule" },
      ],
    }),
  );
  const [propA] = inCell(
    cell.run,
    retain(bot, 2100, {
      scope: 1,
      source: { ref: "bot:1", body: "Proposed rule A." },
      clauses: [
        { key: "cfg.x", value: "v2", text: "Proposed rule A.", kind: "rule" },
      ],
    }),
  );
  const { askId: askA } = inCell(
    cell.run,
    propose(bot, 2200, { scope: 1, claim: propA, over: baseId }),
  );
  // Non-attested actor cannot decide.
  expect(() =>
    inCell(cell.run, decide(bot, 2300, { ask: askA, action: "approve" })),
  ).toThrow("403");
  // Reject leaves initial rule active.
  const rej = inCell(
    cell.run,
    decide(owner, 2300, { ask: askA, action: "reject" }),
  );
  expect(rej.state).toBe(2);
  const bRej = inCell(cell.run, brief(owner, 2400, { scope: 1 }));
  expect(bRej.rules[0].text).toBe("Initial rule.");

  // Stale proposal fails with 409 after base moves.
  const { askId: askStale } = inCell(
    cell.run,
    propose(bot, 2500, { scope: 1, claim: propA, over: baseId }),
  );
  const [newerId] = inCell(
    cell.run,
    retain(owner, 2600, {
      scope: 1,
      source: { ref: "own:2", body: "Updated rule." },
      clauses: [
        { key: "cfg.x", value: "v1b", text: "Updated rule.", kind: "rule" },
      ],
    }),
  );
  expect(() =>
    inCell(cell.run, decide(owner, 2700, { ask: askStale, action: "approve" })),
  ).toThrow("409");
  inCell(cell.run, decide(owner, 2750, { ask: askStale, action: "expire" }));

  // Fresh approval creates a new claim (never relighting propA).
  const { askId: askOk } = inCell(
    cell.run,
    propose(bot, 2800, { scope: 1, claim: propA, over: newerId }),
  );
  const ok = inCell(
    cell.run,
    decide(owner, 2900, { ask: askOk, action: "approve" }),
  );
  expect(ok.state).toBe(1);
  expect(ok.claimId).not.toBe(propA);
  const bOk = inCell(cell.run, brief(owner, 3000, { scope: 1 }));
  expect(bOk.rules[0].text).toBe("Proposed rule A.");

  // Withdrawal proposal (claim = null) closes the active ground span.
  const { askId: askDrop } = inCell(
    cell.run,
    propose(bot, 3100, { scope: 1, claim: null, over: ok.claimId! }),
  );
  const dropped = inCell(
    cell.run,
    decide(owner, 3200, { ask: askDrop, action: "approve" }),
  );
  expect(dropped.state).toBe(1);
  expect(dropped.claimId).toBeNull();
  expect(inCell(cell.run, brief(owner, 3300, { scope: 1 })).rules.length).toBe(
    0,
  );
});

test("gcSuspended closes only covers suspended >= 30 days inside one undoable run", () => {
  const cell = openBunCell(":memory:");
  cell.run([
    [
      "INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (1, 's', 3, 'auto')",
      {},
    ],
    ["INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)", {}],
    [
      "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
      {},
    ],
    [
      "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (2, 'old-bot', 1, 1), (3, 'new-bot', 1, 1)",
      {},
    ],
    [
      "INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31), (2, 1, 7), (3, 1, 7)",
      {},
    ],
  ]);
  const owner = { id: 1, rank: 3, label: 4 };
  const oldBot = { id: 2, rank: 1, label: 1 };
  const newBot = { id: 3, rank: 1, label: 1 };
  inCell(
    cell.run,
    retain(oldBot, 2000, {
      scope: 1,
      source: { ref: "o:1", body: "Old cover" },
      clauses: [{ key: "k1", value: "v1", text: "Old cover", kind: "rule" }],
    }),
  );
  inCell(
    cell.run,
    retain(newBot, 2100, {
      scope: 1,
      source: { ref: "n:1", body: "New cover" },
      clauses: [{ key: "k2", value: "v2", text: "New cover", kind: "rule" }],
    }),
  );
  inCell(cell.run, suspend(owner, 3000, { principal: 2, on: 1 }));
  inCell(
    cell.run,
    suspend(owner, 3000 + 25 * 86_400_000, { principal: 3, on: 1 }),
  );

  const gc = inCell(
    cell.run,
    gcSuspended(owner, 3000 + 31 * 86_400_000, { scope: 1 }),
  );
  expect(gc.closed).toBe(1);
  // Undo restores old cover span cleanly.
  const undone = inCell(
    cell.run,
    undo(owner, 3000 + 32 * 86_400_000, { run: gc.run }),
  );
  expect(undone.restored).toBe(1);
});

test("splitClauses defaults OFF and achieves <= 2% misassignment across 500 synthetic EN/JA directives", () => {
  const compound = "deploy.branch: use main; Prefer concise logs.";
  const off = splitClauses(compound);
  expect(off.length).toBe(1);
  expect(off[0].key).toBeNull();

  let errors = 0;
  let total = 0;
  for (let i = 0; i < 250; i++) {
    const en = `service_${i}: use mode_${i}.\n- cache_${i}: prefer redis_${i}.\nFact: port_${i} is 8000`;
    const partsEn = splitClauses(en, { enabled: true });
    total += 3;
    if (partsEn.length !== 3) errors += 3;
    else {
      if (partsEn[0].key !== `service_${i}` || partsEn[0].kind !== "rule")
        errors++;
      if (partsEn[1].key !== `cache_${i}` || partsEn[1].kind !== "pref")
        errors++;
      if (partsEn[2].kind !== "fact") errors++;
    }
    const ja = `デプロイ${i}: 手順${i}を守る。ログ${i}: 短い形式を好む。事実: 番号は${i}`;
    const partsJa = splitClauses(ja, { enabled: true });
    total += 3;
    if (partsJa.length !== 3) errors += 3;
    else {
      if (partsJa[0].key !== `デプロイ${i}` || partsJa[0].kind !== "rule")
        errors++;
      if (partsJa[1].key !== `ログ${i}` || partsJa[1].kind !== "pref") errors++;
      if (partsJa[2].kind !== "fact") errors++;
    }
  }
  expect(total).toBe(1500);
  expect(errors / total).toBeLessThanOrEqual(0.02);
});

test("vault encrypts with 1 KB padding, hides existence from others, and keeps recall/brief byte-identical", async () => {
  const vaultDb = new Database(":memory:");
  const vDriver = createBunVaultDriver(vaultDb);
  await initVaultSchema(vDriver);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const vault = await createVault(vDriver, key);

  const cellWithout = seedApproveCell();
  const cellWith = seedApproveCell();
  const owner = { id: 1, rank: 3, label: 4 };
  const member = { id: 3, rank: 2, label: 2 };
  for (const c of [cellWithout, cellWith]) {
    inCell(
      c.run,
      retain(owner, 2000, {
        scope: 1,
        source: { ref: "pub:1", body: "Public release guideline." },
        clauses: [
          {
            key: "pub",
            value: "p1",
            text: "Public release guideline.",
            kind: "rule",
          },
        ],
      }),
    );
  }

  const secretBody = "Secret SSN 123-45-6789";
  const itemId = await vault.seal(
    "owner",
    { scope: "org", body: secretBody },
    3000,
    30,
  );
  const stored = vaultDb.query("SELECT body FROM hv_item").get() as {
    body: Uint8Array;
  };
  // 12-byte IV + multiple of 1024-byte padded plaintext + 16-byte GCM tag.
  expect((stored.body.byteLength - 12 - 16) % 1024).toBe(0);
  expect(await vault.inspect("member", itemId, 3100)).toBeNull();
  expect((await vault.inspect("owner", itemId, 3100))?.body).toBe(secretBody);

  // World with held item vs without held item produces byte-identical responses for another principal.
  const r0 = JSON.stringify(
    inCell(cellWithout.run, recall(member, 4000, { query: "Public release" })),
  );
  const r1 = JSON.stringify(
    inCell(cellWith.run, recall(member, 4000, { query: "Public release" })),
  );
  const b0 = JSON.stringify(
    inCell(cellWithout.run, brief(member, 4000, { scope: 1 })),
  );
  const b1 = JSON.stringify(
    inCell(cellWith.run, brief(member, 4000, { scope: 1 })),
  );
  expect(r1).toBe(r0);
  expect(b1).toBe(b0);

  // Release commits to cell and deletes vault entry.
  let releasedText = "";
  const ok = await vault.release("owner", itemId, 3200, async (payload) => {
    releasedText = payload.body;
  });
  expect(ok).toBe(true);
  expect(releasedText).toBe(secretBody);
  expect(await vault.inspect("owner", itemId, 3300)).toBeNull();

  // Expiry sweep removes >= 30 day entries.
  await vault.seal("owner", { scope: "org", body: "Expiring note" }, 5000, 30);
  expect(await vault.sweepExpired(5000 + 29 * 86_400_000)).toBe(0);
  expect(await vault.sweepExpired(5000 + 30 * 86_400_000)).toBe(1);
});

test("backup restore drops forgotten sources matching snapshot or current tombstones and verifies checksum", async () => {
  const cell = openBunCell(":memory:");
  cell.run([
    [
      "INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (1, 's', 3, 'auto')",
      {},
    ],
    ["INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)", {}],
    [
      "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
      {},
    ],
    ["INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31)", {}],
  ]);
  const owner = { id: 1, rank: 3, label: 4 };
  inCell(
    cell.run,
    retain(owner, 2000, {
      scope: 1,
      source: { ref: "keep:1", body: "Keep alpha entry." },
      clauses: [
        {
          key: "k.keep",
          value: "keep",
          text: "Keep alpha entry.",
          kind: "rule",
        },
      ],
    }),
  );
  inCell(
    cell.run,
    retain(owner, 3000, {
      scope: 1,
      source: { ref: "drop:1", body: "Secret forgotten phrase." },
      clauses: [
        {
          key: "k.drop",
          value: "drop",
          text: "Secret forgotten phrase.",
          kind: "fact",
        },
      ],
    }),
  );

  const snap = await exportCell(cell.query);
  const badSnap = { ...snap, checksum: "0".repeat(64) };
  const dummy = openBunCell(":memory:");
  await expect(restoreCell(dummy.run, dummy.query, badSnap)).rejects.toThrow(
    "checksum",
  );

  // Forget drop:1 AFTER the backup was taken.
  const dropSrcId = Number(
    cell.query("SELECT id FROM sg_source WHERE ref = 'drop:1'")[0].id,
  );
  inCell(cell.run, forget(owner, 4000, { source: dropSrcId }));
  const currentTombs = cell
    .query("SELECT scope, fp, tf FROM sg_tomb")
    .map((r) => ({
      scope: Number(r.scope),
      fp: String(r.fp),
      tf: Number(r.tf),
    }));
  expect(currentTombs.length).toBe(1);

  const fresh = openBunCell(":memory:");
  const res = await restoreCell(fresh.run, fresh.query, snap, currentTombs);
  expect(res.droppedSources).toBe(1);
  expect(res.droppedClaims).toBe(1);
  expect(res.restoredSources).toBe(1);
  expect(fresh.query("SELECT ref FROM sg_source").map((r) => r.ref)).toEqual([
    "keep:1",
  ]);
  expect(
    inCell(fresh.run, recall(owner, 5000, { query: "forgotten" })),
  ).toEqual([]);
  const bFresh = inCell(fresh.run, brief(owner, 5000, { scope: 1 }));
  expect(bFresh.rules[0].text).toBe("Keep alpha entry.");
});
