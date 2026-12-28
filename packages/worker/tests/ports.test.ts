import { test, expect } from "bun:test";
import { calibrationKey, defaults } from "@natsumeaurlia/spiegel-core";
import { mrlSlice, service, type Env } from "../src/ports";
const env = (extra: Partial<Env> = {}) =>
  ({
    DB: {} as Env["DB"],
    ASSETS: { fetch: async () => new Response() },
    AI: { run: async () => ({}) },
    SETUP_TOKEN: "x".repeat(32),
    ...extra,
  }) as Env;
test("only SPIEGEL_PRIVACY=personal keeps the names of people", async () => {
  const none = { results: [], meta: {} };
  const statement = {
    bind: () => statement,
    all: async () => none,
    run: async () => none,
  };
  const DB = {
    prepare: () => statement,
    batch: async (list: unknown[]) => list.map(() => none),
  } as unknown as Env["DB"];
  const kept = async (SPIEGEL_PRIVACY?: string) => {
    const { privacy } = service(env({ DB, SPIEGEL_PRIVACY })).deps;
    return privacy.redact("田中さん", await privacy.terms()).text;
  };
  expect(await kept()).toBe("[人名]さん");
  expect(await kept("strict")).toBe("[人名]さん");
  expect(await kept("personal")).toBe("田中さん");
});
test("the default reranker finds its calibration and keeps the gates off until its scale is set", () => {
  const { reranker } = service(env()).deps;
  expect(defaults.calibration[calibrationKey(reranker!.model)]).toBeDefined();
  expect(reranker!.scale).toBeUndefined();
  expect(
    service(env({ SPIEGEL_RERANK_SCALE: "probability" })).deps.reranker!.scale,
  ).toBe("probability");
  expect(
    service(env({ SPIEGEL_RERANK_SCALE: "percent" })).deps.reranker!.scale,
  ).toBeUndefined();
});
test("generator parses OpenAI chat completions and legacy Workers AI responses", async () => {
  const schema = {
    type: "object",
    properties: { relation: { type: "string" } },
    required: ["relation"],
    additionalProperties: false,
  };
  const calls: { model: string; input: Record<string, unknown> }[] = [];
  const make = (response: unknown, extra: Partial<Env> = {}) =>
    service(
      env({
        AI: {
          async run(model, input) {
            calls.push({ model, input: input as Record<string, unknown> });
            return response;
          },
        },
        ...extra,
      }),
    ).deps.generator!;

  const r1 = await make({
    choices: [{ message: { content: '{"relation":"contradicts"}' } }],
  }).json<{ relation: string }>("sys", "usr", { maxTokens: 64, schema });
  expect(r1).toEqual({ relation: "contradicts" });
  expect(calls[0]!.input.chat_template_kwargs).toEqual({
    enable_thinking: false,
  });
  expect(calls[0]!.input.response_format).toEqual({
    type: "json_schema",
    json_schema: { name: "spiegel_out", strict: true, schema },
  });

  const r2 = await make(
    {
      choices: [
        { message: { content: '```json\n{"relation":"extends"}\n```' } },
      ],
    },
    { SPIEGEL_GENERATION_MODEL: "@cf/other/json-model" },
  ).json<{ relation: string }>("sys", "usr", { maxTokens: 64, schema });
  expect(r2).toEqual({ relation: "extends" });
  expect(calls[1]!.input.chat_template_kwargs).toBeUndefined();

  const r3 = await make({ response: { ok: true } }).json<{ ok: boolean }>(
    "sys",
    "usr",
    { maxTokens: 64, schema },
  );
  expect(r3).toEqual({ ok: true });

  const r4 = await make({ response: '{"ok":true}' }).json<{ ok: boolean }>(
    "sys",
    "usr",
    { maxTokens: 64, schema },
  );
  expect(r4).toEqual({ ok: true });

  await expect(
    make({ choices: [{ message: { content: "" } }] }).json("sys", "usr", {
      maxTokens: 64,
      schema,
    }),
  ).rejects.toThrow();
});
test("external HTTP reranker enforces scheme, avoids redirects, parses all formats, isolates defaults and caps body/time", async () => {
  for (const bad of [
    "http://example.invalid/rerank",
    "ftp://example.invalid/rerank",
    "http://user:pw@localhost:8080/rerank",
    "not a url",
  ]) {
    const res = service(env({ SPIEGEL_RERANK_URL: bad }));
    expect(res.externalRerank).toBe("error");
    await expect(res.deps.reranker!.rank("q", ["a"])).rejects.toThrow(
      "INVALID_INPUT",
    );
  }

  const orig = globalThis.fetch;
  const seen: { url: string; init: RequestInit }[] = [];
  const respond = (payload: unknown, status = 200) => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      seen.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify(payload), { status });
    }) as unknown as typeof fetch;
  };
  try {
    respond({
      results: [
        { index: 1, relevance_score: 0.9 },
        { index: 0, relevance_score: 0.2 },
      ],
    });
    const ext = service(
      env({
        SPIEGEL_RERANK_URL: "https://rerank.example.invalid/v1/rerank",
        SPIEGEL_RERANK_TOKEN: "tok-1",
        SPIEGEL_RERANK_MODEL: "bge-reranker-v2-m3",
        SPIEGEL_RERANK_SCALE: "probability",
      }),
    );
    expect(ext.externalRerank).toBe("ok");
    expect(ext.deps.reranker!.scale).toBe("probability");
    expect(await ext.deps.reranker!.rank("query", ["first", "second"])).toEqual(
      [0.2, 0.9],
    );
    expect(seen[0]!.url).toBe("https://rerank.example.invalid/v1/rerank");
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(seen[0]!.init.signal).toBeDefined();
    expect(
      (seen[0]!.init.headers as Record<string, string>).Authorization,
    ).toBe("Bearer tok-1");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      model: "bge-reranker-v2-m3",
      query: "query",
      documents: ["first", "second"],
      top_n: 2,
      return_documents: false,
    });

    respond([
      { index: 1, score: 2 },
      { index: 0, score: -3 },
    ]);
    const tei = service(
      env({
        SPIEGEL_RERANK_URL: "http://127.0.0.1:8080/rerank",
        SPIEGEL_RERANK_MODEL: "BAAI/bge-reranker-v2-m3",
        SPIEGEL_RERANK_SCALE: "logit",
        SPIEGEL_RERANK_FORMAT: "tei",
        SPIEGEL_RERANK_TIMEOUT_MS: "15000",
      }),
    ).deps.reranker!;
    expect(await tei.rank("query", ["first", "second"])).toEqual([-3, 2]);
    expect(JSON.parse(String(seen.at(-1)!.init.body))).toEqual({
      query: "query",
      texts: ["first", "second"],
      raw_scores: true,
    });
    expect(() =>
      service(
        env({
          SPIEGEL_RERANK_URL: "http://127.0.0.1:8080/rerank",
          SPIEGEL_RERANK_FORMAT: "unknown",
        }),
      ),
    ).toThrow("SPIEGEL_RERANK_FORMAT");

    // Does not inherit Workers AI @cf/... model or scale when URL alone is set.
    respond([{ index: 0, score: 0.4 }]);
    const noInherit = service(
      env({
        SPIEGEL_RERANK_URL: "https://rerank.example.invalid/v1/rerank",
        SPIEGEL_RERANK_MODEL: "@cf/baai/bge-reranker-base",
        SPIEGEL_RERANK_SCALE: "probability",
      }),
    ).deps.reranker!;
    expect(noInherit.model).toBe("external");
    expect(noInherit.scale).toBeUndefined();
    expect(await noInherit.rank("q", ["a"])).toEqual([0.4]);
    expect(JSON.parse(String(seen.at(-1)!.init.body))).not.toHaveProperty(
      "model",
    );

    // 3xx redirect is refused and never followed.
    respond({}, 302);
    await expect(ext.deps.reranker!.rank("q", ["a", "b"])).rejects.toThrow();

    respond([
      { index: 1, score: 0.8 },
      { index: 0, score: 0.1 },
    ]);
    expect(await ext.deps.reranker!.rank("query", ["first", "second"])).toEqual(
      [0.1, 0.8],
    );

    // Rejects responses over 256 KB before JSON parsing (both header with cancel and streamed).
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(262145));
            c.close();
          },
          cancel() {
            cancelled = true;
          },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": "262145",
          },
        },
      )) as unknown as typeof fetch;
    await expect(
      ext.deps.reranker!.rank("query", ["first", "second"]),
    ).rejects.toThrow("INVALID_INPUT");
    expect(cancelled).toBe(true);

    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(262145));
            c.close();
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      ext.deps.reranker!.rank("query", ["first", "second"]),
    ).rejects.toThrow("INVALID_INPUT");

    // Slow body is aborted by total 800 ms timeout.
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            setTimeout(() => {
              try {
                c.enqueue(new TextEncoder().encode('{"scores":[0.1,0.2]}'));
                c.close();
              } catch {
                // Stream already cancelled on timeout.
              }
            }, 1200);
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const t0 = Date.now();
    await expect(ext.deps.reranker!.rank("q", ["a", "b"])).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1150);

    respond({ scores: [1.5, -2.5] });
    const local = service(
      env({
        SPIEGEL_RERANK_URL: "http://127.0.0.1:8080/rerank",
        SPIEGEL_RERANK_MODEL: "custom-ranker",
        SPIEGEL_RERANK_SCALE: "logit",
      }),
    ).deps.reranker!;
    expect(local.scale).toBe("logit");
    expect(await local.rank("q", ["a", "b"])).toEqual([1.5, -2.5]);
    expect(
      (seen.at(-1)!.init.headers as Record<string, string>).Authorization,
    ).toBeUndefined();

    // Rejects short or malformed responses and non-200 status.
    respond({ scores: [1.5] });
    await expect(local.rank("q", ["a", "b"])).rejects.toThrow();
    respond({
      results: [
        { index: 0, relevance_score: 0.5 },
        { index: 0, relevance_score: 0.5 },
      ],
    });
    await expect(local.rank("q", ["a", "b"])).rejects.toThrow();
    respond({ scores: [0.1, 0.2] }, 500);
    await expect(local.rank("q", ["a", "b"])).rejects.toThrow();

    // Fallback to Workers AI when SPIEGEL_RERANK_URL is unset.
    let aiCalled = false;
    const fallback = service(
      env({
        AI: {
          async run() {
            aiCalled = true;
            return {
              response: [
                { id: 0, score: 0.3 },
                { id: 1, score: 0.7 },
              ],
            };
          },
        },
        SPIEGEL_RERANK_SCALE: "probability",
      }),
    ).deps.reranker!;
    expect(await fallback.rank("q", ["a", "b"])).toEqual([0.3, 0.7]);
    expect(aiCalled).toBe(true);
    expect(
      service(
        env({
          AI: undefined,
          SPIEGEL_RERANK_URL: "https://rerank.example.invalid/v1/rerank",
        }),
      ).deps.reranker,
    ).toBeDefined();
  } finally {
    globalThis.fetch = orig;
  }
});
test("multimodal embedding and vision send chat messages with data URIs and check every answer", async () => {
  const calls: { model: string; input: Record<string, unknown> }[] = [];
  let reply: unknown;
  const ports = (extra: Partial<Env> = {}) =>
    service(
      env({
        AI: {
          async run(model, input) {
            calls.push({ model, input: input as Record<string, unknown> });
            return reply;
          },
        },
        ...extra,
      }),
    );
  const { deps, models } = ports();
  expect(models.vision).toBe("@cf/google/gemma-4-26b-a4b-it");
  expect(service(env({ AI: undefined })).models.vision).toBeNull();
  const uri = "data:image/png;base64,iVBORw0KGgo=";
  const row = (index: number, n = 768) => ({
    index,
    embedding: Array(n).fill(0.5),
  });
  reply = { data: [row(1), row(0)] };
  const out = await deps.embedder!.embedMultimodal!([
    { title: "Plan", text: "Whiteboard", imageDataUri: uri },
    { imageDataUri: uri },
  ]);
  expect(out.map((x) => x.length)).toEqual([768, 768]);
  expect(calls.at(-1)).toEqual({
    model: "@cf/google/embeddinggemma-2",
    input: {
      messages: [
        [
          {
            role: "user",
            content: [
              { type: "text", text: "title: Plan | text: Whiteboard" },
              { type: "image_url", image_url: { url: uri } },
            ],
          },
        ],
        [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: uri } }],
          },
        ],
      ],
    },
  });
  for (const bad of [
    { data: [row(0)] },
    { data: [row(0, 767), row(1)] },
    { data: [{ index: 0, embedding: [...Array(767).fill(0), NaN] }, row(1)] },
    {},
  ]) {
    reply = bad;
    await expect(
      deps.embedder!.embedMultimodal!([{ text: "a" }, { text: "b" }]),
    ).rejects.toThrow();
  }
  const seen = {
    caption: "c".repeat(3000),
    ocr_text: "Ship on Friday",
    entities: ["Cloudflare"],
    dates: ["2026-12-25"],
    tags: Array(40).fill("diagram"),
  };
  reply = { choices: [{ message: { content: JSON.stringify(seen) } }] };
  // Raw Vision fields up to 64,000 chars / 256 items pass through un-truncated so media.ts inspects full text first.
  const look = await ports({
    SPIEGEL_VISION_MODEL: "@cf/meta/llama-vision",
  }).deps.vision!.analyzeImage({ dataUri: uri, mimeType: "image/png" });
  expect(look).toEqual(seen);
  const sent = calls.at(-1)!;
  expect(sent.model).toBe("@cf/meta/llama-vision");
  expect(sent.input.chat_template_kwargs).toBeUndefined();
  expect(sent.input).toMatchObject({
    messages: [
      {
        role: "user",
        content: [
          { type: "text" },
          { type: "image_url", image_url: { url: uri } },
        ],
      },
    ],
    max_tokens: 1024,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "spiegel_vision",
        strict: true,
        schema: {
          required: ["caption", "ocr_text", "entities", "dates", "tags"],
          additionalProperties: false,
        },
      },
    },
  });
  for (const over of [
    { ...seen, caption: "c".repeat(64001) },
    { ...seen, ocr_text: "o".repeat(64001) },
    { ...seen, tags: Array(257).fill("diagram") },
    { ...seen, entities: ["e".repeat(64001)] },
  ]) {
    reply = { choices: [{ message: { content: JSON.stringify(over) } }] };
    await expect(
      deps.vision!.analyzeImage({ dataUri: uri, mimeType: "image/png" }),
    ).rejects.toThrow("VISION_OVERFLOW");
  }
  for (const bad of [
    { choices: [{ message: { content: "a whiteboard" } }] },
    { response: { ...seen, caption: 1 } },
    { response: { ...seen, tags: "diagram" } },
    { response: { ...seen, entities: [1] } },
  ]) {
    reply = bad;
    await expect(
      deps.vision!.analyzeImage({ dataUri: uri, mimeType: "image/png" }),
    ).rejects.toThrow();
  }
});
test("R2 keeps image bytes with their type and returns them as written", async () => {
  const stored = new Map<string, { value: unknown; options?: object }>();
  const { blobs } = service(
    env({
      R2: {
        async put(k, value, options) {
          stored.set(k, { value, options });
        },
        async get(k) {
          const o = stored.get(k);
          return o
            ? {
                arrayBuffer: async () => (o.value as Uint8Array).slice().buffer,
                httpMetadata: { contentType: "image/png" },
              }
            : null;
        },
        async delete(k) {
          stored.delete(k);
        },
      },
    }),
  ).deps;
  const data = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
  await blobs!.putBytes!("media/space/a", data, "image/png", { memoryId: "1" });
  expect(stored.get("media/space/a")?.options).toEqual({
    httpMetadata: { contentType: "image/png" },
    customMetadata: { memoryId: "1" },
  });
  expect(await blobs!.getBytes!("media/space/a")).toEqual({
    data,
    contentType: "image/png",
  });
  expect(await blobs!.getBytes!("media/space/missing")).toBeNull();
});
test("mrlSlice preserves full-dim values, L2-renormalizes on reduction, rejects zeros in both cases, and vectors validates shape", async () => {
  expect(() => mrlSlice(Array(768).fill(0), 768)).toThrow("INVALID_INPUT");
  expect(() => mrlSlice(Array(768).fill(0), 256)).toThrow("INVALID_INPUT");
  // Full dims (dims === vec.length) preserve input values verbatim; reduced dims L2-renormalize to unit length.
  expect([...mrlSlice([3, 4], 2)]).toEqual([3, 4]);
  const sliced = mrlSlice([3, 4, 0, 0], 2);
  expect(sliced.length).toBe(2);
  expect(sliced[0]).toBeCloseTo(0.6, 5);
  expect(sliced[1]).toBeCloseTo(0.8, 5);

  let reply: unknown;
  const { embedder } = service(
    env({
      SPIEGEL_EMBEDDING_DIMS: "256",
      AI: {
        async run() {
          return reply;
        },
      },
    }),
  ).deps;
  // Accepts non-768d models when embedding length >= dims (both exact 256d and 512d sliced to 256d).
  reply = {
    data: [
      { index: 1, embedding: Array(512).fill(0.5) },
      { index: 0, embedding: Array(256).fill(0.25) },
    ],
  };
  const ok = await embedder!.embed(["first", "second"], "document");
  expect(ok.map((v) => v.length)).toEqual([256, 256]);
  expect(ok[0]![0]).toBeCloseTo(0.25, 5);
  expect(Math.hypot(...ok[1]!)).toBeCloseTo(1, 5);

  const vec = (n = 256, fill = 0.5) => Array(n).fill(fill);
  for (const bad of [
    {
      data: [
        { index: 0, embedding: vec(255) },
        { index: 1, embedding: vec(256) },
      ],
    },
    {
      data: [
        { index: 0, embedding: vec(256, 0) },
        { index: 1, embedding: vec(256) },
      ],
    },
    {
      data: [
        { index: 0, embedding: vec(256) },
        { index: 0, embedding: vec(256) },
      ],
    },
    {
      data: [
        { index: 1, embedding: vec(256) },
        { index: 2, embedding: vec(256) },
      ],
    },
    {
      data: [
        { index: 0, embedding: "bad" },
        { index: 1, embedding: vec(256) },
      ],
    },
    { data: [null, { index: 1, embedding: vec(256) }] },
    null,
  ]) {
    reply = bad;
    await expect(embedder!.embed(["a", "b"], "query")).rejects.toThrow(
      "INVALID_INPUT",
    );
  }
});

