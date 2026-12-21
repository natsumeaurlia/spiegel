import { test, expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src";
import { deploy } from "../src/deploy";

test("retain sends identifier source references as written and replaces an address", async () => {
  const sent: { source?: { ref: string } }[] = [];
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      sent.push(await r.json());
      return Response.json({});
    },
  });
  const file = join(await mkdtemp(join(tmpdir(), "spiegel-cli-")), "note.txt");
  await writeFile(file, "Vendor review notes");
  const uuid = "doc:550e8400-e29b-41d4-a716-446655440000";
  for (const ref of [uuid, "issue:1234567", "mail:taro@example.com"])
    await main([
      "retain",
      "--url",
      server.url.origin,
      "--token",
      "t",
      "--scope",
      "space",
      "--source-ref",
      ref,
      "--json",
      file,
    ]);
  expect(sent.map((x) => x.source?.ref)).toEqual([
    uuid,
    "issue:1234567",
    "mail:[メール]",
  ]);
});

test("deploy dry-run parses wrangler.jsonc and optional binding configs", async () => {
  let shown: unknown;
  await deploy("my-spiegel", ["vectorize"], true, (v) => {
    shown = v;
  });
  expect(shown).toMatchObject({
    name: "my-spiegel",
    features: ["vectorize"],
  });
});
