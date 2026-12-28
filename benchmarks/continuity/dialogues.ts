/**
 * Source retrieval on Japanese dialogues or documents. Use dialogues.py
 * or documents.py to prepare the split. Each bank has a new database. Neither the goal nor the
 * original identifiers enter the store. No model access unless both loopback
 * ports are set. The output contains public benchmark excerpts for scoring.
 */
import { Database } from "bun:sqlite";
import {
  defaultPrivacy,
  ensureSchema,
  keysetPolicy,
  type Principal,
  type SpiegelDeps,
} from "../../packages/core/src";
import { sqlite } from "../../packages/core/src/drivers/sqlite";
import { sessions } from "../../packages/core/src/session-store";
import { store } from "../../packages/core/src/store";
import { recall } from "../../packages/core/src/recall/pipeline";

type Dialogue = {
  scope: string;
  id: string;
  at?: string;
  turns: { role: "assistant" | "user"; text: string }[];
};
type Passage = { scope: string; id: string; text: string };
type Goal = { scope: string; id: string; q: string; at?: string };
const [prefix, block = "questions"] = process.argv.slice(2);
if (
  !["questions", "balanced", "remaining_pairs", "remaining_singles"].includes(
    block,
  )
)
  throw Error("Unknown block");
if (!prefix) throw Error("Supply the prefix of the prepared files");
async function lines<T>(suffix: string) {
  return (await Bun.file(prefix + "." + suffix + ".jsonl").text())
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x) as T);
}
const corpus = await lines<Dialogue | Passage>("corpus");
const documents = "text" in corpus[0];
if (corpus.some((row) => "text" in row !== documents))
  throw Error("Mixed corpus");
const questions = await lines<Goal>(block);
const embed = Number(process.env.EMBED_PORT ?? 0),
  rank = Number(process.env.RANK_PORT ?? 0);
if (
  [embed, rank].some((p) => !Number.isInteger(p) || p < 0 || p > 65535) ||
  !!embed !== !!rank
)
  throw Error("Invalid pair of inference ports");
