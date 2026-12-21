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
  const db = d1(await mf.getD1Database("DB"));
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
  // Wrangler may apply a file that ensureSchema already ran, which must change nothing.
  for (const s of [
    ...hardeningSchema,
    ...indexSchema,
    ...profileSchema,
    ...v3Schema,
    ...sessionsSchema,
    ...efficiencySchema,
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
      "stats.clear": "SEARCH sp_memory_stats USING INTEGER PRIMARY KEY",
      "stats.store": "SEARCH m USING",
      "stats.backfill": "SEARCH m USING INTEGER PRIMARY KEY",
      "recall.frame": "SEARCH s USING INTEGER PRIMARY KEY",
      "recall.drilldown": "SEARCH s USING INTEGER PRIMARY KEY",
      "recall.profile_cards": "SEARCH ",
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
    const checked = new Set();
    for (const [sql, { name }] of JSON.parse(
      readFileSync(process.argv[2], "utf8"),
    )) {
      if (checked.has(name)) continue;
      const binds = Array(sql.split("?").length - 1).fill(null);
      const real = await db.all("EXPLAIN QUERY PLAN " + sql, binds);
      const steps = real
        .map((x) => x.detail)
        .filter((x) =>
          /^(?:SCAN|SEARCH) (?:m|ma|mb|em|e|x|s|t|n|b|g|q|sp_auth_failures|sp_pair_reads|sp_memory_stats|sp_scope_stats|sp_sessions|sp_session_turns) /.test(
            x,
          ),
        );
      assert(
        !steps.some((x) =>
          /^SCAN (?:m|ma|mb|em|e|x|t|n|b|g|q|sp_auth_failures|sp_pair_reads|sp_memory_stats|sp_scope_stats|sp_sessions|sp_session_turns)\b/.test(
            x,
          ),
        ),
        name + JSON.stringify(steps),
      );
      assert(
        steps.some((x) => x.startsWith(watched[name])),
        name + JSON.stringify(steps),
      );
      console.log(name, steps.join(" -> "));
      checked.add(name);
    }
    assert.equal(checked.size, Object.keys(watched).length);
  }
  try {
    await db.all("PRAGMA optimize");
    console.log("optimize available");
  } catch {
    console.log("optimize unavailable");
  }
} finally {
  await mf.dispose();
}
