import { afterAll, beforeAll, test, expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src";
import { deploy, parseConfig } from "../src/deploy";

// These tests cover the strict rules; the CLI itself starts out personal.
beforeAll(() => void (process.env.SPIEGEL_PRIVACY = "strict"));
afterAll(() => void delete process.env.SPIEGEL_PRIVACY);

test("retain sends identifier source references as written and replaces an address", async () => {
  const sent: { source?: { ref: string }; chunk: string }[] = [];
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
      ...(ref === uuid ? ["--paragraphs"] : []),
      "--json",
      file,
    ]);
  expect(sent.map((x) => x.chunk)).toEqual(["paragraph", "auto", "auto"]);
  expect(sent.map((x) => x.source?.ref)).toEqual([
    uuid,
    "issue:1234567",
    "mail:[メール]",
  ]);
});

test("malformed JSONC throws SyntaxError while remarks and a final comma parse", () => {
  for (const raw of ["{ , }", "[1/**/2]"])
    expect(() => parseConfig(raw)).toThrow(SyntaxError);
  expect(parseConfig('// c\n{"a": [1, 2,], /* b */}')).toEqual({ a: [1, 2] });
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

test("sessions append sends tool calls and outputs, cleaned, and splits a long file", async () => {
  const sent: any[] = [];
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      sent.push(await r.json());
      return Response.json({});
    },
  });
  const run = (...args: string[]) =>
    main([...args, "--url", server.url.origin, "--token", "t", "--json"]);
  const to = ["sessions", "append", "task-1", "--scope", "space"];
  const calls = [
    {
      id: "c1",
      name: "shell",
      arguments: { command: "mail taro@example.com" },
    },
  ];
  await run(
    ...to,
    "--role",
    "assistant",
    "--id",
    "m1",
    "--tool-calls",
    JSON.stringify(calls),
  );
  await run(
    ...to,
    "--role",
    "tool",
    "--id",
    "m2",
    "--tool-call-id",
    "c1",
    "--tool-name",
    "shell",
    "--tool-output",
    "sent to taro@example.com",
  );
  expect(sent.map((x) => x.messages[0])).toEqual([
    {
      id: "m1",
      role: "assistant",
      toolCalls: [
        { id: "c1", name: "shell", arguments: { command: "mail [メール]" } },
      ],
    },
    {
      id: "m2",
      role: "tool",
      toolCallId: "c1",
      toolName: "shell",
      toolOutput: "sent to [メール]",
    },
  ]);
  sent.length = 0;
  const file = join(await mkdtemp(join(tmpdir(), "spiegel-cli-")), "m.json");
  const chat = Array.from({ length: 120 }, (_, i) => ({
    id: "x" + i,
    role: "tool",
    tool_call_id: "c" + i,
    content: "ok",
  }));
  await writeFile(file, JSON.stringify(chat));
  await run(...to, "--messages", file, "--turn-end");
  expect(sent.map((x) => [x.messages.length, x.turnEnd])).toEqual([
    [100, undefined],
    [20, true],
  ]);
  expect(sent[0].messages[3]).toEqual({
    id: "x3",
    role: "tool",
    toolCallId: "c3",
    content: "ok",
  });
  await expect(run(...to, "--role", "tool", "--id", "m3")).rejects.toThrow(
    "--tool-output",
  );
  sent.length = 0;
  await run("recall", "deploy error", "--sessions");
  await run("recall", "deploy error", "--exclude-session", "task-1");
  expect(sent.map((x) => x.sessions)).toEqual([
    true,
    { excludeSessionId: "task-1" },
  ]);
});

test("BGE-M3 gets its own text index on either deployment tier", async () => {
  for (const tier of [[], ["free"]]) {
    let shown: unknown;
    await deploy(
      "my-spiegel",
      tier,
      true,
      (v) => {
        shown = v;
      },
      "bge-m3",
    );
    expect(shown).toMatchObject({
      features: ["vectorize"],
      plan: expect.arrayContaining([
        "use my-spiegel-memories-m3 with SPIEGEL_EMBEDDING_DIMS=1024",
      ]),
    });
  }
  await expect(
    deploy("my-spiegel", [], true, () => {}, "misspelling"),
  ).rejects.toThrow("Unknown embedding");
});
