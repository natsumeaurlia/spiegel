import { test, expect } from "bun:test";
import { lifecycleOf, namesOf, subjectNames } from "../src/text";

test("lifecycle changes only on stated status", () => {
  for (const [text, state] of [
    ["We moved billing from CronLoom to QueueKit.", "current"],
    ["Runs nightly with QueueKit. Dropped CronLoom.", "current"],
    ["CronLoom was replaced by QueueKit.", "historical"],
    ["Status: superseded", "historical"],
    ["Undecided: invoices via QueueKit or CronLoom.", "open_question"],
    ["移行先は未定", "open_question"],
    // Words that describe a current decision keep it current.
    ["Previously we used CronLoom; billing runs on QueueKit.", "current"],
    ["We replaced CronLoom last spring.", "current"],
    // Words that say the record itself is no longer the guidance.
    ["Historical record: invoices went through CronLoom.", "historical"],
    ["CronLoom is no longer in use.", "historical"],
    ["The CronLoom adapter is deprecated.", "historical"],
    ["CronLoom は QueueKit に置き換えられた", "historical"],
    ["CronLoom 已弃用", "historical"],
    ["CronLoom foi substituído por QueueKit.", "historical"],
    // Words that leave the matter open.
    ["The team is debating QueueKit against CronLoom.", "open_question"],
    ["Retry policy for QueueKit is unresolved.", "open_question"],
    ["state: open", "open_question"],
    ["Owner TBD", "open_question"],
    ["A escolha da fila está em aberto.", "open_question"],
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
  expect(
    namesOf("QueueKit (also called BatchRunner) replaced older workers.")
      .aliases,
  ).toEqual(["BatchRunner"]);
  expect(
    namesOf("Renamed from LegacyPipe to ModernFlow last quarter.").aliases,
  ).toEqual(["LegacyPipe"]);
});

test("subjectNames reads opening clauses and skips late identifiers", () => {
  expect(
    subjectNames(
      "Dead letter queue requires manual replay. ".padEnd(130, "x") +
        "Later mentions OtherSvc.",
    ),
  ).toEqual(["Dead letter queue", "Dead letter", "letter queue"]);
  expect(
    subjectNames("Token adapter (TA) caches leases inside CacheStore."),
  ).toEqual(["Token adapter", "TA", "CacheStore"]);
  expect(subjectNames("Retry policy: backoff with jitter via NetLib.")).toEqual(
    ["Retry policy", "NetLib"],
  );
  expect(subjectNames("The legacy cache adapter expires entries.")).toEqual([
    "legacy cache adapter",
    "legacy cache",
    "cache adapter",
  ]);
  // V2-6: long whitespace runs stay bounded and fast.
  const t0 = Date.now();
  subjectNames("Alpha" + " ".repeat(20000) + "Beta");
  expect(Date.now() - t0).toBeLessThan(50);
  // V2-N10: CJK clauses split on particles and strip redaction markers.
  expect(subjectNames("棚時計は閉店後に確認する。")).toEqual(["棚時計"]);
  expect(subjectNames("[メール] handles incoming alerts.")).toEqual([]);
});
