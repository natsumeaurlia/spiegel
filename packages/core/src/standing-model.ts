import type { SaidStanding } from "./standing";
import type { Settings, SpiegelDeps } from "./types";
import { check, read, sql, stmt } from "./driver";
import { boundary, directs, quote, type Row } from "./policy";
import { reserve } from "./settings";
import { openSentences, personText } from "./standing";
import { now, storeStanding } from "./store";

const MAX_SENTENCES = 24;
const PROMPT =
  "Each numbered sentence was written by one user to an assistant. Pick only those that still matter in later, unrelated conversations:\n" +
  '- "instruction": how the user always wants the assistant to answer or behave.\n' +
  '- "preference": a lasting taste, habit or limit of the user.\n' +
  '- "withdraw": the user takes back such a wish.\n' +
  "Leave out what concerns only the task at hand, passing opinions, facts about other people, rules for software being built and anything unclear. Most sentences belong to none of these. Output schema-valid JSON.";
const SCHEMA = {
  type: "object",
  properties: {
    picks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          n: { type: "integer" },
          is: {
            type: "string",
            enum: ["instruction", "preference", "withdraw"],
          },
        },
        required: ["n", "is"],
      },
    },
  },
  required: ["picks"],
};
/**
 * Lets the model place the sentences the rules left open. It answers with numbers, so the words kept are always the
 * user's own. False means the day's budget is spent.
 */
export async function placeOpenStanding(
  d: SpiegelDeps,
  m: Row,
  s: Settings,
): Promise<boolean> {
  const model = d.decider ?? d.generator;
  if (!model || !s.ai_enabled || !s.config.standing?.model) return true;
  if (m.lifecycle !== "current" || directs(m.kind)) return true;
  const [place] = await read<{ thread: string; part: string; piece: number }>(
    d.db,
    stmt(
      "standing.place",
      sql`SELECT thread,part,piece FROM sp_memory_exchange WHERE memory_id=${m.id} LIMIT 1`,
    ),
  );
  const target = await d.privacy.outbound(m, s);
  if (!target) return true;
  const open = personText({ ...m, ...place })
    .flatMap((t) => openSentences(t).map((x) => t.slice(x.start, x.end)))
    // Masked since it was stored, so it stays here.
    .filter((x) => target.body.includes(x))
    .slice(0, MAX_SENTENCES);
  if (!open.length) return true;
  const input = open.map((x, i) => i + 1 + ". " + quote(x)).join("\n");
  if (!(await reserve(d.db, s, now(d), false, PROMPT.length + input.length)))
    return false;
  const { picks } = await model.json<{ picks: { n: number; is: string }[] }>(
    boundary + "\n" + PROMPT,
    input,
    { schema: SCHEMA, maxTokens: 512, temperature: 0, timeoutMs: 15000 },
  );
  check(Array.isArray(picks), "INVALID_OUTPUT");
  const seen = new Set<number>(),
    quotes: SaidStanding["quotes"] = picks.flatMap((x) => {
      const text = open[x?.n - 1];
      if (
        !text ||
        seen.has(x.n) ||
        !["instruction", "preference", "withdraw"].includes(x.is)
      )
        return [];
      seen.add(x.n);
      return [
        x.is === "withdraw"
          ? { kind: "instruction", op: "withdraw", text }
          : { kind: x.is as "instruction" | "preference", op: "set", text },
      ];
    });
  const write = storeStanding(
    sql`m.id=${m.id} AND m.version=${m.version} AND m.scope_generation=${m.scope_generation} AND m.status='approved' AND m.privacy_state IN ('clean','redacted')`,
    m.body,
    { quotes, open: false },
    "model",
  );
  if (write.length) await d.db.batch(write);
  return true;
}
