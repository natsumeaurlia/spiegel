import { test, expect } from "bun:test";
import { lifecycleOf, namesOf } from "../src/text";

test("lifecycle changes only on stated status", () => {
  for (const [text, state] of [
    ["We moved billing from CronLoom to QueueKit.", "current"],
    ["Runs nightly with QueueKit. Dropped CronLoom.", "current"],
    ["CronLoom was replaced by QueueKit.", "historical"],
    ["Status: superseded", "historical"],
    ["Undecided: invoices via QueueKit or CronLoom.", "open_question"],
    ["移行先は未定", "open_question"],
  ] as const)
    expect(lifecycleOf(text)).toBe(state);
});

test("names come from headings and fields, not every identifier", () => {
  expect(
    namesOf("# TideMeter\nAliases: tide meter, harbor gauge\nReads levels."),
  ).toEqual({
    canonical: "TideMeter",
    aliases: ["tide meter", "harbor gauge"],
  });
  expect(
    namesOf("LampPost (also: street beacon) dims at dawn.").aliases,
  ).toEqual(["street beacon"]);
  expect(namesOf("Uses QueueKit and CronLoom behind a proxy.")).toEqual({
    canonical: "",
    aliases: [],
  });
});
