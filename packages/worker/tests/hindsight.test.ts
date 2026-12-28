import { afterAll, expect, test } from "bun:test";
import { captureQueries, workerFixture } from "./fixture";
afterAll(captureQueries);

async function fixture() {
  const s = await workerFixture();
  s.env.SPIEGEL_PRIVACY = "personal";
  await s.send("/api/scopes", s.owner, { scope: "library" });
  const both = await s.issue(["space", "library"]),
    reader = await s.issue(["space"], ["read"]);
  const rpc = async (
    path: string,
    name: string,
    args: object = {},
    token = both,
    header?: string,
  ) => {
    const r = await s.send(
      path,
      token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: name ? "tools/call" : "tools/list",
        params: { name, arguments: args },
      },
      "POST",
      header ? { "X-Bank-Id": header } : {},
    );
    const out = await s.body(r);
    return out.result ?? out;
  };
  const call = async (
    name: string,
    args: object = {},
    path = "/mcp/space/",
    token = both,
  ) => {
    const r = await rpc(path, name, args, token);
    if (!r.structuredContent) throw Error(JSON.stringify(r));
    expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent);
    return r.structuredContent;
  };
  return { ...s, rpc, call, both, reader };
}
const record = {
  content: "港プロジェクトの設計レビューは毎週金曜日に行います。",
  document_id: "minutes",
  tags: ["team:harbor", "設計"],
  context: "レビュー",
  timestamp: "2026-01-01T12:00:00Z",
  metadata: { from: "minutes" },
};
const query = "港プロジェクトの設計レビュー";
test("MCP clients can select a bank by path or header and discover only granted tools", async () => {
  const { rpc, reader, agent, send } = await fixture();
  for (const [path, header] of [
    ["/mcp/space/"],
    ["/mcp/space"],
    ["/mcp", "space"],
    ["/mcp/space/", "library"],
  ]) {
    const { tools } = await rpc(path, "", {}, agent, header);
    expect(
      tools.find((t: any) => t.name === "recall").inputSchema.properties,
    ).not.toHaveProperty("bank_id");
    expect(tools.some((t: any) => t.name === "sync_retain")).toBe(true);
  }
  for (const path of ["/mcp/", "/mcp?tools=hindsight"]) {
    const { tools } = await rpc(path, "", {}, reader);
    expect(
      tools.find((t: any) => t.name === "recall").inputSchema.properties,
    ).toHaveProperty("bank_id");
    expect(tools.some((t: any) => t.name === "retain")).toBe(false);
  }
  expect((await rpc("/mcp/space", "retain", record, reader)).isError).toBe(
    true,
  );
  expect((await rpc("/mcp/library/", "", {}, reader)).error).toBeDefined();
  expect((await send("/mcp/space/", "", {})).ok).toBe(false);
  expect((await send("/mcp/space/", reader)).status).toBe(405);
  expect(
    (
      await send("/mcp/space/", reader, {}, "POST", {
        Origin: "https://other.invalid",
      })
    ).status,
  ).toBe(403);
});
test("memory tools preserve metadata, tags, budgets, document history and bank boundaries", async () => {
  const { call, rpc, reader, both } = await fixture();
  const write = await call("sync_retain", record);
  expect(write.status).toBe("completed");
  expect((await call("sync_retain", record)).unchanged).toBeTrue();
  const memory_id = write.memory_ids[0];
  const a = await call(
    "recall",
    {
      query,
      max_tokens: 800,
      budget: "low",
      include_chunks: true,
      tags: ["設計"],
      tags_match: "all_strict",
    },
    "/mcp/space/",
    reader,
  );
  expect(a.results[0]).toMatchObject({
    id: memory_id,
    text: record.content,
    tags: record.tags,
    metadata: record.metadata,
    document_id: "minutes",
  });
  expect(a.contexts[a.results[0].context_ref]).toBe(record.context);
  expect(a.chunks[memory_id].text).toBe(record.content);
  expect((await call("recall", { query, max_tokens: 1 })).results).toHaveLength(
    0,
  );
  expect(
    (await call("recall", { query, bank_id: "library" }, "/mcp/")).results,
  ).toHaveLength(0);
  expect(
    (await rpc("/mcp/space/", "recall", { query, bank_id: "library" }, both))
      .isError,
  ).toBeTrue();
  expect(
    (await rpc("/mcp/library/", "get_memory", { memory_id })).isError,
  ).toBeTrue();
  expect((await call("get_memory", { memory_id })).text).toBe(record.content);
  expect(
    (await call("get_document", { document_id: "minutes" })).original_text,
  ).toBe(record.content);
  expect(
    (await call("reflect", { query, include_based_on: true })).text,
  ).toContain("金曜日");
  const tiny = await call("reflect", { query, max_tokens: 1 });
  expect(tiny).toMatchObject({
    text: "",
    synthesized: false,
    truncated: true,
    status: "partial",
  });
  expect(tiny).not.toHaveProperty("answerable");
  expect(
    (await call("list_tags", { q: "team:*" })).items.map((t: any) => t.tag),
  ).toContain("team:harbor");
  const newer = await call("retain", {
    ...record,
    content: "港プロジェクトの設計レビューを木曜日に変更しました。",
  });
  expect(newer.status).toBe("accepted");
  expect(
    (await call("get_document", { document_id: "minutes" })).original_text,
  ).not.toContain("金曜日");
  expect((await call("list_memories", { q: "設計" })).items).toHaveLength(1);
  expect(
    (await rpc("/mcp/space/", "retain", record, reader)).isError,
  ).toBeTrue();
});
test("exact, strict, global and compound tag sets constrain every search, including reflection", async () => {
  const { call, rpc } = await fixture();
  await call("sync_retain", record);
  await call("sync_retain", { content: query + "の全社資料" });
  await call("sync_retain", {
    content: query + "の別部門記録",
    tags: ["other"],
  });
  for (const [match, tags, n] of [
    ["exact", [], 1],
    ["any", ["設計"], 2],
    ["all", ["設計", "other"], 1],
    ["any_strict", ["設計"], 1],
    ["exact", ["設計"], 0],
    ["exact", ["設計", "team:harbor"], 1],
  ] as const) {
    expect(
      (await call("list_memories", { tags, tags_match: match })).items.length,
    ).toBe(n);
  }
  const compound = await call("recall", {
    query,
    tag_groups: [
      {
        or: [
          { tags: ["other"], match: "any_strict" },
          { tags: ["設計"], match: "all_strict" },
        ],
      },
      { not: { tags: ["other"] } },
    ],
  });
  expect(compound.results.map((x: any) => x.text)).toEqual([record.content]);
  const response = await call("reflect", {
    query,
    tags: ["other"],
    tags_match: "exact",
    include_based_on: true,
  });
  expect(JSON.stringify(response)).not.toContain("金曜日");
  expect(
    (
      await rpc("/mcp/space/", "recall", {
        query,
        tags: [],
        tag_groups: [{ tags: ["other"] }],
      })
    ).isError,
  ).toBeTrue();
  expect(
    (await rpc("/mcp/space/", "recall", { query, unknown_filter: true }))
      .isError,
  ).toBeTrue();
});
test("session reads and pending reviews use the same policy through the compatibility endpoint", async () => {
  const { call, send, both, owner, rpc } = await fixture();
  await send("/api/sessions/meeting/append", both, {
    scope: "space",
    messages: [{ id: "m1", role: "user", content: query }],
  });
  expect((await call("list_sessions")).items[0].session_id).toBe("meeting");
  expect((await call("search_sessions", { query })).hits[0].content).toBe(
    query,
  );
  expect(
    (await call("get_session", { session_id: "meeting" })).turns[0].content,
  ).toBe(query);
  expect(
    (await rpc("/mcp/library", "get_session", { session_id: "meeting" }))
      .isError,
  ).toBeTrue();
  const review = await send("/api/scopes/mode", owner, {
    scope: "space",
    review_mode: "approve",
    expected: "auto",
  });
  expect(review.status).toBe(200);
  expect((await call("sync_retain", record)).status).toBe("pending_review");
  expect((await call("list_memories")).items).toHaveLength(0);
});
test("a user turn crosses agent clients, then a later correction wins without wiping its history", async () => {
  const { env, send, body, agent, both, call, rpc, reader } = await fixture();
  env.SPIEGEL_CONTINUITY = "true";
  const query = "城山計画の合同会議は何曜日ですか？";
  const a = "城山計画の合同会議は毎週水曜日の午前11時です。",
    b = "城山計画の合同会議は毎週金曜日の午後2時に変更しました。";
  async function say(
    token: string,
    sessionId: string,
    content: string,
    createdAt: number,
  ) {
    const result = await rpc(
      "/mcp?tools=full",
      "spiegel_append_session",
      {
        scope: "space",
        sessionId,
        turnEnd: true,
        session: { document: true },
        messages: [
          { id: "u", role: "user", content, createdAt },
          {
            id: "a",
            role: "assistant",
            content: "わかりました。",
            createdAt: createdAt + 20,
          },
        ],
      },
      token,
    );
    expect(result.isError).not.toBeTrue();
  }
  await say(agent, "planner", a, Date.now() - 600000);
  const live = await body(
    await send("/api/recall", both, {
      scope: ["space"],
      query,
      sessions: true,
    }),
  );
  expect(live.session_evidence.untrusted).toBeTrue();
  expect(live.session_evidence.items.some((x: any) => x.text === a)).toBeTrue();
  expect((await send("/api/sessions/planner/flush", agent, {})).status).toBe(
    200,
  );
  expect((await call("recall", { query })).results[0].text).toContain("水曜日");
  await say(both, "assistant", b, Date.now() - 60000);
  expect((await send("/api/sessions/assistant/flush", both, {})).status).toBe(
    200,
  );
  const now = await call("recall", { query }, "/mcp/space/", reader);
  expect(now.history[0].state).toBe("changed");
  expect(now.results[0].text).toContain("金曜日");
  expect(JSON.stringify(now.results)).not.toContain("水曜日");
  const wide = await body(
    await send("/api/recall", reader, {
      query,
      history: false,
      contextTokens: 4000,
      scope: ["space"],
    }),
  );
  expect(JSON.stringify(wide.passages)).not.toContain("水曜日");
  expect(
    (await call("recall", { query }, "/mcp/library/", both)).results,
  ).toEqual([]);
  const raw = await call(
    "get_session",
    { session_id: "planner" },
    "/mcp/space/",
    reader,
  );
  expect(raw.turns[0].content).toBe(a);
});
test("a tag-scoped correction cannot rely on an out-of-filter value", async () => {
  const { call, env } = await fixture();
  env.SPIEGEL_CONTINUITY = "true";
  const query = "渚計画の調査予算はいくらですか？";
  const save = async (content: string, tags: string[], timestamp: string) =>
    call("sync_retain", { content, tags, timestamp });
  await save(
    "渚計画の調査予算は30万円です。",
    ["east"],
    "2026-04-02T00:00:00Z",
  );
  await save(
    "渚計画の調査予算を50万円に変更した。",
    ["east"],
    "2026-04-03T00:00:00Z",
  );
  await save(
    "渚計画の調査予算を90万円に変更した。",
    ["west"],
    "2026-04-04T00:00:00Z",
  );
  const east = await call("recall", {
    query,
    tags: ["east"],
    tags_match: "all_strict",
  });
  expect(east.results.map((m: any) => m.text)).toEqual([
    "渚計画の調査予算を50万円に変更した。",
  ]);
  expect(JSON.stringify(east)).not.toContain("90万円");
});
test("an installation can dedicate the unqualified MCP endpoint to Hindsight while keeping native tools available", async () => {
  const { rpc, env, both, call } = await fixture();
  const names = async (path: string) =>
    (await rpc(path, "", {}, both)).tools.map((x: any) => x.name);
  expect(await names("/mcp")).toContain("spiegel_recall");
  env.SPIEGEL_MCP_DIALECT = "hindsight";
  env.SPIEGEL_DEFAULT_BANK = "library";
  expect(await names("/mcp")).toContain("list_banks");
  expect(await names("/mcp?tools=full")).toContain("spiegel_recall");
  expect(await names("/mcp?tools=slim")).toContain("spiegel_recall");
  expect((await call("get_bank", {}, "/mcp")).bank_id).toBe("library");
});
test("optional Hindsight recall controls rank in a time window and respect score floors", async () => {
  const { call, rpc } = await fixture();
  await call("sync_retain", record);
  const args = {
    query,
    temporal_window: {
      start: "2025-01-01T00:00:00Z",
      end: "2025-02-01T00:00:00Z",
    },
    rerank: { prune: true, dedup: true },
    min_scores: { semantic: 0.99, keyword: 0, reranker: null, final: 1 },
  };
  const r = await call("recall", args);
  // The stored record is outside that interval. A soft preference still allows it to match.
  expect(r.results[0].text).toBe(record.content);
  expect(
    (await call("recall", { ...args, min_scores: { final: 1.01 } })).results,
  ).toEqual([]);
  expect(
    (await call("recall", { ...args, min_scores: { reranker: 0.1 } })).results,
  ).toEqual([]);
  expect(
    (
      await rpc("/mcp/space/", "recall", {
        query,
        temporal_window: { start: "2026-05-02", end: "2026-05-01" },
      })
    ).isError,
  ).toBeTrue();
  expect(
    (
      await rpc("/mcp/space/", "recall", {
        query,
        min_scores: { unexpected: 0.1 },
      })
    ).isError,
  ).toBeTrue();
});

