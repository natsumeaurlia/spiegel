import type {
  Principal,
  SpiegelConfig,
  SpiegelDeps,
  Statement,
  TimelineItem,
} from "../types";
import { bounded, read, sql, stmt } from "../driver";
import { hasMemoryInjection, holdsAt, visible } from "../policy";
import { clipWeight, readerTokens } from "../sessions";
import {
  asksTimeline,
  asksWhole,
  spreadSteps,
  timelineWords,
  topicSteps,
  type TopicStep,
} from "../topics";
import { ledgerStatement, lookupWords, speaker, type Said } from "./history";

/** Requests read for each word of the question, and for a question about everything. */
const READ = 100,
  READ_ALL = 400,
  /** Of a reply, in Latin characters' worth, and the tokens that take. */
  REPLY = 240,
  REPLY_TOKENS = 64;

export function timelineStatements(
  d: SpiegelDeps,
  p: Principal,
  scopes: string[],
  time: number,
  at: number,
  query: string,
  wanted?: boolean,
): Statement[] {
  if (!wanted && !asksTimeline(query)) return [];
  const words = timelineWords(query);
  return [
    ledgerStatement(
      d,
      p,
      scopes,
      time,
      at,
      "topics",
      // Every request is kept under the empty word as well.
      words.size ? lookupWords(words) : ["", ...lookupWords([]).slice(1)],
      words.size ? READ : READ_ALL,
    ),
  ];
}
export const timelineBudget = (config: SpiegelConfig["topics"], cap: number) =>
  Math.floor(Math.min(bounded(config?.tokens, 600, 4000), cap * 0.25));
const cost = (x: { text: string; reply?: string }) =>
  readerTokens(x.text) + 12 + (x.reply ? readerTokens(x.reply) + 4 : 0);
export const timelineCost = (items: TimelineItem[] = []) =>
  items.reduce((a, x) => a + cost(x), 0);
export function timelineItems(
  p: Principal,
  rows: Said[],
  query: string,
  budget: number,
): { items: TimelineItem[]; omitted: number } {
  const steps = topicSteps(rows);
  // One entry is no order, and search finds it as well.
  if (steps.length < 2) return { items: [], omitted: 0 };
  const room = asksWhole(query) ? REPLY_TOKENS : 0;
  const items = spreadSteps(
    steps,
    timelineWords(query),
    (s: TopicStep<Said>) => cost(s.note) + room,
    budget,
  ).map(({ note: x, again, until }) => ({
    id: x.id,
    version: x.version,
    scope: x.scope,
    text: x.text,
    said_at: x.said_at,
    ...(again ? { again, until } : {}),
    ...speaker(p, x),
  }));
  return {
    items,
    omitted: steps.length - items.length,
  };
}
/**
 * How the assistant's reply to each step began, for a question about a whole. It is not what the person said, so it has a
 * field of its own. It is looked for only in the exchange of the step, under the checks a search result passes.
 */
export async function withReplies(
  d: SpiegelDeps,
  p: Principal,
  items: TimelineItem[],
  time: number,
  at: number,
): Promise<TimelineItem[]> {
  const rows = await read<{
    step: number;
    id: number;
    version: number;
    body: string;
  }>(
    d.db,
    stmt(
      "recall.timeline_replies",
      sql`SELECT j.value step,m.id,m.version,m.body FROM json_each(${JSON.stringify(items.map((x) => x.id))}) j CROSS JOIN sp_memory_exchange e ON e.memory_id=j.value CROSS JOIN sp_memories s ON s.id=e.memory_id CROSS JOIN sp_memory_exchange x ON x.thread=e.thread AND x.exchange=e.exchange CROSS JOIN sp_memories m ON m.id=x.memory_id WHERE x.part IN ('whole','answer') AND x.piece=0 AND m.scope_key=s.scope_key AND m.source_ref IS s.source_ref AND ${visible(d, p, "m", "visible", time, at)} AND m.lifecycle='current' AND ${holdsAt(at)} ORDER BY j.key,x.turn LIMIT 200`,
      "visible",
    ),
  );
  const replies = new Map<
    number,
    { reply_id: number; reply_version: number; reply: string }
  >();
  for (const x of rows) {
    const said =
      /(?:^|\n)assistant: ([\s\S]*?)(?=\n(?:user|assistant|system|tool|developer): |\n\[tool: |$)/u
        .exec(x.body)?.[1]
        .replace(/\s+/g, " ")
        .trim();
    // The last reply of an exchange closes it.
    if (said && !hasMemoryInjection({ body: x.body }))
      replies.set(x.step, {
        reply_id: x.id,
        reply_version: x.version,
        reply: clipWeight(said, REPLY),
      });
  }
  return items.map((x) => ({ ...x, ...replies.get(x.id) }));
}