test("Vectorize scores exactly only when asked and never hands over the stored values", async () => {
  const asked: object[] = [];
  const { vectors } = service(
    env({
      VECTORIZE: {
        async query(_, options) {
          asked.push(options);
          return {
            matches: [{ id: "a", score: 0.9, values: [1, 2], namespace: "s" }],
          };
        },
        upsert: async () => ({}),
        deleteByIds: async () => ({}),
      },
    }),
  ).deps;
  const v = new Float32Array([1]),
    o = { partition: "s", topK: 7 };
  const hits = [
    await vectors!.query(v, o),
    await vectors!.query(v, { ...o, exact: true }),
  ];
  expect(hits).toEqual([[{ id: "a", score: 0.9 }], [{ id: "a", score: 0.9 }]]);
  expect(asked).toEqual([
    { namespace: "s", topK: 7, returnMetadata: "none", returnValues: false },
    { namespace: "s", topK: 7, returnMetadata: "none", returnValues: true },
  ]);
});
test("Clef reads a few passages a request, those of one document together", async () => {
  const calls: { model: string; input: any }[] = [];
  const judge = (run: (input: any) => unknown) =>
    service(
      env({
        SPIEGEL_JUDGE_MODEL: "@cf/cloudflare/clef-flash",
        AI: {
          async run(model, input) {
            calls.push({ model, input });
            return run(input);
          },
        },
      }),
    ).deps.judge!;
  const byText = (input: any) => ({
    answers: Object.fromEntries(
      Object.entries(input.state.passages).map(([k, x]: any) => [
        k,
        { type: "noul", noul: Number(x.text) / 100 },
      ]),
    ),
  });
  expect(service(env()).deps.judge).toBeUndefined();
  for (const SPIEGEL_JUDGE_MODEL of ["toString", "clef-flash"])
    expect(
      service(env({ SPIEGEL_JUDGE_MODEL, AI: { run: async () => ({}) } })).deps
        .judge,
    ).toBeUndefined();
  const list = [
    { text: "10", opening: "A" },
    { text: "20", opening: "B" },
    { text: "30" },
    { text: "40", opening: "A" },
    { text: "50", opening: "B" },
    { text: "60", opening: "A" },
  ];
  expect(await judge(byText).read("why?", list)).toEqual([
    0.1, 0.2, 0.3, 0.4, 0.5, 0.6,
  ]);
  expect(calls.map((x) => x.input.state)).toEqual([
    {
      query: "why?",
      document_openings: { d1: "A", d2: "B" },
      passages: {
        p1: { document: "d1", text: "10" },
        p2: { document: "d1", text: "40" },
        p3: { document: "d1", text: "60" },
        p4: { document: "d2", text: "20" },
      },
    },
    {
      query: "why?",
      document_openings: { d1: "B" },
      passages: { p1: { document: "d1", text: "50" }, p2: { text: "30" } },
    },
  ]);
  expect(calls[1]!.input.model).toBe("clef-flash");
  expect(calls[1]!.input.questions).toEqual({
    p1: {
      type: "noul",
      instructions:
        "Does passage p1 contain information that helps answer the query?",
    },
    p2: {
      type: "noul",
      instructions:
        "Does passage p2 contain information that helps answer the query?",
    },
  });
  // Six connections are all a Worker has, so a longer list makes the requests larger and not more.
  for (const [n, requests, largest] of [
    [24, 6, 4],
    [25, 5, 5],
    [40, 6, 7],
  ] as const) {
    calls.length = 0;
    const many = Array.from({ length: n }, (_, i) => ({ text: String(i) }));
    expect(await judge(byText).read("why?", many)).toEqual(
      many.map((x) => Number(x.text) / 100),
    );
    expect(calls).toHaveLength(requests);
    expect(
      Math.max(...calls.map((x) => Object.keys(x.input.state.passages).length)),
    ).toBe(largest);
  }
  // Some answers are no answer, and a caller in a hurry does not wait the usual time.
  const half = judge((input) => {
      if (input.state.passages.p3) throw new Error("busy");
      return byText(input);
    }),
    slow = judge(() => new Promise(() => {}));
  const from = performance.now();
  // Its hurry is no failure of the model.
  for (let i = 0; i < 3; i++)
    await expect(slow.read("why?", list, 20)).rejects.toThrow();
  expect(performance.now() - from).toBeLessThan(500);
  expect(slow.ready!()).toBe(true);
  // Three failures in a row, and it rests. An answer in between starts the count again.
  const odd = [7, null, "0.5"].map((noul) =>
    judge(() => ({ answers: { p1: { noul } } })),
  );
  await expect(half.read("why?", list)).rejects.toThrow();
  await expect(odd[0]!.read("why?", list)).rejects.toThrow();
  await judge(byText).read("why?", list);
  await expect(odd[1]!.read("why?", list.slice(0, 1))).rejects.toThrow();
  await expect(odd[2]!.read("why?", list.slice(0, 1))).rejects.toThrow();
  expect(judge(byText).ready!()).toBe(true);
  // A caller with a deadline notices an outage too, if it gave the model a fair time.
  await expect(slow.read("why?", list, 1000)).rejects.toThrow();
  expect(judge(byText).ready!()).toBe(false);
});
test("a slow moment does not rest Clef, only failures one after another do", async () => {
  const judge = (run: (input: any) => Promise<unknown>) =>
    service(
      env({
        SPIEGEL_JUDGE_MODEL: "@cf/cloudflare/clef-flash",
        AI: { run: (_, input) => run(input) },
      }),
    ).deps.judge!;
  const list = [{ text: "a" }],
    good = async () => ({ answers: { p1: { noul: 0.5 } } }),
    later = judge(() => Bun.sleep(800).then(good)),
    broken = judge(async () => {
      await Bun.sleep(5);
      throw Error("busy");
    }),
    start = Date.now(),
    clock = Date.now;
  // The test before this one left the judge resting.
  Date.now = () => clock() + 301_000;
  try {
    // The first request to a cold model took 0.8 seconds. Callers that cannot wait so long do not speak for the others.
    for (let i = 0; i < 3; i++)
      await expect(later.read("why?", list, 520)).rejects.toThrow("TIMEOUT");
    expect(later.ready!()).toBe(true);
    expect(await later.read("why?", list)).toEqual([0.5]);
    // Recalls that ran into the same trouble together count once.
    const together = () =>
      Promise.allSettled([1, 2, 3].map(() => broken.read("why?", list)));
    await together();
    await together();
    expect(broken.ready!()).toBe(true);
    await together();
    expect(broken.ready!()).toBe(false);
  } finally {
    Date.now = clock;
  }
  expect(clock() - start).toBeLessThan(4000);
});

