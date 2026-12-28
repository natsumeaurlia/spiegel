import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import {
  createSpiegel,
  defaultPrivacy,
  defaults,
  ensureSchema,
  keysetPolicy,
  type Principal,
  type SpiegelDeps,
} from "../src";
import { sqlite } from "../src/drivers/sqlite";
import { inLanguage, passageSettings } from "../src/settings";
import { isJapanese, mostlyJapanese } from "../src/text";

const owner: Principal = {
  kind: "owner",
  ref: "owner",
  scopeKeys: ["space"],
};

/** The two models the defaults for Japanese are measured with. `chance` is what the judge says of a passage. */
async function boot(
  bodies: string[],
  chance: (text: string) => number,
  {
    config = {},
    logit = () => -3,
    judge = "@cf/cloudflare/clef-flash",
    settings = {},
    at,
  }: {
    config?: SpiegelDeps["config"];
    logit?: (text: string) => number;
    judge?: string;
    settings?: object;
    at?: number;
  } = {},
) {
  const asked: string[][] = [],
    db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    config: { graph: { ...defaults.graph, T: 0 }, ...config },
    reranker: {
      model: "@cf/baai/bge-reranker-base",
      scale: "logit",
      rank: async (_, texts) => texts.map(logit),
    },
    judge: {
      model: judge,
      tokenCost: 12,
      read: async (_, passages) => {
        asked.push(passages.map((x) => x.text));
        return passages.map((x) => chance(x.text));
      },
    },
  });
  await api.admin.updateSettings(owner, {
    enabled: true,
    ai_enabled: true,
    consent_at: 1,
    daily_calls: 100,
    search_daily_calls: 1000,
    daily_tokens: 100000,
    search_daily_tokens: 1000000,
    rerank_mode: "on",
    ...settings,
  });
  for (const [i, body] of bodies.entries())
    await api.retain(owner, {
      scope: "space",
      body,
      source: { ref: "n" + i },
      ...(at ? { mentionedAt: at } : {}),
    });
  const ask = (query: string, more = {}) =>
    api.recall(owner, { query, scope: ["space"], explain: true, ...more });
  return { db, ask, asked, api };
}
const notes = [
  "倉庫の鍵は受付の金庫に入れてある。予備は二階の棚に置いた。",
  "倉庫の床は毎週金曜日に業者が掃除する。",
  "鍵を失くしたときは総務に電話して、番号を伝える。",
  "庭の水やりは朝と夕方に一回ずつ行う。",
  "会議室の予約は前日までに済ませておくこと。",
  "コーヒー豆は駅前の店で買っている。",
  "業者の連絡先は受付の掃除当番表にある。",
];
const others = Array.from(
  { length: 60 },
  (_, i) => `棚${i}の点検は${i + 1}号室の係が行う。`,
);

test("a question is Japanese by its characters, and undecided when they could be Chinese", () => {
  for (const q of [
    "鍵はどこ",
    "サーバー",
    "deploy の手順",
    "ﾃﾞﾌﾟﾛｲ",
    "発注手順",
  ])
    expect(isJapanese(q)).toBe(true);
  for (const q of [
    "where is the key?",
    "钥匙在哪里",
    "这位约翰・史密斯是谁",
    "foo・bar",
    "這個怎麼用",
    "열쇠",
    "",
  ])
    expect(isJapanese(q)).toBe(false);
  // The same characters in both languages.
  for (const q of ["会社案内", "東京大学", "Kubernetes 更新方法"])
    expect(isJapanese(q)).toBeNull();
  expect(mostlyJapanese(["倉庫 の 鍵", "東京 大学", "かぎ"])).toBe(true);
  expect(mostlyJapanese(["东京 大学", "東京 大学", "かぎ"])).toBe(false);
  expect(mostlyJapanese([])).toBe(false);
});

test("a language replaces defaults and never what the owner chose", () => {
  const ja = defaults.languages!.ja!,
    weight = ja.rerankWeight!["bge-reranker-base"]!,
    bge = "@cf/baai/bge-reranker-base";
  const c = inLanguage(defaults, "ja", bge);
  expect(c.fusion.a.dense).toBe(ja.dense!);
  expect(c.rerank.weight).toBe(weight);
  expect(c.fusion.a.body).toBe(defaults.fusion.a.body);
  // What was measured with one reranker does not apply to another, or to none.
  for (const other of ["bge-reranker-v2-m3", undefined])
    expect(inLanguage(defaults, "ja", other).rerank).toBe(defaults.rerank);
  expect(inLanguage(defaults, "zh", bge)).toBe(defaults);
  const off = { ...defaults, languages: {} };
  expect(inLanguage(off, "ja", bge)).toBe(off);
  const own = {
      ...defaults,
      fusion: { ...defaults.fusion, a: { ...defaults.fusion.a, dense: 0.4 } },
      rerank: { ...defaults.rerank, weight: 0.9 },
    },
    kept = inLanguage(own, "ja", bge);
  expect(kept.fusion.a.dense).toBe(0.4);
  expect(kept.rerank.weight).toBe(0.9);
});

