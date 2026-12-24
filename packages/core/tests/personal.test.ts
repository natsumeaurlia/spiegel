import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { sqlite } from "../src/drivers/sqlite";
import { createSpiegel } from "../src/api";
import { defaultPrivacy, keysetPolicy } from "../src/policy";
import { redactSourceRef, redactText } from "../src/redact";
import { recall } from "../src/recall/pipeline";
import { ensureSchema } from "../src/schema";
import { sessions } from "../src/session-store";
import { defaults } from "../src/settings";
import { store } from "../src/store";
import type { Principal, SpiegelDeps } from "../src/types";

const personal = { personal: true };
const p: Principal = { kind: "owner", ref: "reader", scopeKeys: ["me"] };
async function deps(): Promise<SpiegelDeps> {
  const d: SpiegelDeps = {
    db: sqlite(new Database(":memory:")),
    scope: keysetPolicy(),
    privacy: defaultPrivacy(undefined, personal),
    config: structuredClone(defaults),
  };
  await ensureSchema(d.db);
  return d;
}

test("a personal memory keeps people, contacts, places, dates and numbers as written", () => {
  for (const text of [
    "田中さんは辛い食べ物が苦手です（アレルギー）",
    "高橋様の電話は 090-1234-5678、メールは taro@example.com",
    "東京都千代田区丸の内1-2-3 〒100-0005 に引っ越した",
    "誕生日: 1990-04-12、会員番号: AB12345",
    "病歴と年収、口座番号 1234567 のメモ",
    "2026-12-24 10:30:15 に予約 1234567890",
    "https://example.com/orders/12345678?tab=2#top と 192.168.0.12",
    "/Users/taro/work/spiegel を見る",
    "docs/ai/auto-learnings/benchmark-baseline-must-match-2026.md",
    "id 550e8400-e29b-41d4-a716-446655440000",
    "nginx-deployment-7fb96c846b-22567 は Running",
    "image: kindest/node@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdee",
    "`requiredDuringSchedulingIgnoredDuringExecution` を v1.29 で使う",
    "TOKEN=$(kubectl get secret default)",
    "rollout-2026-01-02T03-04-05-01234567-89ab-7cde-8f01-23456789abcd.jsonl",
    "~/.cargo/registry/src/index.crates.io-0123456789abcdef/example-index-1.0.0/src/lib.rs",
    "session 2026-01-02T03-04-05-678Z_01234567-89ab-7cde-8f01-23456789abce",
    "_versions/18446744073709551583.manifest",
    "パスワードは `./password.txt` に保存する",
    "?? hf_example_test_token.txt",
    "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "export HF_TOKEN=<your HF token>",
    'let token = hub::hf_token().context("x")',
    "fn open(token: Option<&str>)",
    "runs only when the secret is present",
    // A bare hash and a bare hexadecimal key look the same; only a label tells the key.
    "digest 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "`automountServiceAccountToken: false` を設定する",
    "password: <password> と Bearer ${ACCESS_TOKEN_VALUE}",
  ])
    expect(redactText(text, personal)).toMatchObject({ text, state: "clean" });
});

test("credentials and payment cards are removed from a personal memory too", () => {
  for (const [text, secret] of [
    ["パスワードは hunter2xyz です", "hunter2xyz"],
    ["key sk-abcdefghijklmnop1234", "sk-abcdefghijklmnop1234"],
    ["OPENAI_API_KEY=abcd1234efgh", "abcd1234efgh"],
    ["Authorization: Bearer abcdef1234567890abcd", "abcdef1234567890abcd"],
    ["https://x.example/a?token=abc123def", "abc123def"],
    [
      "値は Zk3v9QmX2bT7rLw8Yc5Nd1Hf6Jg4Ps0Ua",
      "Zk3v9QmX2bT7rLw8Yc5Nd1Hf6Jg4Ps0Ua",
    ],
    ["値は aB3-xY9zQ_7LmN2pQr8St-4UvW6xYz1Ab", "xY9zQ_7LmN2pQr8St"],
    ["値は aB3xY9zQ/LmN2pQr8St+UvW6xYz1Ab/Cd5EfGh7I", "LmN2pQr8St"],
    [
      "token: 0123456789abcdef0123456789abcdef",
      "0123456789abcdef0123456789abcdef",
    ],
    ["hf_aB3xY9zQLmN2pQr8StUvW6xYz1AbCd5Ef", "aB3xY9zQ"],
    ["値は k3v9qmx2bt7rlw8yc5nd1hf6jg4ps0ua", "k3v9qmx2"],
    ["Password: Summer(2024)", "Summer(2024)"],
    // Only the start looks like a placeholder.
    ...[
      "false!Pass42",
      "none$1x9",
      "...abc123X",
      "./Xy12zQ9",
      "<abc>Def123",
      "$(x9Kq",
      "present!99",
      "${{abc123",
      "/ab/9xKq2Lm",
      "foo::Bar99",
      "foo()Bar99",
      "$abc,Def99",
    ].map((x) => ["password=" + x, x]),
    ["token: falsehood99", "falsehood99"],
    ["secret: /k3v9QmX2bT7rLw8", "k3v9QmX2bT7rLw8"],
    ["password: $ecretWord!1", "$ecretWord!1"],
    ["カードは 4242 4242 4242 4242 です", "4242"],
  ]) {
    const r = redactText(text, personal);
    expect(r.state).toBe("redacted");
    expect(r.text).not.toContain(secret);
  }
  expect(redactSourceRef("mail:taro@example.com", personal).state).toBe(
    "clean",
  );
  expect(redactText("田中さん").text).toBe("[人名]さん");
});

