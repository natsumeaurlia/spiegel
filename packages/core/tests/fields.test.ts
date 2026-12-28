import { expect, test } from "bun:test";
import { ledger, member, owner, stranger } from "./ledger-kit";

const config = { values: { enabled: true, resolve: true } };
const budget = "東棟の改修予算";
const room = "東棟の会場";
const request = { scope: "team", fields: [budget, room] };

test("identical current amounts have opposite trajectories in distinct histories", async () => {
  for (const [start, direction] of [
    [20, "increased"],
    [120, "decreased"],
  ] as const) {
    const s = await ledger(config);
    await s.say(budget + "は" + start + "万円です。");
    const before = s.clock.now;
    await s.say(budget + "は" + start + "万円です。");
    await s.say(budget + "を" + start + "万円から50万円に変更した。");
    await s.say(room + "は集会室です。");
    await s.say("西棟の改修予算は500万円です。");
    const current = await s.api.readFields(member, {
      ...request,
      question: "今の予算はいくら？",
    });
    expect(current.fields[0].versions).toBe(2);
    expect(current.fields[0].statements.map((x) => x.value)).toEqual([
      "50万円",
    ]);
    expect(current.fields[0].direction).toBeUndefined();
    expect(current.fields[1].statements.map((x) => x.value)).toEqual([
      "集会室",
    ]);
    const prior = await s.api.readFields(member, { ...request, asOf: before });
    expect(prior.fields[0].statements[0].value).toBe(start + "万円");
    expect(prior.fields[1].state).toBe("unknown");
    const plan = await s.api.readFields(member, {
      ...request,
      question: "増額案を提案すべき？",
    });
    expect(plan.fields[0].direction).toBe(direction);
    expect(plan.fields[0].statements.length).toBe(2);
    const [old, latest] = plan.fields[0].statements;
    expect(old.reported_from).toBeLessThan(old.said_at);
    expect(old.reported_until).toBe(latest.reported_from);
    expect(latest.reported_until).toBeUndefined();
    expect(JSON.stringify(plan)).not.toContain("西棟");
    expect(plan.evidence_tokens).toBeGreaterThan(current.evidence_tokens);
  }
});
test("restoring a prior value counts and a conflicting assertion never silently wins", async () => {
  const s = await ledger(config);
  await s.say(room + "は講堂です。");
  await s.say(room + "を庭園に変更した。");
  await s.say(room + "を講堂に変更した。");
  const history = await s.api.readFields(owner, {
    ...request,
    question: "会場は元に戻った？",
  });
  expect(history.fields[1].statements.map((x) => x.value)).toEqual([
    "講堂",
    "庭園",
    "講堂",
  ]);
  expect(history.fields[1].returned).toBeTrue();
  expect(history.fields[0].state).toBe("unknown");
  await s.say(room + "は書庫です。");
  const current = await s.api.readFields(owner, {
    ...request,
    view: "current",
  });
  expect(current.fields[1].state).toBe("conflict");
  expect(current.fields[1].current_id).toBeUndefined();
  expect(current.fields[1].statements).toHaveLength(4);
  expect(
    current.fields[1].statements.every((x) => x.reported_until === undefined),
  ).toBeTrue();
  const tiny = await s.api.readFields(owner, { ...request, maxTokens: 1 });
  expect(tiny.fields[1].state).toBe("omitted");
  expect(tiny.truncated).toBeTrue();
  expect(tiny.evidence_tokens).toBe(0);
});
test("field projection never reads another scope, a revoked source, a proposal or an assistant guess", async () => {
  const s = await ledger(config);
  await s.say(budget + "は60万円です。", { scope: "other" });
  await s.talk([
    ["user", budget + "を30万円に変更する予定だ。"],
    ["assistant", budget + "は99万円です。"],
  ]);
  await expect(s.api.readFields(stranger, request)).rejects.toThrow();
  const none = await s.api.readFields(owner, request);
  expect(none.fields.map((x) => x.state)).toEqual(["unknown", "unknown"]);
  await s.say(room + "は中庭です。");
  const item = (await s.api.readFields(member, request)).fields[1];
  expect(item.state).toBe("current");
  await s.api.forget(owner, { id: item.current_id! });
  expect((await s.api.readFields(member, request)).fields[1].state).toBe(
    "unknown",
  );
  await expect(
    s.api.readFields(owner, { ...request, fields: [room, room] }),
  ).rejects.toThrow();
  await expect(
    s.api.readFields(owner, { ...request, asOf: s.clock.now + 100 }),
  ).rejects.toThrow();
});
test("current values in English keep different subjects and units separate", async () => {
  const s = await ledger(config);
  await s.say("The Atlas budget is $300.");
  await s.say("The Atlas budget is now $500.");
  await s.say("The Atlas fee is $40.");
  const result = await s.api.readFields(owner, {
    scope: "team",
    fields: ["Atlas budget"],
    question: "Should we propose a larger order?",
  });
  expect(result.fields[0].direction).toBe("increased");
  expect(result.fields[0].statements.map((s) => s.value)).toEqual([
    "$300",
    "$500",
  ]);
});