test("the Japanese passage calibration requires both models, a known scale and no judge", async () => {
  const db = sqlite(new Database(":memory:"));
  const d: SpiegelDeps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    embedder: {
      model: "@cf/baai/bge-m3",
      dims: 1024,
      async embed() {
        return [];
      },
    },
    reranker: {
      model: "BAAI/bge-reranker-v2-m3",
      scale: "logit",
      async rank() {
        return [];
      },
    },
  };
  const tuned = passageSettings(defaults, "ja", d)!;
  expect(tuned.rerank.max).toBe(60);
  expect(tuned.calibration["bge-reranker-v2-m3"]).toMatchObject({ temp: 1.61 });
  expect(defaults.rerank.max).toBe(40);
  expect(defaults.calibration["bge-reranker-v2-m3"]).toBeUndefined();
  const custom = passageSettings(
    {
      ...defaults,
      rerank: { ...defaults.rerank, tokens: 8000, max: 14, weight: 0.35 },
      calibration: { "bge-reranker-v2-m3": { accept: 3 } },
    },
    "ja",
    d,
  )!;
  expect(custom.rerank).toMatchObject({ tokens: 8000, max: 14, weight: 0.35 });
  expect(custom.calibration["bge-reranker-v2-m3"]).toEqual({ accept: 3 });
  expect(passageSettings(defaults, "en", d)).toBeUndefined();
  expect(
    passageSettings(
      { ...defaults, languages: { ja: { passageRanker: null } } },
      "ja",
      d,
    ),
  ).toBeUndefined();
  for (const other of [
    { ...d, embedder: { ...d.embedder!, model: "other" } },
    { ...d, reranker: { ...d.reranker!, model: "other" } },
    { ...d, reranker: { ...d.reranker!, scale: undefined } },
    {
      ...d,
      judge: {
        model: "eval",
        tokenCost: 1,
        async read() {
          return [];
        },
      },
    },
  ])
    expect(passageSettings(defaults, "ja", other)).toBeUndefined();
});

test("in Japanese the judge lets in what the gate left out", async () => {
  const answer = (x: string) => (x.includes("金庫") ? 0.93 : 0.3),
    query = "予備のキーの保管場所と倉庫の入り方を教えて",
    logit = () => -9;
  const s = await boot(notes, answer, { logit }),
    r = await s.ask(query);
  expect(s.asked).toHaveLength(1);
  expect(r.explain!.query.language).toBe("ja");
  expect(r.memories.map((m) => m.body)).toEqual([notes[0]!]);
  expect(r.memories[0]!.evidence).toBe("judge");
  expect(r.explain!.results.find((x) => x.rule === "R7")!.judge_chance).toBe(
    0.93,
  );
  // The choice can be turned off in the stored settings as well.
  await s.db.run(
    "UPDATE sp_settings SET config_json=json_set(config_json,'$.languages',json('{}'))",
  );
  const stored = await s.ask(query);
  expect(stored.explain!.query.language).toBe("ja");
  expect(stored.memories).toEqual([]);
  // One step below the threshold, another judge, and the choice turned off.
  for (const [chance, more] of [
    [(x: string) => (x.includes("金庫") ? 0.79 : 0.3), {}],
    [answer, { judge: "@cf/cloudflare/clef" }],
    [answer, { config: { languages: {} } }],
  ] as const) {
    const o = await boot(notes, chance, { logit, ...more });
    expect((await o.ask(query)).memories).toEqual([]);
  }
});

test("in Japanese a judge that finds no answer keeps the recall silent", async () => {
  const query = "倉庫の床の掃除を頼む業者の料金はいくら？",
    logit = () => 3;
  // Little is not nothing: at a tenth it left many questions with an answer silent.
  const open = await boot(notes, () => 0.05, { logit }),
    shut = await boot(notes, () => 0.03, { logit });
  expect((await open.ask(query)).memories.length).toBeGreaterThan(0);
  const r = await shut.ask(query, { fill: 3 });
  expect(r.memories).toEqual([]);
  expect(r.status).not.toBe("grounded");
  // What was found is still there for a caller that asks for it.
  expect(r.context!.length).toBeGreaterThan(0);
  const off = await boot(notes, () => 0.03, {
    logit,
    config: { languages: {} },
  });
  expect((await off.ask(query)).memories.length).toBeGreaterThan(0);
  // A memory with every word of the question speaks for itself.
  expect(
    (await shut.ask("倉庫 金曜日 業者 掃除")).memories.map((m) => m.body),
  ).toContain(notes[1]!);
});

