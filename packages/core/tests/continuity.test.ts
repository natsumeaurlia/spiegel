import { test, expect } from "bun:test";
import { ledger, owner, stranger } from "./ledger-kit";
import { claimOf } from "../src/values";
import { valueSupport } from "../src/recall/support";
import type { Principal, SpiegelDeps } from "../src";
const config: SpiegelDeps["config"] = {
  values: { enabled: true, resolve: true },
  topics: { enabled: true },
};
const tuesday = "灯台プロジェクトの週次定例は毎週火曜日の午前10時に行う。";
const thursday = "灯台プロジェクトの週次定例は毎週木曜日の午後3時に変更した。";
const query = "灯台プロジェクトの週次定例は何曜日ですか？";
const bot = (ref: string): Principal => ({
  kind: "agent",
  ref: "agent:" + ref,
  scopeKeys: ["team"],
  grants: ["read", "write"],
});
test("an explicit correction in another agent's session changes today's answer without erasing the earlier session", async () => {
  const s = await ledger(config);
  await s.say(tuesday, { as: bot("a") });
  const before = s.clock.now;
  await s.say(thursday, { as: bot("b") });
  const res = await s.api.recall(bot("a"), { query, fill: true });
  expect(res.history?.[0]?.state).toBe("changed");
  expect(res.memories[0]?.body).toContain("木曜日");
  expect(
    [...res.memories, ...(res.context ?? [])].some((x) =>
      x.body.includes("火曜日"),
    ),
  ).toBe(false);
  expect(res.history?.[0].statements.map((x) => x.text)).toEqual([
    tuesday,
    thursday,
  ]);
  expect(
    (await s.api.recall(bot("a"), { query, limit: 1, history: false }))
      .memories[0]?.body,
  ).toContain("木曜日");
  expect(
    (await s.api.recall(bot("a"), { query, asOf: before })).memories
      .map((x) => x.body)
      .join(""),
  ).toContain("火曜日");
  expect((await s.api.recall(stranger, { query })).history).toBeUndefined();
  expect(
    (await s.api.reflect(bot("a"), { query })).memories.some((x) =>
      x.body.includes("火曜日"),
    ),
  ).toBe(false);
  await s.api.forget(owner, { id: res.history![0].statements[1].id });
  expect((await s.api.recall(bot("a"), { query })).memories[0]?.body).toContain(
    "火曜日",
  );
});
test("a second assertion without a change is a conflict, not a newer truth", async () => {
  const s = await ledger(config);
  await s.say("研修の予算は50万円です。");
  await s.say("研修の予算は60万円です。");
  const query = "研修の予算はいくら？";
  const result = await s.api.recall(owner, { query });
  expect(result.history?.[0].state).toBe("conflict");
  expect(result.history?.[0].current_id).toBeUndefined();
  expect(result.status).toBe("partial");
  expect((await s.api.reflect(owner, { query })).status).toBe("partial");
});
test("an unconfirmed note does not invalidate an owner's decision or a different scope", async () => {
  const s = await ledger(config);
  await s.api.retain(owner, { scope: "team", kind: "decision", body: tuesday });
  s.clock.now += 60000;
  await s.api.retain(bot("a"), {
    scope: "team",
    kind: "decision",
    body: thursday,
  });
  const r = await s.api.recall(owner, { query });
  expect(r.history?.[0].state).toBe("conflict");
  expect(r.memories.some((m) => m.body === tuesday)).toBeTrue();
  expect(
    (await s.api.recall(owner, { query, filter: { all: ["team:unrelated"] } }))
      .history,
  ).toBeUndefined();
});
test("a stable date or time, currency, version or a named assignment can change, a proposal cannot", () => {
  for (const [a, b] of [
    [tuesday, thursday],
    ["配送の上限は120件です。", "配送の上限を90件に変更した。"],
    ["運用の担当者は佐藤です。", "運用の担当者は鈴木に交代しました。"],
    [
      "The release slot is Monday at 9 am.",
      "The release slot moved to Wednesday at 2 pm.",
    ],
    ["The cache version is v1.4.", "The cache version is now v2.1."],
  ]) {
    const x = claimOf(a),
      y = claimOf(b);
    expect([a, !!x]).toEqual([a, true]);
    expect([b, y?.changed]).toEqual([b, true]);
    expect(x?.subject).toEqual(y?.subject);
    expect(x?.type).toBe(y?.type);
    expect(x?.value).not.toBe(y?.value);
  }
  for (const note of [
    "運用の担当者は佐藤ですか？",
    "もし定例を木曜日に変更したらどうなる？",
    "週次定例を木曜日に変更する案は却下した。",
    "会議を木曜日に変えたい。",
    "会議を木曜日に変更しません。",
    "The meeting might move to Tuesday.",
    "We moved the meeting to Friday, but reverted it.",
  ])
    expect([note, claimOf(note)]).toEqual([note, null]);
});
test("two reports of a previous time are both hidden only after the correction", async () => {
  const s = await ledger(config);
  await s.say(tuesday);
  const before = s.clock.now;
  await s.say(tuesday);
  await s.say(thursday);
  const res = await s.api.recall(owner, { query, fill: true });
  expect(res.memories.map((m) => m.id)).toEqual([3]);
  expect(res.history![0].statements.map((m) => m.id)).toEqual([1, 3]);
  const past = await s.api.recall(owner, { query, asOf: before, fill: true });
  expect([...past.memories, ...(past.context ?? [])].map((m) => m.id)).toEqual([
    1,
  ]);
  const all = await s.api.recall(owner, {
    query,
    include: { historical: true },
    fill: true,
  });
  expect(all.memories.some((m) => m.id === 1)).toBeTrue();
});
test("separate questions get separate evidence, missing and over-budget parts stay missing", async () => {
  const s = await ledger(config);
  await s.say(tuesday);
  await s.say(thursday);
  await s.say("潮風プロジェクトの開発予算は60万円です。");
  await s.say("灯台プロジェクトの開発チームでレビューを進めます。");
  await s.say("潮風プロジェクトの開発予算について、説明会を開催する。");
  const a = "灯台プロジェクトの週次定例は何曜日",
    b = "潮風プロジェクトの開発予算はいくら";
  const query = a + "？" + b + "？";
  const r = await s.api.reflect(owner, { query, limit: 2 });
  expect(r.status).toBe("grounded");
  expect(r.parts).toEqual([
    { question: a, ids: [2] },
    { question: b, ids: [3] },
  ]);
  expect(r.subqueries.length).toBe(3);
  expect(r.missing_aspects).toEqual([]);
  const cut = await s.api.reflect(owner, { query, limit: 1 });
  expect(cut.status).toBe("partial");
  expect(cut.missing_aspects).toHaveLength(1);
  const limited = await s.api.reflect(owner, { query, maxSubqueries: 1 });
  expect(limited.subqueries).toHaveLength(2);
  expect(limited.status).toBe("partial");
  const filtered = await s.api.reflect(owner, {
    query,
    filter: { all: ["department:other"] },
  });
  expect(filtered.grounded).toBeFalse();
  expect(filtered.parts?.every((p) => !p.ids.length)).toBeTrue();
  await s.say("朝顔の納期は11月25日です。", { scope: "other" });
  const absent = "朝顔の納期はいつ";
  const partial = await s.api.reflect(bot("b"), {
    query: a + "？" + absent + "？",
  });
  expect(partial.status).toBe("partial");
  expect(partial.missing_aspects).toEqual([absent]);
  expect(JSON.stringify(partial)).not.toContain("11月25日");
});
test("a subject match alone cannot supply the queried amount, weekday, or headcount", async () => {
  const s = await ledger(config);
  await s.say("月例会の運営予算について、担当者に確認した。");
  await s.say("月例会の担当者は経理部の担当者である。");
  await s.say("月例会の開催は午前10時です。");
  for (const query of [
    "月例会の運営予算はいくら？",
    "月例会の開催は何曜日？",
    "月例会の担当者は何人？",
  ]) {
    const result = await s.api.recall(owner, {
      query,
      fill: true,
      evidencePolicy: "answer",
    });
    expect((await s.api.reflect(owner, { query })).grounded).toBeFalse();
    expect([query, result.memories.length]).toEqual([query, 0]);
    expect(result.grounded).toBeFalse();
  }
  const search = await s.api.recall(owner, {
    query: "月例会の運営予算はいくら？",
    fill: true,
  });
  expect(
    [...search.memories, ...(search.context ?? [])].some((x) =>
      x.body.includes("確認した"),
    ),
  ).toBeTrue();
  expect(
    (await s.api.recall(owner, { query: "月例会の開催は何時？" })).memories[0]
      .body,
  ).toContain("午前10時");
});
test("an old mixed turn remains searchable for its other fact", async () => {
  const s = await ledger(config);
  await s.talk([
    ["user", tuesday + "舞台衣装の受取場所は海月倉庫です。"],
    ["assistant", "わかりました。火曜日に参加します。"],
  ]);
  await s.say(thursday);
  const now = await s.api.recall(owner, {
    query: "灯台の週次定例は何曜日ですか？",
    fill: true,
    history: false,
    frame: "exchange",
    contextTokens: 4000,
  });
  expect(now.memories[0]?.body).toContain("木曜日");
  expect(
    JSON.stringify([now.memories, now.context, now.passages]),
  ).not.toContain("火曜日");
  const other = await s.api.recall(owner, {
    query: "舞台衣装の受取場所はどこ？",
  });
  expect(JSON.stringify(other.memories)).toContain("海月倉庫");
});
test("rebuilding and editing agent reports preserves the value ledger without creating a standing wish", async () => {
  const s = await ledger({});
  const client = bot("a");
  const m = await s.api.retain(client, {
    scope: "team",
    body: tuesday,
    kind: "fact",
    source: { type: "hindsight", ref: "minutes" },
    status: "proposed",
  });
  const id = m.memories[0].id;
  await s.api.decide(owner, id, "approve");
  await s.db.run(
    `UPDATE sp_settings SET config_json=json_set(config_json,'$.values',json('{"enabled":true,"resolve":true}')) WHERE id=1`,
  );
  await s.api.jobs.queue();
  const values = async () => (await s.rows()).filter((x) => x.memory_id === id);
  expect((await values()).length).toBeGreaterThan(0);
  expect((await values()).every((x) => x.kind === "value")).toBeTrue();
  await s.api.revise(owner, id, { body: thursday });
  expect((await values()).length).toBeGreaterThan(0);
  expect(
    await s.db.all("SELECT * FROM sp_standing WHERE memory_id=?", [id]),
  ).toEqual([]);
});
test("opt-in handoffs make a completed exchange visible to another agent, even before the idle flush", async () => {
  const s = await ledger(config);
  const a = bot("a"),
    b = bot("b");
  const send = async (sessionId: string, document: boolean, body: string) => {
    const r = await s.log.append(a, {
      scope: "team",
      sessionId,
      session: { document },
      handoff: true,
      messages: [{ role: "user", id: "user", content: body }],
    });
    expect(r.flushed).toBeFalse();
    return s.log.append(a, {
      scope: "team",
      sessionId,
      turnEnd: true,
      handoff: true,
      messages: [
        { role: "assistant", id: "answer", content: "承知しました。" },
      ],
    });
  };
  expect((await send("early", true, tuesday)).flushed).toBeTrue();
  expect((await s.api.recall(b, { query })).memories[0]?.body).toContain(
    "火曜日",
  );
  s.clock.now += 60000;
  expect((await send("private", false, thursday)).flushed).toBeFalse();
  const list = await s.api.list(b, { scope: ["team"] });
  expect(JSON.stringify(list.items)).not.toContain("木曜日");
  expect((await send("later", true, thursday)).flushed).toBeTrue();
  expect((await s.api.recall(b, { query })).memories[0]?.body).toContain(
    "木曜日",
  );
});

