import {
  check,
  keys,
  type EventEnvelopeInput,
  type EventItemResult,
  type EventKind,
  type EventsResult,
  type Principal,
  type RetainInput,
  type Spiegel,
  type SpiegelDeps,
} from "@natsumeaurlia/spiegel-core";

export interface OidcPolicy {
  audience: string;
  repositoryId: string;
  defaultBranch?: string;
  allowedEvents?: readonly string[];
}

export interface OidcClaims {
  aud?: string | string[];
  repository_id?: string | number;
  workflow_ref?: string;
  event_name?: string;
  jti?: string;
  exp?: number;
}

export interface OidcCheckResult {
  ok: boolean;
  reason?: string;
  jti?: string;
  repositoryId?: string;
}

const DEFAULT_ALLOWED_EVENTS = new Set([
  "push",
  "schedule",
  "workflow_dispatch",
]);

/**
 * Verifies GitHub Actions OIDC claims before minting a short-lived event token.
 * Rejects PR workflows, mismatched audience/repo/branch, expired tokens, and replayed jti values.
 */
export function validateOidcClaims(
  claims: OidcClaims,
  policy: OidcPolicy,
  seenJti: Set<string>,
  nowSec: number,
): OidcCheckResult {
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(policy.audience)) {
    return { ok: false, reason: "invalid_audience" };
  }
  const repoId =
    claims.repository_id !== undefined ? String(claims.repository_id) : "";
  if (!repoId || repoId !== String(policy.repositoryId)) {
    return { ok: false, reason: "invalid_repository" };
  }
  const eventName = claims.event_name ?? "";
  const allowed = policy.allowedEvents
    ? new Set(policy.allowedEvents)
    : DEFAULT_ALLOWED_EVENTS;
  if (!allowed.has(eventName) || /pull_request/i.test(eventName)) {
    return { ok: false, reason: "disallowed_event" };
  }
  const defaultBranch = policy.defaultBranch ?? "main";
  const workflowRef = claims.workflow_ref ?? "";
  if (!workflowRef.endsWith(`@refs/heads/${defaultBranch}`)) {
    return { ok: false, reason: "non_default_branch" };
  }
  if (
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSec
  ) {
    return { ok: false, reason: "expired_token" };
  }
  if (
    !claims.jti ||
    typeof claims.jti !== "string" ||
    seenJti.has(claims.jti)
  ) {
    return { ok: false, reason: "replayed_or_missing_jti" };
  }
  seenJti.add(claims.jti);
  return { ok: true, jti: claims.jti, repositoryId: repoId };
}

const VALID_KINDS = new Set<EventKind>([
  "outcome.test",
  "outcome.review",
  "commit",
  "rename",
  "correction",
  "decision",
  "announcement",
  "verification",
]);

const FORBIDDEN_ATTESTATION_FIELDS = [
  "scope",
  "issuer",
  "label",
  "rank",
  "principal",
  "authority",
  "roleClaim",
  "ownerRef",
  "verifiedBy",
  "proposedBy",
  "status",
  "confirmPrivacy",
] as const;

const EXTERNAL_SOURCE_TYPES = new Set([
  "web",
  "issue",
  "pr",
  "comment",
  "email",
  "external",
]);

function eventBody(item: EventEnvelopeInput): string {
  if (typeof item.body === "string" && item.body.trim()) {
    return item.body.trim();
  }
  switch (item.kind) {
    case "outcome.test":
    case "outcome.review":
      return `${item.kind}: ${item.outcome ?? "neutral"} (recall=${item.recallId ?? ""})`;
    case "commit":
      return `commit ${item.commit ?? ""}: ${item.path ?? ""}`.trim();
    case "rename":
      return `rename ${item.oldPath ?? ""} -> ${item.newPath ?? ""}`.trim();
    case "verification":
      return `verification: ${item.path ?? item.title ?? "verified"}`;
    default:
      return item.title?.trim() ?? "";
  }
}

