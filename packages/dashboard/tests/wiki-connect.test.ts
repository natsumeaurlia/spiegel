import { expect, test } from "bun:test";
import { connection, scopedKeys } from "../src/wiki-connect";

const origin = "https://example.org";
test("a wiki connection never includes ordinary memory grants or a plaintext key", () => {
  const cfg = connection(origin, "project:青山", true, false)!;
  expect(cfg.url).toBe(origin + "/mcp/kb/project%3A%E9%9D%92%E5%B1%B1/");
  expect(cfg.grants).toEqual(["wiki:read"]);
  expect(Bun.TOML.parse(cfg.codex)).toEqual({
    mcp_servers: {
      spiegel_wiki: {
        url: cfg.url,
        bearer_token_env_var: "SPIEGEL_WIKI_TOKEN",
      },
    },
  });
  expect(JSON.parse(cfg.claude)).toEqual({
    mcpServers: {
      spiegel_wiki: {
        type: "http",
        url: cfg.url,
        headers: { Authorization: "Bearer ${SPIEGEL_WIKI_TOKEN}" },
      },
    },
  });
  expect(connection(origin, "space", true, true)?.grants).toEqual([
    "wiki:read",
    "wiki:draft",
  ]);
  const memory = connection(origin, "space", false, true)!;
  expect(memory.url).toEqual(origin + "/mcp/space/");
  expect(memory.grants).toEqual(["read", "write"]);
  expect(memory.variable).toBe("SPIEGEL_TOKEN");
  expect(connection(origin, "space", false, false)?.grants).toEqual(["read"]);
});
test("connect only offers valid shareable scopes", () => {
  for (const s of [
    "!system",
    "",
    "project:priv:internal",
    "project:client-internal",
    "..",
    "foo/bar",
    "x%20",
    "a?b",
    "a".repeat(65),
  ])
    expect(connection(origin, s, true, false)).toBeUndefined();
});
test("recent keys exclude owners, other scopes, multiple projects and inactive tokens", () => {
  const key = {
    id: 1,
    principal: "token:sample",
    label: "Bot",
    grants: '["wiki:read"]',
    scope_keys: '["space","agent:token:sample"]',
    state: "active",
    expires_at: null,
    revoked_at: null,
  };
  const keys = [
    key,
    { ...key, id: 2, principal: "owner" },
    { ...key, id: 3, scope_keys: '["space","project:y"]' },
    { ...key, id: 4, revoked_at: 7 },
    { ...key, id: 5, state: "suspended" },
    { ...key, id: 6, expires_at: Date.now() - 100 },
  ];
  expect(scopedKeys(keys, "space")).toEqual([key]);
  expect(scopedKeys(keys, "project:y")).toEqual([]);
});