test("the value filter keeps indirect evidence available for reasoning", () => {
  for (const [q, body] of [
    ["会場見学は何曜日？", "会場見学は2027年1月15日です。"],
    ["委員は何人ですか？", "参加者は青木、今井と太田の予定。"],
    ["合格率は何パーセント？", "25人中20人が合格した。"],
    ["What weekday was the visit?", "The visit was on 2026-12-03."],
    ["How many members came?", "Attendees: A, B and C."],
    ["What percentage passed?", "5 out of 7 passed."],
  ]) {
    expect([q, valueSupport(q)?.(body)]).toEqual([q, "unknown"]);
  }
});

test("reflect drops the whole resolved history when one source is forgotten before the final read", async () => {
  const s = await ledger(config);
  await s.say(tuesday);
  await s.say(thursday);
  const before = await s.api.reflect(owner, { query });
  expect(before.history?.[0]?.state).toBe("changed");
  const obsolete = before.history![0].statements.find((x) =>
    x.text.includes("火曜日"),
  )!.id;
  const batch = s.db.batch.bind(s.db);
  let withdrawn = false;
  s.db.batch = async (stmts) => {
    if (!withdrawn && stmts.some((x) => x.name === "reflect.verify")) {
      withdrawn = true;
      await s.api.forget(owner, { id: obsolete });
    }
    return batch(stmts);
  };
  const after = await s.api.reflect(owner, { query });
  expect(withdrawn).toBeTrue();
  expect(after.degraded.reflect).toBeTrue();
  expect(after.history ?? []).toHaveLength(0);
  expect(JSON.stringify(after)).not.toContain("火曜日");
  expect(after.memories[0].body).toContain("木曜日");
});