test("the external reranker accepts a bounded request timeout", () => {
  const external = (ms: string) =>
    service(
      env({
        SPIEGEL_RERANK_URL: "https://rerank.example.invalid/v1/rerank",
        SPIEGEL_RERANK_TIMEOUT_MS: ms,
      }),
    );
  for (const ms of ["0", "-1", "1.5", "30001", "NaN"])
    expect(() => external(ms)).toThrow("SPIEGEL_RERANK_TIMEOUT_MS");
  expect(external("12000").externalRerank).toBe("ok");
});

test("BGE-M3 uses the text binding, a separate 1024d index and no image embedding", async () => {
  let reply: unknown;
  const calls: unknown[] = [];
  const envM3 = env({
    SPIEGEL_EMBEDDING_MODEL: "@cf/baai/bge-m3",
    AI: {
      async run(model, input) {
        calls.push([model, input]);
        return reply;
      },
    },
  });
  const e = service(envM3).deps.embedder!;
  expect(e.model).toBe("@cf/baai/bge-m3");
  expect(e.dims).toBe(1024);
  expect(e.embedMultimodal).toBeUndefined();
  expect(() => service({ ...envM3, SPIEGEL_EMBEDDING_DIMS: "768" })).toThrow(
    "SPIEGEL_EMBEDDING_DIMS",
  );
  expect(() => service(env({ SPIEGEL_EMBEDDING_DIMS: "1024" }))).toThrow(
    "SPIEGEL_EMBEDDING_DIMS",
  );
  const row = (n: number, v = 1) => Array(n).fill(v);
  reply = { data: [row(1024, 0.25)] };
  expect((await e.embed(["会議はいつ？"], "query"))[0][0]).toBe(0.25);
  await e.embed(["要約 | 開催地\n\n大阪"], "document", { titles: ["要約"] });
  reply = { data: [row(1024, 0.5), row(1024, 0.75)] };
  const docs = await e.embed(["木曜です", "議事録\n\n金曜です"], "document", {
    titles: ["決定", "議事録"],
  });
  expect(docs.map((v) => v[0])).toEqual([0.5, 0.75]);
  expect(calls).toEqual([
    [e.model, { text: ["会議はいつ？"] }],
    [e.model, { text: ["要約 | 開催地\n\n大阪"] }],
    [e.model, { text: ["決定\n\n木曜です", "議事録\n\n金曜です"] }],
  ]);
  for (const data of [
    [],
    [row(768)],
    [row(1025)],
    [row(1024, 0)],
    [row(1024, NaN)],
    [row(1024).map(String)],
    [{ index: 0, embedding: row(1024) }],
  ]) {
    reply = { data };
    await expect(e.embed(["x"], "query")).rejects.toThrow("INVALID_INPUT");
  }
});
