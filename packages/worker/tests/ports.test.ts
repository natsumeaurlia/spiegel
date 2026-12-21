import { test, expect } from "bun:test";
import { calibrationKey, defaults } from "@natsumeaurlia/spiegel-core";
import { service, type Env } from "../src/ports";
const env = (extra: Partial<Env> = {}) =>
  ({
    DB: {} as Env["DB"],
    ASSETS: { fetch: async () => new Response() },
    AI: { run: async () => ({}) },
    SETUP_TOKEN: "x".repeat(32),
    ...extra,
  }) as Env;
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
