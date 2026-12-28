import { z } from "zod";
import {
  can,
  check,
  keys,
  normTag,
  parseWikiNote,
  wikiPath,
  WIKI_LIMIT,
  hash,
  type Principal,
  type Spiegel,
  type WikiPage,
  type MemoryView,
  type TagFilter,
} from "@natsumeaurlia/spiegel-core";

import type { ToolContext } from "./mcp";
import { tags, tagMatch } from "./hindsight-tools";
import { filter as sourceFilter } from "./hindsight-codecs";
const scopeKey = z.string().min(1).max(64);
const query = z.string().trim().min(1).max(1024);
const pageId = z.int().min(1);
const save = z.strictObject({
  scope: scopeKey,
  path: z.string(),
  markdown: z.string().min(1).max(WIKI_LIMIT),
  id: pageId.optional(),
  version: pageId.optional(),
});
/** Public MCP input shapes. Wiki authorization, path checks and optimistic
 * concurrency are evaluated after parsing and require the actual store. */
export const pageInputs = {
  list_pages: z.strictObject({
    scope: scopeKey,
    cursor: z.string().max(80).optional(),
    query: z.string().max(1024).optional(),
  }),
  get_page: z.strictObject({ scope: scopeKey, id: pageId }),
  draft_page: save.extend({ path: z.string().min(1).max(480) }),
};
const compile = z.strictObject({
  scope: scopeKey,
  query,
  synthesize: z.boolean().optional(),
  page_id: pageId.optional(),
  version: pageId.optional(),
});

function readingOptions(note: ReturnType<typeof parseWikiNote>) {
  if (!note.query) return {};
  query.parse(note.query);
  const maxTokens = z.int().min(256).max(8192).optional().parse(note.maxTokens);
  const labels = tags.min(1).optional().parse(note.sourceTags);
  check(!note.sourceMatch || !!labels);
  const match = tagMatch.optional().parse(note.sourceMatch);
  const filter = labels
    ? sourceFilter({ tags: labels, tags_match: match ?? "all_strict" })
    : undefined;
  return { maxTokens, filter };
}

