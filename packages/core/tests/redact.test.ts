import { test, expect } from "bun:test";
import { redactText } from "../src/redact";

test("long numbers: account-like numbers hold, technical ones do not", () => {
  for (const text of [
    "ref C1234567",
    "ref ID-1234567",
    "number 12345678 here",
    "account_12345678",
    "customer 20250101",
    "tel 1734567890",
    "day 20251301",
  ])
    expect(redactText(text).state).toBe("held");
  for (const text of [
    "built on 20250101",
    "at 1734567890",
    "ts 1734567890123",
    "session-20250101-abc12345.json",
    "z-index: 2147483647",
    "commit 3fa9c2e81234567d",
    "mask 0x12345678",
  ])
    expect(redactText(text).state).toBe("clean");
  const photo = redactText(
    "see https://photos.example.com/2024/38123456789_abc.jpg",
  );
  expect(photo.state).toBe("redacted");
  expect(photo.text).toBe("see https://photos.example.com");
});
