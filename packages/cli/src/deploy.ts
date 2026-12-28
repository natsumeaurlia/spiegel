import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline/promises";
/** Wrangler configs are JSONC. A malformed one throws SyntaxError before any command runs. */
export const parseConfig = (raw: string): any => Bun.JSONC.parse(raw);
export async function deploy(
  name: string,
  options: string[],
  dryRun: boolean,
  show: (v: unknown) => void,
  embedding?: string,
) {
  // Only this command builds from a checkout with Bun; the others run on Node.
  if (typeof Bun === "undefined")
    throw Error("Run deploy with Bun, from a checkout");
  if (
    !/^[a-z][a-z0-9-]{1,46}$/.test(name) ||
    options.some(
      (x) => !["vectorize", "r2", "agent-memory", "free"].includes(x),
    )
  )
    throw Error("Invalid deployment name or binding");
  if (embedding !== undefined && embedding !== "bge-m3")
    throw Error(
      "Unknown embedding option. Use --embedding bge-m3 or omit it for the default.",
    );
  const root = resolve(import.meta.dir, "../../..");
  const read = (file: string) =>
    parseConfig(readFileSync(join(root, file), "utf8"));
  const config = read("wrangler.jsonc");
  const free = options.includes("free"),
    m3 =
      embedding === "bge-m3" ||
      config.vars?.SPIEGEL_EMBEDDING_MODEL === "@cf/baai/bge-m3",
    dims = m3 ? 1024 : free ? 256 : 768,
    index = name + (m3 ? "-memories-m3" : free ? "-memories-256" : "-memories");
  const features = [
    ...new Set([
      ...options.filter((x) => x !== "free"),
      ...(free || m3 ? ["vectorize"] : []),
    ]),
  ];
  const plan = [
    "wrangler whoami",
    "d1 create or reuse " + name,
    ...features.map((k) => "provision " + k),
    ...(free ? ["set SPIEGEL_TIER=free"] : []),
    ...(m3
      ? ["set SPIEGEL_EMBEDDING_MODEL=@cf/baai/bge-m3 (text only, no backfill)"]
      : []),
    ...(features.includes("vectorize")
      ? ["use " + index + " with SPIEGEL_EMBEDDING_DIMS=" + dims]
      : []),
    "d1 migrations apply DB --remote",
    "secret put SETUP_TOKEN",
    "deploy",
    "check /api/status",
  ];
  const optionals = new Map(
    features.map((f) => [f, read("deploy/cloudflare/optional/" + f + ".json")]),
  );
  if (dryRun)
    return show({ name, tier: free ? "free" : "paid", features, plan });
  function wrangler(args: string[], input?: string) {
    return execFileSync("wrangler", args, {
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
    });
  }
  const identity = wrangler(["whoami"]);
  if (!/account id/i.test(identity)) throw Error("Sign in with wrangler login");
  if (!process.stdin.isTTY)
    throw Error("Deployment requires an interactive terminal");
  console.log(identity);
  if (m3)
    console.log(
      "BGE-M3 needs a separate text index. Existing memories and images will not be re-embedded.",
    );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl
    .question(
      "Publish " +
        name +
        " and rotate the setup secret? Type the name to confirm: ",
    )
    .finally(() => rl.close());
  if (answer !== name) throw Error("Cancelled");
  delete config.$schema;
  config.name = name;
  config.main = join(root, config.main);
  config.assets.directory = join(root, config.assets.directory);
  const db = config.d1_databases[0];
  db.database_name = name;
  db.migrations_dir = join(root, db.migrations_dir);
  const databases = JSON.parse(wrangler(["d1", "list", "--json"])) as {
    name: string;
    uuid: string;
  }[];
  db.database_id =
    databases.find((d) => d.name === name)?.uuid ??
    wrangler(["d1", "create", name, "--no-update-config"]).match(
      /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i,
    )?.[0];
  if (!db.database_id) throw Error("No database identifier returned");
  for (const f of features) {
    const binding = optionals.get(f)!;
    if (f === "vectorize") {
      binding.vectorize[0].index_name = index;
      if (
        !JSON.parse(wrangler(["vectorize", "list", "--json"])).some(
          (x: { name: string }) => x.name === index,
        )
      )
        wrangler([
          "vectorize",
          "create",
          index,
          "--dimensions=" + dims,
          "--metric=cosine",
        ]);
    }
    if (f === "r2") {
      const bucket = name + "-archive";
      binding.r2_buckets[0].bucket_name = bucket;
      if (!wrangler(["r2", "bucket", "list"]).split(/\s+/).includes(bucket))
        wrangler(["r2", "bucket", "create", bucket]);
    }
    if (f === "agent-memory") {
      const namespace = name + "-memory";
      const found: { name: string }[] = JSON.parse(
        wrangler(["agent-memory", "namespace", "list", "--json"]),
      );
      if (!found.some((item) => item.name === namespace))
        wrangler(["agent-memory", "namespace", "create", namespace, "--json"]);
      binding.agent_memory[0].namespace = namespace;
    }
    Object.assign(config, binding);
  }
  if (free) config.triggers = { crons: ["*/5 * * * *"] };
  if (m3 || free)
    config.vars = {
      ...config.vars,
      ...(free ? { SPIEGEL_TIER: "free" } : {}),
      ...(m3 ? { SPIEGEL_EMBEDDING_MODEL: "@cf/baai/bge-m3" } : {}),
      SPIEGEL_EMBEDDING_DIMS: String(dims),
    };
  const dir = mkdtempSync(join(root, ".wrangler-config-"));
  try {
    const file = join(dir, "wrangler.json");
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    const args = ["--config", file];
    execFileSync("bun", ["run", "build:dashboard"], { cwd: root });
    wrangler(["d1", "migrations", "apply", "DB", "--remote", ...args]);
    const secret = randomBytes(32).toString("hex");
    wrangler(["secret", "put", "SETUP_TOKEN", ...args], secret);
    console.log(
      "Store this setup token securely. It is shown once.\n" + secret,
    );
    const result = wrangler(["deploy", ...args]);
    const url = result.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
    if (!url) throw Error("No deployment URL returned");
    const status = await fetch(url + "/api/status");
    if (!status.ok) throw Error("Health check failed");
    show({ url, setup: ((await status.json()) as { setup: boolean }).setup });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
