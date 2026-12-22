import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import type { SqlValue } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import type { Env } from "../src/ports";

mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker } = await import("../src/index");

function createHarness(cellMode: "off" | "read") {
  const raw = new Database(":memory:");
  const db = sqlite(raw);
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
    SPIEGEL_CELL_MODE: cellMode,
  } as Env;

  const req = async (
    path: string,
    token?: string,
    method = "GET",
    json?: unknown,
  ) =>
    worker.fetch(
      new Request("https://spiegel.example.invalid" + path, {
        method,
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: json === undefined ? undefined : JSON.stringify(json),
      }),
      env,
    );

  const json = async <T>(
    path: string,
    token?: string,
    method = "GET",
    body?: unknown,
  ) => {
    const r = await req(path, token, method, body);
    return { status: r.status, body: (await r.json()) as T, res: r };
  };

  const mcpCall = async (
    token: string,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const r = await req("/mcp", token, "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    const text = body.result.content[0]?.text ?? "";
    if (body.result.isError) return { isError: true, text };
    if (name === "spiegel_brief") return { text };
    const m = text.match(/<memory>([\s\S]*)<\/memory>$/);
    return m ? JSON.parse(m[1]) : text;
  };

  return { raw, req, json, mcpCall };
}

interface Assert8Options {
  ownerTok: string;
  readerTok: string;
  query: string;
  tokenText: string;
  memoryId: number;
  checkOwnerGet?: boolean;
  sessionId?: string;
  sessionQuery?: string;
  skillId?: number;
  checkExport?: boolean;
}

async function assertZeroLeakOn8Surfaces(
  h: ReturnType<typeof createHarness>,
  o: Assert8Options,
) {
  // 1. POST /api/recall
  const recallRes = await h.json<{ memories: { id: number }[] }>(
    "/api/recall",
    o.readerTok,
    "POST",
    { query: o.query },
  );
  expect(recallRes.status).toBe(200);
  expect(recallRes.body.memories.map((m) => m.id)).not.toContain(o.memoryId);

  // 2. POST /api/brief
  const briefRes = await h.json<{
    text: string;
    segments: { ids: number[] }[];
  }>("/api/brief", o.readerTok, "POST", { scope: ["space"] });
  expect(briefRes.status).toBe(200);
  expect(briefRes.body.text).not.toContain(o.tokenText);

  // 3. POST /api/reflect
  const reflectRes = await h.json<{ memories: { id: number }[] }>(
    "/api/reflect",
    o.readerTok,
    "POST",
    { query: o.query },
  );
  expect(reflectRes.status).toBe(200);
  expect(reflectRes.body.memories.map((m) => m.id)).not.toContain(o.memoryId);

  // 4. GET /api/memories/:id
  const getReader = await h.req(`/api/memories/${o.memoryId}`, o.readerTok);
  expect([403, 404]).toContain(getReader.status);
  if (o.checkOwnerGet) {
    const getOwner = await h.req(`/api/memories/${o.memoryId}`, o.ownerTok);
    expect(getOwner.status).toBe(404);
  }

  // 5. POST /api/sessions/search
  if (o.sessionQuery) {
    const sessRes = await h.json<{ hits: { session_id: string }[] }>(
      "/api/sessions/search",
      o.readerTok,
      "POST",
      { scope: ["space"], query: o.sessionQuery },
    );
    expect(sessRes.status).toBe(200);
    if (o.sessionId) {
      expect(sessRes.body.hits.map((x) => x.session_id)).not.toContain(
        o.sessionId,
      );
    } else {
      expect(sessRes.body.hits).toHaveLength(0);
    }
  }

  // 6. GET /api/skills (active current skills)
  if (o.skillId !== undefined) {
    const skillsRes = await h.json<
      { items?: { id: number }[] } | { id: number }[]
    >("/api/skills?status=active&current=1", o.readerTok);
    expect(skillsRes.status).toBe(200);
    const list = Array.isArray(skillsRes.body)
      ? skillsRes.body
      : (skillsRes.body.items ?? []);
    expect(list.map((s) => s.id)).not.toContain(o.skillId);
  }

  // 7. GET /api/export
  if (o.checkExport !== false) {
    const expRes = await h.req("/api/export", o.ownerTok);
    expect(expRes.status).toBe(200);
    const ndjson = await expRes.text();
    expect(ndjson).not.toContain(o.tokenText);
  }

  // 8. POST /mcp across recall, brief, reflect, get_memory, search_sessions, list_skills
  const mcpRecall = (await h.mcpCall(o.readerTok, "spiegel_recall", {
    query: o.query,
  })) as { memories: { id: number }[] };
  expect(mcpRecall.memories.map((m) => m.id)).not.toContain(o.memoryId);

  const mcpBrief = (await h.mcpCall(o.readerTok, "spiegel_brief", {
    scope: ["space"],
  })) as { text: string };
  expect(mcpBrief.text).not.toContain(o.tokenText);

  const mcpReflect = (await h.mcpCall(o.readerTok, "spiegel_reflect", {
    query: o.query,
  })) as { memories: { id: number }[] };
  expect(mcpReflect.memories.map((m) => m.id)).not.toContain(o.memoryId);

  const mcpGet = await h.mcpCall(o.readerTok, "spiegel_get_memory", {
    id: o.memoryId,
  });
  expect(
    mcpGet === null ||
      (typeof mcpGet === "object" && "isError" in mcpGet && mcpGet.isError),
  ).toBe(true);

  if (o.sessionQuery) {
    const mcpSess = (await h.mcpCall(o.readerTok, "spiegel_search_sessions", {
      scope: ["space"],
      query: o.sessionQuery,
    })) as { hits: { session_id: string }[] };
    expect(mcpSess.hits).toHaveLength(0);
  }

  if (o.skillId !== undefined) {
    const mcpSkills = (await h.mcpCall(o.readerTok, "spiegel_list_skills", {
      scope: ["space"],
    })) as { id: number }[];
    expect(mcpSkills.map((s) => s.id)).not.toContain(o.skillId);
  }
}

