import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import http from "node:http";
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
  // The bundler renames the statement registry when a dependency also has one.
  const registry = script.match(/var (\w+) = new Map;\s*function stmt\(/)?.[1];
  assert(target && registry);
  script +=
    "\nconst originalFetch=" +
    target +
    ".fetch;" +
    target +
    '.fetch=(r,e,c)=>new URL(r.url).pathname==="/__registry"?Response.json([...' +
    registry +
    "]):originalFetch(r,e,c)";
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
    // The serializer picks the order, so compare the sorted set.
    const attributes = (h, age) =>
      assert.deepEqual(h.split("; ").slice(1).sort(), [
        "HttpOnly",
        "Max-Age=" + age,
        "Path=/",
        "SameSite=Strict",
        "Secure",
      ]);
    attributes(header, 43200);
    const Cookie = header.split(";")[0];
    assert.notEqual(Cookie, "spiegel=" + token);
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
      "commits",
    ])
      await call("/api/" + route, null, token);
    const agent = (
      await call("/api/tokens", { grants: ["read", "write"] }, token)
    ).token;
    // What an agent writes applies at once and can be taken back. Where the scope asks for a person, it waits.
    const note = async (body) =>
      (await call("/api/retain", { scope: "space", body }, agent)).memories[0];
    const applied = await note("Agent deploy note");
    assert.equal(applied.status, "approved");
    const { undone } = await call("/api/undo", { memory: applied.id }, agent);
    assert.deepEqual(
      undone.map((x) => x.id),
      [applied.id],
    );
    const setMode = (review_mode, expected) =>
      call(
        "/api/scopes/mode",
        { scope: "space", review_mode, expected },
        token,
      );
    await setMode("approve", "auto");
    assert.equal((await note("Agent note that waits")).status, "proposed");
    await setMode("auto", "approve");
    assert.equal((await request("/api/settings", null, agent)).status, 403);
    const issued = await call("/api/tokens", { grants: ["read"] }, token);
    const agentCookie = (
      await request("/api/session", { token: issued.token })
    ).headers
      .get("set-cookie")
      .split(";")[0];
    const viaCookie = async () =>
      (await request("/api/tags", null, null, { Cookie: agentCookie })).status;
    assert.equal(await viaCookie(), 200);
    assert.equal(
      (await request("/api/memories", null, issued.token, {}, "HEAD")).status,
      403,
    );
    assert.ok(
      (await call("/api/tokens", null, token)).every(
        (x) => x.label !== "dashboard",
      ),
    );
    await call("/api/tokens/" + issued.id, null, token, {}, "DELETE");
    assert.equal(await viaCookie(), 401);
    // A session cannot make another. A stale cookie is still cleared on sign out, behind the same origin check.
    assert.equal(
      (await request("/api/session", { token: Cookie.slice(8) })).status,
      403,
    );
    const signOut = (extra) =>
      request(
        "/api/session",
        null,
        null,
        { Cookie: agentCookie, ...extra },
        "DELETE",
      );
    const stale = await signOut({ Origin: url, "X-Spiegel": "1" });
    assert.equal(stale.status, 401);
    assert.match(stale.headers.get("set-cookie"), /^spiegel=;/);
    attributes(stale.headers.get("set-cookie"), 0);
    const forged = await signOut({});
    assert.equal(forged.status, 403);
    assert.equal(forged.headers.get("set-cookie"), null);
    assert.equal(
      (await request("/api/tokens", { expiresAt: "2099-01-01" }, token)).status,
      400,
    );
    const held = await request(
      "/api/retain",
      { scope: "space", body: "ID: 1234567890" },
      token,
    );
    assert.equal(held.status, 409);
    const heldBody = await held.json();
    assert.equal(heldBody.error.code, "PRIVACY_HOLD");
    assert.ok(heldBody.memory.memories[0].id > 0);
    await call(
      "/api/retain",
      {
        scope: "space",
        body: "Release checklist owner",
        source: { ref: "doc:7", seq: 2, visibilityKey: "user:owner" },
      },
      token,
    );
    const exported = await (await request("/api/export", null, token)).text();
    const line = exported
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x))
      .find((x) => x.source?.ref === "doc:7");
    assert.deepEqual(
      [line.source.seq, line.source.visibilityKey],
      [2, "user:owner"],
    );
    const imported = await mf.dispatchFetch(url + "/api/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-ndjson",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({
        ...line,
        idempotencyKey: "copy",
        body: line.body + " copy",
      }),
    });
    assert.equal(imported.status, 200);
    const exportAll = async () => {
      const res = await request("/api/export", null, token);
      return {
        skipped: Number(res.headers.get("x-skipped")),
        lines: (await res.text())
          .trim()
          .split("\n")
          .map((x) => JSON.parse(x)),
      };
    };
    const before = await exportAll();
    const copy = before.lines.find((x) => x.body === line.body + " copy");
    assert.equal(copy.source.visibilityKey, "user:owner");
    // A source change that marked a memory internal, and a second source, cannot travel in one line.
    const raw = await mf.getD1Database("DB");
    await raw
      .prepare("UPDATE sp_memories SET is_internal=1 WHERE body=?")
      .bind(line.body)
      .run();
    await raw
      .prepare(
        "INSERT INTO sp_memory_sources(memory_id,source_type,source_ref) SELECT id,'document','doc:8' FROM sp_memories WHERE body=?",
      )
      .bind(copy.body)
      .run();
    const after = await exportAll();
    assert.equal(after.skipped, before.skipped + 2);
    assert.ok(
      !after.lines.some((x) => [line.body, copy.body].includes(x.body)),
    );
    // Import checks every row before storing the first, and audits the rows stored when a later one fails.
    assert.equal((await request("/api/import", [null], token)).status, 400);
    for (const second of [
      { scope: "space", body: "Import second row", internal: true },
      { scope: "space", body: "Import second row", source: { ref: "" } },
    ])
      assert.equal(
        (
          await request(
            "/api/import",
            [{ scope: "space", body: "Import first row" }, second],
            token,
          )
        ).status,
        400,
      );
    const column = async (query) =>
      (await raw.prepare(query).raw()).map((x) => x[0]);
    assert.deepEqual(
      await column(
        "SELECT target FROM sp_audit_log WHERE action='import' ORDER BY id",
      ),
      ["1", "1"],
    );
    assert.deepEqual(
      await column("SELECT body FROM sp_memories WHERE body LIKE 'Import %'"),
      ["Import first row"],
    );
    // The five-minute cron removes ended dashboard sessions.
    const ended =
      "SELECT count(*) FROM sp_tokens WHERE label='dashboard' AND revoked_at IS NOT NULL";
    const extra = (await request("/api/session", { token })).headers
      .get("set-cookie")
      .split(";")[0];
    await call(
      "/api/session",
      null,
      null,
      { Cookie: extra, Origin: url, "X-Spiegel": "1" },
      "DELETE",
    );
    assert.deepEqual(await column(ended), [1]);
    await (await mf.getWorker()).scheduled({ cron: "*/5 * * * *" });
    assert.deepEqual(await column(ended), [0]);
    assert.equal(
      (await request("/api/tags", null, null, { Cookie })).status,
      200,
    );
    const head = await request("/api/status", null, null, {}, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(head.headers.get("cache-control"), "no-store");
    assert.equal(
      (await request("/api/memories", null, null, {}, "HEAD")).status,
      403,
    );
    assert.equal(
      (await request("/api/memories", null, token, {}, "HEAD")).status,
      404,
    );
    const missingCookie = await request(
      "/api/session",
      null,
      null,
      { Origin: url, "X-Spiegel": "1" },
      "DELETE",
    );
    assert.equal(missingCookie.status, 401);
    attributes(missingCookie.headers.get("set-cookie"), 0);
    assert.equal((await call("/api/%73tatus")).setup, true);
    assert.equal((await call("/api/memories/%31", null, token)).id, 1);
    assert.equal((await request("/api/memories/%31")).status, 401);
    assert.equal(
      (
        await request("/%6Dcp", { method: "ping" }, null, {
          Cookie,
          Origin: url,
          "X-Spiegel": "1",
        })
      ).status,
      401,
    );
    for (const method of ["GET", "HEAD", "DELETE", "OPTIONS"]) {
      const unsupported = await request("/mcp", null, token, {}, method);
      assert.equal(unsupported.status, 405);
      assert.equal(unsupported.headers.get("allow"), "POST");
    }
    for (const size of [262144, 262145]) {
      const res = await mf.dispatchFetch(url + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "ping" }).padEnd(size),
      });
      assert.equal(res.status, size === 262144 ? 200 : 413);
      if (size > 262144)
        assert.equal((await res.json()).error.code, "TOO_LARGE");
    }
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
    await call(
      "/api/settings/terms",
      { names: ["Hanako Example"], private: ["Project Kestrel"] },
      token,
      {},
      "PUT",
    );
    assert.equal((await call("/api/settings/terms", null, token)).length, 2);
    const written = await call(
      "/api/retain",
      { scope: "space", body: "Hanako Example leads Project Kestrel" },
      token,
    );
    assert.equal(
      (await call("/api/memories/" + written.memories[0].id, null, token)).body,
      "[メンバー] leads [非公開語]",
    );
    const viaMcp = await call(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "spiegel_retain",
          arguments: { scope: "space", body: "Owner note through MCP" },
        },
      },
      token,
    );
    assert.match(viaMcp.result.content[0].text, /"status":"approved"/);
    // D1 passes every number as REAL and counts what triggers changed too, which bun:sqlite does not.
    for (const id of ["1", "2"])
      await call(
        "/api/sessions/s1/append",
        { scope: "space", messages: [{ id, role: "user", content: "Hi" }] },
        token,
      );
    assert.deepEqual(
      await column("SELECT count(*) FROM sp_session_authors"),
      [1],
    );
    const gone = "/api/memories/" + written.memories[0].id;
    assert.deepEqual(await call(gone, null, token, {}, "DELETE"), {
      removed: 1,
    });
    const recovered = await call("/api/setup/recover", { setup_token: secret });
    assert.equal((await request("/api/settings", null, token)).status, 401);
    assert.equal((await request("/api/graph", null, agent)).status, 401);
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
    // Exercise external HTTP reranker under the bundled workerd compatibility settings (no fetch_redirect_error).
    let mode = "ok";
    let redirectHits = 0;
    const seenBodies = [];
    const srv = http.createServer((req, res) => {
      if (req.url === "/redirected") {
        redirectHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("[]");
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seenBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (mode === "302") {
          res.writeHead(302, { Location: "/redirected" });
          res.end();
        } else if (mode === "slow") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.flushHeaders();
          setTimeout(() => {
            res.end(
              JSON.stringify({
                scores: seenBodies.at(-1).documents.map(() => 0.5),
              }),
            );
          }, 1500);
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(
              seenBodies
                .at(-1)
                .documents.map((_, i) => ({ index: i, score: 0.7 })),
            ),
          );
        }
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const startExt = (rerankUrl) =>
      new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          script,
          compatibilityDate: "2026-03-27",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: ["DB"],
          bindings: {
            SETUP_TOKEN: secret,
            SPIEGEL_RERANK_URL: rerankUrl,
            SPIEGEL_RERANK_MODEL: "@cf/baai/bge-reranker-base",
            SPIEGEL_RERANK_SCALE: "probability",
          },
        }),
      );
    const extMf = startExt(`http://127.0.0.1:${port}/rerank`);
    const badMf = startExt("http://example.invalid/rerank");
    try {
      const extCall = async (m, path, body, tok) => {
        const res = await m.dispatchFetch(url + path, {
          method: body ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            ...(tok ? { Authorization: "Bearer " + tok } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        assert.equal(res.status, 200, path + " " + res.status);
        return res.json();
      };
      const badStatus = await extCall(badMf, "/api/status");
      assert.equal(badStatus.setup, false);
      const { token: badTok } = await extCall(badMf, "/api/setup", {
        setup_token: secret,
      });
      assert.equal(
        (await extCall(badMf, "/api/settings", null, badTok)).bindings
          .EXTERNAL_RERANKER,
        "error",
      );

      const { token: extTok } = await extCall(extMf, "/api/setup", {
        setup_token: secret,
      });
      const extDb = await extMf.getD1Database("DB");
      await extDb
        .prepare(
          "UPDATE sp_settings SET ai_enabled=1,consent_at=1,rerank_mode='on',search_daily_calls=100,search_daily_tokens=100000",
        )
        .run();
      assert.equal(
        (await extCall(extMf, "/api/settings", null, extTok)).bindings
          .EXTERNAL_RERANKER,
        "ok",
      );
      for (const body of [
        "Harbor lantern alpha check.",
        "Harbor lantern beta check.",
        "Harbor lantern gamma check.",
        "Cedar timber dry rack.",
        "Granite dock rail note.",
      ])
        await extCall(extMf, "/api/retain", { scope: "space", body }, extTok);

      mode = "ok";
      const okRes = await extCall(
        extMf,
        "/api/recall",
        { query: "harbor lantern", rerank: "on" },
        extTok,
      );
      assert.equal(okRes.degraded.rerank, false);
      assert.equal(seenBodies.at(-1).return_documents, false);
      assert.equal("model" in seenBodies.at(-1), false);

      mode = "302";
      const r302 = await extCall(
        extMf,
        "/api/recall",
        { query: "harbor lantern", rerank: "on" },
        extTok,
      );
      assert.equal(r302.degraded.rerank, true);
      assert.equal(redirectHits, 0);

      mode = "slow";
      const t0 = Date.now();
      const rSlow = await extCall(
        extMf,
        "/api/recall",
        { query: "harbor lantern", rerank: "on" },
        extTok,
      );
      assert.equal(rSlow.degraded.rerank, true);
      assert.ok(Date.now() - t0 < 1400);

      // Decisions REST routes: read grants cover decide & audit-trajectory; distill requires write.
      const decSettings = await extCall(extMf, "/api/settings", null, extTok);
      assert.deepEqual(decSettings.models, {
        embedding: null,
        generation: null,
        decision: null,
        vision: null,
        rerank: "external",
        judge: null,
      });
      const readOnlyTok = (
        await extCall(
          extMf,
          "/api/tokens",
          { label: "reader-dec", grants: ["read"], scopeKeys: ["space"] },
          extTok,
        )
      ).token;
      const decRes = await extCall(
        extMf,
        "/api/decide",
        {
          state: "assistant: completed build cleanly",
          questions: [
            { key: "ok", type: "boolean", instructions: "Succeeded?" },
          ],
        },
        readOnlyTok,
      );
      assert.equal(decRes.degraded, true);
      assert.equal(decRes.reason, "model_unavailable");
      const audRes = await extCall(
        extMf,
        "/api/audit-trajectory",
        {
          query: "status?",
          memoryIds: [],
          trajectory: "assistant: done",
        },
        readOnlyTok,
      );
      assert.equal(audRes.degraded, true);
      const deniedDistill = await extMf.dispatchFetch(url + "/api/distill", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + readOnlyTok,
        },
        body: JSON.stringify({
          scope: "space",
          transcript: "user: deploy rule",
        }),
      });
      assert.equal(deniedDistill.status, 403);
      const distOwner = await extCall(
        extMf,
        "/api/distill",
        {
          scope: "space",
          transcript: "user: always back up before migrations",
        },
        extTok,
      );
      assert.equal(distOwner.degraded, true);
    } finally {
      await extMf.dispose();
      await badMf.dispose();
      srv.close();
    }
    console.log("Worker API, setup, recovery, scope, MCP and CSRF passed");
  } finally {
    await mf.dispose();
  }
