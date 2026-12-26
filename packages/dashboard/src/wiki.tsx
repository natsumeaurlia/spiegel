import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  wikiGraph,
  wikiPath,
  pageStem,
  pageName,
  WIKI_LIMIT,
  type WikiPage,
  type RevisionView,
  type HistoryItem,
  type TimelineItem,
} from "@natsumeaurlia/spiegel-core";
import { Markdown } from "./markdown";
import { WikiImport } from "./wiki-import";
import { WikiConnect } from "./wiki-connect";

type Client = <T>(path: string, body?: unknown, method?: string) => Promise<T>;
type Page = WikiPage & { markdown: string };
type Draft = { path: string; markdown: string; id?: number; version?: number };
type Evidence = {
  id: number;
  version: number;
  title: string;
  body: string;
  date: number;
  authority: string;
  kind: string;
  source_ref: string | null;
};
type Result = {
  query: string;
  summary: string | null;
  status: string;
  missing: string[];
  history: HistoryItem[];
  timeline: TimelineItem[];
  sources: Evidence[];
  generated_at: number;
};
const ja = () => navigator.language.startsWith("ja");
const t = (en: string, jp: string) => (ja() ? jp : en);
const date = (n: number) =>
  new Date(n).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
export const discard = () =>
  confirm(
    t("Discard your unsaved changes?", "保存していない変更を破棄しますか？"),
  );
function download(page: Page) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([page.markdown], { type: "text/markdown;charset=utf-8" }),
  );
  a.download = page.path.split("/").at(-1)!;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const pageQuery = (query: string) =>
  "---\nspiegel_query: " + JSON.stringify(query) + "\n---\n# " + query + "\n";