function scoped(p: Principal, scope: string): Principal {
  check(can(p, "read") && keys(p).includes(scopeKey.parse(scope)), "FORBIDDEN");
  // A dashboard owner can separately review held material. It must never enter the wiki.
  return {
    ...p,
    kind: p.kind === "owner" ? "member" : p.kind,
    scopeKeys: [scope],
    grants: ["read"],
  };
}
function isPage(
  m: MemoryView | null,
): m is MemoryView & { source_ref: string } {
  return (
    !!m &&
    m.status === "approved" &&
    m.authority === "stated" &&
    m.privacy_state !== "held" &&
    (m.lifecycle === "current" || m.lifecycle === "open_question") &&
    (m.valid_from == null || m.valid_from <= Date.now()) &&
    (m.valid_until == null || m.valid_until > Date.now()) &&
    !!m.source_ref &&
    m.sources.some((s) => s.type === "wiki" && s.ref === m.source_ref)
  );
}
const metadata = (m: MemoryView & { source_ref: string }): WikiPage => ({
  id: m.id,
  version: m.version,
  updated_at: m.updated_at,
  ...parseWikiNote(m.source_ref, m.body),
});
export async function wikiBatch(
  api: Spiegel,
  p: Principal,
  scope: string,
  cursor?: string,
  contains?: string,
  sourceRef?: string,
  filter?: TagFilter,
) {
  const result = await api.list(scoped(p, scope), {
    scope: [scope],
    sourceType: "wiki",
    currentOnly: true,
    status: "approved",
    authority: "stated",
    cursor,
    contains,
    sourceRef,
    filter,
    limit: 50,
  });
  return {
    items: result.items.filter(isPage),
    next_cursor: result.next_cursor,
  };
}
export async function wikiIndex(
  api: Spiegel,
  p: Principal,
  scope: string,
  cursor?: string,
  contains?: string,
) {
  const result = await wikiBatch(api, p, scope, cursor, contains);
  return { ...result, items: result.items.map(metadata) };
}
export async function readWiki(
  api: Spiegel,
  p: Principal,
  scope: string,
  id: number,
) {
  const m = await api.get(scoped(p, scope), id);
  check(isPage(m) && m.scope === scope, "NOT_FOUND");
  return { ...metadata(m), markdown: m.body };
}
export async function saveWiki(api: Spiegel, p: Principal, body: unknown) {
  check(can(p, "admin"), "FORBIDDEN");
  const { scope, path: input, markdown, id, version } = save.parse(body);
  const path = wikiPath(input),
    r = scoped(p, scope);
  check(!!markdown.trim() && !markdown.includes("\0") && !!id === !!version);
  const note = parseWikiNote(path, markdown);
  readingOptions(note);
  const tags = note.tags
    .filter((t) => t.length <= 120 && !!normTag(t))
    .map((t) => "wiki:" + t);
  // A saved question only drives a live view. It must never back up its own answer.
  const lifecycle = note.query
    ? ("open_question" as const)
    : ("current" as const);
  const patch = { title: note.title, body: markdown, tags, lifecycle };
  let state: "created" | "updated" | "unchanged",
    held = false,
    resultId: number;
  if (id) {
    const prior = await readWiki(api, r, scope, id);
    check(prior.path === path && prior.version === version, "CONFLICT");
    if (prior.markdown === markdown) return { state: "unchanged", page: prior };
    const m = await api.revise(p, id, { ...patch, expectedVersion: version });
    state = "updated";
    resultId = m.id;
    held = m.status !== "approved" || m.privacy_state === "held";
  } else {
    const before = await api.list(r, {
      scope: [scope],
      sourceType: "wiki",
      currentOnly: true,
      sourceRef: path,
      authority: "stated",
      limit: 2,
    });
    if (before.items.length) {
      const m = before.items[0];
      check(
        before.items.length === 1 && isPage(m) && m.body === markdown,
        "CONFLICT",
      );
      return { state: "unchanged", page: { ...metadata(m), markdown: m.body } };
    }
    const result = await api.retain(p, {
      ...patch,
      scope,
      source: { type: "wiki", ref: path },
      kind: "observation",
      chunk: "none",
      extractFacts: false,
      idempotencyKey: "wiki:" + path,
    });
    state = result.created ? "created" : "unchanged";
    resultId = result.memories[0].id;
    held =
      result.memories[0].status !== "approved" ||
      result.privacy_state === "held";
  }
  if (held) return { state: "pending_review", id: resultId };
  const page = await readWiki(api, r, scope, resultId);
  return { state, page, redacted: page.markdown !== markdown };
}

/** Regenerate from visible evidence. No cached copy survives a correction or a forgotten source. */
export function compileWiki(api: Spiegel, p: Principal, body: unknown) {
  return renderWiki(api, p, body);
}

export function refreshWiki(
  api: Spiegel,
  p: Principal,
  scope: string,
  page: WikiPage,
) {
  return renderWiki(api, p, { scope, query: page.query }, page);
}

async function renderWiki(
  api: Spiegel,
  p: Principal,
  body: unknown,
  loaded?: WikiPage,
) {
  const { scope, query, synthesize, page_id, version } = compile.parse(body),
    r = scoped(p, scope);
  check(!!page_id === !!version);
  const page =
    loaded ?? (page_id ? await readWiki(api, r, scope, page_id) : undefined);
  if (page)
    check(
      page.query === query && (!version || page.version === version),
      "CONFLICT",
    );
  const { filter, maxTokens } = page ? readingOptions(page) : {};
  const result = await api.reflect(r, {
    scope: [scope],
    query,
    limit: 12,
    maxTokens: maxTokens === undefined ? 5500 : Math.max(500, maxTokens),
    filter,
    history: !filter,
    timeline: !filter,
    standing: false,
    includeProfile: false,
    synthesize: !!synthesize,
    localOnly: !synthesize,
    maxSubqueries: 3,
  });
  if (page)
    check(
      (await readWiki(api, r, scope, page.id)).version === page.version,
      "CONFLICT",
    );
  return {
    query,
    status: result.status ?? (result.grounded ? "grounded" : "abstained"),
    summary: result.synthesis ?? null,
    ...(result.answerable === undefined
      ? {}
      : { answerable: result.answerable }),
    parts: result.parts,
    missing: result.missing_aspects,
    history: result.history ?? [],
    timeline: result.timeline ?? [],
    generated_at: Date.now(),
    degraded: result.degraded,
    sources: result.memories.map((m) => ({
      id: m.id,
      version: m.version,
      title: m.title,
      kind: m.kind,
      body: m.body,
      authority: m.authority,
      source_ref: m.source_ref,
      updated_at: m.updated_at,
      date: m.occurred_start ?? m.mentioned_at ?? m.created_at,
      conflicts: m.conflicts,
    })),
  };
}

