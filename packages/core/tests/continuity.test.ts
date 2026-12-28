import { test, expect } from "bun:test";
import { ledger, owner, stranger } from "./ledger-kit";
import { claimOf } from "../src/values";
import { valueSupport, questions, topicStatement } from "../src/recall/support";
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

test("two first-person reports outrank a hypothetical example in a reply", async () => {
  const s = await ledger(config);
  await s.say("秋に参加した陶芸教室では、手びねりで青い小鉢を作りました。");
  await s.say("春の陶芸教室で焼いたのは、海の色をしたマグカップです。");
  for (const t of [
    "秋の水彩画の講座で描いたのは花束です。",
    "次の片付けに向けて、収納棚を整理しておこう。",
    "今週は展示の片付けがあります。",
    "食器の出品に備え、大切な作品を梱包しています。",
    "自転車を修理するのにいくら必要か知っていますか？",
    "この前はスポーツ大会を運営した。",
    "先月は清掃と買い出しを担当しました。",
    "朝から地域の食堂で出店の相談をした。",
  ])
    await s.say(t);
  await s.talk([
    ["user", "週末に何をしようかな。"],
    [
      "assistant",
      "春の陶芸教室で作った作品のような例として、小皿やお茶碗があります。",
    ],
  ]);
  const ask = (query: string) =>
    s.api.recall(owner, {
      query,
      scope: ["team"],
      frame: "exchange",
      fill: 8,
      rerank: "off",
      evidencePolicy: "answer",
    });
  const r = await ask("陶芸教室で私が作った器はどれ？");
  const answer = r.memories.map((m) => m.body).join("\n");
  expect(answer).toContain("青い小鉢");
  expect(answer).toContain("マグカップ");
  expect(answer).not.toContain("小皿");
  expect(r.context?.some((x) => x.body.includes("例として"))).toBeTrue();
  expect((await ask("陶芸教室の参加料金はいくら？")).memories).toHaveLength(0);
  expect(
    (await ask("ガラス工房の講座で何を作りましたか？")).memories,
  ).toHaveLength(0);
});

