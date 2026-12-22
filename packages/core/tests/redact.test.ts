import { test, expect } from "bun:test";
import { redactText, redactSourceRef } from "../src/redact";

const state = (text: string) => redactText(text).state;

test("numbers that identify a person or an account hold the text", () => {
  // Every row of the audit table; names and numbers are made up.
  for (const text of [
    "1234567890",
    "call me at 2125551234 tomorrow",
    "お客様の管理コードは 1000012345 でした",
    "法人 1234567890123",
    "彼は 19850412 生まれ",
    "ID: 20231105",
    "ID: 1234567890",
    "No. 1712345678",
    "passport 1234567890",
    "電話 2025550123",
    "1234567890 is her account number",
    "the long note mentions an account somewhere before 1712345678",
    "S1234567D",
    "12345678A",
    "ABCD1234567",
    "CODE1234567",
    "1234567cm",
    "0x1234567",
    "WXYZ12345678",
    "WXYZ-1234567",
    "patient-1234567",
    "ticket-1234567",
    "employee_12345678",
    "yamada-09012345678",
    "tanaka_taro_09012345678.pdf",
    "1234 5678 9012",
    "1234-5678-9012",
    "212-555-1234",
    "1234-567890",
    "DE89 3704 0044 0532 0130 00",
    "１２３４５６７８",
    "顧客 １２３４５６７８",
    "1234\u200B5678",
    // Rows the audit found already held.
    "番号は 1234567 です",
    "12345678",
    "C1234567",
    "ID-1234567",
    "account 1234567890",
    "customer: 1700000000",
    "口座 20240131",
    "顧客 1700000000",
    "user-1234567",
    "123456789012",
    "1234567890123456",
    "999999999",
    "3125551234",
    "2200000000",
    "21000101",
    "built on 20250101",
    "at 1734567890",
  ])
    expect([text, state(text)]).toEqual([text, "held"]);
});

test("phone numbers, cards and addresses are replaced, also in full-width form", () => {
  for (const [text, out] of [
    ["090-1234-5678", "[電話番号]"],
    ["09012345678", "[電話番号]"],
    ["電話 ０９０１２３４５６７８", "電話 [電話番号]"],
    ["０９０－１２３４－５６７８", "[電話番号]"],
    ["+81 90-1234-5678", "[電話番号]"],
    ["4111 1111 1111 1111", "[カード番号]"],
    ["taro＠example.com", "[メール]"],
  ])
    expect(redactText(text)).toMatchObject({ text: out, state: "redacted" });
  const number = redactText("1234 5678 9012");
  expect(number.text).toBe("[個人番号]");
  expect(number.reasons).toContain("sensitive_category");
  const photo = redactText(
    "see https://photos.example.com/2024/38123456789_abc.jpg",
  );
  expect(photo.state).toBe("redacted");
  expect(photo.text).toBe("see https://photos.example.com");
});

test("time stamps, hashes and identifiers in technical context do not hold", () => {
  for (const text of [
    "ts 1734567890123",
    '{"created_at": 1700000000}',
    "exp=1712345678",
    "iat: 1712345678",
    "updated_at=20250101",
    "1700000000 INFO worker started",
    "[1700000000] WARN retry",
    "2025-01-01T10:00:00Z 1712345678",
    "session-20250101-abc12345.json",
    "z-index: 2147483647",
    "commit 3fa9c2e81234567d9e0f",
    "mask 0x12345678",
    "id 123e4567-e89b-12d3-a456-426614174000",
    "2019 2020 2021",
    "from 2024-01-31 2024-02-28",
  ])
    expect([text, state(text)]).not.toEqual([text, "held"]);
});

test("clean text keeps its exact characters, a changed one is folded", () => {
  const text = "ＡＢＣ商事の ｶﾀｶﾅ メモ\u200B";
  expect(redactText(text)).toMatchObject({ text, state: "clean" });
  expect(redactText("ｶﾀｶﾅ taro＠example.com").text).toBe("カタカナ [メール]");
});

test("dictionaries catch names without an honorific", () => {
  const r = redactText("山田 太郎 が対応", { members: ["山田 太郎"] });
  expect(r).toMatchObject({ text: "[メンバー] が対応", state: "redacted" });
  expect(redactText("ＡＣＭＥ社の件", { private: ["ACME"] }).text).toBe(
    "[非公開語]社の件",
  );
});

