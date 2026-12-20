import { test, expect } from "bun:test";
test("Miniflare database capabilities", () => {
  const p = Bun.spawnSync(
    ["node", "--experimental-strip-types", "scripts/d1.mjs"],
    { stdout: "inherit", stderr: "inherit" },
  );
  expect(p.exitCode).toBe(0);
}, 30000);