test("English and Chinese questions keep the gate, and nothing is read for them in vain", async () => {
  const english = [
      "The spare key of the warehouse is in the safe at the front desk.",
      "The garden is watered in the morning and in the evening.",
      "Meeting rooms are booked one day ahead.",
      "Coffee comes from the shop at the station.",
    ],
    chinese = [
      "仓库的备用钥匙放在前台的保险柜里。",
      "花园每天早上和晚上各浇水一次。",
      "会议室需要提前一天预订。",
      "咖啡豆是在车站前的商店买的。",
    ];
  for (const [bodies, silent, found] of [
    [english, "zebra crossing timetable", "spare key of the warehouse"],
    [chinese, "斑马线时间表怎么查", "仓库的备用钥匙在哪里"],
  ] as const) {
    const run = async (config: SpiegelDeps["config"]) => {
      const s = await boot([...bodies], () => 0.95, { config, logit: () => 2 }),
        a = await s.ask(silent),
        n = s.asked.length,
        b = await s.ask(found);
      return {
        n,
        a: a.memories.map((m) => m.body),
        b: b.memories.map((m) => [m.body, m.evidence, m.score.toFixed(5)]),
        language: [a.explain!.query.language, b.explain!.query.language],
      };
    };
    const now = await run({});
    expect(now).toEqual(await run({ languages: {} }));
    expect(now.b.length).toBeGreaterThan(0);
    expect(now.language).toEqual([null, null]);
  }
});

test("a question without kana takes the language of the records that hold its words", async () => {
  const s = await boot(notes, () => 0.5, { logit: () => 2 }),
    zh = await boot(
      ["仓库入口在东京。", "会議室 案内 東京。", "金庫 番号 東京。"],
      () => 0.5,
      { logit: () => 2 },
    );
  expect((await s.ask("倉庫 金庫")).explain!.query.language).toBe("ja");
  expect((await zh.ask("東京 金庫")).explain!.query.language).toBeNull();
});

test("in Japanese a judge that fails or has no budget left leaves the decision to the gate", async () => {
  const fail = () => {
      throw new Error("down");
    },
    found = "倉庫の床の掃除を頼む業者の料金はいくら？",
    hidden = "予備のキーの保管場所と倉庫の入り方を教えて",
    answers = async (
      query: string,
      logit: number,
      chance: () => number,
      more = {},
    ) => {
      const s = await boot(notes, chance, { logit: () => logit, ...more }),
        r = await s.ask(query);
      return {
        ids: r.memories.map((m) => m.id),
        asked: s.asked.length,
        degraded: r.degraded.rerank,
      };
    };
  for (const [query, logit] of [
    [found, 3],
    [hidden, -9],
  ] as const) {
    // A judge without thresholds only orders, so what comes in is what the gate admits.
    const gate = await answers(query, logit, () => 0.5, {
        judge: "@cf/cloudflare/clef",
      }),
      down = await answers(query, logit, fail),
      spent = await answers(query, logit, () => 0.95, {
        settings: { search_daily_tokens: 6000 },
      });
    expect(down.ids.toSorted()).toEqual(gate.ids.toSorted());
    expect(down.degraded).toBe(true);
    expect(spent.asked).toBe(0);
    expect(spent.ids.toSorted()).toEqual(gate.ids.toSorted());
    expect(gate.ids.length > 0).toBe(query === found);
  }
});

test("in Japanese a reranker that fails keeps the judge out", async () => {
  const s = await boot(notes, () => 0.95, {
      logit: () => {
        throw new Error("down");
      },
    }),
    r = await s.ask("倉庫の床の掃除を頼む業者の料金はいくら？");
  expect(r.degraded.rerank).toBe(true);
  expect(s.asked).toHaveLength(0);
  expect(r.memories.every((m) => m.evidence !== "judge")).toBe(true);
});

test("a question in another language over Japanese memories changes only when the owner asks for it", async () => {
  const bodies = notes.map((x) => "warehouse: " + x),
    ask = async (config: SpiegelDeps["config"]) => {
      const s = await boot(bodies, (x) => (x.includes("金庫") ? 0.95 : 0.3), {
          config,
          logit: () => -9,
        }),
        r = await s.ask("spare key of the warehouse, where?");
      return {
        language: r.explain!.query.language,
        judged: r.memories
          .filter((m) => m.evidence === "judge")
          .map((m) => m.body),
      };
    },
    ja = defaults.languages!.ja!;
  expect(await ask({})).toEqual({ language: null, judged: [] });
  expect(await ask({ languages: { ja: { ...ja, passages: true } } })).toEqual({
    language: "ja",
    judged: [bodies[0]!],
  });
});

