import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  createSpiegel,
  defaultPrivacy,
  defaults,
  ensureSchema,
  keysetPolicy,
  type Principal,
} from "../src";
import { sqlite } from "../src/drivers/sqlite";

const owner: Principal = { kind: "owner", ref: "owner", scopeKeys: ["space"] };

/** Notes that share the words of the question, and one the vectors put first and the reranker puts far below its floor. */
async function boot(vectorPlaces: number, ref: string, accept = 50) {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  let near: string[] = [];
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    config: {
      graph: { ...defaults.graph, T: 0 },
      retrieval: { ...defaults.retrieval!, vectorPlaces },
      calibration: {
        local: { accept, floor: -5, band: 2, near: -6, shift: 0, temp: 1 },
      },
    },
    embedder: {
      model: "test",
      dims: 2,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0])),
    },
    vectors: {
      upsert: async () => {},
      delete: async () => {},
      query: async () => near.map((id, i) => ({ id, score: 0.9 - i / 100 })),
    },
    reranker: {
      model: "local",
      scale: "logit",
      rank: async (_, texts) =>
        texts.map((x) => (x.includes("Oolong") ? -20 : 1)),
    },
  });
  await api.admin.updateSettings(owner, {
    enabled: true,
    ai_enabled: true,
    vector_enabled: true,
    consent_at: 1,
    daily_calls: 1000,
    search_daily_calls: 1000,
    daily_tokens: 1000000,
    search_daily_tokens: 1000000,
    rerank_mode: "on",
  });
  const add = async (body: string, source: string, seq: number) =>
    (
      await api.retain(owner, {
        scope: "space",
        body,
        source: { ref: source, seq },
      })
    ).memories[0]!.id;
  const others: number[] = [];
  for (let i = 0; i < 14; i++)
    others.push(
      await add(`Team lunch menu number ${i} for the week`, `note-${i}`, 0),
    );
  const answer = await add("Oolong is served on Fridays", ref, 1);
  const rows = await db.all<{ id: number; v: number; g: number }>(
    "SELECT id,version v,scope_generation g FROM sp_memories",
  );
  const vector = new Map(
    rows.map((x) => [x.id, `sp-m${x.id}-v${x.v}-g${x.g}`]),
  );
  for (const [id, v] of vector)
    await db.all("UPDATE sp_memories SET vector_id=? WHERE id=?", [v, id]);
  near = [answer, ...others].map((id) => vector.get(id)!);
  const ask = async (more = {}) => {
    const r = await api.recall(owner, {
      query: "team lunch menu for the week",
      scope: ["space"],
      ...more,
    });
    return {
      memories: r.memories.map((m) => m.id),
      all: [...r.memories, ...(r.context ?? [])].map((m) => m.id),
    };
  };
  return { ask, answer };
}

test("the best vector hit stays among the first places when the reranker refuses it", async () => {
  const off = await boot(0, "tea"),
    on = await boot(3, "tea");
  expect((await off.ask({ fill: true })).all).not.toContain(off.answer);
  const r = await on.ask({ fill: true });
  expect(r.memories).not.toContain(on.answer);
  expect(r.all).toContain(on.answer);
  expect(new Set(r.all).size).toBe(r.all.length);
});

test("nothing changes without fill, and pieces of a session take no such place", async () => {
  const on = await boot(3, "tea"),
    off = await boot(0, "tea"),
    session = await boot(3, "session:chat");
  expect((await on.ask()).all).toEqual((await off.ask()).all);
  expect((await session.ask({ fill: true })).all).not.toContain(session.answer);
});

test("the places stay within the limit of the reply", async () => {
  const on = await boot(3, "tea");
  const r = await on.ask({ limit: 3, fill: 2 });
  expect(r.memories.length).toBeLessThanOrEqual(3);
  expect(r.all.length - r.memories.length).toBeLessThanOrEqual(2);
});

test("what the gate admitted and the limit cut off comes back in the context", async () => {
  const s = await boot(0, "tea", 0);
  const r = await s.ask({ limit: 3, fill: 2 });
  expect(r.memories.length).toBe(3);
  expect(r.all.length).toBe(5);
});
