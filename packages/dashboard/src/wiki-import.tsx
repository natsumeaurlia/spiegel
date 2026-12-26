import { useEffect, useRef, useState } from "preact/hooks";
import {
  parseWikiNote,
  redactMarkdown,
  redactSourceRef,
  wikiPath,
  WIKI_LIMIT,
  type WikiPage,
} from "@natsumeaurlia/spiegel-core";

type Row = { path: string; markdown?: string; reason?: string; state?: string };
type Props = {
  scope: string;
  existing: WikiPage[];
  upload: (input: {
    scope: string;
    path: string;
    markdown: string;
  }) => Promise<{ state: string; redacted?: boolean }>;
  reload: () => Promise<void>;
  run: (fn: () => Promise<void>) => void;
  busy: boolean;
  t: (en: string, ja: string) => string;
};

/** Inspect a snapshot entirely in this tab. Neither a rejected filename nor
 * the contents of an unselected note are sent to the server. */
export async function preview(
  files: File[],
  pages: WikiPage[],
  keepFolder: boolean,
) {
  const rows: Row[] = [],
    seen = new Set(pages.map((x) => x.path.normalize("NFC").toLowerCase()));
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (const f of files) {
    const parts = (f.webkitRelativePath || f.name).split("/");
    if (!/\.md$/i.test(f.name) || parts.some((p) => p.startsWith(".")))
      continue;
    if (!keepFolder && parts.length > 1) parts.shift();
    let path = parts.join("/");
    try {
      path = wikiPath(path);
    } catch {
      rows.push({ path, reason: "path" });
      continue;
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      rows.push({ path, reason: "exists" });
      continue;
    }
    if (f.size > 4 * WIKI_LIMIT) {
      rows.push({ path, reason: "size" });
      continue;
    }
    let markdown: string;
    try {
      markdown = utf8.decode(await f.arrayBuffer());
    } catch {
      rows.push({ path, reason: "encoding" });
      continue;
    }
    if (markdown.length > WIKI_LIMIT) rows.push({ path, reason: "size" });
    else if (!markdown.trim() || markdown.includes("\0"))
      rows.push({ path, reason: "empty" });
    else if (
      redactSourceRef(path).state !== "clean" ||
      redactMarkdown(markdown).state !== "clean"
    )
      rows.push({ path, reason: "privacy" });
    else if ((parseWikiNote(path, markdown).query?.length ?? 0) > 1024)
      rows.push({ path, reason: "query" });
    else rows.push({ path, markdown });
  }
  // A file picker can flatten two different directories to the same name.
  // Neither copy wins by arrival order, even if just one passed inspection.
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = row.path.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const row of rows) {
    if (!row.reason && counts.get(row.path.toLowerCase())! > 1) {
      delete row.markdown;
      row.reason = "duplicate";
    }
  }
  return rows;
}
export function WikiImport({
  scope,
  existing,
  upload,
  reload,
  run,
  busy,
  t,
}: Props) {
  const [rows, setRows] = useState<Row[]>(),
    [selected, setSelected] = useState(new Set<string>()),
    [folder, setFolder] = useState(false),
    [sent, setSent] = useState(0);
  const choose = useRef<HTMLInputElement>(null),
    directory = useRef<HTMLInputElement>(null),
    active = useRef(true);
  useEffect(() => {
    directory.current?.setAttribute("webkitdirectory", "");
    return () => {
      active.current = false;
    };
  }, []);
  const labels: Record<string, string> = {
    path: t("Unsupported path", "パスを確認"),
    exists: t("Path already used", "同じパスが存在"),
    duplicate: t(
      "Duplicate path in selection",
      "選択内に同じパスが複数あります",
    ),
    encoding: t("Unreadable UTF-8", "UTF-8で読み取れません"),
    privacy: t("Review privacy locally", "要確認・個人情報など"),
    empty: t("Empty or binary", "空またはバイナリ"),
    size: t("Over 60,000 characters", "6万文字超"),
    query: t("Question too long", "質問が長すぎます"),
    created: t("Imported", "取り込み済み"),
    unchanged: t("Already imported", "登録済み"),
    pending_review: t("Awaiting review", "承認待ち"),
    redacted: t("Saved with redactions", "一部を伏せて保存"),
    conflict: t("Conflict, skipped", "競合のためスキップ"),
  };
  function scan(el: HTMLInputElement) {
    const files = Array.from(el.files ?? []);
    el.value = "";
    if (!files.length) return;
    setRows(undefined);
    setSelected(new Set());
    setSent(0);
    run(async () => {
      const notes = files.filter((f) => /\.md$/i.test(f.name));
      if (
        notes.length > 500 ||
        notes.reduce((n, x) => n + x.size, 0) > 32 * 1024 * 1024
      )
        throw Error(
          t(
            "Select up to 500 notes and 32 MB per batch, or use the CLI.",
            "一度に500件・32 MBまでです。小分けにするかCLIを使ってください。",
          ),
        );
      setRows(await preview(notes, existing, folder));
    });
  }
  const ready = rows?.filter((row) => row.markdown && !row.state) ?? [];
  const send = () =>
    run(async () => {
      if (!rows) return;
      let count = 0;
      setSent(0);
      try {
        for (const row of ready) {
          if (!active.current) return;
          if (!selected.has(row.path) || !row.markdown) continue;
          try {
            const r = await upload({
              scope,
              path: row.path,
              markdown: row.markdown,
            });
            row.state = r.redacted ? "redacted" : r.state;
          } catch (e) {
            if (!(e instanceof Error && e.message === "CONFLICT")) throw e;
            row.state = "conflict";
          }
          delete row.markdown;
          setSelected((s) => {
            const next = new Set(s);
            next.delete(row.path);
            return next;
          });
          setSent(++count);
        }
      } finally {
        if (active.current && count) await reload();
      }
    });
  return (
    <div class="wiki-import">
      <small>{t("Local preview", "端末内でプレビュー")}</small>
      <h3>{t("Import Markdown", "Markdownを取り込む")}</h3>
      <p>
        {t(
          "Choose notes or an Obsidian folder. Review the selection before sharing. Existing pages, hidden files, attachments and notes flagged by the local privacy check are skipped.",
          "Obsidianのフォルダか個別のノートを選びます。選択したページだけが送信されます。既存ページ、隠しファイル、添付、個人情報などの検出があったものは除外します。",
        )}
      </p>
      <div class="wiki-actions">
        <input
          ref={choose}
          hidden
          type="file"
          multiple
          accept=".md"
          onChange={(e) => scan(e.currentTarget)}
        />
        <input
          ref={directory}
          hidden
          type="file"
          multiple
          onChange={(e) => scan(e.currentTarget)}
        />
        <button disabled={busy} onClick={() => choose.current?.click()}>
          {t("Choose notes", "ノートを選ぶ")}
        </button>
        <button disabled={busy} onClick={() => directory.current?.click()}>
          {t("Choose folder", "フォルダを選ぶ")}
        </button>
        <label>
          <input
            type="checkbox"
            disabled={busy}
            checked={folder}
            onChange={(e) => {
              setFolder(e.currentTarget.checked);
              setRows(undefined);
              setSelected(new Set());
            }}
          />
          {t("Keep the top folder", "親フォルダ名を残す")}
        </label>
      </div>
      {rows && (
        <>
          <p role="status">
            {t("Destination", "共有先")} <code>{scope}</code> ·{" "}
            {t("Selected", "選択")} {selected.size} / {rows.length} ·{" "}
            {t("Skipped", "除外")} {rows.filter((x) => x.reason).length}
            {sent > 0 && " · " + t("Processed", "処理済み") + " " + sent}
          </p>
          <div class="wiki-actions">
            <button
              disabled={busy || !ready.length}
              onClick={() =>
                setSelected(
                  selected.size === ready.length
                    ? new Set()
                    : new Set(ready.map((x) => x.path)),
                )
              }
            >
              {selected.size === ready.length && ready.length
                ? t("Clear selection", "選択解除")
                : t("Select eligible notes", "取り込めるノートを選択")}
            </button>
            <button
              disabled={busy || !selected.size}
              class="primary"
              onClick={send}
            >
              {t("Import selected", "選択したノートを取り込む")}
            </button>
          </div>
          <div class="wiki-import-rows">
            {rows.map((row, i) => (
              <div key={i}>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy || !row.markdown}
                    checked={!!row.markdown && selected.has(row.path)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.currentTarget.checked) next.add(row.path);
                      else next.delete(row.path);
                      setSelected(next);
                    }}
                  />
                  {row.path}
                </label>
                {row.reason || row.state ? (
                  <span>{labels[row.reason ?? row.state!]}</span>
                ) : (
                  <details>
                    <summary>{t("Preview", "内容")}</summary>
                    <pre>{row.markdown}</pre>
                  </details>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
