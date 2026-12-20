import { test, expect } from "bun:test";
import { measure } from "./evaluate";
test("bilingual core and restricted structural probes", async () => {
  const { rows, ...result } = await measure();
  console.log(result);
  expect(rows.length).toBe(79);
  expect(result.structural).toBe(21);
  expect(result.leaks).toBe(0);
  expect(result.companion).toBe(1);
  expect(result.r20).toBe(1);
  expect(result.ndcg5).toBeGreaterThanOrEqual(0.88);
});
