import { afterAll, expect, test } from "bun:test";
import { captureQueries, workerFixture } from "./fixture";
afterAll(captureQueries);

const path = "設計/手引き.md",
  scope = "space";
const markdown =
  "---\ntags: [手続き, 工程]\n---\n# 作業の手引き\n[[試験]]を行う。先に検査票を準備する。  \n\n    code\n";
async function start() {
  const s = await workerFixture();
  s.env.SPIEGEL_PRIVACY = "personal";
  s.env.SPIEGEL_CONTINUITY = "true";
  await s.send("/api/scopes", s.owner, { scope: "garden" });
  const reader = await s.issue([scope], ["read"]),
    other = await s.issue(["garden"]);
  const save = async (input: object, token = s.owner) =>
    s.send("/api/wiki", token, { scope, path, markdown, ...input });
  const call = async (
    name: string,
    args: object = {},
    token = reader,
    bank = scope,
  ) => {
    const out = await s.body(
      await s.send("/mcp/" + bank + "/", token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    );
    return out.result.structuredContent ?? out.result;
  };
  return { ...s, save, reader, other, call };
}
test("a wiki note round-trips without touching whitespace and edits require the matching page and version", async () => {
  const { save, body, send, reader, owner } = await start();
  const saved = await body(await save({}));
  expect(saved.state).toBe("created");
  const { id, version } = saved.page;
  expect(saved.page.markdown).toBe(markdown);
  expect((await body(await save({}))).state).toBe("unchanged");
  expect((await save({ markdown: "different" })).status).toBe(409);
  expect((await save({ path: "../bad" })).status).toBe(400);
  expect((await save({ id })).status).toBe(400);
  expect((await save({ id, version, path: "other.md" })).status).toBe(409);
  expect((await save({ id, version, scope: "garden" })).status).toBe(404);
  const next = await body(
    await save({ id, version, markdown: "    this is a code block  \n" }),
  );
  expect(next.page.version).toBe(version + 1);
  expect(next.page.markdown).toBe("    this is a code block  \n");
  expect((await save({ id, version, markdown: "overwritten" })).status).toBe(
    409,
  );
  expect((await body(await send("/api/wiki/" + id, reader))).markdown).toBe(
    next.page.markdown,
  );
  expect((await send("/api/memories/" + id + "/revisions", owner)).status).toBe(
    200,
  );
});
test("two banks read separate Markdown trees and cannot publish pages through observations", async () => {
  const { save, body, send, call, agent, reader, other, owner } = await start();
  const { page } = await body(await save({}));
  expect((await save({}, agent)).status).toBe(403);
  expect((await save({}, reader)).status).toBe(403);
  await send("/api/retain", agent, {
    scope,
    body: "forged",
    source: { ref: "forged.md", type: "wiki" },
  });
  await save({ scope: "garden", markdown: "private document" });
  const list = await body(await send("/api/wiki", reader));
  expect(list.items).toHaveLength(1);
  expect(list.items[0].links).toEqual(["試験"]);
  expect(list.items[0]).not.toHaveProperty("markdown");
  expect((await send("/api/wiki?scope=garden", reader)).status).toBe(403);
  expect(
    (await send("/api/wiki/" + page.id + "?scope=garden", other)).status,
  ).toBe(404);
  expect((await call("get_page_tree")).roots[0].children[0].name).toBe(
    "作業の手引き",
  );
  expect((await call("search_pages", { query: "検査票" })).total).toBe(1);
  const scored = await call("search_pages", {
    query: "検査票",
    min_scores: { semantic: 1, keyword: 1 },
  });
  expect(scored.results[0].scores).toEqual({ keyword: 1 });
  expect(scored.search_mode).toBe("literal");
  expect(
    (
      await call("search_pages", {
        query: "検査票",
        min_scores: { keyword: 1.1 },
      })
    ).total,
  ).toBe(0);
  expect((await call("get_page", { page_id: String(page.id) })).markdown).toBe(
    markdown,
  );
  expect(
    (await call("get_page", { page_id: String(page.id) }, other, "garden"))
      .isError,
  ).toBeTrue();
  expect(
    JSON.stringify(await call("get_page_tree", {}, other, "garden")),
  ).not.toContain("作業の手引き");
  expect(
    (await send("/api/memories/" + page.id, owner, undefined, "DELETE")).status,
  ).toBe(200);
  expect((await call("get_page_tree")).roots).toEqual([]);
});
test("a live page stores its question, never an answer that outlives its source", async () => {
  const { save, body, send, reader, owner } = await start();
  const query = "北港の荷物の受取場所";
  const live = "---\nspiegel_query: " + query + "\n---\n# 受取案内\n";
  expect((await body(await save({ markdown: live }))).page.query).toBe(query);
  const compile = async () =>
    body(await send("/api/wiki/compile", reader, { scope, query }));
  expect((await compile()).sources).toEqual([]);
  const evidence = await body(
    await send("/api/retain", owner, {
      scope,
      body: "北港の荷物の受取場所は緑色の倉庫です。",
      kind: "decision",
    }),
  );
  const id = evidence.memories[0].id;
  expect((await compile()).sources.map((s: any) => s.id)).toEqual([id]);
  await send("/api/memories/" + id, owner, undefined, "DELETE");
  expect(JSON.stringify(await compile())).not.toContain("緑色");
  expect(
    (await send("/api/wiki/compile", reader, { scope: "garden", query }))
      .status,
  ).toBe(403);
});
test("an AI can propose a live page, read fresh evidence across clients and never publish over a person's page", async () => {
  const { call, send, reader, agent, body, owner } = await start();
  const args = {
    name: "出荷手順",
    source_query: "朝凪の出荷場所",
    tags: ["出荷", "朝凪"],
    trigger: { mode: "full", tags_match: "any_strict" },
  };
  expect((await call("create_page", args, reader)).isError).toBeTrue();
  const pending = await call("create_page", args, agent);
  expect(pending.status).toBe("pending_review");
  expect((await call("create_page", args, agent)).id).toBe(pending.id);
  expect((await call("get_page_tree")).roots).toEqual([]);
  const approve = await send(
    "/api/memories/" + pending.id,
    owner,
    { action: "approve" },
    "PATCH",
  );
  expect(approve.status).toBe(200);
  expect((await call("create_page", args, agent)).isError).toBeTrue();
  const first = await call("get_page", { page_id: pending.id });
  expect(first.source_query).toBe(args.source_query);
  expect(first.status).toBe("abstained");
  await send("/api/retain", owner, {
    scope,
    body: "朝凪の出荷場所は夕波倉庫です。",
    kind: "fact",
  });
  expect((await call("get_page", { page_id: pending.id })).status).toBe(
    "abstained",
  );
  const src = await call(
    "sync_retain",
    { content: "朝凪の出荷場所は白波倉庫です。", tags: ["朝凪"] },
    agent,
  );
  const found = await call("get_page", { page_id: pending.id });
  expect(found.markdown).toContain("白波倉庫");
  expect(JSON.stringify(found)).not.toContain("夕波倉庫");
  expect(found.tags).toEqual(args.tags);
  await send("/api/memories/" + src.memory_ids[0], owner, undefined, "DELETE");
  expect(
    (await call("get_page", { page_id: pending.id })).markdown,
  ).not.toContain("白波倉庫");
  const native = async (name: string, input: object) =>
    (
      await body(
        await send("/mcp?tools=full", agent, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "spiegel_" + name, arguments: input },
        }),
      )
    ).result;
  const id = Number(pending.id);
  expect((await native("get_page", { scope, id })).content[0].text).toContain(
    "朝凪の出荷場所",
  );
  expect((await native("list_pages", { scope })).content[0].text).toContain(
    "出荷手順",
  );
  const edit = {
    scope,
    path: "出荷手順.md",
    id,
    version: first.version,
    markdown: "# 書き直した原稿",
  };
  expect(
    (await native("draft_page", { ...edit, version: 12 })).isError,
  ).toBeTrue();
  const draft = async (input: object) => {
    const output = (await native("draft_page", input)).content[0].text;
    return JSON.parse(
      output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1),
    );
  };
  const proposed = await draft(edit);
  expect(proposed.status).toBe("pending_review");
  expect(
    (await call("get_page", { page_id: pending.id })).markdown,
  ).not.toContain("書き直した原稿");
  const publish = async (candidate: string) =>
    send("/api/memories/" + candidate, owner, { action: "approve" }, "PATCH");
  const second = await draft({ ...edit, markdown: "# もう一つの原稿" });
  expect((await publish(proposed.id)).status).toBe(200);
  expect((await publish(second.id)).status).toBe(409);
  const published = await call("get_page", { page_id: proposed.id });
  expect(published.markdown).toBe(edit.markdown);
  expect((await call("get_page", { page_id: pending.id })).isError).toBeTrue();
  expect((await call("get_page_tree")).roots).toHaveLength(1);
  expect(
    (
      await native("draft_page", {
        ...edit,
        id: Number(proposed.id),
        version: published.version,
        markdown: "# 第三版",
      })
    ).isError,
  ).not.toBeTrue();
});
test("two independent drafts cannot both publish the same path", async () => {
  const { call, agent, send, owner } = await start();
  const draft = (source_query: string) =>
    call("create_page", { name: "海図", source_query }, agent);
  const one = await draft("港の深さ");
  const two = await draft("船の数");
  const publish = (id: string) =>
    send("/api/memories/" + id, owner, { action: "approve" }, "PATCH");
  expect((await publish(one.id)).status).toBe(200);
  expect((await publish(two.id)).status).toBe(409);
  expect((await call("get_page_tree")).roots).toHaveLength(1);
});

