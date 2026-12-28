import {
  check,
  wikiBody,
  wikiPath,
  type Principal,
  type Spiegel,
} from "@natsumeaurlia/spiegel-core";
import { tools } from "./hindsight-tools";
import type { ToolContext } from "./mcp";
import { draftWiki, readWiki } from "./wiki";

export type DraftTool =
  | "create_mental_model"
  | "create_page"
  | "update_mental_model"
  | "update_page_node";

/** Edit just the scalar and list properties understood by the wiki. Keep
 * the user's other properties, line endings and Markdown exactly as saved.
 * Ambiguous fields and nested YAML require a full Markdown draft instead. */
function revise(markdown: string, changes: Map<string, string[]>) {
  const { head } = wikiBody(markdown);
  const start = /^\ufeff?---[ \t]*\r?\n/.exec(markdown)?.[0];
  check(start && head && changes.size > 0);
  const eol = start.endsWith("\r\n") ? "\r\n" : "\n";
  const seen = new Set<string>();
  let editing = false;
  const kept: string[] = [];
  for (const line of head.split(/(?<=\n)/)) {
    const key = /^([a-z_]+):/i.exec(line)?.[1].toLowerCase();
    if (key && changes.has(key)) {
      check(!seen.has(key) && !/^[^:]+:\s*[>|&*!]/.test(line), "UNSUPPORTED");
      seen.add(key);
      editing = true;
      continue;
    }
    if (editing && /^\s*-\s+/.test(line)) continue;
    if (line.trim() && !/^\s*#/.test(line)) {
      check(!editing || !/^\s/.test(line), "UNSUPPORTED");
      editing = false;
    }
    kept.push(line);
  }
  return (
    start +
    kept.join("") +
    [...changes.values()]
      .flat()
      .map((line) => line + eol)
      .join("") +
    markdown.slice(start.length + head.length)
  );
}

export async function proposePage(
  api: Spiegel,
  p: Principal,
  r: Principal,
  scope: string,
  name: DraftTool,
  args: unknown,
  ctx: ToolContext,
) {
  const a = tools[name].parse(args);
  const id =
    "node_id" in a
      ? a.node_id
      : "mental_model_id" in a
        ? a.mental_model_id
        : undefined;
  const prior = id ? await readWiki(api, r, scope, Number(id)) : undefined;
  if (prior) check(prior.query, "NOT_FOUND");
  const model =
    name === "create_mental_model" || name === "update_mental_model";
  const parent = "parent_id" in a ? a.parent_id : undefined;
  const prefix = parent ? parent.slice(4) + "/" : "";
  if (parent) {
    check(prefix !== "/");
    if (prior)
      check(
        prior.path.slice(0, prior.path.lastIndexOf("/") + 1) === prefix,
        "UNSUPPORTED",
      );
  }
  const direct = "tags_match" in a ? a.tags_match : undefined;
  const trigger = a.trigger?.tags_match;
  check(!direct || !trigger || direct === trigger);
  const match = direct ?? trigger;
  check(!match || !!(a.tags ?? prior?.sourceTags)?.length);
  const changes = new Map<string, string[]>();
  if (a.name) changes.set("title", ["title: " + JSON.stringify(a.name)]);
  if (a.source_query)
    changes.set("spiegel_query", [
      "spiegel_query: " + JSON.stringify(a.source_query),
    ]);
  const limit = a.max_tokens ?? (model && !prior ? 2048 : undefined);
  if (limit)
    changes.set("spiegel_max_tokens", ["spiegel_max_tokens: " + limit]);
  if (a.tags || match) {
    const mode = match ?? prior?.sourceMatch ?? "all_strict";
    changes.set(
      "spiegel_tags_match",
      a.tags?.length === 0 ? [] : ["spiegel_tags_match: " + mode],
    );
  }
  if (a.tags) {
    const list = a.tags.map((tag) => "  - " + JSON.stringify(tag));
    for (const key of ["spiegel_source_tags", "tags"])
      changes.set(key, list.length ? [key + ":", ...list] : []);
  }
  check(prior || (a.name && a.source_query));
  const markdown = prior
    ? revise(prior.markdown, changes)
    : ["---", ...[...changes.values()].flat(), "---", "# " + a.name, ""].join(
        "\n",
      );
  const draft = await draftWiki(api, p, ctx, {
    scope,
    path: prior?.path ?? wikiPath(prefix + a.name),
    markdown,
    ...(prior ? { id: prior.id, version: prior.version } : {}),
  });
  return {
    ...draft,
    ...(prior ? { replaces: id } : {}),
    ...(model
      ? { mental_model_id: draft.id, refresh_on_read: true }
      : { node_id: draft.id }),
  };
}