test("written Japanese quantities resolve against Arabic numerals while history retains the original quotes", async () => {
  const s = await ledger(config);
  const previous = "灯台プロジェクトの週次定例は毎週火曜日の午前十時に行う。";
  const current =
    "灯台プロジェクトの週次定例は毎週木曜日の午後三時半に変更した。";
  await s.say(previous);
  await s.say(current);
  const result = await s.api.recall(owner, { query });
  expect(result.history?.[0].state).toBe("changed");
  expect(result.history?.[0].statements.map((x) => x.text)).toEqual([
    previous,
    current,
  ]);
  expect(JSON.stringify(result.memories)).not.toContain("火曜日");
  expect(result.memories[0].body).toContain("午後三時半");
  for (const [s, value] of [
    ["八月会場の予算は十二万円です。", "12万円"],
    ["実施日は二〇二七年四月二十三日です。", "2027年4月23日"],
    ["施設の利用定員は三百二十人に変更した。", "320人"],
    ["図書館の開館時刻は午前９時です。", "午前9時"],
    ["標準税率は十パーセントです。", "10パーセント"],
    ["移転先の担当者は七海一郎です。", "七海一郎"],
  ])
    expect(claimOf(s)?.value).toBe(value);
  expect(claimOf("八月会場の予算は十二万円です。")?.slot).toBe(
    "八月会場の予算",
  );
  expect(claimOf("月の予算は十十万円です。")).toBeNull();
  expect(claimOf("月の予算は十二万円に変更する予定。")).toBeNull();
});
