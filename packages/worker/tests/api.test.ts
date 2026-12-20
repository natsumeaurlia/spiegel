import { test, expect } from "bun:test";
test("Miniflare HTTP", () => {
  const p = Bun.spawnSync(["node", "scripts/worker.mjs"], {
    stdout: "inherit",
    stderr: "inherit",
  });
  expect(p.exitCode).toBe(0);
}, 45000);
