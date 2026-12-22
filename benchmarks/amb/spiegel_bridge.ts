import { Database } from "bun:sqlite";
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { sqlite } from "../../packages/core/src/drivers/sqlite";
import { store } from "../../packages/core/src/store";
import { ensureSchema } from "../../packages/core/src/schema";
import { defaultPrivacy, keysetPolicy } from "../../packages/core/src/policy";
import { settings, defaults } from "../../packages/core/src/settings";
import { recall } from "../../packages/core/src/recall/pipeline";
import type {
  MemoryRow,
  SpiegelDeps,
  Principal,
  RecallRequest,
  RetainInput,
  SpiegelConfig,
  VectorItem,
} from "../../packages/core/src/types";
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[
  Symbol.asyncIterator
]();
const send = (x: unknown) => process.stdout.write(JSON.stringify(x) + "\n");
async function rpc(op: string, x: unknown) {
  send([op, x]);
  const line = await lines.next();
  if (line.done) throw Error("model unavailable");
  return JSON.parse(line.value);
}
const principal = (scope: string): Principal => ({
  kind: "owner",
  ref: "reader",
  scopeKeys: [scope],
});
function baseline(
  n: number,
  rank: number,
  score: number,
  share: number,
  ident: boolean,
) {
  return (
    ident ||
    share >= 0.5 ||
    (score >= 0.5 &&
      (n < 8 ||
        (rank <= Math.max(1, n * 0.05) && share > 0) ||
        (rank <= n * 0.1 && share >= 0.4)))
  );
}
interface Input {
  path: string;
  replayPath?: string;
  documents: RetainInput[];
  queries: (RecallRequest & { scope: string[] })[];
  config: SpiegelConfig;
  port: boolean;
  dense: boolean;
  windows: number;
}
async function run(input: Input) {
  const cached = existsSync(input.path);
  const h = new Database(":memory:");
  const db = sqlite(h);
  if (cached)
    h.exec(
      "ATTACH DATABASE '" + input.path.replaceAll("'", "''") + "' AS snap",
    );
  await ensureSchema(db);
  const vectors: VectorItem[] = [];
  const d: SpiegelDeps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(),
    config: input.config ?? defaults,
    embedder: {
      model: "multilingual-e5-base",
      dims: 768,
      async embed(texts, role) {
        const b = Buffer.from(
          await rpc(
            "embed",
            texts.map(
              (t) => (role === "document" ? "passage: " : "query: ") + t,
            ),
          ),
          "base64",
        );
        if (b.length !== 3072 * texts.length) throw Error("embedding size");
        return texts.map(
          (_, i) => new Float32Array(b.buffer, b.byteOffset + 3072 * i, 768),
        );
      },
    },
    vectors: {
      async upsert(items) {
        vectors.push(...items);
      },
      async delete(ids) {
        for (const id of ids) {
          const i = vectors.findIndex((x) => x.id === id);
          if (i >= 0) vectors.splice(i, 1);
        }
      },
      async query(v, { partition, topK }) {
        return vectors
          .filter((x) => x.partition === partition)
          .map((x) => {
            let score = 0;
            for (let i = 0; i < v.length; i++) score += v[i] * x.values[i];
            return { id: x.id, score };
          })
          .sort((a, b) => b.score - a.score)
          .slice(0, topK);
      },
    },
    reranker: {
      model: "BAAI/bge-reranker-base",
      scale: "logit",
      async rank(q, texts) {
        return rpc(
          "rank",
          texts.map((x) => [q, x]),
        );
      },
    },
  };
  const api = store(d);
  if (cached) {
    h.exec("DETACH DATABASE snap");
    h.close();
    return await search(
      Database.deserialize(await Bun.file(input.path).bytes()),
      d,
      input,
      vectors,
    );
  }
  h.exec("BEGIN");
  for (const record of input.documents) {
    if (!record.body.trim()) continue;
    const p = principal(record.scope),
      result = await api.retain(p, record);
    if (result.injection_review)
      await api.decide(p, result.memories[0].id, "approve", {
        confirmInjection: true,
        confirmPrivacy: true,
      });
  }
  h.exec("COMMIT");
  if (input.path) {
    const tmp = input.path + "." + process.pid;
    await Bun.write(tmp, h.serialize());
    renameSync(tmp, input.path);
  }
  return search(h, d, input, vectors);
}
async function search(
  h: Database,
  d: SpiegelDeps,
  input: Input,
  vectors: VectorItem[],
) {
  d.db = sqlite(h);
  if (input.dense) {
    h.exec(
      "UPDATE sp_settings SET ai_enabled=1,vector_enabled=1,consent_at=1,search_daily_calls=10000000,search_daily_tokens=10000000000",
    );
    const s = await settings(d);
    const rows = h
      .query("SELECT * FROM sp_memories WHERE status='approved' ORDER BY id")
      .all() as MemoryRow[];
    const set = h.prepare("UPDATE sp_memories SET vector_id=? WHERE id=?");
    for (let i = 0; i < rows.length; i += 128) {
      const batch = rows.slice(i, i + 128),
        valid: { m: MemoryRow; body: string }[] = [];
      for (const m of batch) {
        const out = await d.privacy.outbound(m, s);
        if (out?.body) valid.push({ m, body: out.body });
      }
      if (!valid.length) continue;
      const vs = await d.embedder!.embed(
        valid.map((x) => x.body),
        "document",
      );
      valid.forEach(({ m }, idx) => {
        const id = "sp-m" + m.id + "-v" + m.version + "-g" + m.scope_generation;
        set.run(id, m.id);
        vectors.push({ id, partition: m.scope_key, values: vs[idx] });
      });
    }
  } else if (input.queries.some((q) => q.rerank !== "off")) {
    h.exec(
      "UPDATE sp_settings SET ai_enabled=1,vector_enabled=0,consent_at=1,search_daily_calls=10000000,search_daily_tokens=10000000000",
    );
  }
  const result = [];
  const replayOut = input.replayPath || process.env.SPIEGEL_REPLAY_OUT || "";
  for (const [queryIndex, req] of input.queries.entries()) {
    const t = performance.now();
    const r = await recall(d, principal(req.scope[0]), req, {
      baseline: input.port ? baseline : undefined,
      windows: input.windows,
    });
    const hits = r.memories.map((x) => [x.source_ref, x.source_seq, x.score]);
    const extra = r as typeof r & {
      context?: (typeof r.memories)[number][];
    };
    const context = (extra.context ?? []).map((x) => [
      x.source_ref,
      x.source_seq,
      x.score,
    ]);
    const frames = [...r.memories, ...(extra.context ?? [])].flatMap((x) => {
      const fr = (
        x as typeof x & { frame?: { before?: string; after?: string } }
      ).frame;
      return fr && (fr.before || fr.after)
        ? [[x.source_ref, x.source_seq, fr]]
        : [];
    });
    const leaks = [
      ...r.memories,
      ...(extra.context ?? []),
      ...r.open_questions,
    ].filter((m) => m.scope !== req.scope[0]).length;
    const degraded = Object.values(r.degraded).some(Boolean);
    const candidates = (r.explain?.results ?? []).map((x) => ({
      id: x.id,
      ref: input.documents[x.id - 1]?.source?.ref ?? null,
      seq: input.documents[x.id - 1]?.source?.seq ?? null,
      score: x.score,
      rrf: x.rrf,
      convex: x.convex,
      ln_e: x.ln_e ?? null,
      rerank_logit: x.rerank_logit,
      rule: x.rule,
      legs: x.legs,
    }));
    if (replayOut)
      appendFileSync(
        replayOut,
        JSON.stringify({
          index: queryIndex,
          abstained: r.abstained,
          gate: r.explain?.gate ?? null,
          rt: r.explain?.d1_round_trips ?? null,
          leaks,
          degraded,
          candidates,
        }) + "\n",
      );
    result.push({
      hits,
      context,
      frames,
      open_questions: r.open_questions.map((x) => [
        x.source_ref,
        x.source_seq,
        x.score,
      ]),
      ms: performance.now() - t,
      leaks,
      reason: r.abstained,
      rt: r.explain?.d1_round_trips,
      degraded,
      logits: r.explain?.results
        .filter((x) => x.rerank_logit !== null)
        .map((x) => [input.documents[x.id - 1]?.source?.ref, x.rerank_logit]),
      gate: r.explain?.gate,
      evidence: [...r.memories, ...(extra.context ?? [])].map(
        (x) => x.evidence + ":" + x.match_legs.join("+"),
      ),
      candidates,
    });
  }
  h.close();
  return result;
}
for (;;) {
  const line = await lines.next();
  if (line.done) break;
  const req = JSON.parse(line.value);
  const data = req.payload ? await Bun.file(req.payload).json() : req;
  if (req.payload) unlinkSync(req.payload);
  send(["done", await run(data)]);
}
