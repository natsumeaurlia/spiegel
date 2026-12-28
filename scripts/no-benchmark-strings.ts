import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const deny =
  /precision[-_ ]?mem(?:ory)?[-_ ]?bench|locomo(?:[-_]?fixed)?|long[-_]?mem[-_]?eval|jmulti[-_]?woz|jmteb|jagovfaqs|nlp_journal_title_abs|recall[-_]eval|funes-memory|swe-chat-(?:zh|pt)|sde[-_ ]?bench|triage[-_ ]?bench|conv-\d{2}\b/i;
const files = [
  ...new Bun.Glob(
    "packages/**/*.{ts,tsx,js,mjs,css,html,sql,json,toml,md,py}",
  ).scanSync("."),
  ...new Bun.Glob("deploy/**/*.{json,jsonc,toml,mjs,js,ts,md,py}").scanSync(
    ".",
  ),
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
  fragments = new Set(guard.fragments),
  registryFragments: string[] = [];
// A local comparison can also check its actual inputs without shipping a
// copy of any corpus. Never echo the matched question or its identifier.
for (const path of Bun.argv.slice(2)) {
  const text = readFileSync(path, "utf8").trim();
  const rows = text.startsWith("[")
    ? JSON.parse(text)
    : text.split("\n").map((s) => JSON.parse(s));
  if (!Array.isArray(rows) || !rows.length) throw Error("Empty question file");
  for (const row of rows) {
    const id = row.id ?? row.question_id,
      q = row.q ?? row.question;
    if (typeof q !== "string" || !q.trim() || typeof id !== "string" || !id)
      throw Error("Expected a question and ID on each row");
    ids.add(id);
    for (let i = 0; i <= q.length - 12; i++) fragments.add(q.slice(i, i + 12));
  }
}
if (existsSync("benchmarks/registry.json")) {
  const reg = JSON.parse(readFileSync("benchmarks/registry.json", "utf8")) as {
    forbidden_ids?: unknown;
    forbidden_fragments?: unknown;
    suites?: Record<
      string,
      { forbidden_ids?: unknown; forbidden_fragments?: unknown }
    >;
  };
  const addIds = (list: unknown) => {
    if (Array.isArray(list))
      for (const v of list) if (typeof v === "string" && v) ids.add(v);
  };
  const addFragments = (list: unknown) => {
    if (Array.isArray(list))
      for (const v of list)
        if (typeof v === "string" && v.length >= 6) registryFragments.push(v);
  };
  addIds(reg.forbidden_ids);
  addFragments(reg.forbidden_fragments);
  if (reg.suites && typeof reg.suites === "object")
    for (const suite of Object.values(reg.suites)) {
      addIds(suite?.forbidden_ids);
      addFragments(suite?.forbidden_fragments);
    }
}
for (const path of files) {
  const source = readFileSync(path, "utf8");
  // Ignore conventional property names only where they are keys. Scan every
  // value, including identifiers and text inside dependency declarations.
  const body = /\.jsonc?$/.test(path)
    ? source.replace(/"(?:dependencies|observability)"\s*:/g, "")
    : source;
  const probe = path.endsWith("/package.json")
    ? body.replace(/^  "(?:devDependencies|peerDependencies)"\s*:/gm, "")
    : body;
  if (deny.test(body)) throw Error(path + " contains a benchmark name");
  for (const m of body.matchAll(/["'`]([^"'`\n]+)["'`]/g))
    if (ids.has(m[1])) throw Error(path + " contains a query ID at " + m.index);
  if (fragments.size)
    for (let i = 0; i <= probe.length - 12; i++)
      if (fragments.has(probe.slice(i, i + 12)))
        throw Error(path + " contains a query fragment at " + i);
  for (const frag of registryFragments)
    if (body.includes(frag))
      throw Error(path + " contains a registry fragment at " + frag);
}
console.log(
  files.length,
  "files,",
  ids.size,
  "question IDs and",
  fragments.size + registryFragments.length,
  "fragments checked",
);