test("restoring a prior document value creates a new current version", async () => {
  const { call } = await fixture();
  const first = await call("sync_retain", record);
  await call("sync_retain", {
    ...record,
    content: "港プロジェクトの設計レビューは木曜日です。",
  });
  const last = await call("sync_retain", record);
  const doc = await call("get_document", { document_id: record.document_id });
  expect(doc.original_text).toBe(record.content);
  expect(last.memory_ids).not.toEqual(first.memory_ids);
  expect((await call("list_memories")).items).toHaveLength(1);
});

test("two agents creating a document at once cannot publish different current texts at the same ID", async () => {
  const { rpc, call, agent, both } = await fixture();
  const out = await Promise.all(
    [agent, both].map((token, i) =>
      rpc(
        "/mcp/space/",
        "sync_retain",
        { ...record, content: record.content + i },
        token,
      ),
    ),
  );
  expect(
    out.filter((x) => x.structuredContent?.status === "completed"),
  ).toHaveLength(1);
  expect(out.filter((x) => x.isError)).toHaveLength(1);
  expect((await call("list_memories")).items).toHaveLength(1);
});

test("a second pending proposal cannot silently acquire an approved document ID", async () => {
  const { rpc, call, agent, both, owner, send } = await fixture();
  expect(
    (
      await send("/api/scopes/mode", owner, {
        scope: "space",
        review_mode: "approve",
        expected: "auto",
      })
    ).status,
  ).toBe(200);
  const proposals = await Promise.all(
    [agent, both].map((token, i) =>
      rpc(
        "/mcp/space/",
        "sync_retain",
        { ...record, content: record.content + i },
        token,
      ),
    ),
  );
  const decide = (id: string) =>
    send("/api/memories/" + id, owner, { action: "approve" }, "PATCH");
  const [a, b] = proposals.map((x) => x.structuredContent.memory_ids[0]);
  expect((await decide(a)).status).toBe(200);
  expect((await decide(b)).status).toBe(409);
  expect(
    (await call("get_document", { document_id: record.document_id }))
      .original_text,
  ).toBe(record.content + "0");
});