async function loadIndex(api: Client, scope: string, search?: string) {
  const params = new URLSearchParams({ scope }),
    all = new Map<number, WikiPage>();
  if (search) params.set("q", search);
  const seen = new Set<string>();
  for (;;) {
    const r = await api<{ items: WikiPage[]; next_cursor: string | null }>(
      "wiki?" + params,
    );
    for (const item of r.items) all.set(item.id, item);
    if (!r.next_cursor) return [...all.values()];
    if (seen.has(r.next_cursor)) throw Error("Repeated cursor");
    seen.add(r.next_cursor);
    params.set("cursor", r.next_cursor);
  }
}
function Answer({ result }: { result: Result }) {
  return (
    <div class="wiki-answer">
      <small>
        {t("Current evidence", "現在の根拠")} · {date(result.generated_at)}
      </small>
      {result.status === "partial" && (
        <p class="wiki-warn">
          {t(
            "Some parts are unresolved. Check the sources before relying on an answer.",
            "未解決の点があります。根拠を確認してください。",
          )}
        </p>
      )}
      {result.missing?.map((s) => (
        <p class="wiki-warn">{s}</p>
      ))}
      {result.summary && <p class="body">{result.summary}</p>}
      {!result.sources.length && (
        <p>
          {t(
            "No supporting records found in this scope.",
            "この範囲では裏付けられる記録が見つかりません。",
          )}
        </p>
      )}
      {result.history.map((h) => (
        <div class="wiki-history">
          <strong>
            {h.state === "conflict"
              ? t("Conflicting accounts", "要確認・記録の食い違い")
              : t("Changed over time", "変更の経緯")}
          </strong>
          {h.statements.map((s) => (
            <p>
              <span>
                {date(s.said_at)} · m{s.id}
                {s.id === h.current_id ? " ✓" : ""}
              </span>{" "}
              {s.text}
            </p>
          ))}
        </div>
      ))}
      {result.sources.map((m) => (
        <details class="wiki-evidence">
          <summary>
            <span class="wiki-ref">
              m{m.id} · v{m.version}
            </span>{" "}
            {m.title || m.body.slice(0, 96)}
          </summary>
          <p>
            {date(m.date)} · {m.kind} ·{" "}
            {m.authority === "observed"
              ? t("Unconfirmed", "未確認")
              : t("Confirmed", "確認済み")}
            {m.source_ref ? " · " + m.source_ref : ""}
          </p>
          <pre>{m.body}</pre>
        </details>
      ))}
      {!!result.timeline.length && (
        <details>
          <summary>{t("Timeline", "時系列")}</summary>
          {result.timeline.map((s) => (
            <p>
              {date(s.said_at)} · m{s.id}　{s.text}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}
export function Wiki({
  scope,
  api,
  markDirty,
}: {
  scope: string;
  api: Client;
  markDirty?: (value: boolean) => void;
}) {
  const [pages, setPages] = useState<WikiPage[]>([]),
    [page, setPage] = useState<Page>(),
    [draft, setDraft] = useState<Draft>(),
    [query, setQuery] = useState(""),
    [answer, setAnswer] = useState<Result>(),
    [filter, setFilter] = useState(""),
    [results, setResults] = useState<Set<number>>(),
    [versions, setVersions] = useState<RevisionView[]>(),
    [busy, setBusy] = useState(false),
    [panel, setPanel] = useState<
      "note" | "ask" | "lint" | "log" | "import" | "connect"
    >("note"),
    [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const paper = useRef<HTMLElement>(null),
    searchSeq = useRef(0),
    generation = useRef(0);
  const graph = useMemo(() => wikiGraph(pages), [pages]);
  const dirty =
    !!draft &&
    (draft.id
      ? draft.markdown !== page?.markdown
      : !!(draft.path || draft.markdown));
  const ok = () => !busy && (!dirty || discard());
  const params = "?" + new URLSearchParams({ scope });
  useEffect(() => {
    markDirty?.(dirty);
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    if (dirty) window.addEventListener("beforeunload", guard);
    return () => {
      markDirty?.(false);
      window.removeEventListener("beforeunload", guard);
    };
  }, [dirty]);
  function task(fn: () => Promise<void>) {
    const id = ++generation.current;
    setBusy(true);
    setNotice("");
    setError("");
    void fn()
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : "Request failed";
        setError(
          message === "CONFLICT"
            ? t(
                "A different version exists. Copy your draft before reloading.",
                "別の版が存在します。再読み込み前に下書きをコピーしてください。",
              )
            : message,
        );
      })
      .finally(() => {
        if (generation.current === id) setBusy(false);
      });
  }
  function reset(view: typeof panel) {
    setPanel(view);
    setDraft(undefined);
    setAnswer(undefined);
    setVersions(undefined);
    setNotice("");
    setError("");
  }
  const anchor = (section: string) => {
    const item = Array.from(
      paper.current?.querySelectorAll<HTMLElement>("[data-heading]") ?? [],
    ).find((h) => h.dataset.heading === section);
    (item ?? paper.current)?.scrollIntoView({ block: "nearest" });
  };
  async function read(id: number, section = "") {
    const next = await api<Page>("wiki/" + id + params);
    reset("note");
    setPage(next);
    requestAnimationFrame(() => {
      if (paper.current) paper.current.scrollTop = 0;
      if (section) anchor(section);
    });
  }
  const choose = (item: WikiPage, section = "") => {
    if (ok()) task(() => read(item.id, section));
  };
  useEffect(() => {
    task(async () => {
      const list = await loadIndex(api, scope);
      setPages(list);
      const first =
        list.find((p) => pageName(p.path).toLowerCase() === "index") ?? list[0];
      if (first) await read(first.id);
    });
  }, []);
  useEffect(() => {
    const id = ++searchSeq.current,
      q = filter.trim();
    setResults(undefined);
    if (!q || q.startsWith("#")) return;
    const timer = setTimeout(() => {
      void loadIndex(api, scope, q)
        .then((list) => {
          if (id === searchSeq.current)
            setResults(new Set(list.map((p) => p.id)));
        })
        .catch(() => {
          if (id === searchSeq.current)
            setError(
              t("Could not search page text", "本文を検索できませんでした。"),
            );
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [filter, pages]);
  function create(path = "", markdown = "") {
    if (!ok()) return;
    reset("note");
    setDraft({ path, markdown });
  }
  function ask(q: string, synthesize = false) {
    if (!q.trim() || !ok()) return;
    setQuery(q);
    setAnswer(undefined);
    task(async () =>
      setAnswer(
        await api<Result>("wiki/compile", { scope, query: q, synthesize }),
      ),
    );
  }
  function save(value: Draft) {
    task(async () => {
      const r = await api<{ state: string; page?: Page; redacted?: boolean }>(
        "wiki",
        { ...value, scope, path: wikiPath(value.path) },
      );
      reset("note");
      setPage(r.page);
      if (!r.page)
        setNotice(
          t(
            "Awaiting approval in Review.",
            "「Review」での確認を待っています。",
          ),
        );
      else if (r.redacted)
        setNotice(
          t(
            "Saved after privacy redaction. Review the saved text.",
            "非公開の内容を伏せて保存しました。本文をご確認ください。",
          ),
        );
      else setNotice(t("Page saved", "保存しました"));
      setFilter("");
      setPages(await loadIndex(api, scope));
    });
  }
  const q = filter.trim().toLowerCase();
  const shown = pages.filter(
    (p) =>
      !q ||
      results?.has(p.id) ||
      [p.title, p.path, ...p.aliases, ...p.tags.map((t) => "#" + t)].some((v) =>
        v.toLowerCase().includes(q),
      ),
  );
  const back = page ? (graph.backlinks.get(page.path) ?? []) : [];
  const link = (target: string, label: string) => {
    const next = page && graph.resolve(page, target);
    if (!next)
      return (
        <span class="wiki-broken" title={target}>
          {label}
        </span>
      );
    return (
      <button
        class="wiki-link"
        onClick={() => choose(next, target.split("#")[1])}
      >
        {label}
      </button>
    );
  };
  const nav = (view: typeof panel) => {
    if (ok()) {
      reset(view);
      if (paper.current) paper.current.scrollTop = 0;
    }
  };
  const outgoing = page
    ? page.links.filter(
        (target) =>
          !graph.external.some(
            (e) => e.path === page.path && e.target === target,
          ),
      )
    : [];
  return (
    <div class="wiki">
      <aside class="wiki-library">
        <div class="wiki-actions">
          <button class="primary" onClick={() => create()}>
            <span aria-hidden="true" style={{ color: "inherit" }}>
              ＋
            </span>{" "}
            {t("New page", "新規ページ")}
          </button>
          <button onClick={() => nav("ask")} aria-pressed={panel === "ask"}>
            {t("Ask", "記憶に聞く")}
          </button>
        </div>
        <input
          type="search"
          aria-label={t("Find pages", "ページ検索")}
          placeholder={t(
            "Search pages or #tags",
            "本文・タイトル・#タグを検索",
          )}
          value={filter}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <div class="wiki-actions wiki-tabs">
          <button aria-pressed={panel === "note"} onClick={() => nav("note")}>
            {t("Pages", "ページ")} {pages.length}
          </button>
          <button aria-pressed={panel === "log"} onClick={() => nav("log")}>
            {t("Log", "履歴")}
          </button>
          <button aria-pressed={panel === "lint"} onClick={() => nav("lint")}>
            {t("Check links", "点検")}
          </button>
          <button
            aria-pressed={panel === "import"}
            onClick={() => nav("import")}
          >
            {t("Import", "取込")}
          </button>
          <button
            aria-pressed={panel === "connect"}
            onClick={() => nav("connect")}
          >
            {t("Connect AI", "AI接続")}
          </button>
        </div>
        <div class="wiki-pages">
          {shown.map((p) => (
            <button
              aria-current={
                !draft && page?.id === p.id && panel === "note"
                  ? "page"
                  : undefined
              }
              onClick={() => choose(p)}
            >
              <span>
                {p.query ? "↻ " : ""}
                {p.title}
              </span>
              <span>{pageStem(p.path)}</span>
            </button>
          ))}
          {!shown.length && q && (
            <p>{t("No matching pages", "該当するページはありません。")}</p>
          )}
        </div>
      </aside>
      <article class="wiki-paper" ref={paper} aria-busy={busy}>
        {busy && (
          <div class="wiki-progress" role="status">
            {t("Loading…", "読み込み中…")}
          </div>
        )}
        {notice && (
          <p role="status" class="source">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" class="wiki-warn">
            {error}
          </p>
        )}
        {panel === "connect" ? (
          <WikiConnect scope={scope} api={api} t={t} run={task} busy={busy} />
        ) : panel === "import" ? (
          <WikiImport
            scope={scope}
            existing={pages}
            upload={(body) => api("wiki", body)}
            reload={async () => {
              setPages(await loadIndex(api, scope));
              setFilter("");
            }}
            run={task}
            busy={busy}
            t={t}
          />
        ) : panel === "ask" ? (
          <>
            <small>{t("Ask this scope", "この範囲の記憶を検索")}</small>
            <h3>
              {t(
                "What do you want to keep track of?",
                "何を継続して把握したいですか？",
              )}
            </h3>
            <form
              class="wiki-ask"
              onSubmit={(e) => {
                e.preventDefault();
                ask(query);
              }}
            >
              <input
                required
                maxLength={1024}
                aria-label={t("Question", "質問")}
                placeholder={t(
                  "When is the next design review?",
                  "設計レビューはいつ？",
                )}
                value={query}
                onInput={(e) => {
                  setQuery(e.currentTarget.value);
                  setAnswer(undefined);
                }}
                disabled={busy}
              />
              <button class="primary" disabled={busy}>
                {t("Find evidence", "根拠を探す")}
              </button>
            </form>
            <p>
              {t(
                "Save a question to revisit it with the latest sources. A live page keeps no copies of the answers.",
                "質問をページに保存すると、いつでも最新の根拠を確認できます。回答のコピーは保存しません。",
              )}
            </p>
            {answer && (
              <div class="wiki-actions">
                <button onClick={() => create("", pageQuery(answer.query))}>
                  {t("Save as live page", "更新できるページとして保存")}
                </button>
                <button onClick={() => ask(answer.query, true)}>
                  {t("Summarize with AI", "AIで要約")}
                </button>
              </div>
            )}
            {answer && <Answer result={answer} />}
          </>
        ) : panel === "lint" ? (
          <>
            <small>{t("Wiki health", "Wikiの点検")}</small>
            <h3>
              {t("Links to review", "リンクの確認")} · {graph.problems.length}
            </h3>
            {graph.problems.map((issue) => (
              <p>
                <button
                  class="wiki-link"
                  onClick={() =>
                    choose(pages.find((p) => p.path === issue.path)!)
                  }
                >
                  {issue.path}
                </button>{" "}
                → {issue.target} ·{" "}
                {issue.reason === "missing"
                  ? t("Missing", "未解決")
                  : t("Ambiguous", "同名の候補あり")}
              </p>
            ))}
            <h3>
              {t("Unlinked pages", "孤立ページ")} · {graph.orphans.length}
            </h3>
            {graph.orphans.map((p) => (
              <p>
                <button class="wiki-link" onClick={() => choose(p)}>
                  {p.path}
                </button>
              </p>
            ))}
            <p>
              {graph.external.length}{" "}
              {t(
                "external source references are listed separately from broken links.",
                "件の外部出典はリンク切れと分けています。",
              )}
            </p>
            {pages
              .filter((p) => p.truncated)
              .map((p) => (
                <p class="wiki-warn">
                  {p.path} · {t("Partial index", "索引の一部のみ表示")}
                </p>
              ))}
          </>
        ) : panel === "log" ? (
          <>
            <small>{t("Latest changes", "最近の変更")}</small>
            {pages.map((p) => (
              <p>
                {date(p.updated_at)} · v{p.version}　
                <button class="wiki-link" onClick={() => choose(p)}>
                  {p.path}
                </button>
              </p>
            ))}
          </>
        ) : draft ? (
          <form
            class="wiki-edit"
            onSubmit={(e) => {
              e.preventDefault();
              save(draft);
            }}
          >
            <label>
              {t("Page path", "ページのパス")}
              <input
                required
                placeholder={t(
                  "Project/Decisions.md",
                  "プロジェクト/決定事項.md",
                )}
                value={draft.path}
                disabled={!!draft.id || busy}
                onInput={(e) =>
                  setDraft({ ...draft, path: e.currentTarget.value })
                }
              />
            </label>
            <label>
              Markdown
              <textarea
                required
                rows={17}
                maxLength={WIKI_LIMIT}
                spellcheck={false}
                disabled={busy}
                value={draft.markdown}
                placeholder={t(
                  "# Page title\nLink a note with [[Page]] or add #tags.",
                  "# タイトル\n[[ページ]] でリンクし、#タグ を付けられます。",
                )}
                onInput={(e) =>
                  setDraft({ ...draft, markdown: e.currentTarget.value })
                }
              />
            </label>
            <div class="wiki-actions">
              <button
                class="primary"
                type="submit"
                disabled={busy || !draft.markdown.trim() || !draft.path.trim()}
              >
                {t("Save page", "保存")}
              </button>
              <button type="button" onClick={() => nav("note")}>
                {t("Cancel", "キャンセル")}
              </button>
              <span>
                {draft.markdown.length.toLocaleString()} /{" "}
                {WIKI_LIMIT.toLocaleString()}
              </span>
            </div>
          </form>
        ) : page ? (
          <>
            <div class="wiki-heading">
              <span>
                {page.path} · v{page.version}
              </span>
              <button
                onClick={() =>
                  setDraft({
                    id: page.id,
                    version: page.version,
                    path: page.path,
                    markdown: page.markdown,
                  })
                }
                disabled={busy}
              >
                {t("Edit", "編集")}
              </button>
            </div>
            <Markdown text={page.markdown} link={link} />
            {page.query && (
              <>
                {page.query !== page.title && <p class="body">{page.query}</p>}
                <div class="wiki-actions">
                  <button
                    class="primary"
                    onClick={() => ask(page.query!)}
                    disabled={busy}
                  >
                    {t("Refresh evidence", "最新の根拠を確認")}
                  </button>
                  <button
                    onClick={() => ask(page.query!, true)}
                    disabled={busy}
                  >
                    {t("Summarize with AI", "AIで要約")}
                  </button>
                </div>
                {answer && <Answer result={answer} />}
              </>
            )}
            <div class="wiki-revisions">
              <button
                class="wiki-link"
                onClick={() =>
                  versions
                    ? setVersions(undefined)
                    : task(async () =>
                        setVersions(
                          await api<RevisionView[]>(
                            "memories/" + page.id + "/revisions",
                          ),
                        ),
                      )
                }
              >
                {t("Version history", "版の履歴")}
              </button>
              {versions?.map((v) => (
                <details>
                  <summary>
                    v{v.version} · {date(v.created_at)}
                  </summary>
                  <pre>{v.body}</pre>
                  {v.version !== page.version && (
                    <button
                      onClick={() =>
                        setDraft({
                          id: page.id,
                          version: page.version,
                          path: page.path,
                          markdown: v.body,
                        })
                      }
                    >
                      {t("Use as draft", "この版を下書きにする")}
                    </button>
                  )}
                </details>
              ))}
            </div>
          </>
        ) : (
          !busy && (
            <div class="wiki-empty">
              <small>{t("Start a wiki", "Wikiを始める")}</small>
              <h3>
                {t(
                  "Keep decisions and sources together",
                  "決定と根拠をひとつに",
                )}
              </h3>
              <p>
                {t(
                  "Write a Markdown page, connect related notes with [[links]], or ask your memory and save a live question.",
                  "Markdownでページを書いて [[リンク]] でつなげます。記憶に質問し、最新の根拠を引き出すページも作れます。",
                )}
              </p>
              <div class="wiki-actions">
                <button class="primary" onClick={() => create()}>
                  {t("Write a page", "ページを書く")}
                </button>
                <button onClick={() => nav("ask")}>
                  {t("Ask memory", "記憶に聞く")}
                </button>
              </div>
              <p>
                {t(
                  "Preview your Obsidian notes locally before importing.",
                  "Obsidianの取り込み前にローカルで確認できます。",
                )}
              </p>
              <button onClick={() => nav("import")}>
                {t("Import Markdown", "Markdownを取り込む")}
              </button>
            </div>
          )
        )}
      </article>
      {page && !draft && panel === "note" && (
        <aside class="wiki-context">
          <small>{t("On this page", "ページ情報")}</small>
          <p>{date(page.updated_at)}</p>
          <button class="wiki-link" onClick={() => download(page)}>
            {t("Download Markdown", "Markdownをダウンロード")}
          </button>
          <div class="wiki-actions">
            {page.tags.map((tag) => (
              <button class="wiki-link" onClick={() => setFilter("#" + tag)}>
                #{tag}
              </button>
            ))}
          </div>
          <h3>
            {t("Links", "リンク")} · {outgoing.length}
          </h3>
          {outgoing.map((target) => (
            <div>{link(target, pageStem(target))}</div>
          ))}
          <h3>
            {t("Backlinks", "被リンク")} · {back.length}
          </h3>
          {back.map((p) => (
            <div>
              <button class="wiki-link" onClick={() => choose(p)}>
                {p.title}
              </button>
            </div>
          ))}
          <h3>
            {t("Sources", "出典")} · {page.sources.length}
          </h3>
          {page.sources.map((source) => (
            <p>{source}</p>
          ))}
        </aside>
      )}
    </div>
  );
}