test("in Japanese the judge finds no answer only when it read all that may be one", async () => {
  const query = "倉庫の床の掃除を頼む業者の料金はいくら？",
    digest = "倉庫の床の掃除を頼む業者の料金は月三万円と決めた。",
    refuse = () => 0.03;
  // No model reads a digest or a card.
  for (const origin of ["digest", "dream"]) {
    const s = await boot([...notes, ...others, digest], refuse, {
      logit: () => 3,
    });
    await s.db.run(
      "INSERT INTO sp_digest_members(digest_id,memory_id,memory_version) SELECT d.id,m.id,m.version FROM sp_memories d,sp_memories m WHERE d.body=? AND m.body=?",
      [digest, notes[1]!],
    );
    await s.db.run("UPDATE sp_memories SET origin=? WHERE body=?", [
      origin,
      digest,
    ]);
    const r = await s.ask(query);
    expect(s.asked.flat().join()).not.toContain("三万円");
    expect(r.memories.map((m) => m.body)).toContain(digest);
  }
  // Nor does the judge read more than the best few.
  const { top } = defaults.rerank.final!,
    many = Array.from(
      { length: top + 3 },
      (_, i) => `倉庫の床の掃除は業者${i}に頼む。洗剤と手袋の料金は別に払う。`,
    ),
    s = await boot([...notes, ...many], refuse, { logit: () => 3 }),
    r = await s.ask(query, { limit: 50 });
  expect(s.asked[0]).toHaveLength(top);
  expect(r.memories.length).toBeGreaterThan(top);
  // Those the gate admitted are read first. One that stands above them may be left over.
  const best = "料金の支払いは毎月の末日に行う。",
    { rerank } = defaults,
    above = async (logit: number) => {
      const o = await boot(
          [...notes, ...others, ...many.slice(0, 2), best],
          refuse,
          {
            logit: (x) => (x.includes(best) ? logit : -5),
            config: {
              rerank: { ...rerank, final: { ...rerank.final!, top: 2 } },
            },
          },
        ),
        a = await o.ask("倉庫の床の掃除と洗剤と手袋の料金はいくら？");
      expect(o.asked.flat().join().includes(best)).toBe(false);
      expect(
        a.explain!.results.find((x) => x.rerank_logit === logit)!.rule,
      ).toBeNull();
      return a.memories.length;
    };
  expect(await above(1.7)).toBeGreaterThan(0);
  expect(await above(-9)).toBe(0);
});

test("what one call of the reranker takes does not limit what the judge reads", async () => {
  const { rerank } = defaults,
    many = Array.from(
      { length: rerank.final!.top + 3 },
      (_, i) => `倉庫の床の掃除は業者${i}に頼む。洗剤と手袋の料金は別に払う。`,
    ),
    s = await boot([...notes, ...many], () => 0.5, {
      config: { rerank: { ...rerank, tokens: 200 } },
    });
  await s.ask("倉庫の床の掃除を頼む業者の料金はいくら？");
  expect(s.asked[0]).toHaveLength(rerank.final!.top);
});

test("a question of nothing but a time is answered by the dates and not by the judge", async () => {
  const s = await boot(notes, () => 0.03, {
    logit: () => 3,
    at: Date.now() - 86400000,
  });
  for (const q of ["昨日何をした？", "昨日やったこと"]) {
    const r = await s.ask(q);
    expect(r.explain!.query.language).toBe("ja");
    expect(r.memories.length).toBeGreaterThan(0);
  }
});

test("another wording does not undo that a memory holds every word of the question", async () => {
  const body = "倉庫の床は業者が掃除する。水曜の清掃車と洗剤の在庫も確認する。",
    s = await boot([...notes, ...others, body], () => 0.03, {
      logit: () => 3,
    });
  for (const more of [{}, { also: ["清掃車 洗剤 在庫 水曜 補充 発注"] }])
    expect(
      (await s.ask("倉庫 業者 掃除", more)).memories.map((m) => m.body),
    ).toContain(body);
});

