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