/** A tool can propose a page. Publication and replacement are explicit review actions.
 * A draft cannot elevate an observation or point its replacement across scopes. */
export async function draftWiki(
  api: Spiegel,
  p: Principal,
  ctx: ToolContext,
  body: unknown,
) {
  const { scope, path: input, markdown, id, version } = save.parse(body);
  const path = wikiPath(input),
    r = scoped(p, scope);
  check(can(p, "write"), "FORBIDDEN");
  check(!!markdown.trim() && !markdown.includes("\0") && !!id === !!version);
  const note = parseWikiNote(path, markdown);
  readingOptions(note);
  const prior = await api.list(r, {
    scope: [scope],
    sourceType: "wiki",
    currentOnly: true,
    sourceRef: path,
    authority: "stated",
    limit: 2,
  });
  if (id && version) {
    const row = await readWiki(api, r, scope, id);
    check(
      row.path === path &&
        row.version === version &&
        prior.items.some((m) => m.id === id),
      "CONFLICT",
    );
  } else check(!prior.items.length, "CONFLICT");
  const result = await ctx.retain(
    { ...p, scopeKeys: [scope] },
    {
      scope,
      source: { type: "wiki", ref: path },
      kind: "observation",
      title: note.title,
      body: markdown,
      tags: note.tags
        .filter((t) => t.length <= 120 && !!normTag(t))
        .map((t) => "wiki:" + t),
      lifecycle: note.query ? "open_question" : "current",
      status: "proposed",
      chunk: "none",
      extractFacts: false,
      idempotencyKey:
        "wiki-draft:" +
        (await hash(JSON.stringify([path, markdown, id, version]))),
      ...(id && version ? { supersedes: [{ id, version }] } : {}),
    },
    false,
  );
  const saved = result.memories[0];
  return {
    id: String(saved.id),
    status: saved.status === "proposed" ? "pending_review" : saved.status,
    privacy_state: result.privacy_state,
    unchanged: !result.created,
  };
}

type Node = {
  id: string;
  kind: "page" | "folder";
  name: string;
  managed: boolean;
  parent_id: string | null;
  children?: Node[];
  description?: string;
  tags?: string[];
  timestamp?: string;
};
export function wikiTree(pages: WikiPage[]) {
  const roots: Node[] = [],
    dirs = new Map<string, Node>();
  for (const page of pages) {
    let children = roots,
      parent: string | null = null,
      path = "";
    for (const name of page.path.split("/").slice(0, -1)) {
      path += (path ? "/" : "") + name;
      if (!dirs.has(path)) {
        const folder: Node = {
          id: "dir:" + path,
          kind: "folder",
          name,
          parent_id: parent,
          children: [],
          managed: true,
        };
        dirs.set(path, folder);
        children.push(folder);
      }
      const folder = dirs.get(path)!;
      children = folder.children!;
      parent = folder.id;
    }
    children.push({
      id: String(page.id),
      name: page.title,
      kind: "page",
      managed: true,
      parent_id: parent,
      tags: page.tags,
      description: page.query ?? page.summary,
      timestamp: new Date(page.updated_at).toISOString(),
    });
  }
  return roots;
}
