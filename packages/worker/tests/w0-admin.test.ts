import { Database } from "bun:sqlite";
import { test, expect, mock } from "bun:test";
import type { SqlValue } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import type { Env } from "../src/ports";

mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker } = await import("../src/index");

function makeInstance() {
  const raw = new Database(":memory:"),
    db = sqlite(raw);
  const meta = (changes = 0, last_row_id = 0) => ({ changes, last_row_id });
  const prepare = (sql: string, binds: SqlValue[] = []) => ({
    sql,
    binds,
    bind: (...v: SqlValue[]) => prepare(sql, v),
    all: async () => ({ results: await db.all(sql, binds), meta: meta() }),
    run: async () => {
      const r = await db.run(sql, binds);
      return { results: [], meta: meta(r.changes, r.lastRowId) };
    },
  });
  const env = {
    DB: {
      prepare,
      async batch(list: ReturnType<typeof prepare>[]) {
        return (await db.batch(list.map((x) => ({ name: "", ...x })))).map(
          (r) => ({ results: r.rows, meta: meta(r.changes, r.lastRowId) }),
        );
      },
    } as unknown as Env["DB"],
    ASSETS: { fetch: async () => new Response("asset") },
    SETUP_TOKEN: "s".repeat(32),
  } as Env;
  const req = (
    path: string,
    token?: string,
    method = "GET",
    body?: string | object,
    contentType = "application/json",
  ) =>
    worker.fetch(
      new Request("https://spiegel.example.invalid" + path, {
        method,
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(body !== undefined ? { "Content-Type": contentType } : {}),
        },
        body:
          body === undefined
            ? undefined
            : typeof body === "string"
              ? body
              : JSON.stringify(body),
      }),
      env,
    );
  return { raw, req };
}

