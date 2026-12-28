import { expect, test } from "bun:test";
import {
  calendarHints,
  citedAnswer,
  recordExcerpt,
} from "../src/recall/synthesis";
import { quote } from "../src/policy";

test("a long note can ground a late answer without detaching speakers from their words", () => {
  const preamble = "資材の確認事項です。".repeat(180);
  const answer = "仮設通路の閉鎖は金曜の午後です。";
  const text = preamble + "🌱" + answer;
  const q = "仮設通路の閉鎖はいつ？";
  for (const n of [300, 1200]) {
    const shown = recordExcerpt(text, q, n, false);
    expect(shown).toContain(answer);
    expect(shown.length).toBeLessThanOrEqual(n);
    expect(text).toContain(shown);
    expect(decodeURIComponent(encodeURIComponent(shown))).toBe(shown);
    expect(recordExcerpt(text, q, n, true)).not.toContain(answer);
    expect(recordExcerpt("会話\nassistant: " + text, q, n, false)).toContain(
      "assistant:",
    );
    expect(recordExcerpt(text, "別の話", n, false)).toEqual(text.slice(0, n));
  }
});

test("structured quotes can render source IDs even when a model skips inline formatting", () => {
  const excerpts = new Map([
    [4, "入場券は４００円"],
    [5, "案内料は百円です。"],
  ]);
  const a = { id: 4, text: "入場券は400円" };
  const b = { id: 5, text: "案内料は百円" };
  expect(citedAnswer("計500円です。", [a, b, a], excerpts)).toEqual({
    ids: [4, 5],
    text: "計500円です。 [m4] [m5]",
  });
  expect(citedAnswer("400円 [m4]。", [a], excerpts)?.text).toBe("400円 [m4]。");
  for (const bad of [
    "",
    "  ",
    "金額 [m5]",
    "金額 [m9]",
    "金額 [m4] [m9]",
    "[m4]",
    "金額 [m04]",
    "金額 [m4] [M9]",
    "金額 [M9]",
    "金額 [m5",
    "額".repeat(3999),
    "額".repeat(4000) + " [m4]",
  ]) {
    expect(citedAnswer(bad, [a], excerpts)).toBeNull();
  }
  for (const bad of [
    [],
    [null],
    [{ id: 4, text: "    " }],
    [{ ...a, id: 5 }],
    [{ id: 9, text: "別の記録" }],
    [{ id: 4, text: "入場券は800円" }],
    [a, { ...b, id: 6 }],
  ]) {
    expect(citedAnswer("計500円です。", bad, excerpts)).toBeNull();
  }
});

test("quotes match only a contiguous passage that reached the reader", () => {
  const text =
    "展示物 \u200b[m4] の移動は保留。" +
    "水曜定休。".repeat(300) +
    "解説会は来春。";
  const shown = recordExcerpt(text, "展示物", 300, false);
  const sent = quote(shown);
  expect(sent).toContain("展示物 (m4] の移動は保留");
  const excerpts = new Map([[7, shown]]);
  const check = (text: string) =>
    citedAnswer("保留です。", [{ id: 7, text }], excerpts);
  expect(check("展示物 [m4] の移動")).toBeNull();
  expect(check("解説会は来春")).toBeNull();
  expect(check("展示物 (m4] の移動")?.ids).toEqual([7]);
});

test("spoken dates support intervals across leap days and year changes", () => {
  expect(calendarHints("昨日納品した。", "2024-03-01", "2024-03-02")).toBe(
    "昨日=2024-02-29 (2d before As of)",
  );
  expect(calendarHints("先月支払った。", "2026-01-02", "2026-01-03")).toBe(
    "先月=2025-12-01..2025-12-31",
  );
  expect(calendarHints("いつか再開する。", "2024-04-01", "2024-04-20")).toBe(
    "",
  );
  expect(calendarHints("明日送ります。", "2026-01-02", "2026-01-02")).toBe(
    "明日=2026-01-03",
  );
  const excerpts = new Map([[4, "備品 A&B を発注"]]);
  expect(
    citedAnswer("発注済み", [{ id: 4, text: "備品 A&amp;B" }], excerpts)?.ids,
  ).toEqual([4]);
  expect(
    citedAnswer("発注済み", [{ id: 4, text: "備品 A&amp;C" }], excerpts),
  ).toBeNull();
});
