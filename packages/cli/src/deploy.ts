import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline/promises";
function parseJsonc(raw: string) {
  const stripped = raw.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (m) => (m[0] === '"' ? m : ""),
  );
  return JSON.parse(
    stripped.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (m) =>
      m[0] === '"' ? m : "",
    ),
  );
}
export async function deploy(
  name: string,
  options: string[],
  dryRun: boolean,
  show: (v: unknown) => void,
) {
  if (
    !/^[a-z][a-z0-9-]{1,46}$/.test(name) ||
    options.some((x) => !["vectorize", "r2", "agent-memory"].includes(x))
  )
    throw Error("Invalid deployment name or binding");
  const features = [...new Set(options)];
  const plan = [
    "wrangler whoami",
    "d1 create or reuse " + name,
    ...features.map((k) => "provision " + k),
    "d1 migrations apply DB --remote",
    "secret put SETUP_TOKEN",
    "deploy",
    "check /api/status",
  ];
  const root = resolve(import.meta.dir, "../../..");
  const read = (file: string) =>
    parseJsonc(readFileSync(join(root, file), "utf8"));
  const config = read("wrangler.jsonc");
  const optionals = new Map(
    features.map((f) => [f, read("deploy/cloudflare/optional/" + f + ".json")]),
  );
  if (dryRun) return show({ name, features, plan });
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
      const index = name + "-memories";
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
          "--dimensions=768",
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
