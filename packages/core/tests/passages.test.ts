import { appendFileSync } from "node:fs";
import { afterAll, expect, test } from "bun:test";
import { datedPhrases, readPassages } from "../src";
import { dayIn } from "../src/dating";
import { registry } from "../src/driver";
import { readerTokens, speakersIn } from "../src/sessions";
import { ledger, member, owner, stranger } from "./ledger-kit";
afterAll(() => {
  if (process.env.SQL_CAPTURE)
    appendFileSync(
      process.env.SQL_CAPTURE,
      JSON.stringify([...registry]) + "\n",
    );
});
// A Wednesday.
const at = (text: string, written = "2024-05-15") =>
  datedPhrases(text, written).map((x) =>
    [x.text, x.from, x.to].filter(Boolean).join(" "),
  );

test("clear relative dates get the days they meant", () => {
  for (const [text, ...want] of [
    ["I met her yesterday.", "yesterday 2024-05-14"],
    [
      "The day before yesterday it broke",
      "The day before yesterday 2024-05-13",
    ],
    ["Back the day after tomorrow", "the day after tomorrow 2024-05-17"],
    ["three days ago", "three days ago 2024-05-12"],
    ["two weeks ago", "two weeks ago 2024-04-29 2024-05-05"],
    ["a month ago", "a month ago 2024-04-01 2024-04-30"],
    ["5 years ago", "5 years ago 2019-01-01 2019-12-31"],
    ["last Friday", "last Friday 2024-05-10"],
    [
      "last week and next month",
      "last week 2024-05-06 2024-05-12",
      "next month 2024-06-01 2024-06-30",
    ],
    ["last weekend", "last weekend 2024-05-11 2024-05-12"],
    ["昨日と一昨日", "昨日 2024-05-14", "一昨日 2024-05-13"],
    ["先週の金曜日に会った", "先週の金曜日 2024-05-10"],
    ["来週末は旅行", "来週末 2024-05-25 2024-05-26"],
    ["先月の20日に解約", "先月の20日 2024-04-20"],
    ["去年の5月から", "去年の5月 2023-05-01 2023-05-31"],
    ["三日前に届いた", "三日前 2024-05-12"],
    [
      "２週間前と十年前",
      "２週間前 2024-04-29 2024-05-05",
      "十年前 2014-01-01 2014-12-31",
    ],
  ])
    expect([text, ...at(text!)]).toEqual([text!, ...want]);
  expect(at("a month ago and last month", "2024-01-31")).toEqual([
    "a month ago 2023-12-01 2023-12-31",
    "last month 2023-12-01 2023-12-31",
  ]);
});
test("vague words, other anchors and look-alikes are left alone", () => {
  for (const text of [
    "recently, a few days ago, on Friday, some time ago",
    "about two weeks ago, 2 or 3 days ago, more than a year ago",
    "the day before the launch, the last week of May, the next month",
    "last Tuesday",
    "最近、数日前、先日、週末",
    "試験の3日前、3日前後、約2年前、昨年度、明日香さん",
    "来週の土日",
    "先月の45日",
  ])
    if (text === "来週の土日")
      expect(at(text)).toEqual(["来週 2024-05-20 2024-05-26"]);
    else expect([text, ...at(text)]).toEqual([text]);
  expect(at("last weekend", "2024-05-18")).toEqual([]);
});
test("a day is the reader's day, and speakers come from the text", () => {
  const t = Date.UTC(2024, 4, 14, 20);
  expect([dayIn(t), dayIn(t, "Asia/Tokyo")]).toEqual([
    "2024-05-14",
    "2024-05-15",
  ]);
  expect(speakersIn("User: hi\nassistant: hello\nuser: bye")).toEqual([
    "user",
    "assistant",
  ]);
  expect(speakersIn('{"speaker": "Ana", "text": "hi"}')).toEqual(["Ana"]);
  expect(speakersIn("Note: read the manual\nTip: twice")).toEqual([]);
});

async function boot(config: Parameters<typeof ledger>[0] = {}) {
  const s = await ledger(config);
  const read = async (query: string, more = {}, as = owner) =>
    s.api.recall(as, {
      query,
      abstain: "off",
      contextTokens: 7000,
      ...more,
    });
  return { ...s, read };
}
test("every hit says when and who, and its body is as it was stored", async () => {
  const s = await boot();
  await s.say("The parser broke yesterday.");
  const body = "user: The parser broke yesterday.",
    said = s.clock.now - 3600000,
    [m] = (await s.api.recall(owner, { query: "parser broke" })).memories;
  expect(m).toMatchObject({
    body,
    when: dayIn(said),
    speakers: ["user"],
    dates: [{ text: "yesterday", from: dayIn(said - 86400000) }],
  });
  const off = await boot({ time: { notes: false } } as never);
  await off.say("The parser broke yesterday.");
  const [n] = (await off.api.recall(owner, { query: "parser broke" })).memories;
  expect([n.when, n.speakers, n.dates]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});
test("a record without a date of its own gets none", async () => {
  const s = await boot();
  await s.api.retain(owner, {
    scope: "team",
    body: "The parser broke yesterday.",
  });
  const [m] = (await s.api.recall(owner, { query: "parser broke" })).memories;
  expect([m.when, m.dates]).toEqual([undefined, undefined]);
});
test("passages: conversations oldest first, only on request, within the budget", async () => {
  const s = await boot();
  await s.say("The parser limit is 10 lines.");
  await s.say("The parser limit is 20 lines now, and the parser is fast.");
  const plain = await s.api.recall(owner, { query: "parser limit" });
  expect(plain.passages).toBeUndefined();
  const r = await s.read("parser limit"),
    text = readPassages(r.passages!, r.passage_info);
  expect(r.passages!.map((x) => x.text)).toEqual([
    "user: The parser limit is 10 lines.",
    "user: The parser limit is 20 lines now, and the parser is fast.",
  ]);
  expect(text).toStartWith("Oldest first.");
  expect(text).toContain(`[${r.passages![0].when} (`);
  expect(r.passage_info!.tokens).toBe(readerTokens(text));
  for (const bad of [499, 32001, 1.5])
    expect(s.read("parser", { contextTokens: bad })).rejects.toThrow(
      "INVALID_INPUT",
    );
});
test("documents keep the order of the ranking", async () => {
  const s = await boot();
  await s.api.retain(owner, {
    scope: "team",
    body: "Notes on many things, one of them the parser.",
    mentionedAt: "2020-01-01",
  });
  await s.api.retain(owner, {
    scope: "team",
    body: "Parser limit: the parser limit is 20 lines.",
    mentionedAt: "2024-01-01",
  });
  const r = await s.read("parser limit");
  expect(r.passages!.map((x) => x.rank)).toEqual([0, 1]);
  expect(r.passage_info!.oldest_first).toBe(false);
});
test("a reader without the scope gets no passage", async () => {
  const s = await boot();
  await s.say("The parser limit is 10 lines.");
  expect((await s.read("parser limit", {}, stranger)).passages).toEqual([]);
  expect((await s.read("parser limit", {}, member)).passages).toHaveLength(1);
});
