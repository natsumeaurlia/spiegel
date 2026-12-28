import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  initialSchema,
  hardeningSchema,
  indexSchema,
  profileSchema,
  v3Schema,
  sessionsSchema,
  efficiencySchema,
  sessionsHardeningSchema,
  sessionsReviewSchema,
  sessionWindowSchema,
  sessionBoundariesSchema,
  sessionReviewBoundariesSchema,
  containmentSchema,
  zeroApprovalSchema,
  cellSchema,
  exchangesSchema,
  thoughtsSchema,
  standingSchema,
} from "../packages/core/src/migration.ts";
import { d1 } from "../packages/core/src/drivers/d1.ts";
import { ensureSchema } from "../packages/core/src/schema.ts";
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: "export default {fetch(){return new Response()}}",
    d1Databases: ["DB"],
    compatibilityDate: "2026-03-27",
  }),
);
try {
  const rawD1 = await mf.getD1Database("DB");
  const db = d1(rawD1);
  await ensureSchema(db);
  await ensureSchema(db);
  const file = (name) =>
    readFileSync("packages/core/migrations/" + name, "utf8")
      .replace(/^--.*$/gm, "")
      .replace(/\s/g, "");
  assert.equal(
    initialSchema.join("").replace(/\s/g, ""),
    file("0001_init.sql"),
  );
  assert.equal(
    hardeningSchema.join("").replace(/\s/g, ""),
    file("0002_hardening.sql"),
  );
  assert.equal(
    indexSchema.join("").replace(/\s/g, ""),
    file("0003_indexes.sql"),
  );
  assert.equal(
    profileSchema.join("").replace(/\s/g, ""),
    file("0004_profile.sql"),
  );
  assert.equal(v3Schema.join("").replace(/\s/g, ""), file("0005_v3.sql"));
  assert.equal(
    sessionsSchema.join("").replace(/\s/g, ""),
    file("0006_sessions.sql"),
  );
  assert.equal(
    efficiencySchema.join("").replace(/\s/g, ""),
    file("0007_efficiency.sql"),
  );
  assert.equal(
    sessionsHardeningSchema.join("").replace(/\s/g, ""),
    file("0008_sessions_hardening.sql"),
  );
  assert.equal(
    sessionsReviewSchema.join("").replace(/\s/g, ""),
    file("0009_sessions_review.sql"),
  );
  assert.equal(
    sessionWindowSchema.join("").replace(/\s/g, ""),
    file("0010_session_window.sql"),
  );
  assert.equal(
    sessionBoundariesSchema.join("").replace(/\s/g, ""),
    file("0011_session_boundaries.sql"),
  );
  assert.equal(
    sessionReviewBoundariesSchema.join("").replace(/\s/g, ""),
    file("0012_session_review_boundaries.sql"),
  );
  assert.equal(
    containmentSchema.join("").replace(/\s/g, ""),
    file("0013_containment.sql"),
  );
  assert.equal(
    zeroApprovalSchema.join("").replace(/\s/g, ""),
    file("0014_zero_approval.sql"),
  );
  assert.equal(cellSchema.join("").replace(/\s/g, ""), file("0015_cell.sql"));
  assert.equal(
    exchangesSchema.join("").replace(/\s/g, ""),
    file("0016_exchanges.sql"),
  );
  assert.equal(
    thoughtsSchema.join("").replace(/\s/g, ""),
    file("0018_thoughts.sql"),
  );
  assert.equal(
    standingSchema.join("").replace(/\s/g, ""),
    file("0019_standing.sql"),
  );
  // Wrangler may apply a file that ensureSchema already ran, which must change nothing.
  for (const s of [
    ...hardeningSchema,
    ...indexSchema,
    ...profileSchema,
    ...v3Schema,
    ...sessionsSchema,
    ...efficiencySchema,
    ...sessionsHardeningSchema,
    ...sessionsReviewSchema,
    ...sessionWindowSchema,
    ...sessionBoundariesSchema,
    ...sessionReviewBoundariesSchema,
    ...containmentSchema,
    ...zeroApprovalSchema,
    ...cellSchema,
    ...exchangesSchema,
    ...thoughtsSchema,
    ...standingSchema,
  ])
    await db.run(s);
  const migrations = await db.all(
    "SELECT name FROM sp_migrations ORDER BY name",
  );
  assert.deepEqual(
    migrations.map((x) => x.name),
    [
      "0001_init",
      "0002_hardening",
      "0003_indexes",
      "0004_profile",
      "0005_v3",
      "0006_sessions",
      "0007_efficiency",
      "0008_sessions_hardening",
      "0009_sessions_review",
      "0010_session_window",
      "0011_session_boundaries",
      "0012_session_review_boundaries",
      "0013_containment",
      "0014_zero_approval",
      "0015_cell",
      "0016_exchanges",
      "0018_thoughts",
      "0019_standing",
    ],
  );
  console.log("A0", migrations.map((x) => x.name).join(" "));
  await assert.rejects(
    db.all("SELECT " + Array(120).fill("1").join("+")),
    /depth|too large/i,
  );
  const vocab = await db.all("SELECT config_json FROM sp_settings");
  console.log("A1", vocab[0].config_json);
  assert.deepEqual(
    await db.all(
      "SELECT x.value AS item FROM json_each(?) x CROSS JOIN json_each(?) y ON y.value=x.value WHERE x.value IN (SELECT value FROM json_each(?))",
      ["[1]", "[1]", "[1]"],
    ),
    [{ item: 1 }],
  );
  console.log("A2 JOIN and IN passed");
  await db.run(
    "INSERT INTO sp_memories(scope_key,content_hash,body) VALUES ('unit','a','test')",
  );
  await db.run(
    "INSERT INTO sp_entities(scope_key,norm,display) VALUES('unit','token','Token')",
  );
  await db.run(
    "INSERT INTO sp_entity_mentions(entity_id,memory_id) VALUES(1,1)",
  );
  await db.run("DELETE FROM sp_memories WHERE id=1");
  assert.deepEqual(await db.all("SELECT id FROM sp_entities"), []);
  console.log("A12 FK cascade and pruning passed");
  // Runtime probe for sp_fact_vector_dropped (including ON CONFLICT) and sp_fact_vector_deleted in Miniflare D1.
  await db.run(
    "UPDATE sp_settings SET enabled=1,consent_at=1,vector_enabled=1 WHERE id=1",
  );
  await db.run(
    "INSERT INTO sp_memories(id,scope_key,scope_generation,status,privacy_state,content_hash,body) VALUES (100,'unit',2,'approved','clean','p','parent')",
  );
  await db.run(
    "INSERT INTO sp_memories(id,scope_key,origin,status,privacy_state,content_hash,body,vector_id) VALUES (101,'unit','ai','approved','clean','f1','fact 1','v1'),(102,'unit','ai','approved','clean','f2','fact 2','v2')",
  );
  await db.run(
    "INSERT INTO sp_edges(src_id,dst_id,src_version,dst_version,relation,origin,state) VALUES (101,100,1,1,'derived_from','ai','accepted'),(102,100,1,1,'derived_from','ai','accepted')",
  );
  // While sibling fact 102 still holds a vector, dropping 101's vector does not queue parent 100.
  await db.run("UPDATE sp_memories SET vector_id=NULL WHERE id=101");
  assert.deepEqual(
    await db.all("SELECT target_id FROM sp_queue WHERE task='sync'"),
    [],
  );
  // Dropping the last vectored fact queues parent 100 with a positive delayed run_after.
  await db.run("UPDATE sp_memories SET vector_id=NULL WHERE id=102");
  const firstQueue = await db.all(
    "SELECT target_id,generation,state,attempts,run_after FROM sp_queue WHERE task='sync'",
  );
  assert.equal(firstQueue.length, 1);
  assert.equal(firstQueue[0].target_id, "100");
  assert.equal(firstQueue[0].generation, 2);
  assert.equal(firstQueue[0].state, "pending");
  assert.equal(firstQueue[0].attempts, 0);
  assert(firstQueue[0].run_after > 0);
  // ON CONFLICT path resets failed/retried queue row and keeps delayed run_after.
  await db.run(
    "UPDATE sp_queue SET state='failed',attempts=5,run_after=0 WHERE task='sync' AND target_id='100'",
  );
  await db.run("UPDATE sp_memories SET vector_id='v1b' WHERE id=101");
  await db.run("UPDATE sp_memories SET vector_id=NULL WHERE id=101");
  const conflictQueue = await db.all(
    "SELECT state,attempts,run_after FROM sp_queue WHERE task='sync' AND target_id='100'",
  );
  assert.equal(conflictQueue[0].state, "pending");
  assert.equal(conflictQueue[0].attempts, 0);
  assert(conflictQueue[0].run_after > 0);
  // BEFORE DELETE trigger queues parent 100 before sp_edges cascades away.
  await db.run("DELETE FROM sp_queue");
  await db.run("UPDATE sp_memories SET vector_id='v2b' WHERE id=102");
  await db.run("DELETE FROM sp_memories WHERE id=102");
  const deletedQueue = await db.all(
    "SELECT target_id,generation,state,attempts,run_after FROM sp_queue WHERE task='sync'",
  );
  assert.equal(deletedQueue.length, 1);
  assert.equal(deletedQueue[0].target_id, "100");
  assert.equal(deletedQueue[0].generation, 2);
  assert(deletedQueue[0].run_after > 0);
  await db.run("DELETE FROM sp_queue");
  await db.run("DELETE FROM sp_external_deletes");
  await db.run("DELETE FROM sp_memories WHERE id IN (100,101,102)");
  await db.run(
    "UPDATE sp_settings SET enabled=1,consent_at=NULL,vector_enabled=0 WHERE id=1",
  );
  console.log("A13 fact vector triggers passed");
  const plan = await db.all(
    "EXPLAIN QUERY PLAN SELECT m.id FROM sp_entity_mentions e CROSS JOIN sp_memories m ON m.id=e.memory_id WHERE e.entity_id=?",
    [1],
  );
  assert.match(plan[0].detail, /SEARCH e/);
  assert.match(plan[1].detail, /SEARCH m USING INTEGER PRIMARY KEY/);
  console.log(
    "A14",
    plan.map((x) => x.detail),
  );
  if (process.argv[2]) {
    // Each watched statement must reach its main table through an index, never a full scan.
    const watched = {
      "graph.G1": "SEARCH em",
      "graph.G2": "SEARCH x",
      "digest.stale": "SEARCH b",
      "sweep.next": "SEARCH g",
      "proposal.orphaned": "SEARCH q",
      "budget.expire": "SEARCH sp_auth_failures",
      expire: "SEARCH sp_pair_reads USING INDEX idx_sp_pair_reads_target",
      "scope.stats": "SEARCH sp_scope_stats USING PRIMARY KEY",
      "scope.inventory": "SEARCH e USING INDEX idx_sp_edges_src",
      "stats.clear": "SEARCH sp_memory_stats USING INTEGER PRIMARY KEY",
      "stats.store": "SEARCH m USING",
      "stats.backfill": "SEARCH m USING INTEGER PRIMARY KEY",
      "recall.frame": "SEARCH s USING INTEGER PRIMARY KEY",
      "recall.passages": "SEARCH m USING INDEX idx_sp_memories_",
      "recall.exchange": "SEARCH x USING COVERING INDEX idx_sp_memory_exchange",
      "recall.drilldown": "SEARCH m USING INTEGER PRIMARY KEY",
      "recall.opening": "SEARCH m USING INDEX idx_sp_memories_",
      "recall.openings": "SEARCH m USING INDEX idx_sp_memories_",
      "recall.within": "SEARCH m USING INTEGER PRIMARY KEY",
      "recall.profile_cards": "SEARCH ",
      "recall.standing": "SEARCH sp_standing USING INDEX idx_sp_standing",
      "recall.standing_rules": "SEARCH m USING INDEX idx_sp_memories_reviewed",
      "recall.ledger": "SEARCH sp_ledger USING PRIMARY KEY",
      "recall.timeline_replies": "SEARCH e USING INTEGER PRIMARY KEY",
      "standing.backfill.next": "SEARCH m USING INTEGER PRIMARY KEY",
      "session.search": "SEARCH t USING INTEGER PRIMARY KEY",
      "session.flush_due": "SEARCH s USING INDEX idx_sp_sessions_flush",
      "session.sweep":
        "SEARCH sp_session_turns USING COVERING INDEX idx_sp_session_turns_expires",
      "recall.profile_df": "SEARCH m USING INTEGER PRIMARY KEY",
      "recall.imprint": "SEARCH m USING INTEGER PRIMARY KEY",
      "recall.vector_scopes":
        "SEARCH m EXISTS USING INDEX idx_sp_memories_vector_scope",
      "vector.purge": "SEARCH m USING INDEX idx_sp_memories_vector_inactive",
      "media.thumb": "SEARCH t USING INTEGER PRIMARY KEY",
      "queue.target": "SEARCH m USING INTEGER PRIMARY KEY",
    };
    // Constant-false authorization denials (`visible()` / `manageable()` emitting `0` for `link` or ungranted
    // principals) short-circuit without reading user rows even though EXPLAIN still displays a SCAN step.
    const isConstantFalse = (sql) =>
      /\bAND\s+\(?0\)?(?=\s|\)|$)|\bWHERE\s+\(?0\)?(?=\s|\)|$)/.test(sql);
    // Intentional full/bounded/virtual scans allowed across all captured SQL shapes.
    const isAllowedScan = (name, detail, sql) => {
      // Virtual tables (FTS5, fts5vocab, json_each), constant rows, and bounded derived subqueries.
      if (/VIRTUAL TABLE|CONSTANT ROW|\(subquery-\d+\)/.test(detail))
        return true;
      // Materialized/bounded CTEs and window aliases (r: imprint, w: sweep window, j: drilldown, seed_norm/st: graph.G1).
      if (/^SCAN (?:r|w|j|seed_norm|st)\b/.test(detail)) return true;
      // S5 bounded materialized CTE aliases.
      if (
        (name === "leg.ident" ||
          name === "leg.body_strict" ||
          name === "leg.body_loose") &&
        /^SCAN (?:h|g)\b/.test(detail)
      )
        return true;
      if (name === "graph.G1" && /^SCAN (?:top_e|te|cand|c)\b/.test(detail))
        return true;
      // The best full-text matches, cut to a fixed number before the turns are read.
      if (
        name === "session.search" &&
        /ORDER BY x\.rank LIMIT/.test(sql) &&
        /^SCAN f$/.test(detail)
      )
        return true;
      // Singleton 1-row settings table (`sp_settings WHERE id=1`).
      if (/^SCAN sp_settings\b/.test(detail)) return true;
      // Bounded privacy term dictionary (`LIMIT 4096`/`4097`).
      if (/^SCAN sp_private_terms\b/.test(detail)) return true;
      // Small auth token table (admin listing, revocation, session cap/prune).
      if (/^SCAN sp_tokens\b/.test(detail)) return true;
      // Intentional full-scope count in nightly health aggregate, scope.count total, and owner-added project scope lookup on auth.
      if (
        (name === "health.count" ||
          name === "scope.count" ||
          name === "auth.verify") &&
        /^SCAN sp_scopes\b/.test(detail)
      )
        return true;
      // Covering/lookup index scans on bounded tag vocab and daily usage rollup tables.
      if (
        (name === "recall.profile_cards" || name === "tags.list") &&
        /^SCAN v USING (?:COVERING )?INDEX idx_sp_tag_vocab_lookup\b/.test(
          detail,
        )
      )
        return true;
      if (
        name === "stats.days" &&
        /^SCAN sp_usage USING COVERING INDEX idx_sp_usage_event_day\b/.test(
          detail,
        )
      )
        return true;
      // FK cascade check on trigram index when replacing a vocab row.
      if (name === "vocab.store" && /^SCAN sp_tag_trigrams\b/.test(detail))
        return true;
      // One-time migration 0008 backfill of existing turns into sp_session_seen.
      if (name === "schema.0008.3" && /^SCAN sp_session_turns\b/.test(detail))
        return true;
      // One-time migration 0011 backfill and cleanup of legacy sp_session_window rows.
      if (
        (name === "schema.0011.1" || name === "schema.0011.2") &&
        /^SCAN sp_session_window\b/.test(detail)
      )
        return true;
      // One-time migration 0012 backfill of legacy sp_session_review interval ends.
      if (name === "schema.0012.0" && /^SCAN sp_session_review\b/.test(detail))
        return true;
      // Bounded materialized CTEs (LIMIT <= 500) in session.sweep_boundaries.
      if (
        name === "session.sweep_boundaries" &&
        /^SCAN (?:exp|sess|bounds|g)\b/.test(detail)
      )
        return true;
      // One-time migration 0013 backfills of pre-containment agent, session, derived AI and pre-suspended rows.
      if (
        /^schema\.0013\.[6789]$/.test(name) &&
        /^SCAN sp_memories\b/.test(detail)
      )
        return true;
      // One-time migration 0014 repair of human-confirmed rows demoted by 0013.
      if (
        /^schema\.0014\.\d+$/.test(name) &&
        /^SCAN (?:sp_memories|sp_audit_log)\b/.test(detail)
      )
        return true;
      // One-time migration 0016 check that nobody chose the search settings by hand.
      if (name === "schema.0016.3" && /^SCAN sp_audit_log\b/.test(detail))
        return true;
      // The at most 120 entries that recall.standing picks through its index.
      if (name === "recall.standing" && detail === "SCAN w") return true;
      // At most 400 entries (100 for each word of a timeline, 40 of a history), picked through the primary key.
      if (
        name === "recall.ledger" &&
        /^SCAN (?:w|\(subquery-\d+\))$/.test(detail)
      )
        return true;
      if (isConstantFalse(sql)) return true;
      return false;
    };
    const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const checked = new Set(),
      logged = new Set();
    let totalShapes = 0;
    for (const [sql, { name }] of input) {
      totalShapes++;
      const binds = Array(sql.split("?").length - 1).fill(null);
      const real = await db.all("EXPLAIN QUERY PLAN " + sql, binds);
      const details = real.map((x) => x.detail);
      const badScans = details.filter(
        (x) => x.startsWith("SCAN ") && !isAllowedScan(name, x, sql),
      );
      assert.deepEqual(
        badScans,
        [],
        name + " unexpected SCAN: " + JSON.stringify(details),
      );
      if (watched[name]) {
        const steps = details.filter((x) =>
          /^(?:SCAN|SEARCH) (?:m|ma|mb|em|e|x|s|t|n|b|g|q|sp_auth_failures|sp_pair_reads|sp_standing|sp_ledger|sp_memory_stats|sp_scope_stats|sp_sessions|sp_session_turns) /.test(
            x,
          ),
        );
        if (!isConstantFalse(sql)) {
          assert(
            steps.some((x) => x.startsWith(watched[name])),
            name + JSON.stringify(details),
          );
          if (!logged.has(name)) {
            console.log(name, steps.join(" -> "));
            logged.add(name);
          }
          checked.add(name);
        }
      }
    }
    assert.equal(checked.size, Object.keys(watched).length);
    assert.equal(totalShapes, input.length);
    assert(
      totalShapes >= 500,
      "expected full statement registry, got " + totalShapes,
    );
    console.log("checked_shapes", totalShapes);
    // A15: confirm session.sweep_boundaries stays O(N) on Miniflare D1 rows_read.
    const sweepBoundariesSql = input.find(
      ([, info]) => info.name === "session.sweep_boundaries",
    )?.[0];
    assert(sweepBoundariesSql, "missing session.sweep_boundaries SQL");
    const runSweepCostProbe = async (sid, count, expectedLeft) => {
      await db.run(
        "INSERT INTO sp_sessions(scope_key,session_id,is_internal,owner_ref,last_seq,flushed_seq,last_activity_at,created_at) VALUES('unit',?,0,NULL,?,0,1000,1000)",
        [sid, count],
      );
      const [{ id: pk }] = await db.all(
        "SELECT id FROM sp_sessions WHERE session_id=?",
        [sid],
      );
      for (let i = 1; i <= count; i += 100) {
        const end = Math.min(count, i + 99);
        const turnStmts = [];
        const boundStmts = [];
        for (let seq = i; seq <= end; seq++) {
          turnStmts.push(
            rawD1
              .prepare(
                "INSERT INTO sp_session_turns(session_pk,scope_key,seq,client_msg_id,role,content,created_at,expires_at) VALUES(?,'unit',?,?,'user','exp',1000,1000)",
              )
              .bind(pk, seq, `${sid}-${seq}`),
          );
          boundStmts.push(
            rawD1
              .prepare(
                "INSERT INTO sp_session_boundaries(session_pk,upto_seq) VALUES(?,?)",
              )
              .bind(pk, seq),
          );
        }
        await rawD1.batch([...turnStmts, ...boundStmts]);
      }
      const res = await rawD1.prepare(sweepBoundariesSql).bind(2000, 100).run();
      const left = await db.all(
        "SELECT count(*) c FROM sp_session_boundaries WHERE session_pk=?",
        [pk],
      );
      assert(
        res.meta.rows_read <= 2500,
        `${sid} rows_read=${res.meta.rows_read} exceeded 2500`,
      );
      assert.equal(left[0].c, expectedLeft);
      await db.run("DELETE FROM sp_sessions WHERE id=?", [pk]);
    };
    await runSweepCostProbe("a15.cost100", 100, 0);
    await runSweepCostProbe("a15.cost500", 500, 400);
    console.log("A15 sweep_boundaries rows_read bounded passed");
  }
  const { brief, decide, mode, propose, retain, suspend, undo } =
    await import("../packages/cell/src/engine.ts");
  const { runOnD1 } = await import("../packages/cell/src/drivers/d1.ts");
  const owner = { id: 1, rank: 3, label: 4 };
  const bot = { id: 2, rank: 1, label: 1 };
  await rawD1.batch([
    rawD1.prepare(
      "INSERT INTO sg_scope (id, key, strict, review_mode) VALUES (1, 'd1probe', 3, 'auto')",
    ),
    rawD1.prepare(
      "INSERT INTO sg_principal (id, ref, ceil) VALUES (1, 'owner', 3)",
    ),
    rawD1.prepare(
      "INSERT INTO sg_commit (seq, at, actor, rank, label, op) VALUES (1, 1000, 1, 3, 4, 'init')",
    ),
    rawD1.prepare(
      "INSERT INTO sg_principal (id, ref, ceil, ctl) VALUES (2, 'bot', 1, 1)",
    ),
    rawD1.prepare(
      "INSERT INTO sg_grant (principal, scope, can) VALUES (1, 1, 31), (2, 1, 7)",
    ),
  ]);
  await runOnD1(rawD1, () =>
    retain(owner, 2000, {
      scope: 1,
      source: { ref: "a16:own", body: "Deploy branch is main." },
      clauses: [
        {
          key: "deploy.branch",
          value: "main",
          text: "Deploy branch is main.",
          kind: "rule",
        },
      ],
    }),
  );
  const [coverId] = await runOnD1(rawD1, () =>
    retain(bot, 3000, {
      scope: 1,
      source: { ref: "a16:bot", body: "Deploy branch is release." },
      clauses: [
        {
          key: "deploy.branch",
          value: "release",
          text: "Deploy branch is release.",
          kind: "rule",
        },
      ],
    }),
  );
  const b1 = await runOnD1(rawD1, () => brief(owner, 3500, { scope: 1 }));
  assert.equal(b1.rules.length, 1);
  assert.equal(b1.rules[0].id, coverId);
  assert.equal(b1.rules[0].auto_applied, 1);
  await runOnD1(rawD1, () => suspend(owner, 3600, { principal: 2, on: 1 }));
  const b2 = await runOnD1(rawD1, () => brief(owner, 3700, { scope: 1 }));
  assert.match(b2.rules[0].text, /main/);
  await runOnD1(rawD1, () => suspend(owner, 3800, { principal: 2, on: 0 }));
  await runOnD1(rawD1, () => undo(owner, 3900, { commit: coverId >> 12 }));
  const b3 = await runOnD1(rawD1, () => brief(owner, 4000, { scope: 1 }));
  assert.match(b3.rules[0].text, /main/);
  await runOnD1(rawD1, () => mode(owner, 4100, { scope: 1, to: "approve" }));
  const [propClaim] = await runOnD1(rawD1, () =>
    retain(bot, 4200, {
      scope: 1,
      source: { ref: "a16:prop", body: "Deploy branch is canary." },
      clauses: [
        {
          key: "deploy.branch",
          value: "canary",
          text: "Deploy branch is canary.",
          kind: "rule",
        },
      ],
    }),
  );
  const { askId } = await runOnD1(rawD1, () =>
    propose(bot, 4300, {
      scope: 1,
      claim: propClaim,
      over: b3.rules[0].id,
    }),
  );
  const dec = await runOnD1(rawD1, () =>
    decide(owner, 4400, { ask: askId, action: "approve" }),
  );
  assert.equal(dec.state, 1);
  const b4 = await runOnD1(rawD1, () => brief(owner, 4500, { scope: 1 }));
  assert.match(b4.rules[0].text, /canary/);
  assert.equal(b4.rules[0].auto_applied, 0);
  console.log("A16 packages/cell onD1 probe passed");
  try {
    await db.all("PRAGMA optimize");
    console.log("optimize available");
  } catch {
    console.log("optimize unavailable");
  }
} finally {
  await mf.dispose();
}
