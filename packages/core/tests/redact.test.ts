import { test, expect } from "bun:test";
import { redactText } from "../src/redact";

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