test("digit groups split by dots, slashes, brackets, dashes or several spaces are caught", () => {
  for (const [text, out] of [
    ["03(1234)5678", "[電話番号]"],
    ["TEL 03(1234)5678", "TEL [電話番号]"],
    ["携帯 090.1234.5678", "携帯 [電話番号]"],
    ["tel 03.1234.5678", "tel [電話番号]"],
    ["+81.90.1234.5678", "[電話番号]"],
    ["TEL:090/1234/5678", "TEL:[電話番号]"],
    ["090\u30fc1234\u30fc5678", "[電話番号]"],
    [
      "\uff10\uff19\uff10\u30fc\uff11\uff12\uff13\uff14\u30fc\uff15\uff16\uff17\uff18",
      "[電話番号]",
    ],
    ["090\u22121234\u22125678", "[電話番号]"],
    ["090\u20101234\u20105678", "[電話番号]"],
    ["090\u20131234\u20135678", "[電話番号]"],
    ["090\u30fb1234\u30fb5678", "[電話番号]"],
    ["090\u00b71234\u00b75678", "[電話番号]"],
    ["090  1234  5678", "[電話番号]"],
    ["090 - 1234 - 5678", "[電話番号]"],
    ["1234.5678.9012", "[個人番号]"],
    ["1234/5678/9012", "[個人番号]"],
    ["4111.1111.1111.1111", "[カード番号]"],
    ["4111/1111/1111/1111", "[カード番号]"],
  ])
    expect([text, redactText(text).text]).toEqual([text, out]);
  for (const text of [
    "Phone: 212.555.1234",
    "01.23.45.67.89",
    "212/555/1234",
    "account 1234.5678.90",
    "build 2026.12.01.1234567890",
  ])
    expect([text, state(text)]).toEqual([text, "held"]);
});

test("versions, addresses, dates, times, build stamps and spaced phone numbers stay as before", () => {
  for (const [text, out, s] of [
    ["version 1.2.3.4", "version [IP]", "redacted"],
    ["192.168.10.200", "[IP]", "redacted"],
    ["2026.12.01", "2026.12.01", "clean"],
    ["12:34:56.789", "12:34:56.789", "clean"],
    ["build 2026.12.01.1234", "build 2026.12.01.1234", "clean"],
    ["1,234,567,890 yen", "1,234,567,890 yen", "clean"],
    ["090-1234-5678", "[電話番号]", "redacted"],
    ["090 1234 5678", "[電話番号]", "redacted"],
    ["(03)1234-5678", "[電話番号]", "redacted"],
  ])
    expect(redactText(text)).toMatchObject({ text: out, state: s });
});

test("a time word or a date nearby does not make a number a time stamp", () => {
  for (const text of [
    "Call me any time 2125551234",
    "Line created 1712345678 for the new tenant",
    "her record was updated 1012345678 by the clerk",
    "last modified 2025550123",
    "next time 19850412",
    "last time 1234567890123",
    "2026-12-01 Reach Kim at 2125551234",
    "Reach Kim at 2125551234 before 2026-12-01",
    "Meeting 2026-12-01. Kim's cell 2125551234",
    "2026-12-01 お客様の管理コードは 1000012345 でした",
    "2026-12-01 彼は 19850412 生まれ",
    "2026-12-01 corporate 1234567890123",
    "2026-12-01T10:00:00Z started job 1712345678",
    "call me at 2125551234 tomorrow",
  ])
    expect([text, state(text)]).toEqual([text, "held"]);
  for (const text of [
    "ts=1700000000 level=info",
    "created_at=1712345678",
    '{"exp": 1712345678}',
    "createdAt 1712345678",
    "1712345678 INFO started",
    "time: 1712345678",
    "ts 1734567890123",
    "2025-01-01T10:00:00Z 1712345678",
    "1712345678 [2025-01-01 10:00:00]",
  ])
    expect([text, state(text)]).not.toEqual([text, "held"]);
  expect(redactText("2025-01-01T10:00:00Z 1712345678").text).toBe(
    "2025-01-01 1712345678",
  );
});

test("a source reference is checked as an identifier", () => {
  for (const ref of [
    "doc:7",
    "PROJ-123",
    "issue:1234567",
    "comment:1712345678",
    "repo/name#1234567",
    "tasklog:issue:PROJ-1234567",
    "550e8400-e29b-41d4-a716-446655440000",
    "doc:550e8400-e29b-41d4-a716-446655440000",
    "note:9f86d081884c7d659a2feaa0c55ad015",
    "https://example.com/issues/12345678",
    "chat:C0123456789:1712345678.000100",
  ])
    expect(redactSourceRef(ref)).toMatchObject({ text: ref, state: "clean" });
  for (const [ref, out] of [
    ["mail:taro@example.com", "mail:[メール]"],
    ["tel:03(1234)5678", "tel:[電話番号]"],
    ["phone:090.1234.5678", "phone:[電話番号]"],
    ["call:212.555.1234", "call:[電話番号]"],
    ["crm:\uff21\uff23\uff2d\uff25-7", "crm:[非公開語]-7"],
  ])
    expect(redactSourceRef(ref, { privateTerms: ["ACME"] })).toMatchObject({
      text: out,
      state: "redacted",
    });
});

