import {
  can,
  check,
  ms,
  type MemoryView,
  type Principal,
  type Spiegel,
} from "@natsumeaurlia/spiegel-core";
import { encode, decode } from "./hindsight-codecs";
import { tags, tools } from "./hindsight-tools";
import type { ToolContext } from "./mcp";

type Action = "retain" | "sync_retain" | "update_document" | "update_memory";

/** All four operations use one versioned replacement path. Document names
 * remain stable. The returned memory ID belongs to a particular revision. */
export async function writeDocument(
  api: Spiegel,
  p: Principal,
  reader: Principal,
  bank: string,
  name: Action,
  args: unknown,
  ctx: ToolContext,
) {
  const scope = [bank];
  const patch =
    name === "update_memory" ? tools.update_memory.parse(args) : undefined;
  const edit =
    name === "update_document" ? tools.update_document.parse(args) : undefined;
  const write = !patch && !edit ? tools.retain.parse(args) : undefined;
  if (!write || write.document_id) check(can(p, "read"), "FORBIDDEN");
  const selected = patch
    ? await api.get(reader, Number(patch.memory_id))
    : null;
  if (patch)
    check(
      selected?.source_ref && selected.lifecycle === "current",
      "NOT_FOUND",
    );
  const ref = selected?.source_ref ?? edit?.document_id ?? write?.document_id;
  const document = ref ?? crypto.randomUUID();
  let replaces: MemoryView | undefined;
  if (ref) {
    const before = await api.list(reader, {
      scope,
      sourceType: "hindsight",
      sourceRef: document,
      lifecycle: "current",
      limit: 2,
    });
    check(before.items.length <= 1 && !before.next_cursor, "CONFLICT");
    const old = before.items[0];
    if (selected)
      check(
        old && old.id === selected.id && old.version === selected.version,
        "CONFLICT",
      );
    if (old) {
      // A matching document name alone never grants permission to edit.
      check(
        old.authority === "observed" &&
          old.proposed_by ===
            (p.kind === "owner" && ctx.isolateOwner ? p.ref + "/mcp" : p.ref) &&
          !old.pinned,
        "CONFLICT",
      );
      replaces = old;
    }
  }
  if (!write) {
    check(replaces, "NOT_FOUND");
    // Updating fields cannot remove a validity constraint or turn a
    // projection of a native document into an independent current fact.
    check(
      replaces.kind === "fact" &&
        replaces.source_ref === ref &&
        replaces.sources.some(
          (s) => s.type === "hindsight" && s.ref === ref && s.cited,
        ) &&
        replaces.privacy_state === "clean" &&
        replaces.expires_at == null &&
        replaces.valid_from == null &&
        replaces.valid_until == null,
      "CONFLICT",
    );
  }
  if (patch)
    check(
      [
        patch.text,
        patch.context,
        patch.occurred_start,
        patch.occurred_end,
        patch.mentioned_at,
      ].some((x) => x !== undefined),
    );
  const append = write?.update_mode === "append";
  const keep = !write || append;
  const body = write
    ? (append && replaces ? replaces.body + "\n" : "") + write.content
    : (patch?.text ?? replaces!.body);
  const context =
    write?.context ??
    patch?.context ??
    (keep ? replaces?.title : undefined) ??
    "general";
  let labels = write?.tags?.map(encode) ?? (keep ? replaces?.tags : undefined);
  if (edit) {
    check(
      edit.tags
        ? !edit.add_tags && !edit.remove_tags
        : !!(edit.add_tags || edit.remove_tags),
    );
    const remove = new Set(edit.remove_tags);
    const merged = edit.tags ?? [
      ...replaces!.tags.map(decode).filter((t) => !remove.has(t)),
      ...(edit.add_tags ?? []),
    ];
    labels = tags.parse([...new Set(merged)]).map(encode);
  }
  const header = write?.metadata
    ? "metadata: " + JSON.stringify(write.metadata)
    : undefined;
  check(!header || header.length <= 320);
  const previous = replaces?.context_header;
  const metadata =
    header ??
    (keep && previous?.startsWith("metadata: ") ? previous : undefined);
  const mentioned = write
    ? write.timestamp
    : (patch?.mentioned_at ?? replaces!.mentioned_at ?? undefined);
  const start = write
    ? write.timestamp
    : (patch?.occurred_start ?? replaces!.occurred_start ?? undefined);
  const end = write
    ? undefined
    : (patch?.occurred_end ?? replaces!.occurred_end ?? undefined);
  if (start != null && end != null) check(ms(start)! <= ms(end)!);
  if (
    replaces &&
    replaces.body === body &&
    replaces.title === context &&
    JSON.stringify(replaces.tags) === JSON.stringify(labels ?? []) &&
    (!metadata ? !previous?.startsWith("metadata: ") : previous === metadata) &&
    (mentioned === undefined || ms(mentioned) === replaces.mentioned_at) &&
    (write ||
      ((ms(start) ?? null) === replaces.occurred_start &&
        (ms(end) ?? null) === replaces.occurred_end))
  )
    return {
      status: "completed",
      unchanged: true,
      document_id: document,
      memory_id: String(replaces.id),
      memory_ids: [String(replaces.id)],
    };
  const auto = await ctx.autoApprove();
  const saved = await ctx.retain(
    { ...p, scopeKeys: scope },
    {
      scope: bank,
      body,
      title: context,
      contextHeader: metadata,
      kind: "fact",
      ...(!write || write.strategy === "exact"
        ? { chunk: "none" as const, extractFacts: false }
        : {}),
      tags: labels,
      mentionedAt: mentioned,
      occurred: start != null || end != null ? { start, end } : undefined,
      // An edit back to a previous value still creates a new revision.
      source: {
        ref: document,
        type: "hindsight",
        ...(replaces
          ? { version: "after:" + replaces.id + "." + replaces.version }
          : {}),
      },
      ...(replaces
        ? { supersedes: [{ id: replaces.id, version: replaces.version }] }
        : {}),
      ...(!auto ? { status: "proposed" } : {}),
    },
    auto,
  );
  const pending =
    saved.memories.some((m) => m.status !== "approved") ||
    saved.privacy_state === "held";
  const ids = saved.memories.map((m) => String(m.id));
  return {
    status: pending
      ? "pending_review"
      : name === "retain"
        ? "accepted"
        : "completed",
    message: pending ? "Waiting for review" : "Stored synchronously",
    memory_ids: ids,
    document_id: document,
    commit_id: saved.commit_id,
    privacy_state: saved.privacy_state,
    ...(ids.length === 1 ? { memory_id: ids[0] } : {}),
    ...(replaces ? { replaces: String(replaces.id) } : {}),
  };
}
