import { expect, test } from "bun:test";
import { preferSummary } from "../src/recall/document";

const body = "拠点名：桜倉庫\n担当：営業部\n受付時間：9時から";
function passage(
  seq: number,
  text: string,
  key: string | undefined = "A",
  score = 1,
  rule: string | null = "R2",
) {
  return { key, score, rule, m: { source_seq: seq, body: text } };
}
const documentKey = (hit: ReturnType<typeof passage>) => hit.key || undefined;

test("a competitive structured summary stays inside its own document's slots", () => {
  const top = passage(4, "桜倉庫に関する議事録"),
    other = passage(3, "桜倉庫の前身", "B"),
    summary = passage(0, body, "A", 0.8);
  const hits = [top, other, summary];
  preferSummary("桜倉庫の窓口は？", hits, documentKey);
  expect(hits).toEqual([summary, other, top]);
  expect(hits[0]).toBe(summary);
  expect(summary.score).toBe(0.8);
  const en = [top, passage(0, "|Site=Harbor|Desk=East|Floor=2")];
  preferSummary("Where is the Harbor front desk?", en, documentKey);
  expect(en[0].m.source_seq).toBe(0);
});

test("never exchange scopes, tiers, an excluded source, or a weak, exact or unrelated hit", () => {
  const top = passage(4, "桜倉庫のメモ"),
    summary = passage(0, body);
  for (const [a, b] of [
    [top, passage(0, body, "B")],
    [top, passage(0, body, "")],
    [top, passage(0, body, "A", 0.59)],
    [top, passage(0, body, "A", 1, null)],
    [top, passage(0, body.replace("桜倉庫", "港倉庫"))],
    [top, passage(0, "拠点名 = 桜倉庫 | 時刻 = | 担当 = | 備考 = 東門")],
    [top, passage(0, "部署=桜倉庫|部署=営業|部署=開発")],
    [top, passage(1, body)],
    [passage(4, "桜倉庫", "A", 1, "R1"), summary],
  ]) {
    const hits = [a, b];
    preferSummary("桜倉庫の窓口は？", hits, documentKey);
    expect(hits).toEqual([a, b]);
  }
});
