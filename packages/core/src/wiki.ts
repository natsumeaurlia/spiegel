/** Portable Markdown notes. This module runs in the browser, the CLI and the Worker.
 * frontmatter is data: no YAML tags, expressions, remote images or transclusions run here.
 * Keep original Markdown intact even when an unknown property cannot be indexed. */
export const WIKI_LIMIT = 60_000;
export function wikiPath(input: string): string {
  const path = input.normalize("NFC");
  if (
    !path ||
    path !== path.trim() ||
    path.length > 480 ||
    /[\\:<>"?*|]/u.test(path) ||
    [...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part.startsWith(".") ||
          /[. ]$/.test(part) ||
          part !== part.trim() ||
          /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
          new TextEncoder().encode(part).length > 250,
      )
  )
    throw Error("INVALID_INPUT");
  return /\.md$/i.test(path) ? path : path + ".md";
}
export const pageStem = (path: string) => path.replace(/\.md$/i, "");
export const pageName = (path: string) => pageStem(path.split("/").at(-1)!);
const unique = (xs: string[]) => [...new Set(xs.filter(Boolean))];
const clean = (value: string) => {
  const t = value.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* preserve as text */
    }
  }
  if (t.startsWith("'") && t.endsWith("'"))
    return t.slice(1, -1).replaceAll("''", "'");
  return t.replace(/\s+#.*$/, "").trim();
};
function properties(text: string) {
  const result = new Map<string, string[]>();
  let at: string | undefined;
  for (const row of text.split(/\r?\n/)) {
    if (!row.trim() || /^\s*#/.test(row)) continue;
    const item = /^\s*-\s+(.+)$/.exec(row);
    if (at && item) {
      result.get(at)!.push(clean(item[1]));
      continue;
    }
    const entry = /^([a-z_]+):[ \t]*(.*)$/i.exec(row);
    at = entry?.[1]?.toLowerCase();
    if (!at || !entry) continue;
    const v = entry[2].trim();
    const list = v.startsWith("[") && v.endsWith("]") && !v.startsWith("[[");
    result.set(
      at,
      list ? v.slice(1, -1).split(",").map(clean) : v ? [clean(v)] : [],
    );
  }
  return result;
}
export function wikiBody(markdown: string) {
  const m =
    /^\ufeff?---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*\r?$(?:\n)?/m.exec(
      markdown,
    );
  return m?.index === 0
    ? { head: m[1], text: markdown.slice(m[0].length) }
    : { head: "", text: markdown };
}
export function wikiTarget(value: string) {
  return value.split("|")[0].split("#")[0].trim().normalize("NFC");
}
export interface WikiNote {
  path: string;
  title: string;
  summary: string;
  aliases: string[];
  tags: string[];
  links: string[];
  sources: string[];
  query?: string;
  /** Optional constraints on the records consulted by a saved query.
   * Keep these distinct from tags used to organize the page itself. */
  sourceTags?: string[];
  sourceMatch?: string;
  maxTokens?: number;
  truncated?: boolean;
}
export interface WikiPage extends WikiNote {
  id: number;
  version: number;
  updated_at: number;
}
export function parseWikiNote(path: string, markdown: string): WikiNote {
  const { head, text } = wikiBody(markdown);
  const fields = properties(head);
  const property = (key: string) => fields.get(key) ?? [];
  const sources = unique(property("sources").concat(property("source")));
  const links: string[] = [],
    tags = [...property("tags"), ...property("tag")];
  let heading = "",
    summary = "",
    fence = "";
  for (let line of text.split(/\r?\n/)) {
    const mark = /^\s{0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence)) fence = "";
      continue;
    }
    if (fence || line.startsWith("    ")) continue;
    line = line.replace(/\x60[^\x60]*\x60/g, "").trim();
    if (!heading && /^#\s/.test(line)) heading = line.slice(1).trim();
    if (!summary && line && !/^(?:#|---|%%|<!--)/.test(line))
      summary = line.replace(/^[-*> ]+/, "").slice(0, 160);
    for (const m of line.matchAll(/(?<!\\)\[\[([^\]\n]{1,600})\]\]/gu))
      links.push(wikiTarget(m[1]));
    for (const m of line.matchAll(/\]\(([^)\s]+\.md(?:#[^)]*)?)\)/giu)) {
      if (/^[a-z][\w+.-]*:|^\/\//i.test(m[1])) continue;
      try {
        links.push(wikiTarget(decodeURIComponent(m[1])));
      } catch {
        /* malformed link */
      }
    }
    for (const m of line.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu))
      if (!/^\d+$/.test(m[1])) tags.push(m[1]);
  }
  for (const source of sources) {
    const m = /^\[\[([^\]]+)\]\]$/.exec(source);
    if (m) links.push(wikiTarget(m[1]));
    else if (/\.md$/i.test(source) && !source.includes("://"))
      links.push(source);
  }
  const aliases = unique([...property("aliases"), ...property("alias")]);
  // A list property is portable between a vault and a live page. Keep
  // each request separate when a reader refreshes the sources.
  const requests = property("spiegel_query")
    .map((s) => s.trim())
    .filter(Boolean);
  const query =
    requests.length > 1
      ? requests.map((s) => "- " + s).join("\n")
      : requests[0];
  const outgoing = [
      ...new Map(links.filter(Boolean).map((s) => [pageStem(s), s])).values(),
    ],
    labels = unique(tags.map((t) => t.replace(/^#/, "").trim()));
  return {
    path,
    title: (property("title")[0] || heading || pageName(path)).slice(0, 256),
    summary,
    tags: labels.slice(0, 64),
    aliases: aliases.slice(0, 32),
    links: outgoing.slice(0, 512),
    sources: sources.slice(0, 128),
    ...(query ? { query } : {}),
    ...(fields.has("spiegel_source_tags")
      ? { sourceTags: unique(property("spiegel_source_tags")) }
      : {}),
    ...(fields.has("spiegel_tags_match")
      ? { sourceMatch: property("spiegel_tags_match").join(",") }
      : {}),
    ...(fields.has("spiegel_max_tokens")
      ? { maxTokens: Number(property("spiegel_max_tokens").join(",")) }
      : {}),
    ...(outgoing.length > 512 ||
    aliases.length > 32 ||
    labels.length > 64 ||
    sources.length > 128
      ? { truncated: true }
      : {}),
  };
}
const key = (s: string) => pageStem(s).normalize("NFC").toLowerCase();
export type LinkProblem = {
  path: string;
  target: string;
  reason: "missing" | "ambiguous";
};
/** Build the graph *after* access filtering, never from titles or counts belonging to another scope. */
export function wikiGraph<T extends WikiNote>(pages: readonly T[]) {
  const paths = new Map<string, Set<T>>(),
    names = new Map<string, Set<T>>();
  function add(map: Map<string, Set<T>>, label: string, note: T) {
    const k = key(label);
    if (!map.has(k)) map.set(k, new Set());
    map.get(k)!.add(note);
  }
  for (const note of pages) {
    add(paths, note.path, note);
    for (const name of [pageName(note.path), note.title, ...note.aliases])
      add(names, name, note);
  }
  function matches(from: T, value: string) {
    const path = wikiTarget(value);
    if (!path) return [from];
    const local = from.path.split("/").slice(0, -1);
    for (const part of path.split("/")) {
      if (part === "..") {
        if (!local.length) return [];
        local.pop();
      } else if (part !== ".") local.push(part);
    }
    const exact =
      path.includes("/") && !path.startsWith(".")
        ? paths.get(key(path))
        : undefined;
    return [
      ...(exact ??
        paths.get(key(local.join("/"))) ??
        names.get(key(path)) ??
        []),
    ];
  }
  const backlinks = new Map<string, T[]>(),
    problems: LinkProblem[] = [],
    external: { path: string; target: string }[] = [],
    linked = new Set<T>();
  for (const page of pages) backlinks.set(page.path, []);
  for (const from of pages) {
    const seen = new Set<T>();
    const original = new Set(
      from.sources.map((s) => key(wikiTarget(s.replace(/^\[\[|\]\]$/g, "")))),
    );
    for (const target of from.links) {
      const found = matches(from, target);
      if (!found.length && original.has(key(target))) {
        external.push({ path: from.path, target });
        continue;
      }
      if (found.length !== 1) {
        problems.push({
          path: from.path,
          target,
          reason: found.length ? "ambiguous" : "missing",
        });
        continue;
      }
      const to = found[0];
      if (to !== from && !seen.has(to)) {
        seen.add(to);
        backlinks.get(to.path)!.push(from);
        linked.add(to);
        linked.add(from);
      }
    }
  }
  return {
    resolve: (from: T, value: string) => {
      const m = matches(from, value);
      return m.length === 1 ? m[0] : undefined;
    },
    backlinks,
    problems,
    external,
    orphans: pages.filter((p) => !linked.has(p)),
    collisions: [...paths.values()]
      .filter((set) => set.size > 1)
      .map((set) => [...set]),
  };
}
