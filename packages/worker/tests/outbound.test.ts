import { test, expect } from "bun:test";
import {
  MAX_OUTBOUND_BYTES,
  consentKey,
  readWorkerExternalConfig,
  scrubOutboundPayload,
  sendExternalAi,
  type ExternalAiConfig,
} from "../src/outbound";

function makeBaseConfig(): ExternalAiConfig {
  const url = "https://llm.example.invalid/v1/chat/completions";
  const model = "gpt-test-1";
  return {
    enabled: true,
    llm: {
      url,
      model,
      key: "test-key",
      roles: ["extract"],
    },
    consents: {
      extract: {
        role: "extract",
        url,
        model,
        grantedAtMs: 1000,
        consentKey: consentKey({ role: "extract", url, model }),
      },
    },
  };
}

test("outbound egress is OFF by default and invalidates consent on URL, model, or role change", async () => {
  let called = 0;
  const mockFetch = (async () => {
    called++;
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;

  const offCfg = { ...makeBaseConfig(), enabled: false };
  expect(
    await sendExternalAi(
      offCfg,
      { role: "extract", payload: { q: "hi" } },
      mockFetch,
    ),
  ).toEqual({ ok: false, reason: "disabled" });
  expect(called).toBe(0);

  // URL change invalidates consent.
  const urlChanged = makeBaseConfig();
  urlChanged.llm!.url = "https://other.example.invalid/v1/chat/completions";
  expect(
    await sendExternalAi(
      urlChanged,
      { role: "extract", payload: { q: "hi" } },
      mockFetch,
    ),
  ).toEqual({ ok: false, reason: "consent_missing_or_stale" });

  // Model change invalidates consent.
  const modelChanged = makeBaseConfig();
  modelChanged.llm!.model = "gpt-test-2";
  expect(
    await sendExternalAi(
      modelChanged,
      { role: "extract", payload: { q: "hi" } },
      mockFetch,
    ),
  ).toEqual({ ok: false, reason: "consent_missing_or_stale" });

  // Role change without matching consent fails closed.
  const roleChanged = makeBaseConfig();
  roleChanged.llm!.roles = ["extract", "reflect"];
  expect(
    await sendExternalAi(
      roleChanged,
      { role: "reflect", payload: { q: "hi" } },
      mockFetch,
    ),
  ).toEqual({ ok: false, reason: "consent_missing_or_stale" });
  expect(called).toBe(0);
});

test("blocks held text anywhere in payload/schema enums, enforces HTTPS/256KB/redirect:error, and ignores SPIEGEL_TRAJECTORY_*", async () => {
  let called = 0;
  const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    called++;
    expect(init?.redirect).toBe("error");
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;

  // Held text nested inside JSON schema enum array -> blocked, 0 sends.
  const cfg = makeBaseConfig();
  const heldSchemaPayload = {
    messages: [{ role: "user", content: "Clean prompt" }],
    response_format: {
      type: "json_schema",
      schema: {
        properties: {
          choice: {
            type: "string",
            enum: ["alpha", "private-ref 91234567890123"],
          },
        },
      },
    },
  };
  expect(scrubOutboundPayload(heldSchemaPayload).ok).toBe(false);
  expect(
    await sendExternalAi(
      cfg,
      { role: "extract", payload: heldSchemaPayload },
      mockFetch,
    ),
  ).toEqual({ ok: false, reason: "privacy_hold" });
  expect(called).toBe(0);

  // HTTP URL rejected.
  const httpUrl = "http://llm.example.invalid/v1/chat";
  const httpCfg: ExternalAiConfig = {
    enabled: true,
    llm: { url: httpUrl, model: "m", key: "k", roles: ["extract"] },
    consents: {
      extract: {
        role: "extract",
        url: httpUrl,
        model: "m",
        grantedAtMs: 1,
        consentKey: consentKey({ role: "extract", url: httpUrl, model: "m" }),
      },
    },
  };
  expect(
    await sendExternalAi(
      httpCfg,
      { role: "extract", payload: { q: "ok" } },
      mockFetch,
    ),
  ).toEqual({ ok: false, reason: "invalid_url" });

  // Oversized payload (> 256 KB) rejected.
  expect(
    await sendExternalAi(
      cfg,
      { role: "extract", payload: { q: "a".repeat(MAX_OUTBOUND_BYTES + 10) } },
      mockFetch,
    ),
  ).toEqual({ ok: false, reason: "payload_too_large" });
  expect(called).toBe(0);

  // Valid clean request goes through single egress function with redirect: "error".
  const okRes = await sendExternalAi(
    cfg,
    { role: "extract", payload: { q: "summarize release notes" } },
    mockFetch,
  );
  expect(okRes.ok).toBe(true);
  expect(called).toBe(1);

  // Worker config ignores SPIEGEL_TRAJECTORY_* completely.
  const workerCfg = readWorkerExternalConfig({
    SPIEGEL_TRAJECTORY_URL: "https://traj.example.invalid",
    SPIEGEL_TRAJECTORY_KEY: "secret",
  });
  expect(workerCfg.enabled).toBe(false);
  expect("trajectory" in workerCfg).toBe(false);
  expect(workerCfg.llm).toBeUndefined();
  expect(workerCfg.decision).toBeUndefined();
});
