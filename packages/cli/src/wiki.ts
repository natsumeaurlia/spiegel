import { constants } from "node:fs";
import { mkdir, open, readdir, lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  WIKI_LIMIT,
  parseWikiNote,
  redactMarkdown,
  redactSourceRef,
  wikiGraph,
  wikiPath,
  type WikiNote,
  type WikiPage,
} from "@natsumeaurlia/spiegel-core";

export type WikiCall = <T>(path: string, body?: unknown) => Promise<T>;
type Options = { personal?: boolean; prefix?: string; details?: boolean };
function lint(pages: WikiNote[], details = false) {
  const graph = wikiGraph(pages);
  return {
    notes: pages.length,
    links: pages.reduce((n, p) => n + p.links.length, 0),
    live_pages: pages.filter((p) => p.query).length,
    external_sources: graph.external.length,
    missing: graph.problems.filter((p) => p.reason === "missing").length,
    ambiguous: graph.problems.filter((p) => p.reason === "ambiguous").length,
    orphans: graph.orphans.length,
    collisions: graph.collisions.length,
    truncated_indexes: pages.filter((p) => p.truncated).length,
    ...(details
      ? {
          links_to_check: graph.problems,
          isolated: graph.orphans.map((p) => p.path),
        }
      : {}),
  };
}
async function* files(root: string, rel = ""): AsyncGenerator<string> {
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
    const child = rel ? rel + "/" + entry.name : entry.name;
    if (entry.isDirectory()) yield* files(root, child);
    else if (entry.isFile() && /\.md$/i.test(child)) yield child;
  }
}
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
async function load(root: string, file: string) {
  const opened = await open(
    join(root, file),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await opened.stat();
    if (!stat.isFile() || stat.size > WIKI_LIMIT * 4) return;
    return utf8.decode(await opened.readFile());
  } finally {
    await opened.close();
  }
}
/** Inspect before any network request. A changed or non-clean file is never sent.
 * Count rejections without putting filenames, personal terms or note text in logs. */
export async function inspectWiki(
  root: string,
  options: Options = {},
  upload?: { call: WikiCall; scope: string },
) {
  if (!root || !(await lstat(root)).isDirectory())
    throw Error("Choose a regular Markdown folder");
  const pages: WikiNote[] = [],
    ready: { file: string; path: string; hash: string }[] = [],
    issues: { file: string; reason: string }[] = [];
  const rejected = {
    path: 0,
    unreadable: 0,
    empty: 0,
    too_large: 0,
    privacy: 0,
    invalid_query: 0,
  };
  const terms = { personal: !!options.personal };
  const digest = async (text: string) =>
    Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ).toString("hex");
  for await (const file of files(root)) {
    function skip(reason: keyof typeof rejected) {
      rejected[reason]++;
      if (options.details) issues.push({ file, reason });
    }
    let path: string, markdown: string | undefined;
    try {
      path = wikiPath((options.prefix ? options.prefix + "/" : "") + file);
    } catch {
      skip("path");
      continue;
    }
    try {
      markdown = await load(root, file);
    } catch {
      skip("unreadable");
      continue;
    }
    if (markdown === undefined || markdown.length > WIKI_LIMIT) {
      skip("too_large");
      continue;
    }
    if (!markdown.trim() || markdown.includes("\0")) {
      skip("empty");
      continue;
    }
    const note = parseWikiNote(path, markdown);
    pages.push(note);
    if (note.query && note.query.length > 1024) {
      skip("invalid_query");
      continue;
    }
    if (
      redactSourceRef(path, terms).state !== "clean" ||
      redactMarkdown(markdown, terms).state !== "clean"
    ) {
      skip("privacy");
      continue;
    }
    ready.push({ file, path, hash: await digest(markdown) });
  }
  const graph = lint(pages, options.details);
  const totals = {
    mode: upload ? "import" : "preview",
    privacy: terms.personal ? "personal" : "strict",
    eligible: ready.length,
    files: ready.length + Object.values(rejected).reduce((a, b) => a + b, 0),
    rejected,
    ...graph,
    ...(options.details ? { issues } : {}),
  };
  if (!upload) return totals;
  if (graph.collisions) throw Error("Resolve duplicate paths before import");
  const writes = {
    created: 0,
    unchanged: 0,
    pending_review: 0,
    conflicts: 0,
    changed_locally: 0,
    redacted: 0,
  };
  for (const { file, path, hash } of ready) {
    const markdown = await load(root, file);
    if (!markdown || (await digest(markdown)) !== hash) {
      writes.changed_locally++;
      continue;
    }
    try {
      const result = await upload.call<{
        state: "created" | "unchanged" | "pending_review";
        redacted?: boolean;
      }>("wiki", { scope: upload.scope, path, markdown });
      if (!["created", "unchanged", "pending_review"].includes(result.state))
        throw Error("Unexpected wiki response");
      writes[result.state]++;
      if (result.redacted) writes.redacted++;
    } catch (err) {
      if (!(
        err instanceof Error && err.message === "Request failed (409) CONFLICT"
      ))
        throw err;
      writes.conflicts++;
      if (options.details) issues.push({ file, reason: "conflict" });
    }
  }
  return { ...totals, ...writes };
}
async function index(call: WikiCall, scope: string) {
  const results = new Map<number, WikiPage>();
  const params = new URLSearchParams({ scope });
  const seen = new Set<string>();
  for (;;) {
    const { items, next_cursor } = await call<{
      items: WikiPage[];
      next_cursor: string | null;
    }>("wiki?" + params);
    for (const page of items) {
      if (
        !Number.isSafeInteger(page.id) ||
        page.id <= 0 ||
        results.has(page.id) ||
        wikiPath(page.path) !== page.path
      )
        throw Error(
          "The wiki index changed or contains an invalid path. Retry with a fresh export folder.",
        );
      results.set(page.id, page);
    }
    if (!next_cursor) break;
    if (seen.has(next_cursor)) throw Error("Repeated wiki cursor");
    seen.add(next_cursor);
    params.set("cursor", next_cursor);
  }
  return [...results.values()];
}
export async function remoteWiki(
  call: WikiCall,
  scope: string,
  action: string,
  target?: string,
  details = false,
) {
  const pages = await index(call, scope);
  if (action === "lint") return lint(pages, details);
  if (action === "list") return pages;
  if (action !== "export" || !target)
    throw Error("Choose a new directory for wiki export");
  if (wikiGraph(pages).collisions.length)
    throw Error("Resolve duplicate paths before exporting");
  // Create a fresh tree. No file in an existing vault is opened for writing.
  await mkdir(target, { mode: 0o700 });
  const made = new Set<string>();
  let exported = 0;
  for (const page of pages) {
    const row = await call<WikiPage & { markdown: string }>(
      "wiki/" + page.id + "?" + new URLSearchParams({ scope }),
    );
    if (
      row.id !== page.id ||
      row.path !== page.path ||
      row.version !== page.version ||
      typeof row.markdown !== "string"
    )
      throw Error(
        "A page changed during export. Retry with a fresh export folder.",
      );
    let dir = target;
    for (const folder of page.path.split("/").slice(0, -1)) {
      dir = join(dir, folder);
      if (!made.has(dir)) {
        await mkdir(dir, { mode: 0o700 });
        made.add(dir);
      }
      if (!(await lstat(dir)).isDirectory())
        throw Error("Export folder changed");
    }
    await writeFile(join(target, page.path), row.markdown, {
      flag: "wx",
      mode: 0o600,
    });
    exported++;
  }
  return { exported };
}
