import {
  createSpiegel,
  d1,
  defaultPrivacy,
  keysetPolicy,
  timed,
  check,
  type SpiegelDeps,
} from "@natsumeaurlia/spiegel-core";
export interface Env {
  DB: Parameters<typeof d1>[0];
  ASSETS: { fetch(r: Request): Promise<Response> };
  AI?: { run(model: string, input: unknown): Promise<unknown> };
  VECTORIZE?: {
    query(
      v: number[],
      options: object,
    ): Promise<{ matches: { id: string; score: number }[] }>;
    upsert(items: unknown[]): Promise<unknown>;
    deleteByIds(ids: string[]): Promise<unknown>;
  };
  R2?: {
    put(k: string, v: string, opts: object): Promise<unknown>;
    delete(k: string): Promise<void>;
  };
  AGENT_MEMORY?: {
    getProfile(key: string): Promise<{
      remember(m: object): Promise<unknown>;
      recall(q: string): Promise<{ candidates: { sessionId?: string }[] }>;
      deleteSession(k: string): Promise<void>;
    }>;
  };
  SETUP_TOKEN: string;
  SPIEGEL_EMBEDDING_MODEL?: string;
  /** `logit` or `probability`: what the reranker returns. Unset leaves the calibrated gates off. */
  SPIEGEL_RERANK_SCALE?: string;
  SPIEGEL_GENERATION_MODEL?: string;
  SPIEGEL_DECISION_MODEL?: string;
  SPIEGEL_RERANK_MODEL?: string;
  /** Optional external reranker endpoint (HTTPS, or HTTP for loopback). Unset uses Workers AI. */
  SPIEGEL_RERANK_URL?: string;
  SPIEGEL_RERANK_TOKEN?: string;
}
function validateRerankUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    const loopback =
      host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    return url.protocol === "https:" || (url.protocol === "http:" && loopback)
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}
const MAX_RERANK_BYTES = 262144;
async function readBoundedJson(res: Response): Promise<unknown> {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > MAX_RERANK_BYTES) {
    await res.body?.cancel();
    throw Error("INVALID_INPUT");
  }
  let bytes: Uint8Array;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RERANK_BYTES) {
        await reader.cancel();
        throw Error("INVALID_INPUT");
      }
      chunks.push(value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
    check(bytes.byteLength <= MAX_RERANK_BYTES, "INVALID_INPUT");
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}
function parseRerankScores(body: unknown, count: number): number[] {
  const obj = body as {
    results?: { index: number; relevance_score: number }[];
    scores?: number[];
  };
  let scores: number[];
  if (Array.isArray(body)) {
    check(body.length === count);
    const out = Array.from<number | undefined>({ length: count });
    for (const item of body as { index: number; score: number }[]) {
      check(
        Number.isInteger(item?.index) &&
          item.index >= 0 &&
          item.index < count &&
          Number.isFinite(item.score) &&
          out[item.index] === undefined,
      );
      out[item.index] = item.score;
    }
    scores = out as number[];
  } else if (Array.isArray(obj?.results)) {
    check(obj.results.length === count);
    const out = Array.from<number | undefined>({ length: count });
    for (const item of obj.results) {
      check(
        Number.isInteger(item?.index) &&
          item.index >= 0 &&
          item.index < count &&
          Number.isFinite(item.relevance_score) &&
          out[item.index] === undefined,
      );
      out[item.index] = item.relevance_score;
    }
    scores = out as number[];
  } else if (Array.isArray(obj?.scores)) {
    check(obj.scores.length === count);
    scores = obj.scores;
  } else {
    throw Error("INVALID_INPUT");
  }
  check(scores.length === count && scores.every(Number.isFinite));
  return scores;
}
function makeJsonGenerator(
  ai: NonNullable<Env["AI"]>,
  model: string,
  timeoutMs: number,
) {
  return {
    model,
    async json<T>(
      system: string,
      user: string,
      opts: {
        maxTokens: number;
        schema: object;
        temperature?: number;
        timeoutMs?: number;
      },
    ) {
      const disableThinking =
        model.includes("gemma-4") || model.includes("qwen3");
      const result = (await timed(
        ai.run(model, {
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          max_tokens: opts.maxTokens,
          temperature: opts.temperature ?? 0.1,
          ...(disableThinking
            ? { chat_template_kwargs: { enable_thinking: false } }
            : {}),
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "spiegel_out",
              strict: true,
              schema: opts.schema,
            },
          },
        }),
        opts.timeoutMs ?? timeoutMs,
      )) as {
        response?: T | string;
        choices?: { message?: { content?: string | null } }[];
      };
      const raw = result.choices?.[0]?.message?.content ?? result.response;
      check(raw !== undefined && raw !== null && raw !== "");
      if (typeof raw !== "string") return raw;
      const trimmed = raw
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "");
      check(trimmed.length > 0);
      return JSON.parse(trimmed) as T;
    },
  };
}
export function service(e: Env) {
  const db = d1(e.DB),
    d: SpiegelDeps = { db, privacy: defaultPrivacy(db), scope: keysetPolicy() };
  const ai = e.AI,
    v = e.VECTORIZE,
    b = e.R2,
    a = e.AGENT_MEMORY;
  const emb = e.SPIEGEL_EMBEDDING_MODEL ?? "@cf/google/embeddinggemma-2";
  const gen = e.SPIEGEL_GENERATION_MODEL ?? "@cf/google/gemma-4-26b-a4b-it";
  const dec = e.SPIEGEL_DECISION_MODEL ?? "@cf/google/gemma-4-26b-a4b-it";
  if (ai) {
    d.embedder = {
      model: emb,
      dims: 768,
      async embed(texts, role, opts) {
        const input = texts.map((text, i) =>
          role === "query"
            ? "task: search result | query: " + text
            : "title: " + (opts?.titles?.[i] || "none") + " | text: " + text,
        );
        const r = (await timed(ai.run(emb, { input }), 8000)) as {
          data: { embedding: number[]; index: number }[];
        };
        check(r.data.length === texts.length);
        return r.data
          .sort((x, y) => x.index - y.index)
          .map((x) => {
            check(
              x.embedding.length === 768 && x.embedding.every(Number.isFinite),
            );
            return new Float32Array(x.embedding);
          });
      },
    };
    d.generator = makeJsonGenerator(ai, gen, 25000);
    d.decider = makeJsonGenerator(ai, dec, 12000);
  }
  const rank = e.SPIEGEL_RERANK_MODEL ?? "@cf/baai/bge-reranker-base",
    scale = e.SPIEGEL_RERANK_SCALE,
    parsedScale =
      scale === "logit" || scale === "probability" ? scale : undefined;
  let externalRerank: "ok" | "missing" | "error" = "missing";
  if (e.SPIEGEL_RERANK_URL) {
    const endpoint = validateRerankUrl(e.SPIEGEL_RERANK_URL);
    if (!endpoint) {
      externalRerank = "error";
      d.reranker = {
        model: "external",
        async rank() {
          throw Error("INVALID_INPUT");
        },
      };
    } else {
      externalRerank = "ok";
      // Do not inherit Workers AI model IDs or calibration scales for external endpoints.
      const explicitExtModel =
        e.SPIEGEL_RERANK_MODEL && !e.SPIEGEL_RERANK_MODEL.startsWith("@cf/")
          ? e.SPIEGEL_RERANK_MODEL
          : undefined;
      const extScale = explicitExtModel ? parsedScale : undefined;
      const token = e.SPIEGEL_RERANK_TOKEN;
      d.reranker = {
        model: explicitExtModel ?? "external",
        scale: extScale,
        async rank(query, texts) {
          return timed(
            (async () => {
              const res = await fetch(endpoint, {
                method: "POST",
                redirect: "manual",
                signal: AbortSignal.timeout(800),
                headers: {
                  "Content-Type": "application/json",
                  ...(token ? { Authorization: "Bearer " + token } : {}),
                },
                body: JSON.stringify({
                  ...(explicitExtModel ? { model: explicitExtModel } : {}),
                  query,
                  documents: texts,
                  top_n: texts.length,
                  return_documents: false,
                }),
              });
              check(res.ok);
              return parseRerankScores(
                await readBoundedJson(res),
                texts.length,
              );
            })(),
            800,
          );
        },
      };
    }
  } else if (ai) {
    // Workers AI @cf/baai/bge-reranker-base returns probabilities (measured live); wrangler configs set SPIEGEL_RERANK_SCALE="probability".
    d.reranker = {
      model: rank,
      scale: parsedScale,
      async rank(query, texts) {
        const r = (await timed(
          ai.run(rank, {
            query,
            contexts: texts.map((text) => ({ text })),
            top_k: texts.length,
          }),
          800,
        )) as { response: { id: number; score: number }[] };
        check(r.response.length === texts.length);
        return r.response
          .sort((x, y) => x.id - y.id)
          .map((x, i) => {
            check(x.id === i && Number.isFinite(x.score));
            return x.score;
          });
      },
    };
  }
  if (v)
    d.vectors = {
      async query(values, o) {
        return (
          await timed(
            v.query([...values], {
              namespace: o.partition,
              topK: o.topK,
              returnMetadata: "none",
            }),
            6000,
          )
        ).matches;
      },
      async upsert(items) {
        await v.upsert(
          items.map((x) => ({
            id: x.id,
            namespace: x.partition,
            values: [...x.values],
          })),
        );
      },
      async delete(ids) {
        await v.deleteByIds(ids);
      },
    };
  if (b)
    d.blobs = {
      async put(key, body, meta) {
        await b.put(key, body, { customMetadata: meta });
      },
      delete: (key) => b.delete(key),
    };
  if (a)
    d.agentMemory = {
      async put(id, text, partition) {
        await (
          await a.getProfile(partition)
        ).remember({ sessionId: id, content: text.slice(0, 8000) });
      },
      async search(q, opts) {
        const r = await timed(
          (async () => (await a.getProfile(opts.partition)).recall(q))(),
          8000,
        );
        return r.candidates
          .flatMap((x) => (x.sessionId ? [{ id: x.sessionId }] : []))
          .slice(0, opts.topK);
      },
      async delete(ids, partition) {
        check(partition);
        const profile = await a.getProfile(partition);
        for (const id of ids) await profile.deleteSession(id);
      },
    };
  return {
    api: createSpiegel(d),
    db,
    deps: d,
    externalRerank,
    models: {
      embedding: ai ? emb : null,
      generation: ai ? gen : null,
      decision: ai ? dec : null,
      rerank: d.reranker?.model ?? null,
    },
  };
}