test("mental models are approved questions with on-read evidence and bounded metadata", async () => {
  const { save, send, call, owner, body, other, reader } = await start();
  const note = await body(await save({}));
  const q = "蒼空計画の配布場所";
  const page = await body(
    await save({
      path: "照会/受取.md",
      markdown:
        "---\nspiegel_query: " + q + "\ntags: [配布]\n---\n# 資料配布\n",
    }),
  );
  const id = String(page.page.id);
  const list = await call("list_mental_models");
  expect(list.total).toBe(1);
  expect(list.items[0]).toMatchObject({
    id,
    name: "資料配布",
    tags: ["配布"],
    refresh_on_read: true,
  });
  expect(list.items[0]).not.toHaveProperty("content");
  expect((await call("list_mental_models", { tags: ["会議"] })).items).toEqual(
    [],
  );
  expect(
    (await call("list_mental_models", { tags: ["配布", "会議"] })).items,
  ).toHaveLength(1);
  expect((await call("list_mental_models", { offset: 1 })).items).toHaveLength(
    0,
  );
  expect((await call("list_mental_models", {}, other, "garden")).items).toEqual(
    [],
  );
  const input = { mental_model_id: id };
  const get = (detail?: string) =>
    call("get_mental_model", { ...input, detail }, reader);
  expect(
    (await call("get_mental_model", input, other, "garden")).isError,
  ).toBeTrue();
  expect(
    (await call("get_mental_model", { mental_model_id: String(note.page.id) }))
      .isError,
  ).toBeTrue();
  expect(await get("metadata")).toEqual(list.items[0]);
  expect((await get()).status).toBe("abstained");
  const search = await call("search_mental_models", { query: "蒼空" });
  expect(search.results[0].id).toBe(id);
  expect(search.results[0].snippet).toBe(q);
  expect(
    (
      await call("search_mental_models", {
        query: "蒼空",
        min_scores: { keyword: 1.1 },
      })
    ).results,
  ).toEqual([]);
  const source = await body(
    await send("/api/retain", owner, {
      scope,
      body: q + "は水門広場です。",
      kind: "decision",
    }),
  );
  expect(await get("content")).not.toHaveProperty("reflect_response");
  const fresh = await get();
  expect(fresh.content).toContain("水門広場");
  expect(fresh.reflect_response.based_on.memories[0].id).toBe(
    String(source.memories[0].id),
  );
  await send(
    "/api/memories/" + source.memories[0].id,
    owner,
    undefined,
    "DELETE",
  );
  expect(JSON.stringify(await get())).not.toContain("水門広場");
});

