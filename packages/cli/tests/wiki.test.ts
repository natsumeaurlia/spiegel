import { test, expect } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectWiki, remoteWiki, type WikiCall } from "../src/wiki";
import { workerFixture } from "../../worker/tests/fixture";

test("local-only inspection, import retries, conflicts and lossless export of a large note", async () => {
  const root = await mkdtemp(join(tmpdir(), "spiegel-wiki-"));
  try {
    const folder = join(root, "notes"),
      out = join(root, "copy");
    await mkdir(folder);
    await mkdir(join(folder, ".hidden"));
    await writeFile(join(folder, ".hidden", "private.md"), "unrelated");
    await writeFile(join(folder, "image.png"), "ignore");
    await symlink(
      join(folder, ".hidden", "private.md"),
      join(folder, "link.md"),
    );
    const content =
      "---\r\ntitle: 海底地図\r\nsources:\r\n  - raw/船誌.md\r\n---\r\n" +
      "航海記録の続き。  \r\n".repeat(2100) +
      "\r\n# 末尾の覚書  \r\n";
    expect(content.length).toBeGreaterThan(20000);
    await writeFile(join(folder, "map.md"), content);
    await writeFile(join(folder, "contact.md"), content + "a@example.org");
    await writeFile(join(folder, "index.md"), "[[map|海図]] と [[不明]]");
    await writeFile(join(folder, "huge.md"), "a".repeat(60001));
    const preview = await inspectWiki(folder);
    expect(preview).toMatchObject({
      files: 4,
      eligible: 2,
      external_sources: 2,
      missing: 1,
      rejected: { privacy: 1, too_large: 1 },
    });
    expect(JSON.stringify(preview)).not.toContain("example.org");
    const { owner, send, body } = await workerFixture();
    const call: WikiCall = async (path, input) => {
      const response = await send("/api/" + path, owner, input);
      if (response.status === 409) throw Error("Request failed (409) CONFLICT");
      if (!response.ok) throw Error("wiki request returned " + response.status);
      return body(response);
    };
    const upload = () =>
      inspectWiki(folder, { prefix: "wiki" }, { call, scope: "space" });
    expect(await upload()).toMatchObject({ created: 2 });
    expect(await upload()).toMatchObject({ unchanged: 2 });
    await writeFile(join(folder, "index.md"), "new");
    expect(await upload()).toMatchObject({ conflicts: 1, unchanged: 1 });
    expect(await remoteWiki(call, "space", "lint")).toMatchObject({
      notes: 2,
      missing: 1,
      external_sources: 1,
    });
    expect(await remoteWiki(call, "space", "export", out)).toEqual({
      exported: 2,
    });
    expect(await readFile(join(out, "wiki", "map.md"), "utf8")).toBe(content);
    expect(await readFile(join(out, "wiki", "index.md"), "utf8")).toContain(
      "[[map",
    );
    await expect(remoteWiki(call, "space", "export", out)).rejects.toThrow();
    await expect(
      remoteWiki(
        async () => ({ items: [{ id: 1, path: "../other.md" }] }) as never,
        "space",
        "export",
        join(root, "bad"),
      ),
    ).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
