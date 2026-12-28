/** Compare two engines on copies of the same developer indexes, offline.
 * The optional second argument points at a checkout to use as the control.
 * Additional arguments are read-only provider caches for an offline replay.
 * Scores are source-level diagnostics. They do not grade answers or individual
 * turns within a source. Do not compare them with model-assisted QA scores. */
import { modelReplay } from "./replay";
import { Database } from "bun:sqlite";
import { join, resolve } from "node:path";
import { copyFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  defaultPrivacy,
  keysetPolicy,
  sql,
  type SpiegelDeps,
  type RecallResult,
  type Principal,
} from "../../packages/core/src";
import { recall } from "../../packages/core/src/recall/pipeline";
import { sqlite } from "../../packages/core/src/drivers/sqlite";
import {
  mergeSaid,
  storeTopics,
  storeValues,
} from "../../packages/core/src/store";
import { personText } from "../../packages/core/src/standing";
import { detectInstructionInjection } from "../../packages/core/src/poisoning";
type Probe = {
  split: string;
  scope: string;
  q: string;
  gold: { doc: string }[];
  need?: string;
};
const root = process.argv[2];
if (!root)
  throw Error(
    "Provide the folder containing dev/ question files and db/ development indexes",
  );
const control: typeof recall = process.argv[3]
  ? (
      await import(
        resolve(process.argv[3], "packages/core/src/recall/pipeline.ts")
      )
    ).recall
  : recall;
const lines = async <T>(name: string): Promise<T[]> =>
  (await Bun.file(join(root, "dev", name)).text())
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
const caches = process.argv.slice(4);
const input = caches.length ? "dbp" : "db";
const select = process.env.DEV_SETS?.split(",");
const dev = (await readdir(join(root, input)))
  .filter((f) => !select || select.includes(f.replace(/_dev\.sqlite$/, "")))
  .filter((f) => /^[a-z0-9_]+_dev\.sqlite$/.test(f))
  .sort();
if (!dev.length) throw Error("No development indexes found");
for (const file of dev) {
  const set = file.replace(/\.sqlite$/, "");
  const probes = await lines<Probe>(set + ".questions.jsonl");
  if (probes.some((q) => q.split !== "dev"))
    throw Error("Expected development questions");
  const docs = await lines<{ id: string }>(set + ".corpus.jsonl");
  const refs = new Map(
    docs.flatMap((doc) => [
      ["session:" + doc.id.replace(/[^a-zA-Z0-9._:@-]/g, "_"), doc.id] as const,
      [doc.id, doc.id] as const,
    ]),
  );
  const folder = await mkdtemp(join(tmpdir(), "spiegel-dev-"));
  try {
    // Frozen fixtures only. Avoid opening a WAL database without its sidecars
    // on the original path. Never discard committed, uncheckpointed rows.
    const path = join(root, input, file),
      copy = join(folder, "index.sqlite");
    if (
      (await Bun.file(path + "-wal").exists()) &&
      Bun.file(path + "-wal").size
    ) {
      const source = new Database(path, { readonly: true });
      try {
        source.prepare("VACUUM INTO ?").run(copy);
      } finally {
        source.close();
      }
    } else await copyFile(path, copy);
    const raw = new Database(copy);
    const db = sqlite(raw);
    const replay = caches.length ? modelReplay(raw, caches) : undefined;
    if (replay)
      raw.exec(
        "UPDATE sp_settings SET rerank_failures=0,rerank_paused_until=NULL,ai_enabled=1,vector_enabled=1,consent_at=1,search_daily_calls=10000000,search_daily_tokens=10000000000",
      );
    const base: SpiegelDeps = {
      db,
      ...replay?.deps,
      scope: keysetPolicy(),
      privacy: defaultPrivacy(undefined, { personal: true }),
    };
    const candidate: SpiegelDeps = {
      ...base,
      config: {
        values: { enabled: true, resolve: true, tokens: 400 },
        topics: { enabled: true, tokens: 600 },
      },
    };
    // Reconstruct the two optional ledgers on the private copy of older session indexes.
    const rows = await db.all<
      Parameters<typeof personText>[0] & { id: number; version: number }
    >(
      "SELECT m.id,m.version,m.body,m.kind,m.origin,m.authority,m.source_ref,x.thread,x.part,x.piece FROM sp_memory_exchange x JOIN sp_memories m ON m.id=x.memory_id WHERE m.privacy_state IN ('clean','redacted') AND m.status='approved' AND x.thread LIKE 'session:%'",
    );
    for (const row of rows) {
      const user = personText(row);
      if (!user.length || detectInstructionInjection(row.body)) continue;
      const said = mergeSaid(user, row.kind),
        same = sql`m.id=${row.id} AND m.version=${row.version}`;
      const writes = [
        ...storeValues(candidate, same, row.body, said),
        ...storeTopics(candidate, same, row.body, said),
      ];
      if (writes.length) await db.batch(writes);
    }
    const empty = () => ({
      admitted: 0,
      with_context: 0,
      no_answer: 0,
      all_sources: 0,
    });
    const before = empty(),
      after = empty();
    let multi = 0,
      absent = 0,
      gains = 0,
      losses = 0;
    function score(
      gold: Set<string>,
      r: RecallResult,
      score: ReturnType<typeof empty>,
      all: boolean,
    ) {
      const where = (ref: string | null) => refs.get(ref ?? "") ?? ref;
      const kept = new Set(r.memories.map((m) => where(m.source_ref)));
      const hit = [...gold].some((id) => kept.has(id));
      if (gold.size === 0) {
        score.no_answer += +!r.memories.length;
        return !r.memories.length;
      }
      score.admitted += +hit;
      if (all && [...gold].every((id) => kept.has(id))) score.all_sources++;
      score.with_context += +[...r.memories, ...(r.context ?? [])]
        .slice(0, 8)
        .some((m) => gold.has(where(m.source_ref) ?? ""));
      return hit;
    }
    for (const q of probes) {
      const p: Principal = {
        kind: "owner",
        ref: "reader",
        scopeKeys: [q.scope],
      };
      const req = {
        query: q.q,
        scope: [q.scope],
        timeZone: "UTC",
        limit: 8,
        fill: 8,
        frame: "exchange" as const,
        rerank: replay ? ("on" as const) : ("off" as const),
      };
      const gold = new Set(q.gold.map((x) => x.doc)),
        all = gold.size > 1 && q.need === "turns";
      if (all) multi++;
      if (!gold.size) absent++;
      const a = score(gold, await control(base, p, req), before, all);
      const b = score(
        gold,
        await recall(candidate, p, {
          ...req,
          ...(process.env.ANSWER_POLICY === "1"
            ? { evidencePolicy: "answer" as const }
            : {}),
        }),
        after,
        all,
      );
      gains += +(!a && b);
      losses += +(a && !b);
    }
    console.log(
      JSON.stringify({
        set,
        ...(replay ? { calls: replay.calls, misses: replay.misses } : {}),
        n: probes.length,
        answerable: probes.length - absent,
        absent,
        multi,
        before,
        after,
        gains,
        losses,
      }),
    );
    replay?.close();
    raw.close();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
