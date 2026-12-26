import { expect, test } from "bun:test";
import { preview } from "../src/wiki-import";
import type { WikiPage } from "@natsumeaurlia/spiegel-core";

function note(path: string, text: string | Uint8Array<ArrayBuffer> = "記録") {
  const f = new File([text], path.split("/").at(-1)!);
  Object.defineProperty(f, "webkitRelativePath", { value: path });
  return f;
}
test("local preview preserves Markdown and never chooses among colliding files", async () => {
  const text = "\uFEFF---\r\naliases: [船旅]\r\n---\r\n# 港の旅  \r\n";
  const files = [
    note("vault/航路.md", text),
    note("vault/.obsidian/log.md"),
    note("vault/map.png"),
    note("vault/AnCHOR.md"),
    note("vault/anchor.MD"),
    note("vault/existing.md"),
    note("vault/ハ\u309Aン.md"),
    note("vault/パン.md"),
  ];
  const rows = await preview(
    files,
    [{ path: "Existing.md" } as WikiPage],
    false,
  );
  expect(rows[0]).toEqual({ path: "航路.md", markdown: text });
  expect(rows.slice(1).map((x) => x.reason)).toEqual([
    "duplicate",
    "duplicate",
    "exists",
    "duplicate",
    "duplicate",
  ]);
  expect(rows.filter((x) => x.markdown)).toHaveLength(1);
  expect((await preview([files[0]], [], true))[0].path).toBe("vault/航路.md");
});
test("local preview removes contents from all rejected entries", async () => {
  const files = [
    note("A.md", new Uint8Array([0xc0, 0xfe])),
    note("B.md", "  "),
    note("C.md", "a\0b"),
    note("D.md", "海".repeat(60001)),
    note("E.md", "contact@example.com"),
    note(
      "F.md",
      "---\nspiegel_query: " + "Q".repeat(1030) + "\n---\n# タイトル",
    ),
    note("G?.md"),
    note("contact@example.com.md"),
  ];
  const rows = await preview(files, [], false);
  expect(rows.map((x) => x.reason)).toEqual([
    "encoding",
    "empty",
    "empty",
    "size",
    "privacy",
    "query",
    "path",
    "privacy",
  ]);
  expect(rows.every((x) => !("markdown" in x))).toBeTrue();
});
