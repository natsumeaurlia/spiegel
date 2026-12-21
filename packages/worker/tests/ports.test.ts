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
