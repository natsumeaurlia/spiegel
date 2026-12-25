import { test, expect } from "bun:test";
import { lifecycleOf, namesOf, subjectNames } from "../src/text";

test("lifecycle changes only on stated status", () => {
  for (const [text, state] of [
    ["We moved billing from CronLoom to QueueKit.", "current"],
    ["Runs nightly with QueueKit. Dropped CronLoom.", "current"],
    ["CronLoom was replaced by QueueKit.", "current"],
    ["Status: superseded", "historical"],
    ["Undecided: invoices via QueueKit or CronLoom.", "open_question"],
    ["移行先は未定", "open_question"],
    // Words that describe a current decision keep it current.
    ["Previously we used CronLoom; billing runs on QueueKit.", "current"],
    ["We replaced CronLoom last spring.", "current"],
    // What became of something else is a fact of today.
    ["CronLoom is no longer in use.", "current"],
    ["The CronLoom adapter is deprecated.", "current"],
    ["CronLoom は QueueKit に置き換えられた", "current"],
    ["CronLoom 已弃用", "current"],
    ["CronLoom foi substituído por QueueKit.", "current"],
    ["CronLoom は 12 月に廃止した。", "current"],
    ["この API は deprecated です", "current"],
    ["本資料は廃止された制度について説明する。", "current"],
    ["This page shows how to turn off a deprecated API.", "current"],
    ["参照先の環境変数が未定義の場合", "current"],
    ["The ledger is a historical record of every harbor fee.", "current"],
    ["## 2.0\n\n### Deprecated\n\n- foo(), use bar()", "current"],
    ["- Accepted\n- Deprecated\n- Superseded", "current"],
    ["* Deprecated\n* Accepted", "current"],
    ["## 廃止\n\n- 旧設定", "current"],
    ["### Changed\n\n- Replaced by the new parser.", "current"],
    ["Last spring CronLoom was\nreplaced by QueueKit.", "current"],
    // Words that say the record itself is no longer the guidance.
    ["# Queue\n\n> **Deprecated**\n\nUse CronLoom.", "historical"],
    ["Superseded by ADR 15.\n\nUse CronLoom.", "historical"],
    ["## Status\n\nDeprecated\n\n## Context", "historical"],
    ["**Replaced by ADR 15**", "historical"],
    ["Status: **deprecated**", "historical"],
    ["This page is no longer maintained.", "historical"],
    ["この決定は QueueKit の決定に置き換えられた。", "historical"],
    ["ステータス：廃止", "historical"],
    ["此文档已弃用", "historical"],
    ["Este documento foi substituído por outro.", "historical"],
    ["Historical record: invoices went through CronLoom.", "historical"],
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
