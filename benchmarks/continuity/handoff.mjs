/** Exercise the actual Worker bundle and both hook executables against local D1.
 * No provider bindings, production URL, existing credentials or user files. */
import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const token = randomBytes(32).toString("hex");
const script = await readFile("packages/worker/dist/index.js", "utf8");
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script,
    host: "127.0.0.1",
    compatibilityDate: "2026-03-27",
    d1Databases: ["DB"],
    bindings: {
      SETUP_TOKEN: token,
      SPIEGEL_PRIVACY: "strict",
      SPIEGEL_CONTINUITY: "true",
    },
  }),
);
const root = await mkdtemp(join(tmpdir(), "spiegel-transfer-"));
try {
  const url = (await mf.ready).origin;
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const send = async (path, key, body, method = "POST") => {
    const resp = await fetch(url + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: "Bearer " + key } : {}),
      },
      body: JSON.stringify(body),
    });
    assert.equal(resp.status, 200, path + " " + resp.status);
    return resp.json();
  };
  const owner = (await send("/api/setup", null, { setup_token: token })).token;
  await send("/api/scopes", owner, { scope: "other" });
  const issue = async (scopeKeys, grants = ["read", "write"]) =>
    (await send("/api/tokens", owner, { grants, scopeKeys })).token;
  const a = await issue(["space"]),
    b = await issue(["space"]),
    observer = await issue(["space", "other"], ["read"]);
  const mcp = async (name, args = {}, bank = "space", key = observer) => {
    const resp = await send("/mcp/" + bank + "/", key, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    assert(resp.result?.structuredContent, name + " failed");
    return resp.result.structuredContent;
  };
  const hook = (adapter, key, session_id, scope, data, record) =>
    new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [
          "packages/harness/dist/hook.mjs",
          "--adapter",
          adapter,
          "--state",
          join(root, session_id + ".json"),
          ...(record
            ? ["--session-scope", scope, "--handoff"]
            : ["--scope", scope]),
        ],
        {
          env: { SPIEGEL_URL: url, SPIEGEL_TOKEN: key },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 10000,
        },
      );
      let text = "",
        errors = "";
      proc.stdout.on("data", (chunk) => {
        text += chunk;
      });
      proc.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code !== 0 || errors)
          return reject(
            Error(
              adapter + " hook failed " + code + " " + errors.slice(0, 160),
            ),
          );
        try {
          resolve(
            JSON.parse(text || "{}").hookSpecificOutput?.additionalContext ??
              "",
          );
        } catch (e) {
          reject(e);
        }
      });
      proc.stdin.end(JSON.stringify({ session_id, turn_id: "one", ...data }));
    });
  async function record(adapter, key, session, body) {
    await hook(
      adapter,
      key,
      session,
      "space",
      { hook_event_name: "UserPromptSubmit", prompt: body },
      true,
    );
    await hook(
      adapter,
      key,
      session,
      "space",
      { hook_event_name: "Stop", last_assistant_message: "承知しました。" },
      true,
    );
  }
  const prompt = "海浜計画の週次定例の案内文を作成してください。";
  const ask = (scope, task = prompt) =>
    hook(
      "codex",
      observer,
      "observer",
      scope,
      { hook_event_name: "UserPromptSubmit", prompt: task },
      false,
    );
  const query = "海浜計画の週次定例は何曜日ですか？";
  const today = () => mcp("recall", { query, budget: "low", max_tokens: 800 });
  assert.doesNotMatch(await ask("space"), /火曜日|木曜日/);
  await record(
    "claude-code",
    a,
    "one",
    "海浜計画の週次定例は毎週火曜日の午前十時に行う。",
  );
  assert.match((await today()).results[0]?.text ?? "", /火曜日/);
  assert.match(await ask("space"), /火曜日/);
  await record(
    "codex",
    b,
    "two",
    "海浜計画の週次定例は毎週木曜日の午後三時に変更した。",
  );
  const fresh = await today();
  assert.match(fresh.results[0]?.text ?? "", /木曜日/);
  assert.doesNotMatch(JSON.stringify(fresh.results), /火曜日/);
  assert.equal((fresh.history?.length ?? 0) + (fresh.history_omitted ?? 0), 1);
  const expanded = await mcp("recall", {
    query,
    budget: "low",
    max_tokens: 4096,
  });
  assert.equal(expanded.history?.[0]?.state, "changed");
  assert.match(expanded.history[0].statements[1].text, /午後三時/);
  assert.match(await ask("space"), /木曜日/);
  assert.doesNotMatch(await ask("other"), /火曜日|木曜日/);
  assert.doesNotMatch(
    await ask("space", "他社の週次定例の案内文を作って。"),
    /火曜日|木曜日/,
  );
  assert.equal((await mcp("recall", { query }, "other")).results.length, 0);
  assert.equal((await mcp("list_sessions")).items.length, 2);
  const page = await send("/api/wiki", owner, {
    scope: "space",
    path: "予定.md",
    markdown: "---\nspiegel_query: " + query + "\n---\n# 今週の予定\n",
  });
  const model = await mcp("get_mental_model", {
    mental_model_id: String(page.page.id),
  });
  assert.match(model.content, /木曜日/);
  assert.doesNotMatch(model.content, /火曜日/);
  const missing = await mcp("reflect", {
    query: query + "海浜計画の交通費はいくら？",
    budget: "mid",
  });
  assert.equal(missing.status, "partial");
  assert.equal(missing.missing_aspects.length, 1);
  assert.match(missing.missing_aspects[0], /交通費/);
  // A live page saves only questions. Read with a third credential after
  // another writer supplies the missing fact, then after revocation.
  const checklist = await send("/api/wiki", owner, {
    scope: "space",
    path: "予定/訪問.md",
    markdown: [
      "---",
      "spiegel_query:",
      "  - 海浜計画の週次定例は何曜日ですか",
      "  - 植物園の入場口を確認",
      "---",
      "# 訪問の引き継ぎ",
      "",
    ].join("\n"),
  });
  const readChecklist = () =>
    mcp("get_mental_model", {
      mental_model_id: String(checklist.page.id),
      detail: "full",
    });
  const waiting = await readChecklist();
  assert.equal(waiting.status, "partial");
  assert.deepEqual(waiting.missing_aspects, ["植物園の入場口を確認"]);
  assert.deepEqual(
    waiting.reflect_response.parts.map((p) => !!p.ids.length),
    [true, false],
  );
  const addition = await mcp(
    "sync_retain",
    {
      content: "植物園の入場口を確認しました。北側の通用門を使います。",
      document_id: "entrance",
    },
    "space",
    a,
  );
  assert.equal(addition.status, "completed");
  const updated = await readChecklist();
  assert.deepEqual(updated.missing_aspects, []);
  assert.ok(
    updated.reflect_response.parts[1].ids.includes(
      Number(addition.memory_ids[0]),
    ),
  );
  assert.match(updated.content, /北側の通用門/);
  assert.match(updated.content, /木曜日/);
  await send(
    "/api/memories/" + addition.memory_ids[0],
    owner,
    { action: "revoke" },
    "PATCH",
  );
  const revoked = await readChecklist();
  assert.equal(revoked.status, "partial");
  assert.deepEqual(revoked.missing_aspects, ["植物園の入場口を確認"]);
  assert.deepEqual(revoked.reflect_response.parts[1].ids, []);
  assert.doesNotMatch(JSON.stringify(revoked), /北側の通用門/);
  if (process.env.SPIEGEL_TEST_MCP_PYTHON) {
    const wiki = await issue(["space"], ["wiki:read", "wiki:draft"]);
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.env.SPIEGEL_TEST_MCP_PYTHON,
        ["-I", "benchmarks/continuity/mcp_client.py"],
        {
          stdio: ["pipe", "inherit", "inherit"],
          timeout: 60_000,
          env: {
            PATH: process.env.PATH,
            PYTHONIOENCODING: "utf-8",
            NO_PROXY: "127.0.0.1",
          },
        },
      );
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0
          ? resolve()
          : reject(Error("MCP client exited with " + code)),
      );
      child.stdin.end(JSON.stringify({ origin: url, memory: b, wiki }));
    });
  }
  const cli = async (key, ...args) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["packages/cli/dist/spiegel.js", "wiki", ...args, "--json"],
      {
        timeout: 15000,
        env: {
          HOME: root,
          ...(key ? { SPIEGEL_URL: url, SPIEGEL_TOKEN: key } : {}),
        },
      },
    );
    return JSON.parse(stdout);
  };
  const vault = join(root, "notes"),
    out = join(root, "export");
  await mkdir(vault);
  const text = "---\ntags: [設計]\n---\n# 設計記録\n\n[[工程|試験の工程]]\n";
  await writeFile(join(vault, "index.md"), text);
  await writeFile(join(vault, "工程.md"), "# 試験の工程\n\n[[index]]\n");
  const preview = await cli(
    null,
    "import",
    vault,
    "--prefix",
    "wiki",
    "--dry-run",
  );
  assert.equal(preview.eligible, 2);
  const know = await issue(["other"], ["wiki:read"]);
  const target = ["--scope", "other"];
  assert.equal((await cli(know, "list", ...target)).length, 0);
  const upload = () =>
    cli(owner, "import", vault, "--prefix", "wiki", "--execute", ...target);
  assert.equal((await upload()).created, 2);
  assert.equal((await upload()).unchanged, 2);
  assert.equal((await cli(know, "lint", ...target)).missing, 0);
  assert.equal((await cli(know, "export", out, ...target)).exported, 2);
  assert.equal(await readFile(join(out, "wiki", "index.md"), "utf8"), text);
  await assert.rejects(cli(know, "export", out, ...target));
  console.log(
    "Passed: CLI preview, idempotent upload, wiki-only lint, Markdown round trip and overwrite refusal.",
  );
  console.log(
    "Passed: hook capture, immediate transfer, task cue, correction, history, scope switch, read-only use, multi-question live page, revocation and partial answer.",
  );
} finally {
  await mf.dispose();
  await rm(root, { recursive: true, force: true });
}
