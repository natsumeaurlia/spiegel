import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const deny =
  /precision[-_ ]?mem(?:ory)?[-_ ]?bench|locomo(?:[-_]?fixed)?|long[-_]?mem[-_]?eval|recall[-_]eval|funes-memory|swe-chat-(?:zh|pt)|conv-\d{2}\b/i;
const files = [
  ...new Bun.Glob("packages/**/*.{ts,tsx,js,css,html,sql,json}").scanSync("."),
  ...new Bun.Glob("deploy/**/*.json").scanSync("."),
  "wrangler.jsonc",
].filter((f) => !/(?:dist|node_modules)\//.test(f));
const home = process.env.AMB_BENCH_HOME ?? process.env.B;
const file = home ? join(home, "db_cache", "spiegel", "guard.json") : "";
let guard: { fragments: string[]; ids: string[] } = { fragments: [], ids: [] };
if (home) {
  const p = Bun.spawnSync(
    [
      "bash",
      "benchmarks/amb/run.sh",
      "--split",
      "dev",
      "--tag",
      "guard",
      "--guard",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (p.exitCode || !existsSync(file))
    throw Error(
      "Cannot verify the local development partitions. " + p.stderr.toString(),
    );
  guard = JSON.parse(readFileSync(file, "utf8"));
  if (!guard.ids.length || !guard.fragments.length) throw Error("Empty guard");
}
const ids = new Set(guard.ids),
  fragments = new Set(guard.fragments);
for (const path of files) {
  const source = readFileSync(path, "utf8");
  // Ignore two standardized JSON property names that collide with prose. Every value remains in scope.
  const body = /\.jsonc?$/.test(path)
    ? source.replace(/"(?:dependencies|observability)"\s*:/g, "")
    : source;
  if (deny.test(body)) throw Error(path + " contains a benchmark name");
  for (const m of body.matchAll(/["'`]([^"'`\n]+)["'`]/g))
    if (ids.has(m[1])) throw Error(path + " contains a query ID at " + m.index);
  if (fragments.size)
    for (let i = 0; i <= body.length - 12; i++)
      if (fragments.has(body.slice(i, i + 12)))
        throw Error(path + " contains a query fragment at " + i);
}
console.log(
  files.length,
  "files,",
  ids.size,
  "development IDs and",
  fragments.size,
  "fragments checked",
);