for (const cellMode of ["off", "read"] as const) {
  test(`Z1 §3.4 zero-leak across all 8 surfaces (cellMode=${cellMode})`, async () => {
    const h = createHarness(cellMode);
    const ownerTok = (
      await h.json<{ token: string }>("/api/setup", undefined, "POST", {
        setup_token: "s".repeat(32),
      })
    ).body.token;
    const readerTok = (
      await h.json<{ token: string }>("/api/tokens", ownerTok, "POST", {
        label: "reader",
        grants: ["read"],
        scopeKeys: ["space"],
      })
    ).body.token;
    const agentTok = (
      await h.json<{ token: string }>("/api/tokens", ownerTok, "POST", {
        label: "writer-agent",
        grants: ["read", "write"],
        scopeKeys: ["space"],
      })
    ).body.token;
    const tokenRows = (
      await h.json<{ label: string; principal: string }[]>(
        "/api/tokens",
        ownerTok,
      )
    ).body;
    const agentRef = tokenRows.find(
      (t) => t.label === "writer-agent",
    )!.principal;

    // Seed & test 1: revoke
    const revId = (
      await h.json<{ memories: { id: number }[] }>(
        "/api/retain",
        ownerTok,
        "POST",
        {
          scope: "space",
          kind: "rule",
          body: "RevokeAlpha policy must stop immediately.",
        },
      )
    ).body.memories[0].id;
    expect(
      (
        await h.json<{ memories: { id: number }[] }>(
          "/api/recall",
          readerTok,
          "POST",
          { query: "RevokeAlpha" },
        )
      ).body.memories.map((m) => m.id),
    ).toContain(revId);
    const revDec = await h.req(`/api/memories/${revId}`, ownerTok, "PATCH", {
      action: "revoke",
    });
    expect(revDec.status).toBe(200);
    await assertZeroLeakOn8Surfaces(h, {
      ownerTok,
      readerTok,
      query: "RevokeAlpha",
      tokenText: "RevokeAlpha",
      memoryId: revId,
    });

    // Seed & test 2: forget (memory + session)
    const fgtId = (
      await h.json<{ memories: { id: number }[] }>(
        "/api/retain",
        ownerTok,
        "POST",
        {
          scope: "space",
          kind: "rule",
          body: "ForgetBeta secret guideline erased.",
        },
      )
    ).body.memories[0].id;
    await h.req("/api/sessions/sess-forget/append", ownerTok, "POST", {
      scope: "space",
      messages: [
        { id: "sf1", role: "user", content: "ForgetBeta session trace" },
      ],
    });
    expect(
      (await h.req(`/api/memories/${fgtId}`, ownerTok, "DELETE")).status,
    ).toBe(200);
    expect(
      (await h.req("/api/sessions/sess-forget?scope=space", ownerTok, "DELETE"))
        .status,
    ).toBe(200);
    await assertZeroLeakOn8Surfaces(h, {
      ownerTok,
      readerTok,
      query: "ForgetBeta",
      tokenText: "ForgetBeta",
      memoryId: fgtId,
      checkOwnerGet: true,
      sessionId: "sess-forget",
      sessionQuery: "ForgetBeta",
    });

    // Seed & test 3: undo (agent rule + skill)
    const undoMem = (
      await h.json<{ memories: { id: number }[]; commit_id: number }>(
        "/api/retain",
        agentTok,
        "POST",
        {
          scope: "space",
          kind: "rule",
          body: "UndoGamma automatic rule taken back.",
        },
      )
    ).body;
    const skillRes = await h.json<{ id: number }>(
      "/api/skills",
      agentTok,
      "POST",
      {
        scope: "space",
        name: "gamma-skill",
        title: "Gamma Skill",
        description: "UndoGamma skill description",
        body: "Use gamma workflow carefully.",
      },
    );
    expect(skillRes.status).toBe(200);
    expect(
      (
        await h.req("/api/undo", ownerTok, "POST", {
          commit: undoMem.commit_id,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req("/api/undo", ownerTok, "POST", {
          skill: skillRes.body.id,
        })
      ).status,
    ).toBe(200);
    await assertZeroLeakOn8Surfaces(h, {
      ownerTok,
      readerTok,
      query: "UndoGamma",
      tokenText: "UndoGamma",
      memoryId: undoMem.memories[0].id,
      skillId: skillRes.body.id,
    });

    // Seed & test 4: suspend writer
    const suspMem = (
      await h.json<{ memories: { id: number }[] }>(
        "/api/retain",
        agentTok,
        "POST",
        {
          scope: "space",
          kind: "rule",
          body: "SuspendDelta writer rule hidden.",
        },
      )
    ).body.memories[0].id;
    await h.req("/api/sessions/sess-susp/append", agentTok, "POST", {
      scope: "space",
      messages: [
        { id: "ss1", role: "user", content: "SuspendDelta session message" },
      ],
    });
    const suspSkill = await h.json<{ id: number }>(
      "/api/skills",
      agentTok,
      "POST",
      {
        scope: "space",
        name: "delta-skill",
        title: "Delta Skill",
        description: "SuspendDelta skill description",
        body: "Follow delta steps safely.",
      },
    );
    expect(suspSkill.status).toBe(200);
    expect(
      (
        await h.req(
          `/api/principals/${encodeURIComponent(agentRef)}/suspend`,
          ownerTok,
          "POST",
        )
      ).status,
    ).toBe(200);
    await assertZeroLeakOn8Surfaces(h, {
      ownerTok,
      readerTok,
      query: "SuspendDelta",
      tokenText: "SuspendDelta",
      memoryId: suspMem,
      sessionId: "sess-susp",
      sessionQuery: "SuspendDelta",
      skillId: suspSkill.body.id,
      // Export runs as owner; verify suspended observed rows are absent from reader surfaces & export.
      checkExport: true,
    });

    // Resume writer for test 5: mode('approve')
    expect(
      (
        await h.req(
          `/api/principals/${encodeURIComponent(agentRef)}/resume`,
          ownerTok,
          "POST",
        )
      ).status,
    ).toBe(200);
    const modeMem = (
      await h.json<{ memories: { id: number }[] }>(
        "/api/retain",
        agentTok,
        "POST",
        {
          scope: "space",
          kind: "rule",
          body: "ApproveEpsilon auto rule gated.",
        },
      )
    ).body.memories[0].id;
    const modeSkill = await h.json<{ id: number }>(
      "/api/skills",
      agentTok,
      "POST",
      {
        scope: "space",
        name: "epsilon-skill",
        title: "Epsilon Skill",
        description: "ApproveEpsilon skill description",
        body: "Follow epsilon steps carefully.",
      },
    );
    expect(modeSkill.status).toBe(200);
    expect(
      (
        await h.req("/api/scopes/mode", ownerTok, "POST", {
          scope: "space",
          review_mode: "approve",
          expected: "auto",
        })
      ).status,
    ).toBe(200);
    await assertZeroLeakOn8Surfaces(h, {
      ownerTok,
      readerTok,
      query: "ApproveEpsilon",
      tokenText: "ApproveEpsilon",
      memoryId: modeMem,
      skillId: modeSkill.body.id,
      checkExport: false,
    });
  }, 30_000);
}