test("document listings are scoped and a native source with the same ref never joins the bank text", async () => {
  const { call, send, owner } = await fixture();
  await call("sync_retain", record);
  await call("sync_retain", {
    ...record,
    content: "two",
    document_id: "minutes-2",
  });
  await send("/api/retain", owner, {
    scope: "space",
    body: "unrelated file",
    kind: "fact",
    source: { type: "document", ref: "minutes" },
  });
  const doc = await call("get_document", { document_id: record.document_id });
  expect(doc.original_text).toBe(record.content);
  const list = await call("list_documents", { limit: 1 });
  expect(list.items).toHaveLength(1);
  expect(list.items[0]).not.toHaveProperty("text");
  expect(list.items[0].metadata).toEqual(record.metadata);
  expect(list.has_more).toBeTrue();
  const next = await call("list_documents", { limit: 1, offset: 1 });
  expect(next.items[0].id).not.toBe(list.items[0].id);
  expect(next.total).toBe(2);
  expect(next.has_more).toBeFalse();
  expect(
    (await call("list_documents", { q: "minutes-2" })).items.map(
      (x: any) => x.id,
    ),
  ).toEqual(["minutes-2"]);
  expect((await call("list_documents", { q: "金曜日" })).items[0].id).toBe(
    record.document_id,
  );
  expect(
    (await call("list_documents", {}, "/mcp/library/")).items,
  ).toHaveLength(0);
});

