/** A knowledge bank exposes the published Markdown of one scope. Searching
 * it never runs a saved question or reads conversation, draft or model text. */
import {
  check,
  parseWikiNote,
  wikiPath,
  wikiBody,
  queryTerms,
  readerTokens,
  type Principal,
  type Spiegel,
  type MemoryView,
} from "@natsumeaurlia/spiegel-core";
import type { ToolContext } from "./mcp";
import { tools, type KnowledgeTool } from "./hindsight-tools";
import { matchesLabel, filter, clip } from "./hindsight-codecs";
import { draftWiki, readWiki, wikiBatch } from "./wiki";

type Note = MemoryView & { source_ref: string };
const fold = (s: string) => s.normalize("NFKC").toLowerCase();
const iso = (ms: number) => new Date(ms).toISOString();
const label = (tag: string) => "wiki:" + tag.replace(/^#/, "");
function passages(markdown: string) {
  const result: string[] = [];
  for (let i = 0; i < markdown.length;) {
    let end = Math.min(i + 1200, markdown.length);
    if (end < markdown.length) {
      const nl = markdown.lastIndexOf("\n", end - 1);
      if (nl > i + 500) end = nl + 1;
      if (/[\uD800-\uDBFF]/.test(markdown[end - 1])) end--;
    }
    result.push(markdown.slice(i, end));
    i = end;
  }
  return result;
}
const url = (bank: string, id: number) =>
  "/api/wiki/" + id + "?scope=" + encodeURIComponent(bank);
function info(m: Note, bank: string, chunks: string[]) {
  const note = parseWikiNote(m.source_ref, m.body);
  return {
    document_id: m.source_ref,
    filename: m.source_ref,
    name: note.title,
    content_type: "text/markdown",
    media_type: "text",
    size_bytes: new TextEncoder().encode(m.body).length,
    status: "ready",
    error: null,
    passage_count: chunks.length,
    tags: note.tags,
    created_at: iso(m.created_at),
    updated_at: iso(m.updated_at),
    version: m.version,
    document_url: url(bank, m.id),
    has_original: true,
  };
}

function withLabels(text: string, path: string, tags: string[] = []) {
  const md = parseWikiNote(path, text);
  const add = [
    ...new Set(
      tags.map((t) => t.replace(/^#/, "")).filter((t) => !md.tags.includes(t)),
    ),
  ];
  if (!add.length) return text;
  check(
    add.length + md.tags.length <= 64 &&
      add.every((t) => !!t.trim() && !/[\n\r]/u.test(t)),
  );
  // Preserve all existing frontmatter and avoid duplicate keys. The parser
  // recognizes both common spellings, including block lists.
  const { head, text: body } = wikiBody(text);
  const field = /^tags:/im.test(head) ? "tag" : "tags";
  check(field !== "tag" || !/^tag:/im.test(head), "CONFLICT");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines =
    field +
    ":" +
    eol +
    add.map((t) => "  - " + JSON.stringify(t)).join(eol) +
    eol;
  if (body === text) {
    const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
    return bom + "---" + eol + lines + "---" + eol + text.slice(bom.length);
  }
  return text.replace(/^(\ufeff?---[ \t]*\r?\n)/u, (prefix) => prefix + lines);
}

type Match = {
  id: number;
  version: number;
  score: number;
  index: number;
  pos: number;
  path: string;
  tags: string[];
};
function rank(query: string, enableReranking: boolean) {
  const q = fold(query);
  const t = queryTerms(q);
  const terms = [...new Set([q, ...t.body, ...t.ident])]
    .filter((x) => x.length >= 2 || x === q)
    .slice(0, 32);
  // Cap the scan and keep offsets rather than a second copy of all the text.
  return (m: Note, meta: ReturnType<typeof info>, chunks: string[]) => {
    const title = fold(meta.name + " " + m.source_ref);
    const relevant: Match[] = [];
    for (const [index, chunk] of chunks.entries()) {
      const s = fold(chunk);
      let score = 0,
        pos = -1;
      for (const word of terms) {
        const at = s.indexOf(word);
        if (at >= 0) {
          score += word === q ? 5 : 1;
          if (pos < 0) pos = at;
        }
        if (
          enableReranking &&
          title.includes(word) &&
          (at >= 0 || index === 0)
        ) {
          score += word === q ? 3 : 0.75;
        }
      }
      if (score > 0)
        relevant.push({
          score,
          index,
          pos: Math.max(pos, 0),
          id: m.id,
          version: m.version,
          path: m.source_ref,
          tags: meta.tags,
        });
    }
    return relevant
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, 2);
  };
}

// Preserve text near the match even when a reader asks for a small budget.
function excerpt(chunk: string, pos: number, left: number) {
  if (readerTokens(chunk) <= left) return chunk;
  let start = Math.max(0, Math.min(pos, chunk.length) - Math.floor(left / 3));
  if (/[\uDC00-\uDFFF]/u.test(chunk[start])) start--;
  return clip(chunk.slice(start), left);
}
export async function knowledgeCall(
  api: Spiegel,
  p: Principal,
  bank: string,
  name: Exclude<KnowledgeTool, "list_knowledge_banks">,
  args: unknown,
  ctx: ToolContext,
) {
  const find = async (path: string) => {
    const items = (await wikiBatch(api, p, bank, undefined, undefined, path))
      .items;
    check(items.length <= 1, "CONFLICT");
    return items[0] as Note | undefined;
  };
  if (name === "get_knowledge_document") {
    const { document_id } = tools.get_knowledge_document.parse(args);
    const m = await find(wikiPath(document_id));
    check(m, "NOT_FOUND");
    const chunks = passages(m.body);
    return {
      ...info(m, bank, chunks),
      untrusted: true,
      passages: chunks.map((text, index) => ({
        text,
        index,
        media_type: "text",
      })),
    };
  }
  if (name === "ingest_knowledge_text") {
    const a = tools.ingest_knowledge_text.parse(args);
    const path = wikiPath(
      a.document_id ?? a.filename ?? crypto.randomUUID() + ".md",
    );
    const markdown = withLabels(a.text, path, a.tags);
    const prior = await find(path);
    if (prior?.body === markdown)
      return {
        status: "ready",
        document_ids: [],
        unchanged_document_ids: [path],
      };
    const draft = await draftWiki(api, p, ctx, {
      scope: bank,
      path,
      markdown,
      ...(prior ? { id: prior.id, version: prior.version } : {}),
    });
    return { ...draft, document_ids: [path], unchanged_document_ids: [] };
  }
  const search =
    name === "search_knowledge_bank"
      ? tools.search_knowledge_bank.parse(args)
      : undefined;
  const list =
    name === "list_knowledge_documents"
      ? tools.list_knowledge_documents.parse(args)
      : undefined;
  const tags =
    name === "list_knowledge_tags"
      ? tools.list_knowledge_tags.parse(args)
      : undefined;
  if (name === "get_knowledge_bank") tools.get_knowledge_bank.parse(args);
  if (
    list &&
    ((list.status && list.status !== "ready") ||
      (list.media_type && list.media_type !== "text"))
  )
    return { documents: [], total: 0 };
  if (search?.media_types?.length && !search.media_types.includes("text"))
    return { results: [] };
  const conditions = search
    ? filter(search, label)
    : list?.tags?.length
      ? filter({ tags: list.tags, tags_match: "all_strict" }, label)
      : undefined;
  const select = search?.document_ids?.length
    ? new Set(search.document_ids.map(wikiPath))
    : undefined;
  const match = search
    ? rank(search.query, search.enable_reranking !== false)
    : undefined;
  const documents: ReturnType<typeof info>[] = [],
    hits: Match[] = [];
  const counts = new Map<string, number>();
  let cursor: string | undefined,
    passageCount = 0,
    total = 0,
    latest = 0;
  const seen = new Set<number>();
  for (let page = 0; page < 10; page++) {
    const batch = await wikiBatch(
      api,
      p,
      bank,
      cursor,
      undefined,
      undefined,
      conditions,
    );
    for (const m of batch.items) {
      if (seen.has(m.id) || (select && !select.has(m.source_ref))) continue;
      seen.add(m.id);
      if (
        list?.q &&
        !fold(m.source_ref + "\n" + m.title + "\n" + m.body).includes(
          fold(list.q),
        )
      )
        continue;
      const chunks = passages(m.body);
      total++;
      passageCount += chunks.length;
      latest = Math.max(latest, m.updated_at);
      if (!list && !tags && !match) continue;
      const meta = info(m, bank, chunks);
      if (list) documents.push(meta);
      if (tags)
        for (const t of meta.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
      if (match) hits.push(...match(m, meta, chunks));
    }
    cursor = batch.next_cursor ?? undefined;
    if (!cursor) break;
  }
  const marker = { truncated: !!cursor, total_is_estimate: !!cursor };
  if (list) {
    const offset = list.offset ?? 0;
    return {
      documents: documents.slice(offset, offset + (list.limit ?? 50)),
      total,
      ...marker,
    };
  }
  if (tags) {
    const offset = tags.offset ?? 0,
      limit = tags.limit ?? 100;
    const items = [...counts]
      .filter(([tag]) => matchesLabel(tag, tags.q))
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      limit,
      offset,
      ...marker,
    };
  }
  if (!search)
    return {
      bank_id: bank,
      created_at: null,
      document_count: total,
      passage_count: passageCount,
      ready_count: total,
      pending_count: 0,
      failed_count: 0,
      documents_by_media_type: { text: total },
      last_document_at: latest ? iso(latest) : null,
      ...marker,
    };
  const limit =
    search.budget === "low" ? 6 : search.budget === "high" ? 18 : 12;
  let left = search.max_tokens ?? 4096;
  const results = [];
  const current = new Map<number, string[]>();
  for (const hit of hits
    .sort((a, b) => b.score - a.score || b.id - a.id || a.index - b.index)
    .slice(0, limit)) {
    if (!left) break;
    if (!current.has(hit.id)) {
      const note = await readWiki(api, p, bank, hit.id);
      check(note.version === hit.version && note.path === hit.path, "CONFLICT");
      current.set(hit.id, passages(note.markdown));
    }
    const chunk = current.get(hit.id)![hit.index];
    const text = excerpt(chunk, hit.pos, left);
    if (!text) continue;
    left -= readerTokens(text);
    results.push({
      text,
      index: hit.index,
      media_type: "text",
      tags: hit.tags,
      version: hit.version,
      document_id: hit.path,
      filename: hit.path,
      document_url: url(bank, hit.id),
      clipped: text !== chunk,
    });
  }
  return { results, untrusted: true, search_mode: "local_text", ...marker };
}
