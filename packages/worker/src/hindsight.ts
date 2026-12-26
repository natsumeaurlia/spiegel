/** The memory-bank MCP dialect. A bank is exactly one existing Spiegel scope.
 * Narrow the principal before invoking any API, including tools taking just an id. */
import { z } from "zod";
import {
  validBank,
  query,
  knowledgeTool,
  tools,
  type Name,
  writes,
  type BankEndpoint,
} from "./hindsight-tools";
export { bankTools, bankEndpoint, type BankEndpoint } from "./hindsight-tools";
import { bankPage } from "./hindsight-pages";
import {
  can,
  check,
  keys,
  ms,
  readerTokens,
  type MemoryView,
  type Principal,
  type RecalledMemory,
  type Spiegel,
} from "@natsumeaurlia/spiegel-core";
import type { ToolContext } from "./mcp";

import {
  encode,
  decode,
  typeOf,
  filter,
  clip,
  matchesLabel,
} from "./hindsight-codecs";
import { knowledgeCall } from "./hindsight-knowledge";

const iso = (at: number | null) =>
  at === null ? null : new Date(at).toISOString();
function fact(m: MemoryView) {
  let metadata: unknown = null;
  if (
    m.sources.some((s) => s.type === "hindsight") &&
    m.context_header?.startsWith("metadata: ")
  ) {
    try {
      metadata = JSON.parse(m.context_header.slice(10));
    } catch {
      /* The redactor may have removed a field. */
    }
  }
  return {
    id: String(m.id),
    text: m.body,
    fact_type: typeOf(m),
    tags: m.tags.map(decode),
    occurred_start: iso(m.occurred_start),
    occurred_end: iso(m.occurred_end),
    mentioned_at: iso(m.mentioned_at ?? m.created_at),
    document_id: m.source_ref,
    chunk_id: String(m.id),
    metadata,
    version: m.version,
  };
}
function within<T>(items: T[], tokens: number, text: (item: T) => string): T[] {
  return items.filter((x) => {
    const cost = readerTokens(text(x));
    if (cost > tokens) return false;
    tokens -= cost;
    return true;
  });
}
function recalled(data: RecalledMemory[], a: z.infer<typeof tools.recall>) {
  const texts = new Map<string, string>();
  const floor = a.min_scores?.final;
  if (floor != null) data = data.filter((m) => m.score >= floor);
  if (a.prefer_observations)
    data = [...data].sort(
      (l, r) =>
        Number(typeOf(r) === "observation") -
        Number(typeOf(l) === "observation"),
    );
  if (a.rerank?.dedup) {
    const seen = new Set<string>();
    data = data.filter((m) => {
      const key = m.body.normalize("NFC").trim().replace(/\s+/gu, " ");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const selected = within(data, a.max_tokens ?? 4096, (m) => m.body);
  const results = selected.map((m) => {
    if (m.title && !texts.has(m.title))
      texts.set(m.title, "c" + (texts.size + 1));
    return {
      ...fact(m),
      context_ref: texts.get(m.title),
      scores: { final: m.score },
      conflicts: m.conflicts,
    };
  });
  const chunks = a.include_chunks
    ? Object.fromEntries(
        within(selected, a.max_chunk_tokens ?? 8192, (m) => m.body).map((m) => [
          String(m.id),
          { id: String(m.id), text: m.body, document_id: m.source_ref },
        ]),
      )
    : null;
  const entities = a.include_entities
    ? Object.fromEntries(
        within(
          selected.filter((m) => !!m.canonical_name),
          a.max_entity_tokens ?? 500,
          (m) => m.canonical_name!,
        ).map((m) => [
          m.canonical_name!,
          { name: m.canonical_name, aliases: m.aliases },
        ]),
      )
    : null;
  const sources = a.include_source_facts
    ? within(
        selected.flatMap((m) => m.supporting),
        a.max_source_facts_tokens ?? 4096,
        (m) => m.excerpt,
      )
    : [];
  return {
    results,
    contexts: Object.fromEntries(
      [...texts].map(([title, ref]) => [ref, title]),
    ),
    chunks,
    entities,
    source_facts: a.include_source_facts
      ? Object.fromEntries(
          sources.map((s) => [
            String(s.id),
            { id: String(s.id), text: s.excerpt },
          ]),
        )
      : null,
  };
}

function reader(p: Principal, bank: string): Principal {
  // Management views can show held text for review. Never use those views for an agent.
  return {
    ...p,
    kind: p.kind === "owner" ? "member" : p.kind,
    grants: ["read"],
    scopeKeys: [bank],
  };
}
const usable = (m: MemoryView | null): m is MemoryView =>
  !!m &&
  m.status === "approved" &&
  m.privacy_state !== "held" &&
  m.lifecycle === "current" &&
  (m.valid_from == null || m.valid_from <= Date.now()) &&
  (m.valid_until == null || m.valid_until > Date.now());
const size = (b?: string) => (b === "low" ? 8 : b === "mid" ? 16 : 32);
const bankInfo = (bank_id: string) => ({ bank_id, name: bank_id });
export async function bankCall(
  api: Spiegel,
  p: Principal,
  ep: BankEndpoint,
  key: string,
  input: unknown,
  ctx: ToolContext,
) {
  check(Object.hasOwn(tools, key), "UNSUPPORTED");
  const name = key as Name;
  check(!ep.bank || knowledgeTool(name) === !!ep.knowledge, "UNSUPPORTED");
  check(can(p, writes(name) ? "write" : "read"), "FORBIDDEN");
  const values = z.record(z.string(), z.unknown()).parse(input);
  const { bank_id, ...args } = Object.fromEntries(
    Object.entries(values).filter(([, v]) => v != null),
  );
  const allowed = keys(p);
  if (name === "list_banks" || name === "list_knowledge_banks") {
    check(ep.bank === undefined && bank_id === undefined, "FORBIDDEN");
    const a = tools.list_banks.parse(args);
    const banks = allowed.filter((x) => !a.query || x.includes(a.query));
    const off = a.offset ?? 0;
    return {
      banks: banks.slice(off, off + (a.limit ?? 100)).map(bankInfo),
      total: banks.length,
    };
  }
  const bank = validBank.parse(bank_id ?? ep.bank ?? ep.defaultBank);
  check((!ep.bank || ep.bank === bank) && allowed.includes(bank), "FORBIDDEN");
  const scope = [bank],
    r = reader(p, bank);
  if (knowledgeTool(name))
    return knowledgeCall(
      api,
      { ...p, scopeKeys: scope },
      bank,
      name,
      args,
      ctx,
    );
  switch (name) {
    case "get_bank":
      tools.get_bank.parse(args);
      return bankInfo(bank);
    case "retain":
    case "sync_retain": {
      const a = tools.retain.parse(args);
      const auto = await ctx.autoApprove();
      const document = a.document_id ?? crypto.randomUUID();
      const header = a.metadata
        ? "metadata: " + JSON.stringify(a.metadata)
        : undefined;
      check(!header || header.length <= 320);
      let body = a.content;
      let replaces: MemoryView | undefined;
      if (a.document_id) {
        check(can(p, "read"), "FORBIDDEN");
        const before = await api.list(r, {
          scope,
          sourceType: "hindsight",
          sourceRef: document,
          lifecycle: "current",
          limit: 2,
        });
        check(before.items.length <= 1 && !before.next_cursor, "CONFLICT");
        const old = before.items[0];
        if (old) {
          // A document name is not permission to replace a different writer's memory.
          check(
            old.authority === "observed" &&
              old.proposed_by ===
                (p.kind === "owner" && ctx.isolateOwner
                  ? p.ref + "/mcp"
                  : p.ref) &&
              !old.pinned,
            "CONFLICT",
          );
          if (a.update_mode === "append") body = old.body + "\n" + body;
          replaces = old;
        }
      }
      const labels =
        a.tags?.map(encode) ??
        (a.update_mode === "append" ? replaces?.tags : undefined);
      const context =
        a.context ??
        (a.update_mode === "append" ? replaces?.title : undefined) ??
        "general";
      const metadata =
        header ??
        (a.update_mode === "append"
          ? (replaces?.context_header ?? undefined)
          : undefined);
      if (
        replaces &&
        replaces.body === body &&
        replaces.title === context &&
        JSON.stringify(replaces.tags) === JSON.stringify(labels ?? []) &&
        (!metadata
          ? !replaces.context_header?.startsWith("metadata: ")
          : replaces.context_header === metadata) &&
        (a.timestamp === undefined || ms(a.timestamp) === replaces.mentioned_at)
      )
        return {
          status: "completed",
          memory_ids: [String(replaces.id)],
          unchanged: true,
          document_id: document,
        };
      const saved = await ctx.retain(
        { ...p, scopeKeys: scope },
        {
          scope: bank,
          body,
          title: context,
          contextHeader: metadata,
          kind: "fact",
          tags: labels,
          mentionedAt: a.timestamp,
          occurred: a.timestamp ? { start: a.timestamp } : undefined,
          // A -> B -> A is a fresh edit. Include the replaced version in
          // deduplication so the last A does not reuse the already hidden A.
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
      return {
        status: pending
          ? "pending_review"
          : name === "retain"
            ? "accepted"
            : "completed",
        message: pending ? "Waiting for review" : "Stored synchronously",
        memory_ids: saved.memories.map((m) => String(m.id)),
        document_id: document,
        commit_id: saved.commit_id,
        privacy_state: saved.privacy_state,
      };
    }
    case "recall": {
      const a = tools.recall.parse(args),
        f = filter(a);
      const thresholds = a.min_scores;
      const result = await api.recall(r, {
        query: a.query,
        ...(a.temporal_window ? { temporalWindow: a.temporal_window } : {}),
        ...(thresholds
          ? {
              minScores: {
                keyword: thresholds.keyword ?? undefined,
                semantic: thresholds.semantic ?? undefined,
                reranker: thresholds.reranker ?? undefined,
              },
            }
          : {}),
        ...(a.rerank?.prune ? { evidencePolicy: "answer" } : {}),
        ...(a.rerank?.dedup === false ? { dedupe: "none" } : {}),
        scope,
        limit: size(a.budget),
        filter: f,
        referenceTime: a.query_timestamp,
        maxTokens: Math.max(a.max_tokens ?? 4096, 500),
        fill: false,
        frame: false,
        standing: false,
        timeline: false,
        history: !f && !thresholds,
        rerank: a.budget === "low" ? "off" : "auto",
      });
      const facts = recalled(result.memories, a);
      return {
        ...facts,
        ...(result.history ? { history: result.history } : {}),
        ...(result.history_omitted
          ? { history_omitted: result.history_omitted }
          : {}),
        status: facts.results.length
          ? (result.status ?? "grounded")
          : "abstained",
        degraded: result.degraded,
      };
    }
    case "reflect": {
      const a = tools.reflect.parse(args),
        f = filter(a);
      const question = query.parse(
        a.context ? a.query + "\n" + a.context : a.query,
      );
      const result = await api.reflect(r, {
        query: question,
        scope,
        limit: size(a.budget ?? "low"),
        maxTokens: Math.max(a.max_tokens ?? 4096, 500),
        filter: f,
        synthesize: true,
        includeProfile: false,
        // Even the default low budget must be able to cover a pair of questions.
        maxSubqueries: a.budget === "high" ? 3 : 2,
        standing: false,
        history: !f,
        timeline: !f,
      });
      const text =
        result.synthesis ??
        result.memories.map((m) => "[m" + m.id + "] " + m.body).join("\n");
      return {
        text: clip(text, a.max_tokens ?? 4096),
        synthesized: !!result.synthesis,
        ...(a.include_based_on
          ? { based_on: { memories: result.memories.map(fact) } }
          : {}),
        ...(a.include_trace
          ? {
              trace: {
                subqueries: result.subqueries,
                degraded: result.degraded,
              },
            }
          : {}),
        status: result.status,
        missing_aspects: result.missing_aspects,
        parts: result.parts,
        history: result.history,
      };
    }
    case "get_memory": {
      const m = await api.get(
        r,
        Number(tools.get_memory.parse(args).memory_id),
      );
      check(usable(m), "NOT_FOUND");
      return { ...fact(m), context: m.title };
    }
    case "list_documents":
    case "list_memories": {
      const docs = name === "list_documents";
      const a: z.infer<typeof tools.list_memories> = docs
          ? tools.list_documents.parse(args)
          : tools.list_memories.parse(args),
        offset = a.offset ?? 0,
        limit = a.limit ?? 100;
      const match = docs
        ? undefined
        : filter({ ...a, types: a.type ? [a.type] : undefined });
      const items: MemoryView[] = [];
      let cursor: string | undefined;
      // Bound scans even when an offset is given. Never report a partial page as complete.
      let skipped = 0;
      for (let page = 0; page < 8; page++) {
        const next = await api.list(r, {
          scope,
          limit: 200,
          contains: a.q,
          ...(docs ? { sourceType: "hindsight", currentOnly: true } : {}),
          lifecycle: "current",
          filter: match,
          cursor,
        });
        for (const m of next.items)
          if (usable(m)) {
            if (skipped < offset) skipped++;
            else if (items.length <= limit) items.push(m);
          }
        cursor = next.next_cursor ?? undefined;
        if (!cursor || items.length > limit) break;
      }
      check(!cursor || items.length > limit, "TOO_LARGE");
      return {
        items: items.slice(0, limit).map((m) =>
          docs
            ? {
                id: m.source_ref,
                document_id: m.source_ref,
                created_at: iso(m.created_at),
                updated_at: iso(m.updated_at),
                metadata: fact(m).metadata,
                tags: m.tags.map(decode),
              }
            : fact(m),
        ),
        // Include one lookahead so a client can keep paging without reading
        // the entire bank to produce a count.
        total: skipped + items.length,
        total_is_estimate: items.length > limit,
        offset,
        limit,
        has_more: items.length > limit,
      };
    }
    case "create_page":
    case "get_page":
    case "search_pages":
    case "get_page_tree":
    case "list_mental_models":
    case "search_mental_models":
    case "get_mental_model":
      return bankPage(api, p, r, bank, name, args, ctx);
    case "get_document": {
      const a = tools.get_document.parse(args);
      // A native file and a bank document can share the same reference.
      // Prefer the bank document and keep the namespaces separate.
      const find = (sourceType?: string) =>
        api.list(r, {
          scope,
          sourceRef: a.document_id,
          sourceType,
          lifecycle: "current",
          currentOnly: true,
          limit: 100,
        });
      const stored = await find("hindsight");
      const page = stored.items.length ? stored : await find();
      const docs = page.items
        .filter(usable)
        .sort((l, r) => (l.source_seq ?? 0) - (r.source_seq ?? 0));
      check(docs.length, "NOT_FOUND");
      const sourceTypes = new Set(
        docs.flatMap((m) =>
          m.sources.filter((s) => s.ref === a.document_id).map((s) => s.type),
        ),
      );
      check(sourceTypes.size <= 1, "CONFLICT");
      return {
        id: a.document_id,
        original_text: docs.map((m) => m.body).join("\n"),
        memories: docs.map(fact),
        truncated: !!page.next_cursor,
      };
    }
    case "list_tags": {
      const a = tools.list_tags.parse(args);
      const all = await api.tags(r, { limit: 200 });
      const items = all
        .map((t) => ({ tag: decode(t.key + ":" + t.display), count: t.count }))
        .filter((t) => matchesLabel(t.tag, a.q));
      const start = a.offset ?? 0;
      return {
        items: items.slice(start, start + (a.limit ?? 100)),
        total: items.length,
        truncated: all.length === 200,
      };
    }
    case "list_sessions": {
      const a = tools.list_sessions.parse(args);
      const list = await api.sessions.list(r, {
        scope,
        cursor: a.cursor,
        limit: a.limit ?? 50,
      });
      const items = list.items
        .filter(
          (m) =>
            m.lastActivityAt >= (ms(a.start_date) ?? 0) &&
            m.lastActivityAt <= (ms(a.end_date) ?? Infinity),
        )
        .map((m) => ({
          session_id: m.sessionId,
          title: m.title,
          last_activity_at: iso(m.lastActivityAt),
          turn_count: m.lastSeq,
        }));
      return { items, next_cursor: list.nextCursor };
    }
    case "search_sessions": {
      const a = tools.search_sessions.parse(args);
      const hits = [];
      for (const sessionId of a.session_ids ?? [undefined]) {
        const result = await api.sessions.search(r, {
          scope,
          sessionId,
          query: a.query,
          role: a.role,
          limit: a.limit ?? 25,
          after: a.start_date,
          before: a.end_date,
          contextTurns: 1,
        });
        hits.push(
          ...result.hits.map((h) => ({ ...h, session_id: h.sessionId })),
        );
      }
      return {
        hits: hits.sort((a, b) => b.score - a.score).slice(0, a.limit ?? 25),
        untrusted: true,
      };
    }
    case "get_session": {
      const a = tools.get_session.parse(args),
        start = a.from_seq ?? 1;
      check(!a.to_seq || a.to_seq >= start);
      const session = await api.sessions.get(r, a.session_id, {
        scope,
        afterSeq: start - 1,
        limit: Math.min(a.limit ?? 60, (a.to_seq ?? Infinity) - start + 1),
      });
      check(session, "NOT_FOUND");
      let room = 32768;
      const turns = session.turns.flatMap((t) => {
        if (room <= 0) return [];
        const text = t.toolOutput || t.content,
          content = text.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
        room -= content.length;
        return [
          {
            seq: t.seq,
            role: t.role,
            content,
            created_at: iso(t.createdAt),
            truncated: content.length < text.length,
          },
        ];
      });
      return {
        session_id: a.session_id,
        turns,
        more:
          turns.length < session.turns.length ||
          (session.nextAfterSeq !== null &&
            (!a.to_seq || session.nextAfterSeq < a.to_seq)),
        untrusted: true,
      };
    }
  }
}