test("default bank reflection checks both explicit questions and identifies an absent second answer", async () => {
  const { call, env } = await fixture();
  env.SPIEGEL_CONTINUITY = "true";
  await call("sync_retain", record);
  const first = "港プロジェクトの設計レビューは何曜日";
  const second = "測量計画の運営予算はいくら";
  const query = first + "？" + second + "？";
  const partial = await call("reflect", { query });
  expect(partial.status).toBe("partial");
  expect(partial.missing_aspects).toEqual([second]);
  await call("sync_retain", {
    document_id: "allocation",
    content: "測量計画の運営予算は60万円です。",
  });
  const complete = await call("reflect", { query });
  expect(complete.status).toBe("grounded");
  expect(complete.parts.map((p: { question: string }) => p.question)).toEqual([
    first,
    second,
  ]);
  expect(complete.text).toContain("60万円");
  expect(complete.text).toContain("金曜日");
  expect(complete.missing_aspects).toEqual([]);
});
test("an unsupported premise leaves the answer blank and the related sources readable", async () => {
  const { call, env } = await fixture();
  env.SPIEGEL_CONTINUITY = "true";
  await call("sync_retain", record);
  const result = await call("reflect", {
    query: "『夜間班』の港プロジェクトの設計レビューは何曜日？",
    include_based_on: true,
  });
  expect(result.status).toBe("partial");
  expect(result.answerable).toBeFalse();
  expect(result.missing_aspects).toEqual(["夜間班"]);
  expect(result.text).toBe("");
  expect(result.based_on.memories[0].text).toContain("金曜日");
});
test("a bank client can pass a list of independent requests without changing the MCP schema", async () => {
  const { call, env } = await fixture();
  env.SPIEGEL_CONTINUITY = "true";
  await call("sync_retain", record);
  const a = "港プロジェクトの設計レビュー",
    b = "観測機器の設置場所";
  const q = "- " + a + "\n- " + b;
  const one = await call("reflect", { query: q });
  expect(one.parts.map((p: { question: string }) => p.question)).toEqual([
    a,
    b,
  ]);
  expect(one.status).toBe("partial");
  expect(one.missing_aspects).toEqual([b]);
  await call("sync_retain", {
    document_id: "lab",
    content: "観測機器の設置場所は資料館の屋上。",
  });
  const both = await call("reflect", { query: q });
  expect(both.status).toBe("grounded");
  expect(both.text).toContain("屋上");
  expect(both.text).toContain("金曜日");
});

