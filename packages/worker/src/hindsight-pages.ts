/** Published live questions are also visible as mental models. Regenerate
 * excerpts as the current reader so there is no private answer cache to share. */
import { tools } from "./hindsight-tools";
import { readWiki, wikiIndex, wikiTree, draftWiki, compileWiki } from "./wiki";
import {
  check,
  wikiPath,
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
});
type PageTool =
  | "create_page"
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
    case "create_page": {
      const a = tools.create_page.parse(args);
      const parent = a.parent_id?.slice(4);
      check(!a.parent_id || !!parent);
      const path = wikiPath((parent ? parent + "/" : "") + a.name);
      const markdown = [
        "---",
        "title: " + JSON.stringify(a.name),
        "spiegel_query: " + JSON.stringify(a.source_query),
        ...(a.tags?.length
          ? ["tags:", ...a.tags.map((t) => "  - " + JSON.stringify(t))]
          : []),
        "---",
        "# " + a.name,
        "",
      ].join("\n");
      return draftWiki(api, p, ctx, { scope: bank, path, markdown });
    }
    case "get_page": {
      const page = await readWiki(
        api,
        r,
        bank,
        Number(tools.get_page.parse(args).page_id),
      );
      const live = page.query
        ? await compileWiki(api, r, { scope: bank, query: page.query })
        : null;
      if (live)
        check(
          (await readWiki(api, r, bank, page.id)).version === page.version,
          "CONFLICT",
        );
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
        markdown: page.markdown + evidence,
        version: page.version,
        source_query: page.query,
        untrusted: true,
        ...(live
          ? {
              status: live.status,
              missing_aspects: live.missing,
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
      const results = pages.slice(0, limit).map((page) => ({
        id: String(page.id),
        name: page.title,
        description: page.query ?? page.summary,
        tags: page.tags,
        timestamp: iso(page.updated_at),
      }));
      return { results, total: results.length, truncated };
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
    case "get_mental_model": {
      const a = tools.get_mental_model.parse(args);
      const page = await readWiki(api, r, bank, Number(a.mental_model_id));
      check(page.query, "NOT_FOUND");
      if (a.detail === "metadata") return asModel(page);
      const live = await compileWiki(api, r, {
        scope: bank,
        query: page.query,
      });
      check(
        (await readWiki(api, r, bank, page.id)).version === page.version,
        "CONFLICT",
      );
      const content = live.sources
        .map((s) => "[m" + s.id + " v" + s.version + "] " + s.body)
        .join("\n");
      return {
        ...asModel(page),
        source_query: page.query,
        content,
        untrusted: true,
        status: live.status,
        missing_aspects: live.missing,
        refreshed_at: iso(live.generated_at),
        ...(a.detail === "content"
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