test("Hindsight knowledge banks expose published text, independently of conversations and live answers", async () => {
  const { save, send, owner, reader, other, call, body, agent } = await start();
  const kb = "kb/space";
  async function names(bank: string, token: string) {
    const r = await body(
      await send("/mcp/" + bank + "/", token, {
        jsonrpc: "2.0",
        id: 0,
        method: "tools/list",
      }),
    );
    return r.result.tools.map((t: { name: string }) => t.name).sort();
  }
  expect(await names(kb, reader)).toEqual([
    "get_knowledge_bank",
    "get_knowledge_document",
    "list_knowledge_documents",
    "list_knowledge_tags",
    "search_knowledge_bank",
  ]);
  expect(await names(kb, agent)).toContain("ingest_knowledge_text");
  expect(
    (await names("space", agent)).some((n: string) => n.includes("knowledge")),
  ).toBeFalse();
  expect(
    (await call("recall", { query: "作業" }, reader, kb)).isError,
  ).toBeTrue();
  expect((await call("get_knowledge_bank", {})).isError).toBeTrue();
  expect(
    (await call("get_knowledge_bank", { bank_id: "garden" }, reader, kb))
      .isError,
  ).toBeTrue();
  const note = await body(await save({}));
  const copy =
    markdown +
    "湖の調査記録。\n".repeat(210) +
    "\n---\n南側の搬入口に赤い台車があります。\n";
  await save({ path: "追加.md", markdown: copy });
  await save({ path: "庭.md", markdown: "天気の記録", scope: "garden" });
  await save({
    path: "照会.md",
    markdown: "---\nspiegel_query: 寒冷地の試験費用\n---\n# 試験の質問\n",
  });
  await send("/api/retain", owner, {
    scope,
    body: "寒冷地の試験費用は百万円です。",
    kind: "decision",
  });
  const read = (n: string, args = {}) => call(n, args, reader, kb);
  expect((await read("get_knowledge_bank")).document_count).toBe(3);
  const listed = await read("list_knowledge_documents", {
    limit: 1,
    offset: 1,
  });
  expect(listed.total).toBe(3);
  expect(listed.documents).toHaveLength(1);
  expect(listed.documents[0]).not.toHaveProperty("passages");
  expect(
    (await read("list_knowledge_documents", { q: "搬入口" })).documents[0]
      .document_id,
  ).toBe("追加.md");
  expect(
    (await read("list_knowledge_documents", { tags: ["手続き"] })).total,
  ).toBe(2);
  expect(
    (await read("list_knowledge_documents", { media_type: "video" })).total,
  ).toBe(0);
  expect((await read("list_knowledge_tags", { q: "手*" })).items).toEqual([
    { tag: "手続き", count: 2 },
  ]);
  const stored = await read("get_knowledge_document", {
    document_id: "追加.md",
  });
  expect(stored.passages.length).toBeGreaterThan(1);
  expect(stored.passages.map((x: any) => x.text).join("")).toBe(copy);
  expect(
    (await read("get_knowledge_document", { document_id: "庭.md" })).isError,
  ).toBeTrue();
  expect(
    (
      await call(
        "get_knowledge_document",
        { document_id: "追加.md" },
        other,
        "kb/garden",
      )
    ).isError,
  ).toBeTrue();
  const search = (query: string, more: object = {}) =>
    read("search_knowledge_bank", { query, ...more });
  expect((await search("百万円")).results).toHaveLength(0);
  expect(
    JSON.stringify(
      await read("get_knowledge_document", { document_id: "照会.md" }),
    ),
  ).not.toContain("百万円");
  const best = (
    await search("赤い台車", {
      budget: "low",
      max_tokens: 80,
      tag_groups: [
        {
          and: [
            { tags: ["工程"], match: "all_strict" },
            { not: { tags: ["保留"], match: "any_strict" } },
          ],
        },
      ],
    })
  ).results[0];
  expect(best.document_id).toBe("追加.md");
  expect(best.index).toBeGreaterThan(0);
  expect(best.text).toContain("台車");
  expect(
    (await search("赤い台車", { document_ids: [path] })).results,
  ).toHaveLength(0);
  expect(
    (await search("赤い台車", { tags: ["工程"], tags_match: "exact" })).results,
  ).toHaveLength(0);
  expect(
    (await search("赤い台車", { media_types: ["audio"] })).results,
  ).toHaveLength(0);
  expect(
    (
      await search("赤い台車", {
        tags: ["手続き"],
        tag_groups: [{ tags: ["手続き"] }],
      })
    ).isError,
  ).toBeTrue();
  expect(
    (await read("get_knowledge_document", { document_id: path })).version,
  ).toBe(note.page.version);
  const multi = async (name: string, args: object) =>
    (
      await body(
        await send("/mcp/", reader, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      )
    ).result.structuredContent;
  expect(
    (await multi("list_knowledge_banks", {})).banks.map((b: any) => b.bank_id),
  ).toEqual(["space", expect.stringMatching(/^agent:token:/)]);
  expect(
    (await multi("get_knowledge_bank", { bank_id: "space" })).document_count,
  ).toBe(3);
});

test("knowledge ingestion waits for owner review and a proposed edit does not replace the approved note", async () => {
  const { call, send, owner, reader, agent } = await start();
  const kb = "kb/space",
    id = "港湾/覚書.md";
  const read = () =>
    call("get_knowledge_document", { document_id: id }, reader, kb);
  const ingest = (text: string) =>
    call(
      "ingest_knowledge_text",
      { filename: id, text, tags: ["波", "調査"] },
      agent,
      kb,
    );
  const approve = async (id: string) =>
    expect(
      (await send("/api/memories/" + id, owner, { action: "approve" }, "PATCH"))
        .status,
    ).toBe(200);
  const first = "---\ntitle: 潮位調査\ntags: [調査]\n---\n\n潮位を測ります。\n";
  expect(
    (await call("ingest_knowledge_text", { text: first }, reader, kb)).isError,
  ).toBeTrue();
  const created = await ingest(first);
  expect(created.status).toBe("pending_review");
  expect(created.document_ids).toEqual([id]);
  expect((await ingest(first)).id).toBe(created.id);
  expect((await read()).isError).toBeTrue();
  expect(
    (await call("get_knowledge_bank", {}, reader, kb)).document_count,
  ).toBe(0);
  await approve(created.id);
  expect((await read()).tags.sort()).toEqual(["波", "調査"]);
  expect((await ingest(first)).unchanged_document_ids).toEqual([id]);
  const newer = await ingest("観測は終了しました。");
  expect(newer.status).toBe("pending_review");
  expect((await read()).passages[0].text).toContain("測ります");
  await approve(newer.id);
  const final = await read();
  expect(final.passages[0].text).toContain("終了");
  expect(final.passages[0].text).not.toContain("測ります");
  expect(
    (await call("get_knowledge_bank", {}, reader, kb)).document_count,
  ).toBe(1);
});

test("a wiki-only credential reads approved notes but cannot read sessions, compile a question or use general MCP", async () => {
  const { call, issue, send, owner, save, body } = await start();
  const bound = await issue(["space"], ["wiki:read"]);
  const author = await issue(["space"], ["wiki:read", "wiki:draft"]);
  const kb = "kb/space";
  const saved = await body(await save({}));
  const page = await call(
    "get_knowledge_document",
    { document_id: path },
    bound,
    kb,
  );
  expect(page.passages[0].text).toBe(markdown);
  expect((await send(page.document_url, bound)).status).toBe(200);
  expect((await send("/api/wiki?scope=space", bound)).status).toBe(200);
  expect((await send("/api/wiki?scope=garden", bound)).status).toBe(403);
  expect(
    (
      await call(
        "ingest_knowledge_text",
        { filename: "draft.md", text: "確認待ち" },
        bound,
        kb,
      )
    ).isError,
  ).toBeTrue();
  expect(
    (
      await call(
        "ingest_knowledge_text",
        { filename: "draft.md", text: "確認待ち" },
        author,
        kb,
      )
    ).status,
  ).toBe("pending_review");
  for (const client of [bound, author]) {
    expect(
      (await call("recall", { query: "対象" }, client, kb)).isError,
    ).toBeTrue();
    expect(
      (await call("get_page", { page_id: String(saved.page.id) }, client, kb))
        .isError,
    ).toBeTrue();
    for (const url of [
      "/mcp",
      "/mcp/",
      "/mcp?tools=full",
      "/mcp/space/",
      "/api/wiki/compile",
      "/api/brief",
      "/api/recall",
      "/api/retain",
      "/api/wiki",
      "/api/session",
    ])
      expect([
        url,
        (await send(url, client, { scope, query: "対象" })).status,
      ]).toEqual([url, 403]);
    for (const url of [
      "/api/sessions",
      "/api/memories",
      "/api/tokens",
      "/api/memories/" + saved.page.id + "/revisions",
    ])
      expect([url, (await send(url, client)).status]).toEqual([url, 403]);
  }
  for (const grants of [
    ["wiki:draft"],
    ["wiki:read", "write"],
    ["wiki:read", "read"],
  ])
    expect(
      (await send("/api/tokens", owner, { scopeKeys: [scope], grants })).status,
    ).toBe(400);
});

test("a proposed mental model uses the reader's scope and its own source tags on every refresh", async () => {
  const { call, send, owner, reader, agent, body, other } = await start();
  const q = "飛行船の展示場所";
  const options = {
    name: "展示場所",
    source_query: q,
    tags: ["本館", "企画展"],
    max_tokens: 800,
  };
  const propose = (extra: object = {}) =>
    call("create_mental_model", { ...options, ...extra }, agent);
  expect(
    (await call("create_mental_model", options, reader)).isError,
  ).toBeTrue();
  expect((await propose({ max_tokens: 10 })).isError).toBeTrue();
  expect(
    (await propose({ trigger_refresh_after_consolidation: true })).isError,
  ).toBeTrue();
  expect((await propose({ tags_match: "bad" })).isError).toBeTrue();
  for (const trigger of [
    { mode: "delta" },
    { refresh_after_consolidation: true },
    { refresh_cron: "0 0 * * *" },
    { tags_match: "any_strict" },
  ])
    expect(
      (await propose({ tags_match: "all_strict", trigger })).isError,
    ).toBeTrue();
  expect(
    (await propose({ tags: [], trigger: { tags_match: "exact" } })).isError,
  ).toBeTrue();
  const proposed = await propose();
  expect(proposed.status).toBe("pending_review");
  expect((await propose()).mental_model_id).toBe(proposed.id);
  const input = { mental_model_id: proposed.id };
  const refresh = () => call("refresh_mental_model", input, reader);
  expect((await refresh()).isError).toBeTrue();
  expect(
    (
      await send(
        "/api/memories/" + proposed.id,
        owner,
        { action: "approve" },
        "PATCH",
      )
    ).status,
  ).toBe(200);
  const retain = async (place: string, tags?: string[]) => {
    const written = await call(
      "sync_retain",
      { content: q + "は" + place + "です。", tags },
      agent,
    );
    expect(written.status).toBe("completed");
    return written.memory_ids[0];
  };
  await retain("北棟", ["本館"]);
  await retain("旧館");
  expect((await refresh()).status).toBe("abstained");
  const active = await retain("中央ホール", ["本館", "企画展"]);
  const fresh = await refresh();
  expect(fresh.refreshed).toBeTrue();
  expect(fresh.tags_match).toBe("all_strict");
  expect(fresh.max_tokens).toBe(800);
  expect(fresh.content).toContain("中央ホール");
  expect(
    (await call("refresh_mental_model", input, other, "garden")).isError,
  ).toBeTrue();
  const get = await call("get_mental_model", input);
  expect(get.content).toBe(fresh.content);
  const page = await call("get_page", { page_id: proposed.id });
  const optionsForPage = {
    scope,
    query: q,
    page_id: Number(page.id),
    version: page.version,
  };
  const inDashboard = await body(
    await send("/api/wiki/compile", reader, optionsForPage),
  );
  expect(inDashboard.sources.map((s: { id: number }) => String(s.id))).toEqual([
    active,
  ]);
  expect(JSON.stringify([fresh, get, page, inDashboard])).not.toMatch(
    /北棟|旧館/,
  );
  for (const o of [{ query: "別件" }, { version: page.version + 1 }])
    expect(
      (await send("/api/wiki/compile", reader, { ...optionsForPage, ...o }))
        .status,
    ).toBe(409);
  await send("/api/memories/" + active, owner, { action: "revoke" }, "PATCH");
  expect((await refresh()).content).toBe("");
});

test("model and page edits keep the file and metadata intact until a person approves a specific version", async () => {
  const { save, body, send, call, agent, owner, reader, other } = await start();
  const original = [
    "---",
    "aliases: [青空, 空]",
    "spiegel_query:",
    "  - 中央図書館の入り口",
    "  - 中央図書館の開館日",
    "tags: [案内]",
    "spiegel_source_tags: [確認]",
    "spiegel_tags_match: exact",
    "# Keep this comment",
    "editor: 保守係",
    "---",
    "# 人が書いたメモ",
    "  [[入口の図]]  ",
    "",
  ].join("\r\n");
  const first = await body(await save({ markdown: original }));
  const id = String(first.page.id);
  const input = {
    mental_model_id: id,
    name: "来訪の手引き",
    source_query: "本館の受付時間",
    max_tokens: 900,
    tags: ["来訪", "本館"],
    trigger: { mode: "full", tags_match: "all_strict" },
  };
  const draft = (more: object = {}) =>
    call("update_mental_model", { ...input, ...more }, agent);
  const publish = (i: string) =>
    send("/api/memories/" + i, owner, { action: "approve" }, "PATCH");
  expect((await call("update_mental_model", input, reader)).isError).toBeTrue();
  expect(
    (await call("update_mental_model", input, other, "garden")).isError,
  ).toBeTrue();
  expect(
    (await draft({ trigger: { refresh_cron: "hourly" } })).isError,
  ).toBeTrue();
  expect(
    (
      await call(
        "update_page_node",
        { node_id: id, name: "他所", parent_id: "dir:別の地域" },
        agent,
      )
    ).isError,
  ).toBeTrue();
  expect(
    (await call("update_page_node", { node_id: id }, agent)).isError,
  ).toBeTrue();
  const edit = await draft();
  expect(edit.status).toBe("pending_review");
  expect(edit.replaces).toBe(id);
  expect(edit.mental_model_id).toBe(edit.id);
  expect((await draft()).id).toBe(edit.id);
  const competing = await call(
    "update_page_node",
    { node_id: id, source_query: "別の原稿" },
    agent,
  );
  expect((await call("get_page", { page_id: id })).markdown).toStartWith(
    original,
  );
  expect((await call("get_page", { page_id: edit.id })).isError).toBeTrue();
  expect((await publish(edit.id)).status).toBe(200);
  expect((await publish(competing.id)).status).toBe(409);
  const model = await call("get_mental_model", { mental_model_id: edit.id });
  expect(model).toMatchObject({
    name: input.name,
    tags: input.tags,
    max_tokens: 900,
    source_query: input.source_query,
    tags_match: "all_strict",
  });
  const saved = await call("get_page", { page_id: edit.id });
  expect(saved.markdown).toContain(
    "aliases: [青空, 空]\r\n# Keep this comment\r\neditor: 保守係\r\n",
  );
  expect(saved.markdown).toContain("# 人が書いたメモ\r\n  [[入口の図]]  \r\n");
  expect(saved.markdown).not.toContain("中央図書館");
  expect((await call("get_page", { page_id: id })).isError).toBeTrue();
  const pageEdit = await call(
    "update_page_node",
    {
      node_id: edit.id,
      parent_id: "dir:設計",
      tags: [],
    },
    agent,
  );
  expect(pageEdit.node_id).toBe(pageEdit.id);
  expect((await publish(pageEdit.id)).status).toBe(200);
  const plain = await call("get_page", { page_id: pageEdit.id });
  expect(plain.tags).toEqual([]);
  expect(plain.markdown).not.toMatch(/spiegel_(source_tags|tags_match)/);
  expect(plain.source_query).toBe(input.source_query);
});

test("a bank patch cannot replace a plain note or guess which duplicate property to change", async () => {
  const { call, agent, save, body } = await start();
  const ordinary = await body(await save({}));
  const ambiguous = await body(
    await save({
      path: "二重.md",
      markdown:
        "---\nspiegel_query: 予定\nspiegel_query: 備品\n---\n# 手書き\n",
    }),
  );
  for (const item of [ordinary, ambiguous]) {
    const edit = await call(
      "update_page_node",
      { node_id: String(item.page.id), source_query: "受付" },
      agent,
    );
    expect(edit.isError).toBeTrue();
  }
});