test("the exact strategy keeps a long labelled document in one record", async () => {
  const { call, rpc } = await fixture();
  const content =
    "第一章\n" +
    "測量手順を台帳に記録します。\n\n".repeat(110) +
    "付録に測点を記載。";
  const saved = await call("sync_retain", {
    content,
    document_id: "notes",
    strategy: "exact",
  });
  expect(saved.memory_ids).toHaveLength(1);
  const record = await call("get_memory", { memory_id: saved.memory_ids[0] });
  expect(record.text).toBe(content);
  expect(
    (await rpc("/mcp/space/", "retain", { content, strategy: "unknown" }))
      .isError,
  ).toBeTrue();
});

test("the writer can correct a fact and edit its document tags without losing metadata", async () => {
  const { call, rpc, reader, issue } = await fixture();
  const written = await call("sync_retain", record);
  const memory_id = written.memory_ids[0];
  const change = {
    memory_id,
    text: "港プロジェクトの設計レビューは月曜日に変更しました。",
    occurred_start: "2026-02-03T10:00:00Z",
  };
  const other = await issue(["space"]);
  for (const token of [reader, other]) {
    expect(
      (await rpc("/mcp/space/", "update_memory", change, token)).isError,
    ).toBeTrue();
    expect(
      (
        await rpc(
          "/mcp/space/",
          "update_document",
          { document_id: record.document_id, tags: [] },
          token,
        )
      ).isError,
    ).toBeTrue();
  }
  expect(
    (await rpc("/mcp/library/", "update_memory", change)).isError,
  ).toBeTrue();
  const same = await call("update_memory", { memory_id, text: record.content });
  expect(same.unchanged).toBeTrue();
  const changed = await call("update_memory", change);
  expect(changed.status).toBe("completed");
  expect(changed.replaces).toBe(memory_id);
  expect(changed.memory_id).not.toBe(memory_id);
  expect(
    (await rpc("/mcp/space/", "update_memory", change)).isError,
  ).toBeTrue();
  const edited = await call("update_document", {
    document_id: record.document_id,
    remove_tags: ["team:harbor", "設計"],
    add_tags: ["設計", "公開", "公開"],
  });
  expect(edited.status).toBe("completed");
  expect(edited.replaces).toBe(changed.memory_id);
  const current = await call("get_memory", { memory_id: edited.memory_id });
  expect(current).toMatchObject({
    tags: ["設計", "公開"],
    text: change.text,
    context: record.context,
    metadata: record.metadata,
    document_id: record.document_id,
    mentioned_at: "2026-01-01T12:00:00.000Z",
    occurred_start: "2026-02-03T10:00:00.000Z",
  });
  expect((await call("list_memories")).items).toHaveLength(1);
  expect(
    (await call("get_document", { document_id: record.document_id }))
      .original_text,
  ).toBe(change.text);
  const cleared = await call("update_document", {
    document_id: record.document_id,
    tags: [],
  });
  expect(
    (await call("get_memory", { memory_id: cleared.memory_id })).tags,
  ).toEqual([]);
});