async function post(port: number, path: string, body: unknown) {
  const r = await fetch("http://127.0.0.1:" + port + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(300000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw Error("Inference failed with " + r.status);
  return r.json();
}

/** Plain TEI embeddings and raw cross-encoder logits. Compare exact cosine
 * neighbors in the same isolated bank. No fallback to a hosted provider. */
async function index(raw: Database, d: SpiegelDeps) {
  const pool: { id: string; v: Float32Array }[] = [];
  const encode = async (texts: string[]) => {
    const rows = (await post(embed, "/embed", { inputs: texts })) as number[][];
    if (rows.length !== texts.length) throw Error("Missing embedding");
    return rows.map((a) => {
      const n = Math.hypot(...a);
      if (a.length !== 1024 || !(n > 0) || !Number.isFinite(n))
        throw Error("Invalid embedding");
      return Float32Array.from(a, (v) => v / n);
    });
  };
  raw.exec(
    "UPDATE sp_settings SET ai_enabled=1,vector_enabled=1,consent_at=1,search_daily_calls=100000,search_daily_tokens=1000000000",
  );
  raw.exec(
    "UPDATE sp_memories SET vector_id='sp-m'||id||'-v'||version||'-g'||scope_generation WHERE status='approved' AND privacy_state='clean'",
  );
  const rows = raw
    .query<{ id: string; body: string }, []>(
      "SELECT vector_id id,body FROM sp_memories WHERE vector_id IS NOT NULL ORDER BY id",
    )
    .all();
  for (let i = 0; i < rows.length; i += 32) {
    const batch = rows.slice(i, i + 32),
      vectors = await encode(batch.map((x) => x.body));
    for (const [j, x] of batch.entries())
      pool.push({ id: x.id, v: vectors[j] });
  }
  d.embedder = { model: "BAAI/bge-m3", dims: 1024, embed: encode };
  d.vectors = {
    async upsert() {
      throw Error("Frozen index");
    },
    async delete() {
      throw Error("Frozen index");
    },
    async query(q, { topK }) {
      return pool
        .map(({ id, v }) => ({
          id,
          score: v.reduce((s, x, i) => s + x * q[i], 0),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
    },
  };
  d.reranker = {
    model: "BAAI/bge-reranker-v2-m3",
    scale: "logit",
    async rank(query, texts) {
      const rows = (await post(rank, "/rerank", {
        query,
        texts,
        raw_scores: true,
      })) as { index: number; score: number }[];
      rows.sort((a, b) => a.index - b.index);
      if (
        rows.length !== texts.length ||
        rows.some((r, i) => r.index !== i || !Number.isFinite(r.score))
      )
        throw Error("Invalid reranker result");
      return rows.map((r) => r.score);
    },
  };
}

const epoch = Date.UTC(2026, 0, 1);
function instant(iso: string | undefined, fallback: number) {
  if (!iso) return fallback;
  const t = Date.parse(iso);
  if (!Number.isFinite(t) || !/(?:Z|[+-]\d\d:\d\d)$/u.test(iso))
    throw Error("Expected an absolute timestamp");
  return t;
}
for (const scope of new Set(corpus.map((x) => x.scope))) {
  let at = epoch;
  const raw = new Database(":memory:");
  try {
    const db = sqlite(raw);
    await ensureSchema(db);
    const p: Principal = {
      kind: "owner",
      ref: "evaluator",
      scopeKeys: [scope],
    };
    const d: SpiegelDeps = {
      db,
      scope: keysetPolicy(),
      privacy: defaultPrivacy(undefined, { personal: true }),
      clock: () => at,
      config: {
        values: { enabled: true, resolve: true, tokens: 400 },
        topics: { enabled: true, tokens: 600 },
      },
    };
    const log = sessions(d),
      archive = store(d);
    const bank = corpus.filter((x) => x.scope === scope);
    for (const doc of bank) {
      if ("text" in doc) {
        const saved = await archive.retain(p, {
          scope,
          body: doc.text,
          chunk: process.env.PARAGRAPHS === "1" ? "paragraph" : "auto",
          source: { ref: doc.id },
          extractFacts: false,
          confirmPrivacy: true,
          mentionedAt: at - 1000,
        });
        if (
          saved.privacy_state === "held" ||
          saved.memories.some((m) => m.status !== "approved")
        )
          throw Error("Ineligible public fixture " + doc.id);
        continue;
      }
      const written = instant(doc.at, epoch - 1000);
      if (doc.at) at = written + doc.turns.length;
      const messages = doc.turns.map(({ role, text }, i) => ({
        id: "t" + i,
        role,
        content: text,
        createdAt: written + i,
      }));
      await log.append(p, {
        scope,
        sessionId: doc.id,
        session: { retentionDays: 0, dropSavedTurns: true },
        messages,
      });
      let seq = 0;
      while (seq < messages.length) {
        const next = await log.flush(p, doc.id, { force: true });
        if (next.flushedSeq <= seq)
          throw Error("Incomplete dialogue " + doc.id);
        seq = next.flushedSeq;
      }
    }
    const stored = raw
      .query<{ n: number }, []>(
        "SELECT count(DISTINCT source_ref) n FROM sp_memories WHERE status='approved' AND source_ref IS NOT NULL",
      )
      .get()!.n;
    if (stored !== bank.length)
      throw Error(
        "Incomplete bank " + scope + " " + stored + "/" + bank.length,
      );
    if (embed) await index(raw, d);
    for (const { id, q, at: asked } of questions.filter(
      (x) => x.scope === scope,
    )) {
      at = instant(asked, epoch);
      const start = performance.now();
      const r = await recall(d, p, {
        query: q,
        scope: [scope],
        timeZone: "Asia/Tokyo",
        referenceTime: at,
        frame: "exchange",
        limit: 8,
        fill: 8,
        rerank: rank ? "on" : "off",
      });
      if (Object.values(r.degraded).some(Boolean))
        throw Error(
          "Degraded retrieval " + id + " " + JSON.stringify(r.degraded),
        );
      const hits = [...r.memories, ...(r.context ?? [])]
        .slice(0, 8)
        .map((m) => ({
          doc: documents
            ? m.source_ref
            : m.source_ref?.replace(/^session:/, ""),
          text: [
            m.exchange?.prompt,
            m.body,
            m.exchange?.answer,
            m.exchange?.next,
          ]
            .filter(Boolean)
            .join("\n\n"),
        }));
      console.log(
        JSON.stringify({
          id,
          elapsed: performance.now() - start,
          admitted: r.memories.length,
          hits,
        }),
      );
    }
  } finally {
    raw.close();
  }
}
