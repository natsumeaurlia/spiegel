import { expect, test } from "bun:test";
import { parseWikiNote, wikiGraph, wikiPath, wikiBody } from "../src/wiki";
test("Markdown properties, source references and links are indexed without evaluating code or HTML", () => {
  const page = parseWikiNote(
    "旅/天気.md",
    [
      "---",
      'title: "海の色"',
      "aliases: [空, sky]",
      "tags:",
      "  - 海/旅",
      "sources:",
      "  - '[[観測ノート#降雨]]'",
      "  - https://example.org/data",
      "spiegel_query: 風の強さは？",
      "---",
      "# 表題",
      "[[天気#雨|降雨]] と ![[湖]] #松島",
      "[風](../風.md#海)",
      "[skip](https://example.org/x.md)",
      "~~~ts",
      "[[not a link]] #fake",
      "~~~",
      "    [[ignored]]",
      "`[[private]]`",
    ].join("\r\n"),
  );
  expect(page.title).toBe("海の色");
  expect(page.aliases).toEqual(["空", "sky"]);
  expect(page.links).toEqual(["天気", "湖", "../風.md", "観測ノート"]);
  expect(page.tags).toEqual(["海/旅", "松島"]);
  expect(page.sources).toHaveLength(2);
  expect(page.query).toBe("風の強さは？");
  expect(wikiBody("line\n---\ntags: [bad]\n---\n").head).toBe("");
});
test("relative links, disambiguation, backlinks and lint operate on the supplied pages only", () => {
  const pages = [
    parseWikiNote(
      "港/会議.md",
      "[[記録]] [[記録|もう一つ]] [[../山/記録]] [[不明#日程]]",
    ),
    parseWikiNote("港/記録.md", "---\naliases: [海ノート]\n---\n# 初回"),
    parseWikiNote("山/記録.md", "# 初回"),
    parseWikiNote("索引.md", "[[記録]] [[海ノート]] [[#本頁]]"),
    parseWikiNote("単独.md", "メモ"),
  ];
  const graph = wikiGraph(pages);
  expect(graph.resolve(pages[0], "記録")).toBe(pages[1]);
  expect(graph.resolve(pages[3], "海ノート")).toBe(pages[1]);
  expect(graph.backlinks.get("港/記録.md")).toEqual([pages[0], pages[3]]);
  expect(graph.backlinks.get("山/記録.md")).toEqual([pages[0]]);
  expect(graph.problems.map((p) => p.reason)).toEqual(["missing", "ambiguous"]);
  expect(graph.orphans).toEqual([pages[4]]);
  expect(
    wikiGraph([...pages, parseWikiNote("単独.md", "別の版")]).collisions.length,
  ).toBe(1);
});
test("vault paths are portable, never filesystem instructions", () => {
  for (const name of [
    "/root",
    "..",
    "x/../file",
    "./ok",
    "bad//path",
    ".obsidian/mine",
    "A:\\folder",
    "con.md",
    "a#?",
    "A. ",
    "x/.. ",
    "foo/\u0000bad",
    "f|g",
    "a".repeat(255),
  ])
    expect(() => wikiPath(name)).toThrow();
  expect(wikiPath("資料/日本語")).toBe("資料/日本語.md");
  expect(wikiPath("cafe\u0301.MD")).toBe("café.MD");
});
test("query list properties preserve independent requests and punctuation", () => {
  const first = "図書館の『開館時間』を確認";
  const second = "Order A, B and C #inventory";
  const page = parseWikiNote(
    "案内.md",
    [
      "---",
      "spiegel_query:",
      "  - " + JSON.stringify(first),
      "  - " + JSON.stringify(second),
      "---",
      "# 案内",
    ].join("\n"),
  );
  const expected = "- " + first + "\n- " + second;
  expect(page.query).toBe(expected);
  const scalar = parseWikiNote(
    "案内.md",
    "---\nspiegel_query: " + JSON.stringify(expected) + "\n---\n# 案内",
  );
  expect(scalar.query).toBe(expected);
  expect(page.tags).toEqual([]);
});