export async function handleEvents(
  api: Spiegel,
  deps: SpiegelDeps,
  p: Principal,
  rawBody: unknown,
): Promise<EventsResult> {
  const rawList = Array.isArray(rawBody)
    ? rawBody
    : rawBody &&
        typeof rawBody === "object" &&
        "events" in rawBody &&
        Array.isArray((rawBody as { events: unknown }).events)
      ? (rawBody as { events: unknown[] }).events
      : null;
  check(rawList && rawList.length >= 1 && rawList.length <= 50);
  const authorizedScopes = keys(p);
  check(authorizedScopes.length > 0, "FORBIDDEN");
  const targetScope = authorizedScopes[0];

  let terms: Awaited<ReturnType<SpiegelDeps["privacy"]["terms"]>>;
  try {
    terms = await deps.privacy.terms();
  } catch {
    terms = { names: [], privateTerms: [] };
  }

  const results: EventItemResult[] = [];
  for (let index = 0; index < rawList.length; index++) {
    const raw = rawList[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      results.push({ index, status: "rejected", reason: "invalid_item" });
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const spoofed = FORBIDDEN_ATTESTATION_FIELDS.find((f) => f in obj);
    if (spoofed) {
      results.push({
        index,
        status: "rejected",
        reason: `spoofed_${spoofed}`,
      });
      continue;
    }
    const item = obj as unknown as EventEnvelopeInput;
    if (!VALID_KINDS.has(item.kind)) {
      results.push({ index, status: "rejected", reason: "invalid_kind" });
      continue;
    }
    if (
      (item.kind === "outcome.test" || item.kind === "outcome.review") &&
      (typeof item.recallId !== "string" || !item.recallId.trim())
    ) {
      results.push({ index, status: "rejected", reason: "missing_recall_id" });
      continue;
    }
    const text = eventBody(item);
    if (!text) {
      results.push({ index, status: "rejected", reason: "empty_body" });
      continue;
    }

    // Fail-closed privacy scrub before persistence or external propagation.
    const fieldsToCheck = [
      text,
      item.title ?? "",
      item.path ?? "",
      item.oldPath ?? "",
      item.newPath ?? "",
      item.source?.ref ?? "",
    ];
    let held = false;
    try {
      for (const f of fieldsToCheck) {
        if (!f) continue;
        if (deps.privacy.redact(f, terms).state === "held") {
          held = true;
          break;
        }
      }
    } catch {
      held = true;
    }
    if (held) {
      results.push({ index, status: "held", reason: "privacy_hold" });
      continue;
    }

    const srcType = item.source?.type?.toLowerCase();
    const isExternal =
      srcType !== undefined && EXTERNAL_SOURCE_TYPES.has(srcType);

    const retainInput: RetainInput = {
      scope: targetScope,
      body: text,
      ...(item.title ? { title: item.title } : {}),
      ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),
      ...(item.occurredAt !== undefined
        ? { mentionedAt: String(item.occurredAt) }
        : {}),
      tags: [
        ...(item.tags ?? []),
        `event:${item.kind}`,
        ...(item.recallId ? [`recall:${item.recallId}`] : []),
      ],
      ...(item.kind === "commit" || item.kind === "rename"
        ? {
            kind: "observation",
            source: {
              ref:
                item.source?.ref ??
                (item.commit
                  ? `commit:${item.commit}`
                  : `event:${item.kind}:${index}`),
              type: "commit",
              ...(item.source?.version ? { version: item.source.version } : {}),
            },
          }
        : item.kind === "correction" && !isExternal
          ? {
              kind: "rule",
              ...(item.supersedes ? { supersedes: item.supersedes } : {}),
              ...(item.source?.ref
                ? {
                    source: {
                      ref: item.source.ref,
                      ...(item.source.type ? { type: item.source.type } : {}),
                      ...(item.source.version
                        ? { version: item.source.version }
                        : {}),
                    },
                  }
                : {}),
            }
          : {
              kind:
                item.kind === "decision" && !isExternal
                  ? "decision"
                  : "observation",
              ...(item.source?.ref
                ? {
                    source: {
                      ref: item.source.ref,
                      ...(item.source.type ? { type: item.source.type } : {}),
                      ...(item.source.version
                        ? { version: item.source.version }
                        : {}),
                    },
                  }
                : isExternal
                  ? {
                      source: {
                        ref: "external:event",
                        type: item.source?.type ?? "external",
                      },
                    }
                  : {}),
            }),
    };

    try {
      const saved = await api.retain(p, retainInput);
      if (saved.privacy_state === "held") {
        results.push({ index, status: "held", reason: "privacy_hold" });
      } else if (saved.created === 0) {
        results.push({
          index,
          status: "duplicate",
          id: saved.memories[0]?.id,
        });
      } else if (
        saved.injection_review ||
        saved.memories[0]?.status === "proposed"
      ) {
        results.push({
          index,
          status: "review",
          id: saved.memories[0]?.id,
          ...(saved.commit_id ? { commit_id: saved.commit_id } : {}),
        });
      } else {
        results.push({
          index,
          status: "stored",
          id: saved.memories[0]?.id,
          ...(saved.commit_id ? { commit_id: saved.commit_id } : {}),
        });
      }
    } catch (e) {
      const code = (e as Error).message;
      if (code === "CONFLICT") {
        results.push({ index, status: "conflict", reason: code });
      } else if (code === "PRIVACY_HOLD") {
        results.push({ index, status: "held", reason: code });
      } else {
        results.push({ index, status: "rejected", reason: code });
      }
    }
  }
  return { results };
}
