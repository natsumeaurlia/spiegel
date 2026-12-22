import { redactText, type PrivacyTerms } from "@natsumeaurlia/spiegel-core";

export type ExternalAiRole =
  "extract" | "reflect" | "dream" | "decision" | "rerank";

export interface ExternalConsent {
  role: ExternalAiRole;
  url: string;
  model: string;
  grantedAtMs: number;
  consentKey: string;
}

export interface ExternalAiConfig {
  /** Strictly OFF unless explicitly enabled by the owner. */
  enabled: boolean;
  llm?: {
    url: string;
    model: string;
    key: string;
    roles: ExternalAiRole[];
  };
  decision?: {
    url: string;
    model: string;
    key: string;
    dialect: string;
  };
  consents: Partial<Record<ExternalAiRole, ExternalConsent>>;
}

export interface ExternalAiRequest {
  role: ExternalAiRole;
  payload: unknown;
  privacyTerms?: PrivacyTerms;
}

export type ExternalAiResult =
  | {
      ok: true;
      status: number;
      body: unknown;
      consentKey: string;
    }
  | {
      ok: false;
      reason:
        | "disabled"
        | "role_not_configured"
        | "consent_missing_or_stale"
        | "invalid_url"
        | "payload_too_large"
        | "privacy_hold"
        | "network_error"
        | "http_error";
      status?: number;
    };

export const MAX_OUTBOUND_BYTES = 262_144;

const ROLE_TIMEOUT_MS: Record<ExternalAiRole, number> = {
  extract: 25_000,
  reflect: 25_000,
  dream: 25_000,
  decision: 12_000,
  rerank: 800,
};

export function consentKey(input: {
  role: ExternalAiRole;
  url: string;
  model: string;
}): string {
  return `${input.role}|${input.url.trim()}|${input.model.trim()}`;
}

/**
 * Reads external AI settings for Worker egress.
 * Intentionally ignores SPIEGEL_TRAJECTORY_* (CLI/CI-only per B1 §3.6).
 */
export function readWorkerExternalConfig(
  env: Record<string, string | undefined>,
  consents: Partial<Record<ExternalAiRole, ExternalConsent>> = {},
): ExternalAiConfig {
  const roles = (env.SPIEGEL_LLM_ROLES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is ExternalAiRole =>
      ["extract", "reflect", "dream"].includes(s),
    );
  const llm =
    env.SPIEGEL_LLM_URL && env.SPIEGEL_LLM_MODEL && env.SPIEGEL_LLM_KEY
      ? {
          url: env.SPIEGEL_LLM_URL,
          model: env.SPIEGEL_LLM_MODEL,
          key: env.SPIEGEL_LLM_KEY,
          roles,
        }
      : undefined;
  const decision =
    env.SPIEGEL_DECISION_URL &&
    env.SPIEGEL_DECISION_MODEL &&
    env.SPIEGEL_DECISION_KEY &&
    env.SPIEGEL_DECISION_DIALECT
      ? {
          url: env.SPIEGEL_DECISION_URL,
          model: env.SPIEGEL_DECISION_MODEL,
          key: env.SPIEGEL_DECISION_KEY,
          dialect: env.SPIEGEL_DECISION_DIALECT,
        }
      : undefined;
  return {
    enabled: false,
    ...(llm ? { llm } : {}),
    ...(decision ? { decision } : {}),
    consents,
  };
}

function validateHttpsUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Recursively scrubs EVERY string in an outbound payload, including nested schema
 * descriptions and enum arrays. If ANY single string triggers `held`, the entire call is blocked.
 */
export function scrubOutboundPayload(
  value: unknown,
  terms: PrivacyTerms = { names: [], privateTerms: [] },
): { ok: true; value: unknown } | { ok: false; reason: "privacy_hold" } {
  if (typeof value === "string") {
    const r = redactText(value, {
      members: terms.names,
      private: terms.privateTerms,
    });
    if (r.state === "held") return { ok: false, reason: "privacy_hold" };
    return { ok: true, value: r.text };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const s = scrubOutboundPayload(item, terms);
      if (!s.ok) return s;
      out.push(s.value);
    }
    return { ok: true, value: out };
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const sk = scrubOutboundPayload(k, terms);
      if (!sk.ok) return sk;
      const sv = scrubOutboundPayload(v, terms);
      if (!sv.ok) return sv;
      out[sk.value as string] = sv.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
}

/**
 * Single external-AI egress function for Worker traffic.
 * Enforces default OFF, role+url+model-bound consent, HTTPS-only, redirect: "error",
 * 256 KB request limit, per-role timeout, and zero held-text transmission with no vendor fallback.
 */
export async function sendExternalAi(
  cfg: ExternalAiConfig,
  req: ExternalAiRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<ExternalAiResult> {
  if (!cfg.enabled) {
    return { ok: false, reason: "disabled" };
  }
  const target =
    req.role === "decision"
      ? cfg.decision
      : req.role === "extract" || req.role === "reflect" || req.role === "dream"
        ? cfg.llm && cfg.llm.roles.includes(req.role)
          ? cfg.llm
          : undefined
        : undefined;
  if (!target) {
    return { ok: false, reason: "role_not_configured" };
  }
  const expectedKey = consentKey({
    role: req.role,
    url: target.url,
    model: target.model,
  });
  const storedConsent = cfg.consents[req.role];
  if (
    !storedConsent ||
    storedConsent.role !== req.role ||
    storedConsent.url !== target.url ||
    storedConsent.model !== target.model ||
    storedConsent.consentKey !== expectedKey
  ) {
    return { ok: false, reason: "consent_missing_or_stale" };
  }
  const safeUrl = validateHttpsUrl(target.url);
  if (!safeUrl) {
    return { ok: false, reason: "invalid_url" };
  }
  const encoder = new TextEncoder();
  const rawSerialized = JSON.stringify(req.payload);
  if (encoder.encode(rawSerialized).byteLength > MAX_OUTBOUND_BYTES) {
    return { ok: false, reason: "payload_too_large" };
  }
  const scrubbed = scrubOutboundPayload(req.payload, req.privacyTerms);
  if (!scrubbed.ok) {
    return { ok: false, reason: "privacy_hold" };
  }
  const serialized = JSON.stringify(scrubbed.value);
  if (encoder.encode(serialized).byteLength > MAX_OUTBOUND_BYTES) {
    return { ok: false, reason: "payload_too_large" };
  }
  try {
    const res = await fetchImpl(safeUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.key}`,
        "Content-Type": "application/json",
      },
      body: serialized,
      redirect: "error",
      signal: AbortSignal.timeout(ROLE_TIMEOUT_MS[req.role]),
    });
    if (!res.ok) {
      return { ok: false, reason: "http_error", status: res.status };
    }
    const body = await res.json();
    return { ok: true, status: res.status, body, consentKey: expectedKey };
  } catch {
    return { ok: false, reason: "network_error" };
  }
}