test("delimited numbers with a single leading digit are held", () => {
  for (const text of [
    "1-212-555-1234",
    "Phone: 1-212-555-1234",
    "tel 1-212-555-1234",
    "fax 1-212-555-1234",
    "Call 1-800-555-0199 now",
    "1 212 555 1234",
    "1.212.555.1234",
    "PR 5 123-456-789",
  ])
    expect([text, state(text)]).toEqual([text, "held"]);
  for (const text of [
    "page 12-14, 20-22",
    "2024-01-31 2024-02-28",
    "build 2026.12.01.1234",
    "scores: 85 90 78 92",
    "Q4 2026-10-01 2026-12-31",
    "Phase 2 2026-12-01 2026-12-14",
    "1. 2024-01-31 2024-02-28",
    "Week 3 (2026-12-14 - 2026-12-20)",
    "v2 2026.12.01.1234",
    "top 5 2024 2025 2026",
    "6-2024/01/31",
  ])
    expect([text, state(text)]).toEqual([text, "clean"]);
});

test("Stage L secrets cover 24 of 26 credential shapes while leaving documented gaps unchanged", () => {
  const mustRedact: [string, string][] = [
    ['{"password": "synth-pw-value"}', "synth-pw-value"],
    ["{'api_key': 'synth-ak-value'}", "synth-ak-value"],
    ['{"client_secret": "synth-cs-value"}', "synth-cs-value"],
    ['{"access_token": "synth-at-value"}', "synth-at-value"],
    ['{"passwd": "synth-pd-value"}', "synth-pd-value"],
    ['{"pwd": "synth-pwd-val"}', "synth-pwd-val"],
    [
      "Authorization: Bearer AbCdEfGhIjKlMnOpQrSt1234",
      "AbCdEfGhIjKlMnOpQrSt1234",
    ],
    [
      "Authorization: Basic dXNlcjpzZWNyZXQtdmFsMQ==",
      "dXNlcjpzZWNyZXQtdmFsMQ==",
    ],
    ["postgres://admin:synthDbPass@db.internal:5432/app", "synthDbPass"],
    ["https://svc:synthUrlPw@example.invalid/api", "synthUrlPw"],
    ["curl -u alice:synthCurlPw https://example.invalid", "synthCurlPw"],
    ["curl --user=bob:synthCurlEq https://example.invalid", "synthCurlEq"],
    ["Cookie: session_id=synthCookieVal123", "synthCookieVal123"],
    ["Set-Cookie: sid=synthSetCookieVal456; HttpOnly", "synthSetCookieVal456"],
    ["glpat-1234567890abcdef1234", "glpat-"],
    ["whsec_1234567890abcdef1234", "whsec_"],
    ["npm_1234567890abcdef1234", "npm_"],
    ["hf_1234567890abcdef1234", "hf_"],
    ["dop_v1_1234567890abcdef1234", "dop_v1_"],
    ["shpat_1234567890abcdef1234", "shpat_"],
    ["xapp-1234567890abcdef1234", "xapp-"],
    ["sk_live_1234567890abcdef1234", "sk_live_"],
    ["SG.1234567890abcdef1234", "SG."],
    ["パスワードは z9X8c7V6 です", "z9X8c7V6"],
  ];
  expect(mustRedact.length).toBe(24);
  for (const [input, secret] of mustRedact) {
    const r = redactText(input);
    expect(r.text).not.toContain(secret);
    expect(r.state).not.toBe("clean");
    if (input.startsWith("https://"))
      expect(r.text).toBe("https://example.invalid/api");
    else expect(r.text).toContain("[秘密値]");
  }
  const knownGaps = ["a".repeat(40), "key=" + "AbCdEfGhIjKlMnOpQrStUvWxY"];
  for (const gap of knownGaps) {
    expect(redactText(gap).state).toBe("clean");
  }
});

