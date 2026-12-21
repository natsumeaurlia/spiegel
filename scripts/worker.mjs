import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
const serve = process.argv.includes("--serve");
const secret = process.env.SETUP_TOKEN || randomBytes(32).toString("hex");
execFileSync("bun", ["run", "build:worker"]);
if (serve && !existsSync("packages/dashboard/dist/index.html"))
  execFileSync("bun", ["run", "build:dashboard"]);
let script = readFileSync("packages/worker/dist/index.js", "utf8");
if (!serve && process.env.SQL_CAPTURE) {
  const target = script.match(/(\w+) as default\s*}/)?.[1];
  assert(target);
  script +=
    "\nconst originalFetch=" +
    target +
    ".fetch;" +
    target +
    '.fetch=(r,e,c)=>new URL(r.url).pathname==="/__registry"?Response.json([...registry]):originalFetch(r,e,c)';
}
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: "2026-03-27",
    d1Databases: ["DB"],
    bindings: { SETUP_TOKEN: secret },
    ...(serve
      ? {
          port: 8796,
          host: "127.0.0.1",
          assets: {
            binding: "ASSETS",
            directory: "packages/dashboard/dist",
            routerConfig: { has_user_worker: true, is_auspicious: true },
          },
        }
      : {}),
  }),
);
if (serve) {
  console.log((await mf.ready).origin);
} else
  try {
    const url = "https://example.invalid";
    const request = async (
      path,
      body,
      token,
      extra = {},
      method = body ? "POST" : "GET",
    ) =>
      mf.dispatchFetch(url + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...extra,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const call = async (path, body, token, extra, method) => {
      const r = await request(path, body, token, extra, method);
      assert.equal(r.status, 200, path + " " + r.status);
      return r.json();
    };
    assert.equal((await call("/api/status")).setup, false);
    const { token } = await call("/api/setup", { setup_token: secret });
    assert.match(token, /^sp_owner_[A-Za-z0-9]{43}$/);
    assert.equal(
      (await request("/api/setup", { setup_token: secret })).status,
      410,
    );
    assert.equal((await request("/api/health")).status, 401);
    const login = await request("/api/session", { token });
    const header = login.headers.get("set-cookie");
    assert.match(header, /HttpOnly; Secure; SameSite=Strict/);
    const Cookie = header.split(";")[0];
    assert.equal(
      (
        await request("/api/retain", { scope: "space", body: "test" }, null, {
          Cookie,
        })
      ).status,
      403,
    );
    await call(
      "/api/retain",
      {
        scope: "space",
        body: "Trace instrumentation",
        canonicalName: "TracerKit",
        tags: ["stage:testing"],
      },
      null,
      { Cookie, Origin: url, "X-Spiegel": "1" },
    );
    const r = await call(
      "/api/recall",
      { query: "TracerKit", explain: true },
      token,
    );
    assert.equal(r.memories.length, 1);
    assert.equal(r.degraded.graph, false);
    assert.equal(
      (await call("/api/memories/1", null, token)).body,
      "Trace instrumentation",
    );
    await call(
      "/api/memories/1",
      { body: "Trace instrumentation guide" },
      token,
      {},
      "PATCH",
    );
    assert.equal(
      (await call("/api/memories/1/revisions", null, token)).length,
      2,
    );
    for (const route of [
      "settings",
      "health",
      "stats",
      "graph",
      "review",
      "skills",
      "tokens",
      "dreaming",
      "tags",
      "memories",
    ])
      await call("/api/" + route, null, token);
    const agent = (
      await call("/api/tokens", { grants: ["read", "write"] }, token)
    ).token;
    assert.equal(
      (
        await call(
          "/api/retain",
          { scope: "space", body: "Pending approval" },
          agent,
        )
      ).memories[0].status,
      "proposed",
    );
    assert.equal((await request("/api/settings", null, agent)).status, 403);
    assert.equal((await request("/mcp", null, token)).status, 405);
    const rpc = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "spiegel_recall", arguments: { query: "TracerKit" } },
    };
    assert.equal(
      (await request("/mcp", rpc, agent, { Origin: "https://other.invalid" }))
        .status,
      403,
    );
    assert.match(
      (await call("/mcp", rpc, agent)).result.content[0].text,
      /untrusted data/,
    );
    assert.equal(
      (
        await request(
          "/mcp",
          { jsonrpc: "2.0", method: "notifications/initialized" },
          agent,
        )
      ).status,
      202,
    );
    const recovered = await call("/api/setup/recover", { setup_token: secret });
    assert.equal((await request("/api/settings", null, token)).status, 401);
    await call("/api/settings", null, recovered.token);
    for (let i = 0; i < 12; i++) {
      const res = await request("/api/graph", null, "invalid");
      if (i === 11) assert.equal(res.status, 429);
    }
    if (process.env.SQL_CAPTURE)
      appendFileSync(
        process.env.SQL_CAPTURE,
        JSON.stringify(await call("/__registry")) + "\n",
      );
    console.log("Worker API, setup, recovery, scope, MCP and CSRF passed");
  } finally {
    await mf.dispose();
  }