test("a private term is still removed", () => {
  const t = { personal: true, private: ["極秘計画"], members: ["taro"] };
  expect(redactText("taro と極秘計画", t).text).toBe("taro と[非公開語]");
});

test("a person is found by name among people with the same trait", async () => {
  const d = await deps(),
    api = store(d);
  for (const body of [
    "田中さんは辛い食べ物が苦手です",
    "高橋さんは甘い食べ物が苦手です",
    "佐々木さんの病歴を聞いた",
  ])
    expect(
      (await api.retain(p, { scope: "me", body, extractFacts: false }))
        .privacy_state,
    ).toBe("clean");
  const r = await recall(d, p, {
    query: "高橋さんが苦手なものは？",
    scope: ["me"],
  });
  expect(r.memories[0].body).toBe("高橋さんは甘い食べ物が苦手です");
});

test("turns stay for good, with names, and a session may still set an end", async () => {
  const d = await deps(),
    api = sessions(d);
  const add = (sessionId: string, session = {}) =>
    api.append(p, {
      scope: "me",
      sessionId,
      session,
      messages: [{ id: "1", role: "user", content: "田中さんと移転の相談" }],
    });
  await add("taro@example.com");
  await add("short", { retentionDays: 1 });
  const rows = await d.db.batch([
    {
      sql: "SELECT content,expires_at FROM sp_session_turns ORDER BY id",
      params: [],
      name: "test.turns",
    } as never,
  ]);
  const turns = JSON.stringify(rows);
  expect(turns).toContain("田中さんと移転の相談");
  expect((await api.get(p, "taro@example.com"))?.session.retentionDays).toBe(0);
  expect((await api.get(p, "short"))?.session.retentionDays).toBe(1);
  expect((await api.search(p, { query: "田中さん" })).hits.length).toBe(2);
});

test("a long message is kept word for word, once, and without the key at a cut", async () => {
  const d = await deps(),
    api = sessions(d),
    line = "これは長い記録の一行です。\n",
    key = "sk-abcdefghijklmnop1234",
    head = line.repeat(Math.floor(17_990 / line.length)),
    content =
      head + "x".repeat(17_990 - head.length) + key + line.repeat(3000) + "終",
    append = () =>
      api.append(p, {
        scope: "me",
        sessionId: "long",
        turnEnd: true,
        messages: [
          { id: "1", role: "user", content },
          { id: "2", role: "tool", toolName: "cat", toolOutput: content },
        ],
      });
  expect(await append()).toMatchObject({ inserted: 2, skipped: 0 });
  expect(await append()).toMatchObject({ inserted: 0, skipped: 2 });
  const turns = (await api.get(p, "long", { limit: 200 }))!.turns,
    want = content.replace(/x*sk-abcdefghijklmnop1234/, "");
  const joined = (role: string) =>
    turns
      .filter((t) => t.role === role)
      .map((t) => t.content + t.toolOutput)
      .join("");
  for (const role of ["user", "tool"]) {
    expect(joined(role)).not.toContain("abcdefghijklmnop");
    expect(joined(role).replace(/x*\[秘密値\]/, "")).toBe(want);
  }
  expect(turns.every((t) => t.content.length <= 20_000)).toBe(true);
  expect(turns.filter((t) => t.turnEnd).length).toBe(1);
  await api.flush(p, "long", { force: true });
  expect((await api.search(p, { query: "終" })).hits.length).toBeGreaterThan(0);
});

test("a scope of many short notes still gives the notes beside a hit", async () => {
  const d = await deps(),
    api = createSpiegel(d);
  for (let i = 0; i < 410; i++)
    await api.retain(p, {
      scope: "me",
      body: i === 408 ? "灯台の点検は青い札" : "メモ " + i,
      extractFacts: false,
      source: { ref: "notes", seq: i },
    } as never);
  const r = await api.recall(p, {
    query: "灯台の点検",
    scope: ["me"],
    contextTokens: 15_000,
  });
  const seqs = r.passages!.map((x) => x.source_seq);
  expect(seqs).toContain(406);
  expect(seqs).toContain(409);
}, 30_000);
