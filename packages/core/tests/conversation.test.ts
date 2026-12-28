import { expect, test } from "bun:test";
import { demoteWeakReranks, listParts } from "../src/recall/conversation";

test("only weak additional reranker admissions lose their evidence status", () => {
  const item = (
    score: number,
    logit: number | null,
    rule: string | null = "R6",
  ) => ({
    score,
    rerank_logit: logit,
    rule,
  });
  const only = item(0.05, -2);
  demoteWeakReranks([only], 3);
  expect(only.rule).toBe("R6");
  const ranked = [
    item(1, 6, null), // Ignored when choosing the best admitted evidence.
    item(0.6, 0, "R2"),
    item(0.3, 1),
    item(0.25, 3),
    item(0.24, 1),
    item(0.2, -2, "R2"),
    item(0.1, null),
  ];
  demoteWeakReranks(ranked, 3);
  expect(ranked.map((x) => x.rule)).toEqual([
    null,
    "R2",
    "R6",
    "R6",
    null,
    "R2",
    "R6",
  ]);
  expect(ranked[4].score).toBe(0.24);
});

test("a low-confidence leader cannot discard a separately distinctive exchange", () => {
  const lead = { rule: "R2", score: 0.8, rerank_logit: 2 };
  const rare = { rule: "R6", score: 0.25, rerank_logit: 1, ln_e: -5 };
  const common = { ...rare, ln_e: 0 };
  demoteWeakReranks([lead, rare, common], 3);
  expect(rare.rule).toBe("R6");
  expect(common.rule).toBeNull();
  demoteWeakReranks([{ ...lead, rerank_logit: 4 }, rare], 3);
  expect(rare.rule).toBeNull();
});

test("a heading cannot make an ordinary passage into a list of searches", () => {
  const first =
    "次回の研究会で使う会議室の鍵を何時に受け取るか、受付時間を含めて確認してください。";
  const second =
    "先週の懇親会で会計を担当した人が、領収書をどこに保管したかを確かめてください。";
  expect(listParts("記録\n" + first + second)).toEqual([]);
  const items = listParts(["記録", first, second, first, second].join("\n"));
  expect(items.length).toBeGreaterThan(1);
  expect(items.length).toBeLessThanOrEqual(3);
  expect(items.join("\n")).toBe(
    ["記録", first, second, first, second].join("\n"),
  );
});