test("home directory usernames become [ユーザー] while shared names and relative paths stay intact", () => {
  const cases: [string, string][] = [
    ["/Users/alice/work", "/Users/[ユーザー]/work"],
    ["/home/bob/notes", "/home/[ユーザー]/notes"],
    ["file:///Users/alice/a.md", "file:///Users/[ユーザー]/a.md"],
    ["/private/Users/alice/tmp", "/private/Users/[ユーザー]/tmp"],
    [
      "/System/Volumes/Data/Users/alice/x",
      "/System/Volumes/Data/Users/[ユーザー]/x",
    ],
    ["/host_mnt/Users/alice/repo", "/host_mnt/Users/[ユーザー]/repo"],
    ["/mnt/c/Users/alice/src", "/mnt/c/Users/[ユーザー]/src"],
    ["C:\\Users\\alice\\docs", "C:\\Users\\[ユーザー]\\docs"],
    ["C:\\\\Users\\\\alice\\\\docs", "C:\\\\Users\\\\[ユーザー]\\\\docs"],
    ["C:/Users/alice/docs", "C:/Users/[ユーザー]/docs"],
    ["%2FUsers%2Falice%2Ffile", "%2FUsers%2F[ユーザー]%2Ffile"],
    ["-Users-alice-proj", "-Users-[ユーザー]-proj"],
    [
      "/Users/taro.yamada and -Users-taro-yamada-repo",
      "/Users/[ユーザー] and -Users-[ユーザー]-repo",
    ],
    ["/home/runner/work", "/home/runner/work"],
    ["/home/ubuntu/app", "/home/ubuntu/app"],
    ["/home/node/dist", "/home/node/dist"],
    ["/home/root/bin", "/home/root/bin"],
    ["/Users/shared/assets", "/Users/shared/assets"],
    ["docs/home/index.md", "docs/home/index.md"],
  ];
  expect(cases.length).toBe(19);
  for (const [input, expected] of cases) {
    expect(redactText(input).text).toBe(expected);
  }
  expect(redactSourceRef("/Users/alice/notes.md")).toMatchObject({
    text: "/Users/[ユーザー]/notes.md",
    state: "redacted",
  });
  expect(redactSourceRef("session:-Users-alice-proj")).toMatchObject({
    text: "session:-Users-[ユーザー]-proj",
    state: "redacted",
  });
});

test("technical and common kanji compounds ending in 様 stay clean while names redact", () => {
  for (const word of [
    "API仕様",
    "同様",
    "多様",
    "模様",
    "異様",
    "有様",
    "王様",
  ])
    expect(redactText(word)).toMatchObject({ text: word, state: "clean" });
  expect(redactText("田中様に連絡")).toMatchObject({
    text: "[人名]様に連絡",
    state: "redacted",
  });
  expect(redactText("山田さんへ")).toMatchObject({
    text: "[人名]さんへ",
    state: "redacted",
  });
  // Stage A is intentionally deferred: unremoved numbers remain held in W0-9.
  for (const num of ["12345678", "order 12345678"]) {
    expect(redactText(num)).toMatchObject({
      state: "held",
      reasons: ["unremoved_number"],
    });
  }
});

test("Astra P1-03: short Basic/Cookie and lowercase bearer headers are redacted without breaking prose", () => {
  for (const [input, secret] of [
    ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["Cookie: id=abc", "id=abc"],
    ["authorization: bearer purplerosecanary", "purplerosecanary"],
    ["Proxy-Authorization: Token short99", "short99"],
    ["Set-Cookie: a=1", "a=1"],
  ]) {
    const r = redactText(input);
    expect(r.text).not.toContain(secret);
    expect(r.text).toContain("[秘密値]");
    expect(r.state).toBe("redacted");
  }
  for (const cleanText of [
    "Basic setup guide for deployment",
    "Basic settings",
    "Basic config" + "uration",
    "Basic information",
    "basic auth" + "entication",
    "The bearer of news arrived early",
  ]) {
    expect(redactText(cleanText)).toMatchObject({
      text: cleanText,
      state: "clean",
    });
  }
  const spaced = redactText("Cookie:    id=cyanCanary\nnext line");
  expect(spaced.state).toBe("redacted");
  expect(spaced.text).not.toContain("cyanCanary");
  expect(spaced.text).toContain("\nnext line");
  const tabbed = redactText("Set-Cookie:\t  \tsid=tealCanary\nkeep me");
  expect(tabbed.state).toBe("redacted");
  expect(tabbed.text).not.toContain("tealCanary");
  expect(tabbed.text).toContain("\nkeep me");
  expect(redactText("Basic dXNlcjpwYXNz").state).toBe("redacted");
  expect(redactText("Basic dXNlcjpwYXNz").text).not.toContain("dXNlcjpwYXNz");
  expect(redactText("Bearer tok_12345").state).toBe("redacted");
  expect(redactText("Bearer tok_12345").text).not.toContain("tok_12345");
});
