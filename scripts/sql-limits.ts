import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { vocabSQL } from "../packages/core/src/schema";
const dir = mkdtempSync(join(tmpdir(), "spiegel-"));
const capture = join(dir, "sql.jsonl");
const records = new Map<string, { name: string; visibility: string }>();
function run(args: string[], input?: string) {
  const p = Bun.spawnSync(args, {
    env: { ...process.env, SQL_CAPTURE: capture },
    stdin: input ? Buffer.from(input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (p.exitCode)
    throw Error(
      p.stderr.toString().slice(-3000) + p.stdout.toString().slice(-500),
    );
  return p.stdout.toString().trim();
}
try {
  run([
    "bun",
    "test",
    // SQL collection instruments the entire suite, including long-document fixtures.
    "--timeout",
    "90000",
    "packages/core/tests",
    "packages/tasklog-plugin/tests",
    "packages/worker/tests/api.test.ts",
    "packages/worker/tests/media.test.ts",
    "packages/worker/tests/sessions.test.ts",
    "benchmarks/jp",
  ]);
  // The process-level registry is bounded. Capture the bank and wiki
  // paths separately so the earlier suites cannot crowd out their shapes.
  run([
    "bun",
    "test",
    "--timeout",
    "90000",
    "packages/worker/tests/hindsight.test.ts",
    "packages/worker/tests/wiki.test.ts",
  ]);
  for (const line of readFileSync(capture, "utf8").trim().split("\n"))
    for (const [sql, info] of JSON.parse(line)) records.set(sql, info);
  const names = new Set([...records.values()].map((x) => x.name));
  for (const n of [
    "auth.owner",
    "graph.G1",
    "graph.G2",
    "tags.store",
    "memory.edit",
    "recall.recheck",
    "skill.pin",
    "night.propose",
    "delete.stage",
    "leg.dense",
    "scope.inventory",
    "knn.link",
    "knn.stale",
  ])
    if (!names.has(n)) throw Error("Missing statement " + n);
  const ddl = [
    "0001_init.sql",
    "0002_hardening.sql",
    "0003_indexes.sql",
    "0004_profile.sql",
    "0005_v3.sql",
    "0006_sessions.sql",
    "0007_efficiency.sql",
    "0008_sessions_hardening.sql",
    "0009_sessions_review.sql",
    "0010_session_window.sql",
    "0011_session_boundaries.sql",
    "0012_session_review_boundaries.sql",
    "0013_containment.sql",
    "0014_zero_approval.sql",
    "0015_cell.sql",
    "0016_exchanges.sql",
    "0018_thoughts.sql",
    "0019_standing.sql",
  ]
    .map((f) => readFileSync("packages/core/migrations/" + f, "utf8"))
    .join("\n");
  const limits =
    ".bail on\n.limit expr_depth 70\n.limit variable_number 100\n.limit compound_select 5\n";
  const explain = [...records.keys()]
    .map((s) => "EXPLAIN " + s + ";")
    .join("\n");
  run(
    ["sqlite3", ":memory:"],
    limits +
      ".output /dev/null\nPRAGMA foreign_keys=ON;\n" +
      ddl +
      "\n" +
      vocabSQL +
      ";\n" +
      explain,
  );
  const rows = JSON.parse(
    run(["python3", "scripts/prepare.py"], JSON.stringify([...records])),
  ) as [string, number, number, string][];
  const groups = new Map<
    string,
    { count: number; depth: number; vars: number; access: string }
  >();
  for (const [name, depth, vars, access] of rows) {
    const group = groups.get(name) ?? { count: 0, depth: 0, vars: 0, access };
    group.count++;
    group.depth = Math.max(group.depth, depth);
    group.vars = Math.max(group.vars, vars);
    groups.set(name, group);
  }
  const plans = join(dir, "plans.json");
  writeFileSync(plans, JSON.stringify([...records]));
  const probe = run([
    "node",
    "--experimental-strip-types",
    "scripts/d1.mjs",
    plans,
  ]);
  const maxDepth = Math.max(...rows.map((r) => r[1])),
    maxVars = Math.max(...rows.map((r) => r[2]));
  const header = `# SQL limits

The local SQLite shell and a separate Python SQLite connection compiled ${rows.length} distinct registered statements. Both used expression depth 70, 100 parameters and five compound terms. The largest observed minimum depth was ${maxDepth} and the largest parameter count was ${maxVars}. The migration also ran with these limits.

The harness captures statement shapes exercised by the SDK, HTTP, contract and bilingual tests, including a maximal filter. Depth is the smallest parser limit that accepts EXPLAIN with prepared statement caching off. This is coverage of the exercised shapes. Host SQL fragments need their own integration tests.

## Miniflare D1

A1 checks vocabulary availability, A2 checks JSON joins and membership, A12 checks cascading removal and A14 checks indexed loop order. Plans below include the actual graph statements.

\`\`\`text
${probe}
\`\`\`

## Registry

| Statement | Shapes | Depth | Binds | Access |
| --- | ---: | ---: | ---: | --- |
`;
  const table = [...groups]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([k, v]) =>
        `| ${k} | ${v.count} | ${v.depth} | ${v.vars} | ${v.access} |`,
    )
    .join("\n");
  // The tracked report changes only on request, and goes through the formatter like any other file.
  if (process.argv.includes("--write")) {
    mkdirSync("docs", { recursive: true });
    writeFileSync(
      "docs/sql-limits.md",
      header.replaceAll(
        "\\" + String.fromCharCode(96),
        String.fromCharCode(96),
      ) +
        table +
        "\n",
    );
    run(["bun", "fmt", "docs/sql-limits.md"]);
  }
  console.log({
    statements: rows.length,
    groups: groups.size,
    maxDepth,
    maxVars,
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
