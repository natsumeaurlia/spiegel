import { useEffect, useState } from "preact/hooks";
import { internal } from "@natsumeaurlia/spiegel-core";

type Key = {
  id: number;
  label: string;
  principal: string;
  grants: string;
  scope_keys: string;
  expires_at: number | null;
  revoked_at: number | null;
  state: string;
};
type Translate = (en: string, ja: string) => string;
type Props = {
  api: <T>(path: string, body?: unknown, method?: string) => Promise<T>;
  t: Translate;
  scope: string;
  run: (f: () => Promise<void>) => void;
  busy: boolean;
};

export function connection(
  origin: string,
  scope: string,
  wiki: boolean,
  write: boolean,
) {
  if (
    internal(scope) ||
    !scope ||
    scope.startsWith("!") ||
    scope.length > 64 ||
    !/^(?!\.{1,2}$)[^\s/\\?#%]+$/u.test(scope)
  )
    return;
  const url =
    origin + "/mcp/" + (wiki ? "kb/" : "") + encodeURIComponent(scope) + "/";
  const name = wiki ? "spiegel_wiki" : "spiegel";
  const variable = wiki ? "SPIEGEL_WIKI_TOKEN" : "SPIEGEL_TOKEN";
  const codex = [
    "[mcp_servers." + name + "]",
    "url = " + JSON.stringify(url),
    'bearer_token_env_var = "' + variable + '"',
  ].join("\n");
  const claude = JSON.stringify(
    {
      mcpServers: {
        [name]: {
          type: "http",
          url,
          headers: { Authorization: "Bearer ${" + variable + "}" },
        },
      },
    },
    null,
    2,
  );
  const grants = [wiki ? "wiki:read" : "read"];
  if (write) grants.push(wiki ? "wiki:draft" : "write");
  return { url, variable, codex, claude, grants };
}

export function scopedKeys(keys: Key[], scope: string) {
  return keys.filter((k) => {
    if (
      k.revoked_at !== null ||
      k.state !== "active" ||
      (k.expires_at !== null && k.expires_at <= Date.now()) ||
      !k.principal.startsWith("token:")
    )
      return false;
    const scopes: string[] = JSON.parse(k.scope_keys);
    return (
      scopes.includes(scope) &&
      scopes.every((s) => s === scope || s === "agent:" + k.principal)
    );
  });
}

function Copy({
  value,
  t,
  label,
}: {
  value: string;
  t: Translate;
  label: string;
}) {
  const [status, setStatus] = useState("");
  useEffect(() => setStatus(""), [value]);
  return (
    <>
      <button
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setStatus(t("Copied", "コピーしました"));
          } catch {
            setStatus(
              t(
                "Select and copy the text manually.",
                "選択して手動でコピーしてください。",
              ),
            );
          }
        }}
      >
        {label}
      </button>
      {status && <span role="status">{status}</span>}
    </>
  );
}

