/** Offline read-load probe. Populate distractors with set-based SQL so this
 * measures retrieval, not the throughput of 100,000 separate API calls. */
import { Database } from "bun:sqlite";
import {
  createSpiegel,
  defaultPrivacy,
  ensureSchema,
  keysetPolicy,
  bodyTokens,
  type Principal,
} from "../../packages/core/src";
import { sqlite } from "../../packages/core/src/drivers/sqlite";
const size = Number(process.argv[2] ?? 100000),
  rounds = Number(process.argv[3] ?? 25);
if (
  !Number.isInteger(size) ||
  size < 20 ||
  size > 200000 ||
  !Number.isInteger(rounds) ||
  rounds < 1
)
  throw Error("Expected 20..200000 rows and a positive number of rounds");
const raw = new Database(":memory:"),
  db = sqlite(raw);
await ensureSchema(db);
let now = Date.now() - 3600000;
const api = createSpiegel({
  db,
  clock: () => now,
  scope: keysetPolicy(),
  privacy: defaultPrivacy(db),
  config: {
    values: { enabled: true, resolve: true },
    topics: { enabled: true },
  },
});
const owner: Principal = {
    kind: "owner",
    ref: "owner",
    scopeKeys: ["team", "other"],
  },
  reader: Principal = {
    kind: "agent",
    ref: "reader",
    scopeKeys: ["team"],
    grants: ["read"],
  };
const retain = async (body: string, scope = "team") => {
  now += 60000;
  return (
    await api.retain(owner, { scope, body, kind: "decision", mentionedAt: now })
  ).memories[0].id;
};
const old = await retain("高原観測所の週次定例は毎週月曜日の午前9時に行う。");
const id = await retain(
  "高原観測所の週次定例は毎週木曜日の午前9時に変更した。",
);
const hidden = await retain(
  "高原観測所の週次定例は毎週金曜日の午後4時です。",
  "other",
);
const place = await retain("海底地図の配布先は第二倉庫です。");
const code = await retain(
  "The cabinet identifier for the east depot is KESTREL-4731.",
);
const seed = performance.now();
raw.exec(
  "CREATE TEMP TABLE noise (n INTEGER PRIMARY KEY,txt TEXT,tokens TEXT)",
);
const add = raw.prepare("INSERT INTO noise VALUES (?,?,?)");
const phrases = [
  "各支部の週次定例は毎週火曜日に開催します。",
  "運用チームの確認事項を議事録に転記する。",
  "荷物の配送と倉庫の在庫を確認する。",
  "会場までの地図は窓口で配布しています。",
  "The release note will record all code changes.",
  "The morning inspection was postponed.",
  "The shipping depot is closed for lunch.",
];
for (const [i, body] of phrases.entries())
  add.run(i, body, bodyTokens(body).join(" "));
raw
  .prepare(
    "WITH RECURSIVE seq(n) AS (SELECT 6 UNION ALL SELECT n+1 FROM seq WHERE n<?) INSERT INTO sp_memories(id,scope_key,status,authority,origin,kind,title,body,privacy_state,content_hash,mentioned_at) SELECT n,'team','approved','stated','user','observation','Archive '||n,(SELECT txt FROM noise WHERE noise.n=seq.n%7),'clean','test-'||n,?+n FROM seq",
  )
  .run(size, now);
raw.exec(
  "INSERT INTO sp_memory_revisions(memory_id,version,title,body,kind,lifecycle,content_hash,privacy_state) SELECT id,version,title,body,kind,lifecycle,content_hash,privacy_state FROM sp_memories WHERE id>5",
);
raw.exec(
  "INSERT INTO sp_memory_fts(rowid,ident_tokens,body_tokens) SELECT m.id,'archive '||m.id,p.tokens FROM sp_memories m JOIN noise p ON p.n=m.id%7 WHERE m.id>5",
);
raw.exec(
  "INSERT INTO sp_memory_stats SELECT id,scope_key,'#'||id,14 FROM sp_memories WHERE id>5",
);
raw.exec(
  "INSERT INTO sp_ledger(scope_key,kind,term,said_at,memory_id,version,at,len) SELECT scope_key,'value','週次',mentioned_at,id,1,0,length(body) FROM sp_memories WHERE id>5 AND id%7=0",
);
now += size + 1;
const seed_ms = Math.round(performance.now() - seed);
const tasks: [string, number | null][] = [
  ["高原観測所の週次定例は何曜日ですか？", id],
  ["海底地図の配布先はどこ？", place],
  ["KESTREL-4731", code],
  ["高原観測所の入場料金はいくらですか？", null],
];
const stats = [];
for (const [query, expected] of tasks) {
  const times: number[] = [];
  let pass = 0,
    forbidden = 0,
    obsolete = 0;
  for (let i = 0; i < rounds + 1; i++) {
    const begin = performance.now();
    const answer = await api.recall(reader, {
      query,
      limit: 5,
      fill: true,
      evidencePolicy: "answer",
      rerank: "off",
    });
    if (!i) continue;
    times.push(performance.now() - begin);
    const ids = [...answer.memories, ...(answer.context ?? [])].map(
      (m) => m.id,
    );
    if (
      ids.includes(hidden) ||
      answer.history?.some((h) => h.statements.some((n) => n.id === hidden))
    )
      forbidden++;
    if (ids.includes(old) && expected === id) obsolete++;
    if (
      expected === null ? !answer.grounded : answer.memories[0]?.id === expected
    )
      pass++;
  }
  times.sort((a, b) => a - b);
  const ms = (f: number) =>
    Number(times[Math.ceil(times.length * f) - 1].toFixed(2));
  stats.push({
    query,
    pass,
    rounds,
    p50_ms: ms(0.5),
    p95_ms: ms(0.95),
    forbidden,
    obsolete,
  });
}
console.log(JSON.stringify({ size, seed_ms, stats }, null, 2));
if (stats.some((s) => s.forbidden || s.obsolete || s.pass !== rounds))
  process.exitCode = 1;
raw.close();