test("partial updates reject ambiguous edits and cannot change a native or reviewed record", async () => {
  const { call, rpc, send, body, owner, issue } = await fixture();
  const written = await call("sync_retain", record);
  const id = written.memory_ids[0];
  for (const edit of [
    {},
    { fact_type: "experience" },
    { text: " " },
    { entities: ["港"] },
    { occurred_start: "2026-05-01", occurred_end: "2026-02-01" },
  ]) {
    expect(
      (await rpc("/mcp/space/", "update_memory", { memory_id: id, ...edit }))
        .isError,
    ).toBeTrue();
  }
  for (const edit of [
    {},
    { tags: ["a"], remove_tags: [] },
    { tags: [], add_tags: [] },
    { observation_scopes: "all" },
  ]) {
    expect(
      (
        await rpc("/mcp/space/", "update_document", {
          document_id: record.document_id,
          ...edit,
        })
      ).isError,
    ).toBeTrue();
  }
  const native = await body(
    await send("/api/retain", owner, {
      scope: "space",
      kind: "decision",
      body: "設計会の日程は毎月の第3水曜日。",
      source: { type: "document", ref: record.document_id },
    }),
  );
  const nativeId = String(native.memories[0].id);
  expect(
    (
      await rpc("/mcp/space/", "update_memory", {
        memory_id: nativeId,
        text: "書き換え",
      })
    ).isError,
  ).toBeTrue();
  const write = await issue(["space"], ["write"]);
  const { tools } = await rpc("/mcp/space/", "", {}, write);
  expect(tools.map((x: any) => x.name)).not.toContain("update_memory");
  expect(tools.map((x: any) => x.name)).not.toContain("update_document");
  expect(
    (
      await rpc(
        "/mcp/space/",
        "update_memory",
        { memory_id: id, text: "変更" },
        write,
      )
    ).isError,
  ).toBeTrue();
  expect((await call("get_memory", { memory_id: id })).text).toEqual(
    record.content,
  );
});