test("a Japanese list keeps the second subject in view and filters every vector result", async () => {
  const s = await ledger(config);
  await s.say("美術館の企画展で使った照明設備と展示台は南倉庫に返しました。");
  await s.say("朗読劇の音響機材と録音装置は東公民館の舞台袖にあります。");
  await s.say("他社専用の朗読劇の録音装置は西公民館にある。", {
    scope: "other",
  });
  for (const body of [
    "美術館の休館日は月曜日です。",
    "展覧会の後はお弁当を配りました。",
    "駅前の劇場には花を届けました。",
    "週末は図書室で読書をします。",
    "地域の運動会にはお茶と水を備えました。",
    "部室の備品リストは新しく作り直しました。",
  ])
    await s.say(body);
  const query = [
    "美術館の企画展が終了したあと、使用した照明設備と展示台をどこに返したか確認してください。",
    "朗読劇に必要な音響機材と録音装置についても記録を探して、それぞれの保管場所を教えてください。",
  ].join("\n");
  const ask = (rerank: "on" | "off", options = {}) =>
    s.api.recall(owner, {
      query,
      scope: ["team"],
      frame: "exchange",
      rerank,
      fill: 8,
      explain: true,
      ...options,
    });
  const check = (rows: { body: string }[]) => {
    const text = rows.map((x) => x.body).join("\n");
    expect(text).toContain("南倉庫");
    expect(text).toContain("東公民館");
    expect(text).not.toContain("西公民館");
  };
  const lexical = await ask("off");
  check([...lexical.memories, ...(lexical.context ?? [])]);
  const calls: string[][] = [];
  s.d.embedder = {
    model: "BAAI/bge-m3",
    dims: 1024,
    async embed(texts) {
      calls.push(texts);
      return texts.map(() => new Float32Array(1024).fill(1 / 32));
    },
  };
  await s.db.run(
    "UPDATE sp_memories SET vector_id='sp-m'||id||'-v'||version||'-g'||scope_generation",
  );
  const all = await s.db.all<{ id: string }>(
    "SELECT vector_id id FROM sp_memories ORDER BY id",
  );
  s.d.vectors = {
    async upsert() {},
    async delete() {},
    async query() {
      return all.map((x, i) => ({ id: x.id, score: 1 - i / 100 }));
    },
  };
  const sent: string[] = [];
  s.d.reranker = {
    model: "BAAI/bge-reranker-v2-m3",
    scale: "logit",
    async rank(_, texts) {
      sent.push(...texts);
      return texts.map((t) =>
        t.includes("南倉庫") ? 4 : t.includes("東公民館") ? 3 : -9,
      );
    },
  };
  await s.db.run(
    "UPDATE sp_settings SET ai_enabled=1,vector_enabled=1,consent_at=1,search_daily_calls=100,search_daily_tokens=500000",
  );
  const ranked = await ask("on");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.length).toBe(2);
  expect(calls[0]!.join("\n")).toContain("音響機材");
  expect(sent.length).toBeGreaterThan(2);
  expect(sent.join("\n")).not.toContain("他社専用");
  expect(ranked.explain!.gate.logit_accept).toBe(1);
  check(ranked.memories);
  const strict = await ask("on", { minScores: { reranker: 0.97 } });
  expect(strict.memories.map((x) => x.body).join("\n")).not.toContain(
    "東公民館",
  );
  await ask("on", { also: ["機材の保管場所"] });
  expect(calls.at(-1)).toEqual([query, "機材の保管場所"]);
});
test("explicit lists preserve the caller's separate requests, including missing parts", async () => {
  const a = "植物園の見学日程を確認",
    b = "学芸員の連絡先を確認",
    c = "会議室の備品を確認";
  expect(questions("- " + a + "\n- " + b)).toEqual([a, b]);
  expect(questions("１． " + a + "\r\n２． " + b)).toEqual([a, b]);
  expect(questions("希望条件\n- " + a + "\n- " + b)).toEqual([]);
  expect(questions("午前の予定\n午後の予定")).toEqual([]);
  expect(questions("- " + a + "\n- " + a)).toEqual([]);
  const s = await ledger(config);
  await s.say("植物園の見学日程を確認した。毎週日曜の午前中。");
  await s.say("学芸員の連絡先を確認した。図書館の総合窓口。");
  await s.say("会議室の備品を確認した。丸机と椅子。");
  const query = "・" + a + "\n・" + b + "\n・" + c;
  const r = await s.api.reflect(owner, { query, maxSubqueries: 2 });
  expect(r.subqueries).toEqual([query, a, b]);
  expect(r.parts?.map((p) => p.ids)).toEqual([[1], [2], []]);
  expect(r.missing_aspects).toEqual([c]);
  expect(r.status).toBe("partial");
  expect(r.synthesis).toBeNull();
  const full = await s.api.reflect(owner, { query, maxSubqueries: 3 });
  expect(full.status).toBe("grounded");
  expect(full.parts?.map((p) => p.ids)).toEqual([[1], [2], [3]]);
});

test("an exact Japanese subject can recur in a small collection without making a question into a fact", async () => {
  const subject = "夜間受付の担当者";
  const supports = topicStatement(subject + "は誰ですか？")!;
  for (const text of [
    subject + "は青木さんです。",
    subject + "：営業部の主任",
    "user: " + subject + "は今月から総務です。\nassistant: 了解",
  ])
    expect(supports(text)).toBeTrue();
  for (const text of [
    subject + "の補佐は田中さんです。",
    subject + "は未定です。",
    subject + "は青木さんですか？",
    subject + "は青木さん？",
    subject + "は青木さんかもしれません。",
    "assistant: " + subject + "は青木さんです。",
  ])
    expect(supports(text)).toBeFalse();
  for (const q of ["担当者", "何ですか？", "二つの質問\n別の質問"])
    expect(topicStatement(q)).toBeUndefined();
  const s = await ledger(config);
  for (const place of ["本館", "別館", "新館"]) {
    await s.api.retain(owner, {
      scope: "team",
      kind: "fact",
      body: subject + "は" + place + "の主任です。",
      tags: ["desk:" + place],
    });
  }
  const got = await s.api.recall(owner, {
    query: subject,
    scope: ["team"],
    filter: { where: { tags: ["desk:別館"], match: "all_strict" } },
    fill: true,
  });
  expect(got.memories.map((m) => m.body)).toEqual([
    subject + "は別館の主任です。",
  ]);
  expect(got.context?.length ?? 0).toBe(0);
});