test("a Japanese word in a question does not make it Japanese", async () => {
  for (const q of [
    "What does the トヨタ supplier API return?",
    "How do I get to 渋谷 office?",
    "What did 田中 decide about the budget?",
    "What does ありがとう mean?",
    "why does the deploy fail ¯\\_(ツ)_/¯",
    "Qual é o orçamento da 田中",
    "김 부장이 大阪 출장에서 뭐라고 했어",
    "请问「ありがとう」是什么意思",
    "鲜の每日的价格是多少",
  ])
    expect(isJapanese(q)).toBe(false);
  for (const q of [
    "「What is the plan」という文書はどこ？",
    "docker compose up の使い方",
    "sign in できない",
    "「这个」という中国語の意味は？",
    "『ありがとう』",
  ])
    expect(isJapanese(q)).toBe(true);
  // Without hiragana a name and a keyword look the same.
  for (const q of ["Kubernetes ローリングアップデート", "渋谷 office"])
    expect(isJapanese(q)).toBeNull();
  const bodies = [
      ...notes,
      "業者には三万円を支払う。",
      "業者は来月から変わる。",
    ],
    ask = async (config: SpiegelDeps["config"]) => {
      const s = await boot(bodies, () => 0.03, { config, logit: () => 3 }),
        r = await s.ask("What did the 業者 say about the budget?");
      return [r.explain!.query.language, r.memories.map((m) => m.body)];
    };
  expect(await ask({})).toEqual(await ask({ languages: {} }));
  expect((await ask({}))[1]!.length).toBeGreaterThan(0);
});

test("records that only share a Latin name have no vote on the language of a question", async () => {
  const s = await boot(
    [
      "認証方法は鍵とパスワードの二つにする。",
      "認証方法の変更は総務に知らせる。",
      ...["limits", "errors", "pages", "keys", "hosts"].map(
        (x) => `The API documents its ${x} in the handbook.`,
      ),
    ],
    () => 0.5,
    { logit: () => 2 },
  );
  for (const q of ["API 認証方法", "認証方法"])
    expect((await s.ask(q)).explain!.query.language).toBe("ja");
});

test("what the judge lets in is the evidence, and not a passage the reranker liked better", async () => {
  const s = await boot(notes, (x) => (x.includes("金庫") ? 0.93 : 0.12), {
      logit: (x) => (x.includes("金庫") ? -9 : -3),
    }),
    r = await s.ask("予備のキーの保管場所と倉庫の入り方を教えて");
  expect(r.memories.map((m) => m.body)).toEqual([notes[0]!]);
  expect(r.lanes!.evidence.map((x) => x.id)).toEqual(
    r.memories.map((m) => m.id),
  );
});

test("a part of a language's values leaves the others at their defaults", async () => {
  const query = "予備のキーの保管場所と倉庫の入り方を教えて",
    answer = (x: string) => (x.includes("金庫") ? 0.93 : 0.3),
    part = { languages: { ja: { passages: true } } };
  const host = await boot(notes, answer, { logit: () => -9, config: part }),
    stored = await boot(notes, answer, { logit: () => -9 });
  await stored.db.run(
    "UPDATE sp_settings SET config_json=json_set(config_json,'$.languages',json(?))",
    [JSON.stringify(part.languages)],
  );
  for (const s of [host, stored])
    expect((await s.ask(query)).memories.map((m) => m.evidence)).toEqual([
      "judge",
    ]);
  const off = await boot(notes, answer, {
    logit: () => -9,
    config: { languages: { ja: { judge: {} } } },
  });
  expect((await off.ask(query)).memories).toEqual([]);
});
test("answering keeps a refused passage out of synthesis while search can still surface it", async () => {
  const query = "倉庫の鍵の保管場所と床の掃除を担当する会社を教えて";
  const chance = (s: string) => (s.includes("金庫") ? 0.98 : 0.001);
  const s = await boot(notes, chance, { logit: () => 3 });
  const search = await s.ask(query, { limit: 10, fill: true });
  expect(search.memories.some((m) => m.body.includes("掃除"))).toBeTrue();
  const answer = await s.ask(query, {
    limit: 10,
    fill: true,
    evidencePolicy: "answer",
  });
  expect(answer.memories.some((m) => m.body.includes("金庫"))).toBeTrue();
  expect(answer.memories.some((m) => m.body.includes("掃除"))).toBeFalse();
  expect(answer.context?.some((m) => m.body.includes("掃除"))).toBeTrue();
  const reflected = await s.api.reflect(owner, { query, scope: ["space"] });
  expect(reflected.memories.some((m) => m.body.includes("掃除"))).toBeFalse();
  const uncalibrated = await boot(notes, chance, {
    logit: () => 3,
    judge: "different",
  });
  const other = await uncalibrated.ask(query, { evidencePolicy: "answer" });
  expect(other.memories.some((m) => m.body.includes("掃除"))).toBeTrue();
});