test("a correction waiting for approval leaves the old reading in place and a reviewed fact stays protected", async () => {
  const { call, rpc, owner, send } = await fixture();
  const old = await call("sync_retain", record);
  expect(
    (
      await send("/api/scopes/mode", owner, {
        scope: "space",
        review_mode: "approve",
        expected: "auto",
      })
    ).status,
  ).toBe(200);
  const pending = await call("update_memory", {
    memory_id: old.memory_id,
    text: "レビューを水曜日に変更しました。",
  });
  expect(pending.status).toBe("pending_review");
  const get = () => call("get_document", { document_id: record.document_id });
  expect((await get()).original_text).toBe(record.content);
  expect(
    (
      await send(
        "/api/memories/" + pending.memory_id,
        owner,
        { action: "approve" },
        "PATCH",
      )
    ).status,
  ).toBe(200);
  expect((await get()).original_text).toContain("水曜日");
  expect(
    (
      await rpc("/mcp/space/", "update_memory", {
        memory_id: pending.memory_id,
        text: "別の予定",
      })
    ).isError,
  ).toBeTrue();
  expect(
    (
      await rpc("/mcp/space/", "update_document", {
        document_id: record.document_id,
        tags: [],
      })
    ).isError,
  ).toBeTrue();
  expect((await get()).original_text).toContain("水曜日");
});

test("multi-bank statistics follow the same scope, time, status and source visibility as the reader", async () => {
  const { raw, rpc, call, reader, both } = await fixture();
  const stats = (bank_id = "space") =>
    call("get_bank_stats", { bank_id }, "/mcp/", reader);
  const initial = await stats();
  expect(initial).toMatchObject({
    bank_id: "space",
    total_nodes: 0,
    total_documents: 0,
    total_links: 0,
    last_memory_write_at: null,
  });
  expect(
    (await rpc("/mcp/space/", "get_bank_stats", {}, both)).isError,
  ).toBeTrue();
  expect(
    (await rpc("/mcp/", "get_bank_stats", { bank_id: "library" }, reader))
      .isError,
  ).toBeTrue();
  const add = async (n: number, bank = "space") => {
    const r = await call(
      "sync_retain",
      {
        ...record,
        document_id: "doc" + n,
        content: "第" + n + "会場の設計会議は金曜に決まった。",
      },
      "/mcp/" + bank + "/",
    );
    return Number(r.memory_ids[0]);
  };
  const x = await add(1),
    y = await add(2),
    other = await add(3, "library");
  const link = raw.prepare(
    "INSERT INTO sp_edges(src_id,dst_id,src_version,dst_version,relation,state) VALUES(?,?,1,1,'updates','accepted')",
  );
  link.run(x, y);
  link.run(x, other);
  const bothVisible = await stats();
  expect(bothVisible).toMatchObject({
    total_nodes: 2,
    total_documents: 2,
    total_links: 1,
    links_by_link_type: { updates: 1 },
    nodes_by_fact_type: { world: 2 },
  });
  expect(Date.parse(bothVisible.last_memory_write_at)).toBeGreaterThan(0);
  raw.prepare("UPDATE sp_edges SET dst_version=2 WHERE dst_id=?").run(y);
  expect((await stats()).total_links).toBe(0);
  raw.prepare("UPDATE sp_edges SET dst_version=1 WHERE dst_id=?").run(y);
  raw
    .prepare("UPDATE sp_memories SET valid_from=? WHERE id=?")
    .run(Date.now() + 86400000, y);
  expect(await stats()).toMatchObject({
    total_nodes: 1,
    total_documents: 1,
    total_links: 0,
  });
  raw
    .prepare(
      "UPDATE sp_memories SET valid_from=NULL,status='proposed' WHERE id=?",
    )
    .run(y);
  expect(await stats()).toMatchObject({
    total_nodes: 1,
    total_documents: 1,
    total_links: 0,
  });
  raw.prepare("UPDATE sp_memories SET status='approved' WHERE id=?").run(y);
  raw
    .prepare(
      "UPDATE sp_memory_sources SET visibility_key='library' WHERE memory_id=?",
    )
    .run(y);
  expect(await stats()).toMatchObject({
    total_nodes: 1,
    total_documents: 1,
    total_links: 0,
  });
});