export function WikiConnect({ api, t, scope, run, busy }: Props) {
  const [wiki, setWiki] = useState(true),
    [write, setWrite] = useState(false),
    [days, setDays] = useState(30),
    [label, setLabel] = useState(""),
    [client, setClient] = useState("Codex"),
    [issued, setIssued] = useState<{ id: number; token: string }>(),
    [show, setShow] = useState(false),
    [keys, setKeys] = useState<Key[]>(),
    [blocked, setBlocked] = useState(false);
  const info = connection(location.origin, scope, wiki, write);
  useEffect(() => {
    if (!info) return;
    let live = true;
    void api<Key[]>("tokens").then(
      (v) => {
        if (live) setKeys(v);
      },
      () => {
        if (live) setBlocked(true);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  if (!info)
    return (
      <p>
        {t(
          "Choose a shareable project scope to connect an agent.",
          "AIと共有できるプロジェクトを選んでください。",
        )}
      </p>
    );
  const clear = () => {
    setIssued(undefined);
    setShow(false);
  };
  const issue = () =>
    run(async () => {
      const issued = await api<{ id: number; token: string }>("tokens", {
        label: label.trim() || (wiki ? "Wiki · " : "Memory · ") + client,
        grants: info.grants,
        scopeKeys: [scope],
        expiresAt: Date.now() + days * 86400000,
      });
      setShow(false);
      setIssued(issued);
      setKeys(await api<Key[]>("tokens"));
    });
  const revoke = (id: number) => {
    if (
      !confirm(
        t(
          "Disconnect this key now? Its contributions will remain.",
          "このキーを無効にしますか？ 保存済みの内容は残ります。",
        ),
      )
    )
      return;
    run(async () => {
      await api("tokens/" + id, undefined, "DELETE");
      if (issued?.id === id) clear();
      setKeys(keys?.filter((k) => k.id !== id));
    });
  };
  const current = scopedKeys(keys ?? [], scope);
  const config = client === "Codex" ? info.codex : info.claude;
  return (
    <div class="wiki-connect">
      <small>Hindsight MCP · {scope}</small>
      <h3>{t("Connect an AI to this space", "この範囲をAIと共有")}</h3>
      <label>
        {t("What may the AI read?", "AIに見せる内容")}
        <select
          value={wiki ? "wiki" : "memory"}
          disabled={busy}
          onChange={(e) => {
            clear();
            setWrite(false);
            setWiki(e.currentTarget.value === "wiki");
          }}
        >
          <option value="wiki">
            {t("Published wiki pages only", "公開済みのWikiだけ")}
          </option>
          <option value="memory">
            {t("Memories and conversations", "記憶と会話")}
          </option>
        </select>
      </label>
      <p class={wiki ? "" : "wiki-warn"}>
        {wiki
          ? t(
              "The AI sees the full text and references on approved pages. Check for private details before publishing.",
              "公開したページの本文と出典表記を読めます。公開前に個人情報などを確認してください。",
            )
          : t(
              "A memory key can read original conversations and other records in this scope.",
              "この範囲の会話の原文を含む記録を読めます。",
            )}
      </p>
      <div class="wiki-actions">
        <code>{info.url}</code>
        <Copy value={info.url} label={t("Copy URL", "URLをコピー")} t={t} />
      </div>
      <hr />
      <h4>
        {t("1. Create one key per client", "1. 接続するAIごとにキーを発行")}
      </h4>
      {blocked ? (
        <p>
          {t(
            "Ask the owner for a key. The key list is unavailable.",
            "キー一覧を開けません。所有者にキーの発行を依頼してください。",
          )}
        </p>
      ) : (
        keys && (
          <>
            <div class="wiki-actions">
              <input
                aria-label={t("Key label", "キーの名前")}
                maxLength={100}
                placeholder={t("Key label (optional)", "キーの名前（任意）")}
                value={label}
                disabled={busy || !!issued}
                onInput={(e) => setLabel(e.currentTarget.value)}
              />
              <select
                aria-label={t("Expires in", "有効期限")}
                value={days}
                disabled={busy || !!issued}
                onChange={(e) => setDays(Number(e.currentTarget.value))}
              >
                {[7, 30, 90].map((d) => (
                  <option value={d}>
                    {d}
                    {t(" days", "日間")}
                  </option>
                ))}
              </select>
            </div>
            <label>
              <input
                type="checkbox"
                checked={write}
                disabled={busy || !!issued}
                onChange={(e) => setWrite(e.currentTarget.checked)}
              />
              {wiki
                ? t(
                    "Allow draft submissions for review",
                    "確認待ちの下書きも提出できる",
                  )
                : t("Allow writes to this scope", "この範囲に記録を書き込める")}
            </label>
            {write && !wiki && (
              <p class="wiki-warn">
                {t(
                  "In auto mode these records can appear in search before review.",
                  "自動承認の範囲では、人が確認する前に検索結果に出る場合があります。",
                )}
              </p>
            )}
            {issued ? (
              <div>
                <p>
                  {t("Save this key now as ", "このキーを環境変数 ")}
                  <code>{info.variable}</code>
                  {t(
                    ". It is shown only here.",
                    " に設定してください。この画面を離れると再表示できません。",
                  )}
                </p>
                <input
                  readOnly
                  {...(show
                    ? { type: "text" as const }
                    : { type: "password" as const })}
                  aria-label={t("Issued key", "発行したキー")}
                  autoComplete="off"
                  value={issued.token}
                />
                <div class="wiki-actions">
                  <Copy
                    value={issued.token}
                    label={t("Copy key", "キーをコピー")}
                    t={t}
                  />
                  <button onClick={() => setShow(!show)}>
                    {show ? t("Hide", "隠す") : t("Reveal", "表示")}
                  </button>
                  <button onClick={clear}>{t("Close", "閉じる")}</button>
                </div>
              </div>
            ) : (
              <button class="primary" disabled={busy} onClick={issue}>
                {t("Create key", "キーを発行")}
              </button>
            )}
          </>
        )
      )}
      <hr />
      <h4>{t("2. Add the client configuration", "2. AIの接続設定に追加")}</h4>
      <div class="wiki-actions">
        <select
          aria-label={t("Client", "接続するAI")}
          value={client}
          onChange={(e) => setClient(e.currentTarget.value)}
        >
          <option>Codex</option>
          <option>Claude Code</option>
        </select>
        <code>{client === "Codex" ? "~/.codex/config.toml" : ".mcp.json"}</code>
        <Copy value={config} label={t("Copy config", "設定をコピー")} t={t} />
      </div>
      <pre>{config}</pre>
      <p>
        {t("Set ", "環境変数 ")}
        <code>{info.variable}</code>
        {t(
          " before starting your client. Merge with existing settings. MCP alone does not record every conversation.",
          " を設定してから起動してください。既存の設定があれば統合します。MCPをつなぐだけでは会話は自動保存されません。",
        )}
      </p>
      {!!current.length && (
        <>
          <hr />
          <h4>
            {t(
              "Recent active keys in this scope",
              "この範囲で有効な最近のキー",
            )}
          </h4>
          {current.map((k) => (
            <div key={k.id} class="wiki-key">
              <div>
                {k.label || "#" + k.id}
                <small>
                  {(JSON.parse(k.grants) as string[]).join(" · ")}
                  {k.expires_at
                    ? " · " + new Date(k.expires_at).toLocaleDateString()
                    : ""}
                </small>
              </div>
              <button disabled={busy} onClick={() => revoke(k.id)}>
                {t("Revoke", "無効にする")}
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
