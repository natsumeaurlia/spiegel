import { expect, test } from "bun:test";
import { missingPremises } from "../src/recall/premises";
import { ledger, owner } from "./ledger-kit";

const note = (body: string, aliases: string[] = []) => ({
  body,
  title: "",
  aliases,
  canonical_name: null,
  injection_warning: false,
  evidence: "lexical" as const,
});
test("a similar record cannot establish the identity of a named person or object", () => {
  const quote = note(
    "祖父からもらった陶器を飾った。青田さんが作った『夕雲』だ。",
  );
  expect(missingPremises("父からもらった陶器は何？", [quote])).toEqual(["父"]);
  expect(
    missingPremises("おじいちゃんからもらった陶器は何？", [quote]),
  ).toEqual([]);
  expect(missingPremises("赤沢さんが作った陶器は？", [quote])).toEqual([
    "赤沢",
  ]);
  expect(missingPremises("『朝霧』を作ったのは誰？", [quote])).toEqual([
    "朝霧",
  ]);
  expect(
    missingPremises("『朝霧』を作ったのは誰？", [
      quote,
      { ...note("朝霧"), evidence: "context" },
      { ...note("朝霧"), injection_warning: true },
    ]),
  ).toEqual(["朝霧"]);
  expect(
    missingPremises("『朝霧』を作ったのは誰？", [
      note("陶器を作った。", ["朝霧"]),
    ]),
  ).toEqual([]);
});
test("look for both operands and normalize units, case, width and kana", () => {
  const a = note("ひかりの運賃は8000円。ＭＸ－４２の給水タンクは容量２Ｌ。");
  const b = note("こだまの運賃は7000円。");
  const q = "ヒカリとコダマの運賃の差額は？";
  expect(missingPremises(q, [a])).toEqual(["コダマ"]);
  expect(missingPremises(q, [a, b])).toEqual([]);
  expect(missingPremises("mx-42の2リットルのタンクはどれ？", [a])).toEqual([]);
  expect(missingPremises("mx-420の12Lのタンクはどれ？", [a])).toEqual([
    "mx-420",
    "12L",
  ]);
  expect(
    missingPremises("1月と2月の運賃の差額は？", [note("1月に更新")]),
  ).toEqual([]);
  expect(missingPremises("Where was MX-420 made?", [a])).toEqual([]);
});
test("a separate audience and a close match cannot complete a premise", async () => {
  const s = await ledger({ values: { enabled: true, resolve: true } });
  const body = "図書館の移動展示室の開館時間は午前9時。『北館』で開催する。";
  await s.say(body);
  await s.say("『南館』の図書館の移動展示室の開館時間は午後3時。", {
    scope: "other",
  });
  const req = {
    query: "『南館』の図書館の移動展示室の開館時間は？",
    scope: ["team"],
  };
  const related = await s.api.recall(owner, req);
  expect(related.memories[0].body).toContain("北館");
  const read = await s.api.recall(owner, { ...req, evidencePolicy: "answer" });
  expect(read.status).toBe("partial");
  expect(read.missing).toContain("南館");
  const check = await s.api.reflect(owner, req);
  expect(check.answerable).toBeFalse();
  expect(check.missing_aspects).toEqual(["南館"]);
  expect(check.status).toBe("partial");
  expect(JSON.stringify(check)).not.toContain("午後3時");
  const found = await s.api.reflect(owner, { ...req, scope: ["other"] });
  expect(found.missing_aspects).toEqual([]);
  expect(found.status).toBe("grounded");
});

test("a quotation about an adjacent activity needs a matching object", () => {
  const q = "公民館で友人と体操をするのは何曜日？";
  const mismatch = "水曜は友人と散歩をする。";
  expect(missingPremises(q, [note(mismatch)])).toEqual(["体操"]);
  for (const source of [
    note(mismatch, ["体操"]),
    note("土曜には友人と体操をする。ついでに散歩もする。"),
    note("水曜は家族と散歩をする。"),
    note("水曜は友人と散歩を楽しむ。"),
    note("近くでストレッチするのは毎週木曜。"),
  ])
    expect(missingPremises(q, [source])).toEqual([]);
  expect(missingPremises("友人と何をする？", [note(mismatch)])).toEqual([]);
});
