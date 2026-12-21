import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { initialSchema } from "../packages/core/src/migration.ts";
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
  assert.equal(
    initialSchema.join("").replace(/\s/g, ""),
    readFileSync("packages/core/migrations/0001_init.sql", "utf8").replace(
      /\s/g,
      "",
    ),
  );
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
    const checked = new Set();
    for (const [sql, { name }] of JSON.parse(
      readFileSync(process.argv[2], "utf8"),
    )) {
      if (checked.has(name)) continue;
      const binds = Array(sql.split("?").length - 1).fill(null);
      const real = await db.all("EXPLAIN QUERY PLAN " + sql, binds);
      const steps = real
        .map((x) => x.detail)
        .filter((x) => /^(?:SCAN|SEARCH) (?:m|ma|mb|em|e|x|s|n) /.test(x));
      assert(
        !steps.some((x) => /^SCAN (?:m|ma|mb|em|e|x|n) /.test(x)),
        name + JSON.stringify(steps),
      );
      assert(
        steps.some((x) =>
          x.includes(name === "graph.G1" ? "SEARCH em" : "SEARCH x"),
        ),
      );
      console.log(name, steps.join(" -> "));
      checked.add(name);
    }
    assert.equal(checked.size, 2);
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
