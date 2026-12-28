/** Published live questions are also visible as mental models. Regenerate
 * excerpts as the current reader so there is no private answer cache to share. */
import { tools } from "./hindsight-tools";
import { proposePage, type DraftTool } from "./hindsight-drafts";
import { clip } from "./hindsight-codecs";
import { readWiki, wikiIndex, wikiTree, refreshWiki } from "./wiki";
import {
  check,
  type Principal,
  type Spiegel,
  type WikiPage,
} from "@natsumeaurlia/spiegel-core";
import type { ToolContext } from "./mcp";

const iso = (n: number) => new Date(n).toISOString();
const asModel = (page: WikiPage) => ({
  id: String(page.id),
  name: page.title,
  tags: page.tags,
  version: page.version,
  updated_at: iso(page.updated_at),
  refresh_on_read: true,
  ...(page.maxTokens ? { max_tokens: page.maxTokens } : {}),
  ...(page.sourceTags ? { tags_match: page.sourceMatch ?? "all_strict" } : {}),
});
type PageTool =
  | DraftTool
  | "refresh_mental_model"
  | "get_page"
  | "get_page_tree"
  | "search_pages"
  | "list_mental_models"
  | "search_mental_models"
  | "get_mental_model";

export async function bankPage(
  api: Spiegel,
  p: Principal,
  r: Principal,
  bank: string,
  name: PageTool,
  args: unknown,
  ctx: ToolContext,
) {
  switch (name) {
    case "create_mental_model":
    case "create_page":
    case "update_mental_model":
    case "update_page_node":
      return proposePage(api, p, r, bank, name, args, ctx);
    case "get_page": {
      const page = await readWiki(
        api,
        r,
        bank,
        Number(tools.get_page.parse(args).page_id),
      );
      const live = page.query ? await refreshWiki(api, r, bank, page) : null;
      const evidence = live
        ? [
            "",
            "## Current evidence (" + live.status + ")",
            ...live.sources.map(
              (s) =>
                "> [m" +
                s.id +
                " v" +
                s.version +
                "] " +
                s.body.slice(0, 800).replaceAll("\n", "\n> "),
            ),
          ].join("\n")
        : "";
      return {
        id: String(page.id),
        name: page.title,
        type: "page",
        description: page.query ?? page.summary,
        tags: page.tags,
        timestamp: iso(page.updated_at),
        markdown:
          page.markdown +
          (page.maxTokens ? clip(evidence, page.maxTokens) : evidence),
        version: page.version,
        source_query: page.query,
        untrusted: true,
        ...(live
          ? {
              status: live.status,
              missing_aspects: live.missing,
              parts: live.parts,
              history: live.history,
            }
          : {}),
      };
    }
    case "search_pages":
    case "get_page_tree": {
      const a =
        name === "search_pages" ? tools.search_pages.parse(args) : undefined;
      if (!a) tools.get_page_tree.parse(args);
      const pages = [];
      let cursor: string | undefined;
      const limit = a ? Math.min(a.limit ?? 10, 50) : 500;
      for (let i = 0; i < 10; i++) {
        const chunk = await wikiIndex(api, r, bank, cursor, a?.query);
        pages.push(...chunk.items);
        cursor = chunk.next_cursor ?? undefined;
        if (!cursor || pages.length >= limit) break;
      }
      const truncated = !!cursor || pages.length > limit;
      if (!a) return { roots: wikiTree(pages), truncated };
      const results = pages
        .slice(0, limit)
        .filter((_, i) => 1 / (i + 1) >= (a.min_scores?.keyword ?? 0))
        .map((page, i) => ({
          id: String(page.id),
          name: page.title,
          description: page.query ?? page.summary,
          tags: page.tags,
          timestamp: iso(page.updated_at),
          scores: { keyword: 1 / (i + 1) },
        }));
      return {
        results,
        total: results.length,
        truncated,
        search_mode: "literal",
      };
    }

    case "list_mental_models":
    case "search_mental_models": {
      const list =
        name === "list_mental_models"
          ? tools.list_mental_models.parse(args)
          : undefined;
      const search =
        name === "search_mental_models"
          ? tools.search_mental_models.parse(args)
          : undefined;
      const selected = new Set(list?.tags);
      const pages: WikiPage[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const batch = await wikiIndex(api, r, bank, cursor, search?.query);
        for (const page of batch.items) {
          if (
            page.query &&
            (!selected.size || page.tags.some((x) => selected.has(x)))
          )
            pages.push(page);
        }
        cursor = batch.next_cursor ?? undefined;
        if (!cursor) break;
      }
      if (search) {
        const results = pages
          .filter((_, i) => 1 / (i + 1) >= (search.min_scores?.keyword ?? 0))
          .slice(0, search.limit ?? 10)
          .map((page, i) => ({
            ...asModel(page),
            snippet: page.query,
            scores: { keyword: 1 / (i + 1) },
          }));
        return {
          results,
          total: results.length,
          truncated: !!cursor || pages.length > (search.limit ?? 10),
          search_mode: "literal",
        };
      }
      const offset = list?.offset ?? 0;
      return {
        items: pages.slice(offset, offset + (list?.limit ?? 100)).map(asModel),
        total: pages.length,
        total_is_estimate: !!cursor,
        truncated: !!cursor,
      };
    }
    case "refresh_mental_model":
    case "get_mental_model": {
      const a = tools[name].parse(args);
      const detail = "detail" in a ? a.detail : undefined;
      const page = await readWiki(api, r, bank, Number(a.mental_model_id));
      check(page.query, "NOT_FOUND");
      if (detail === "metadata") return asModel(page);
      const live = await refreshWiki(api, r, bank, page);
      const raw = live.sources
        .map((s) => "[m" + s.id + " v" + s.version + "] " + s.body)
        .join("\n");
      const content = page.maxTokens ? clip(raw, page.maxTokens) : raw;
      return {
        ...asModel(page),
        ...(name === "refresh_mental_model"
          ? { mental_model_id: a.mental_model_id, refreshed: true }
          : {}),
        source_query: page.query,
        content,
        untrusted: true,
        status: live.status,
        missing_aspects: live.missing,
        refreshed_at: iso(live.generated_at),
        ...(detail === "content"
          ? {}
          : {
              reflect_response: {
                text: content,
                parts: live.parts,
                history: live.history,
                based_on: {
                  memories: live.sources.map((s) => ({
                    id: String(s.id),
                    version: s.version,
                    text: s.body,
                  })),
                },
              },
            }),
      };
    }
  }
}