test("HTTP principals, revoke, authority filter, and export/import preserve observed authority", async () => {
  const a = makeInstance();
  const ownerA = (
    (await (
      await a.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  await a.req("/api/settings", ownerA, "PATCH", {
    auto_approve_agent_writes: true,
  });
  const agentA = (
    (await (
      await a.req("/api/tokens", ownerA, "POST", {
        label: "worker-bot",
        grants: ["read", "write"],
        scopeKeys: ["space"],
      })
    ).json()) as any
  ).token as string;

  // Agent creates 2 unconfirmed observations; owner confirms 1 and creates 1 rule.
  const r1 = (await (
    await a.req("/api/retain", agentA, "POST", {
      scope: "space",
      kind: "observation",
      body: "Dock 4 handles freight arrivals",
    })
  ).json()) as any;
  const r2 = (await (
    await a.req("/api/retain", agentA, "POST", {
      scope: "space",
      kind: "fact",
      body: "Dock 5 uses crane bravo",
    })
  ).json()) as any;
  await a.req("/api/memories/" + r2.memories[0].id, ownerA, "PATCH", {
    action: "approve",
  });
  await a.req("/api/retain", ownerA, "POST", {
    scope: "space",
    kind: "rule",
    body: "Always verify dock manifest before unloading",
  });

  // Authority filter returns only unconfirmed r1.
  const obsRes = (await (
    await a.req("/api/memories?authority=observed", ownerA)
  ).json()) as any;
  expect(obsRes.items.map((x: any) => x.id)).toEqual([r1.memories[0].id]);

  // GET /api/principals lists agent with label and counts; agent gets 403.
  expect((await a.req("/api/principals", agentA)).status).toBe(403);
  const plistRes = (await (
    await a.req("/api/principals", ownerA)
  ).json()) as any;
  const botEntry = plistRes.items.find((x: any) => x.label === "worker-bot");
  expect(botEntry).toMatchObject({
    kind: "agent",
    state: "active",
    unconfirmed_count: 1,
  });

  // Suspend/resume error codes.
  expect(
    (await a.req("/api/principals/owner/suspend", ownerA, "POST", {})).status,
  ).toBe(403);
  expect(
    (await a.req("/api/principals/token:unknown/suspend", ownerA, "POST", {}))
      .status,
  ).toBe(404);
  expect(
    (
      await a.req(
        "/api/principals/" + encodeURIComponent(botEntry.ref) + "/suspend",
        agentA,
        "POST",
        {},
      )
    ).status,
  ).toBe(403);

  // Export NDJSON includes authority and proposedBy.
  const ndjson = await (await a.req("/api/export", ownerA)).text();
  const parsedRows = ndjson
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const exportedObs = parsedRows.find((x) => x.body.includes("Dock 4"));
  expect(exportedObs.authority).toBe("observed");
  expect(exportedObs.proposedBy).toBe(botEntry.ref);

  // Import into a fresh instance preserves observed authority and writer ref.
  const b = makeInstance();
  const ownerB = (
    (await (
      await b.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  const impRes = await b.req(
    "/api/import",
    ownerB,
    "POST",
    ndjson,
    "application/x-ndjson",
  );
  expect(impRes.status).toBe(200);
  const obsB = (await (
    await b.req("/api/memories?authority=observed", ownerB)
  ).json()) as any;
  expect(obsB.items.length).toBe(1);
  expect(obsB.items[0].proposed_by).toBe(botEntry.ref);
  // Make the imported observed row a rule directly in SQL to verify brief exclusion.
  b.raw.run("UPDATE sp_memories SET kind='rule' WHERE id=?", [
    obsB.items[0].id,
  ]);
  b.raw.run("UPDATE sp_settings SET brief_epoch_at=9999999999999 WHERE id=1");
  const briefB = (await (
    await b.req("/api/brief", ownerB, "POST", {})
  ).json()) as any;
  // What a person approved comes first and apart; the agent's rule follows under its own heading.
  const [approved, learned] = briefB.text.split("Learned automatically");
  expect(approved).toContain("manifest");
  expect(approved).not.toContain("Dock 4");
  expect(learned).toContain("auto:" + botEntry.ref);

  // Suspending imported writer on instance B hides the imported row.
  const susRes = await b.req(
    "/api/principals/" + encodeURIComponent(botEntry.ref) + "/suspend",
    ownerB,
    "POST",
    {},
  );
  expect(susRes.status).toBe(200);
  expect(
    (
      await (
        await b.req("/api/recall", ownerB, "POST", {
          query: "freight arrivals",
        })
      ).json()
    ).memories.length,
  ).toBe(0);

  // Revoke checks: 403 for agent, dry_run default, 409 mismatch, execute revokes only observed.
  expect(
    (await a.req("/api/revoke", agentA, "POST", { proposed_by: botEntry.ref }))
      .status,
  ).toBe(403);
  const dry = (await (
    await a.req("/api/revoke", ownerA, "POST", { proposed_by: botEntry.ref })
  ).json()) as any;
  expect(dry).toMatchObject({
    dry_run: true,
    matched: 1,
    revoked: 0,
    kept_confirmed: 1,
  });
  expect(
    (
      await a.req("/api/revoke", ownerA, "POST", {
        proposed_by: botEntry.ref,
        dry_run: false,
        expected: 99,
      })
    ).status,
  ).toBe(409);
  const exec = (await (
    await a.req("/api/revoke", ownerA, "POST", {
      proposed_by: botEntry.ref,
      dry_run: false,
      expected: 1,
    })
  ).json()) as any;
  expect(exec).toMatchObject({
    dry_run: false,
    matched: 1,
    revoked: 1,
    remaining: 0,
    kept_confirmed: 1,
  });
  expect(
    a.raw
      .query("SELECT action FROM sp_audit_log WHERE action='writes.revoke'")
      .all().length,
  ).toBe(1);
  const plistAfter = (await (
    await a.req("/api/principals", ownerA)
  ).json()) as any;
  const botAfter = plistAfter.items.find((x: any) => x.ref === botEntry.ref);
  expect(botAfter?.unconfirmed_count).toBe(0);
  // Paginated GET /api/principals returns cursor/truncated and X-Next-Cursor/X-Truncated headers.
  const page1Res = await a.req("/api/principals?limit=1", ownerA);
  expect(page1Res.status).toBe(200);
  expect(page1Res.headers.get("X-Truncated")).toBe("1");
  expect(page1Res.headers.get("X-Next-Cursor")).toBeTruthy();
  const page1 = (await page1Res.json()) as any;
  expect(page1.items.length).toBe(1);
  expect(page1.truncated).toBe(true);
  const page2 = (await (
    await a.req(
      "/api/principals?limit=10&cursor=" +
        encodeURIComponent(page1.next_cursor),
      ownerA,
    )
  ).json()) as any;
  expect(page2.truncated).toBe(false);
  expect(page2.next_cursor).toBeNull();

  // Where a person approves first, the agent's rule is a proposal; POST /api/revoke with status="proposed" revokes it.
  const mode = { scope: "space", review_mode: "approve", expected: "auto" };
  expect((await a.req("/api/scopes/mode", agentA, "POST", mode)).status).toBe(
    403,
  );
  expect((await a.req("/api/scopes/mode", ownerA, "POST", mode)).status).toBe(
    200,
  );
  expect((await a.req("/api/scopes/mode", ownerA, "POST", mode)).status).toBe(
    409,
  );
  const propRule = (await (
    await a.req("/api/retain", agentA, "POST", {
      scope: "space",
      kind: "rule",
      body: "Always rotate staging credentials monthly",
    })
  ).json()) as any;
  expect(propRule.memories[0].status).toBe("proposed");
  const dryProp = (await (
    await a.req("/api/revoke", ownerA, "POST", {
      proposed_by: botEntry.ref,
      status: "proposed",
    })
  ).json()) as any;
  expect(dryProp).toMatchObject({
    dry_run: true,
    matched: 1,
    revoked: 0,
    kept_confirmed: 0,
  });
  const execProp = (await (
    await a.req("/api/revoke", ownerA, "POST", {
      proposed_by: botEntry.ref,
      status: "proposed",
      dry_run: false,
      expected: 1,
    })
  ).json()) as any;
  expect(execProp).toMatchObject({
    dry_run: false,
    matched: 1,
    revoked: 1,
    remaining: 0,
    kept_confirmed: 0,
  });
});

test("HTTP POST /api/import validates every row mentionedAt before saving row zero", async () => {
  const a = makeInstance();
  const ownerA = (
    (await (
      await a.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  const future = Date.now() + 2 * 86400_000;
  const bad = await a.req("/api/import", ownerA, "POST", [
    { scope: "space", body: "Valid first row", mentionedAt: Date.now() },
    { scope: "space", body: "Future second row", mentionedAt: future },
  ]);
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({
    error: { code: "INVALID_INPUT", row: 1 },
  });
  expect(a.raw.query("SELECT count(*) n FROM sp_memories").get()).toEqual({
    n: 0,
  });
  // P2-11: DEL and C0/C1 control bytes in proposedBy reject before saving row 0.
  for (const bad of ["agent:\u0001x", "agent:\u007fx", "agent:\u0085x"]) {
    const res = await a.req("/api/import", ownerA, "POST", [
      { scope: "space", body: "Valid first row" },
      {
        scope: "space",
        body: "Bad writer row",
        authority: "observed",
        proposedBy: bad,
      },
    ]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: "INVALID_INPUT", row: 1 },
    });
    expect(a.raw.query("SELECT count(*) n FROM sp_memories").get()).toEqual({
      n: 0,
    });
  }
});

test("R2-1 HTTP: PATCH /api/memories/:id 409 CONFLICT leaves observed row, pinned v2 target and audit unchanged", async () => {
  const a = makeInstance();
  const ownerA = (
    (await (
      await a.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  await a.req("/api/settings", ownerA, "PATCH", {
    auto_approve_agent_writes: true,
  });
  const agentA = (
    (await (
      await a.req("/api/tokens", ownerA, "POST", {
        label: "bot",
        grants: ["read", "write"],
        scopeKeys: ["space"],
      })
    ).json()) as any
  ).token as string;
  const memA = (
    (await (
      await a.req("/api/retain", ownerA, "POST", {
        scope: "space",
        kind: "observation",
        body: "Dock alpha v1",
      })
    ).json()) as any
  ).memories[0];
  const memC = (
    (await (
      await a.req("/api/retain", ownerA, "POST", {
        scope: "space",
        kind: "observation",
        body: "Dock gamma v1",
      })
    ).json()) as any
  ).memories[0];
  const memB = (
    (await (
      await a.req("/api/retain", agentA, "POST", {
        scope: "space",
        kind: "fact",
        body: "Dock beta",
        supersedes: [memA.id, memC.id],
      })
    ).json()) as any
  ).memories[0];
  await a.req("/api/memories/" + memA.id, ownerA, "PATCH", {
    body: "Dock alpha v2",
    pinned: true,
  });
  const auditsBefore = a.raw
    .query("SELECT action,target FROM sp_audit_log ORDER BY id")
    .all();
  // The owner's edit of A ended what was hiding it, so C, which the same write hid, is in view again.
  const rowsBefore = [
    { id: memA.id, lifecycle: "current", authority: "stated" },
    { id: memC.id, lifecycle: "current", authority: "stated" },
    { id: memB.id, lifecycle: "superseded", authority: "observed" },
  ];
  const patchRes = await a.req("/api/memories/" + memB.id, ownerA, "PATCH", {
    action: "approve",
    expectedVersion: 1,
    supersedes: [memA.id, memC.id],
    supersedesVersions: { [String(memA.id)]: 1, [String(memC.id)]: 1 },
  });
  expect(patchRes.status).toBe(409);
  expect(
    a.raw
      .query("SELECT id,lifecycle,authority FROM sp_memories ORDER BY id")
      .all(),
  ).toEqual(rowsBefore);
  expect(
    a.raw.query("SELECT action,target FROM sp_audit_log ORDER BY id").all(),
  ).toEqual(auditsBefore);
});

test("R3-4: GET /api/principals paginates Japanese refs via X-Next-Cursor header alone", async () => {
  const a = makeInstance();
  const ownerA = (
    (await (
      await a.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  const refs = ["作者あ", "作者い", "作者う"];
  const imp = await a.req(
    "/api/import",
    ownerA,
    "POST",
    refs.map((ref) => ({
      scope: "space",
      kind: "observation",
      body: "Imported note for " + ref,
      authority: "observed",
      proposedBy: ref,
    })),
  );
  expect(imp.status).toBe(200);

  const collected: string[] = [];
  let cursor: string | null = "z";
  while (true) {
    const qs = new URLSearchParams({ limit: "1" });
    if (cursor !== null) qs.set("cursor", cursor);
    const res = await a.req("/api/principals?" + qs.toString(), ownerA);
    expect(res.status).toBe(200);
    const hdr = res.headers.get("X-Next-Cursor");
    const trunc = res.headers.get("X-Truncated");
    const body = (await res.json()) as any;
    collected.push(...body.items.map((x: any) => x.ref));
    if (!body.truncated) {
      expect(body.next_cursor).toBeNull();
      expect(hdr).toBeNull();
      expect(trunc).toBeNull();
      break;
    }
    expect(hdr).toBe(body.next_cursor);
    expect(hdr).toMatch(/^[\x21-\x7e]+$/);
    expect(trunc).toBe("1");
    cursor = hdr;
  }
  expect(collected).toEqual(refs);
  expect((await a.req("/api/principals?cursor=b64:!!!", ownerA)).status).toBe(
    400,
  );
});

test("R4-4: GET /api/principals after seeks raw b64:-prefixed refs and rejects cursor+after", async () => {
  const a = makeInstance();
  const ownerA = (
    (await (
      await a.req("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).json()) as any
  ).token as string;
  const refs = ["b64:!!!", "b64:YWJj", "b64:bot", "bot name"];
  const imp = await a.req(
    "/api/import",
    ownerA,
    "POST",
    refs.map((ref) => ({
      scope: "space",
      kind: "observation",
      body: "Imported note for " + ref,
      authority: "observed",
      proposedBy: ref,
    })),
  );
  expect(imp.status).toBe(200);

  const p1 = (await (
    await a.req("/api/principals?after=b64%3AYWJj&limit=1", ownerA)
  ).json()) as any;
  expect(p1.items.map((x: any) => x.ref)).toEqual(["b64:bot"]);
  const p0 = (await (
    await a.req("/api/principals?after=b64%3A!!!&limit=1", ownerA)
  ).json()) as any;
  expect(p0.items.map((x: any) => x.ref)).toEqual(["b64:YWJj"]);
  expect((await a.req("/api/principals?cursor=b64%3A!!!", ownerA)).status).toBe(
    400,
  );
  expect((await a.req("/api/principals?cursor=b64%3Abot", ownerA)).status).toBe(
    400,
  );
  expect((await a.req("/api/principals?cursor=z&after=z", ownerA)).status).toBe(
    400,
  );

  const walked: string[] = [];
  let res = await a.req("/api/principals?after=b64%3A!!!&limit=1", ownerA);
  while (true) {
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    walked.push(...body.items.map((x: any) => x.ref));
    if (!body.truncated) break;
    const hdr = res.headers.get("X-Next-Cursor");
    expect(hdr).toBe(body.next_cursor);
    res = await a.req(
      "/api/principals?limit=1&cursor=" + encodeURIComponent(hdr!),
      ownerA,
    );
  }
  expect(walked).toEqual(["b64:YWJj", "b64:bot", "bot name", "owner"]);
});

test("an exported conversation still shows its requests and replies after an import", async () => {
  const boot = async () => {
    const h = makeInstance(),
      { token } = (await (
        await h.req("/api/setup", undefined, "POST", {
          setup_token: "s".repeat(32),
        })
      ).json()) as any;
    return { ...h, token: token as string };
  };
  const a = await boot(),
    b = await boot();
  const said = [
    ["user", "Which crate holds the brass lanterns for the harbour festival?"],
    ["assistant", "Let me look through the inventory sheets. ".repeat(60)],
    ["assistant", "The brass lanterns are in crate 42 by the north door."],
    ["user", "Please move them to the pier before noon tomorrow."],
    ["assistant", "They are booked on the ten o'clock cart."],
  ];
  await a.req("/api/settings", a.token, "PATCH", {
    auto_approve_agent_writes: true,
  });
  await a.req("/api/sessions/lamps/append", a.token, "POST", {
    scope: "space",
    turnEnd: true,
    messages: said.map(([role, content], i) => ({
      id: "m" + i,
      role,
      content,
      createdAt: Date.now() - 60_000 + i * 1000,
    })),
  });
  await a.req("/api/sessions/lamps/flush", a.token, "POST", { force: true });
  const lines = await (await a.req("/api/export", a.token)).text();
  expect(lines.trim().split("\n").length).toBeGreaterThan(1);
  const send = (text: string) =>
    b.req("/api/import", b.token, "POST", text, "application/x-ndjson");
  expect((await send(lines)).status).toBe(200);
  // The same file again adds nothing.
  expect((await send(lines)).status).toBe(200);

  const ask = async (h: typeof a) => {
    const res = (await (
      await h.req("/api/recall", h.token, "POST", {
        query: "brass lanterns crate",
        scope: ["space"],
        frame: "exchange",
        limit: 1,
      })
    ).json()) as any;
    const { ids: _ids, ...beside } = res.memories[0].exchange;
    return [res.memories[0].body, ...Object.values(beside)].sort();
  };
  const there = await ask(b);
  expect(there).toEqual(await ask(a));
  expect(there).toHaveLength(3);

  const [row] = lines.trim().split("\n");
  const bad = { ...JSON.parse(row!), exchange: { thread: "x", part: "none" } };
  expect((await send(JSON.stringify(bad))).status).toBe(400);
});
