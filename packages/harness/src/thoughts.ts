import {
  EVENT_BUDGETS,
  wrapContext,
  type HarnessEnvelope,
  type HarnessState,
} from "./protocol";
import type { StepResult } from "./step";

/** A memory Spiegel sent unasked, as an append to a session returns it. */
export interface Thought {
  seq: number;
  memoryId: number;
  text: string;
}
export interface SessionNotes {
  /** The highest thought handed to the agent. */
  acked: number;
  /** Memories the agent was shown since the last append. */
  known: number[];
}

const MAX_SESSIONS = 8;
const none: SessionNotes = { acked: 0, known: [] };

export const notesOf = (
  state: HarnessState,
  sessionId: string,
): SessionNotes => {
  const all = state.thoughts ?? {};
  return Object.hasOwn(all, sessionId) ? all[sessionId] : none;
};

export function withNotes(
  state: HarnessState,
  sessionId: string,
  notes: SessionNotes,
): HarnessState {
  const others = Object.entries(state.thoughts ?? {}).filter(
    ([id]) => id !== sessionId,
  );
  return {
    ...state,
    thoughts: Object.fromEntries([
      ...others.slice(1 - MAX_SESSIONS),
      [sessionId, notes],
    ]),
  };
}

/**
 * What one hook leaves in the notes that stand in the state file now: parallel tool calls run their hooks at the same
 * time, and each started from the notes of before. `sent` are the memories the server has been told of.
 */
export function mergeNotes(
  now: SessionNotes,
  before: SessionNotes,
  after: SessionNotes,
  sent: readonly number[],
  renewed: boolean,
): SessionNotes {
  return {
    acked: renewed
      ? after.acked
      : after.acked > before.acked
        ? Math.max(now.acked, after.acked)
        : now.acked,
    known: [
      ...new Set([
        ...now.known.filter((x) => !sent.includes(x)),
        ...after.known,
      ]),
    ].slice(-100),
  };
}

/** Tools whose answer shows memories. Others carry IDs of sessions and of whatever a stored text speaks about. */
const MEMORY_TOOL = /(?:^|_)spiegel_(?:recall|reflect|get_memory)$/;
/**
 * IDs of the memories in the answer of a Spiegel tool. They count as shown, so no thought repeats them. An answer that
 * cannot be read gives none: a memory told twice does less harm than one never told.
 */
export function shownMemories(envelope: HarnessEnvelope): number[] {
  if (
    envelope.kind !== "post_read" ||
    !MEMORY_TOOL.test(envelope.toolName ?? "")
  )
    return [];
  const text = envelope.externalText ?? "",
    // The server escapes the three characters inside the tag, so the first end is the end.
    fenced = /<memory>([\s\S]*?)<\/memory>/.exec(text)?.[1];
  try {
    const answer = JSON.parse(
      fenced
        ?.replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&") ?? text,
    ) as Record<string, unknown> | null;
    const list = (x: unknown) => (Array.isArray(x) ? x : []);
    return [
      ...new Set(
        [
          answer,
          ...["memories", "context", "open_questions", "standing"].flatMap(
            (k) => list(answer?.[k]),
          ),
        ].map((x) => (x as { id?: unknown } | null)?.id),
      ),
    ]
      .filter((x): x is number => Number.isSafeInteger(x) && Number(x) > 0)
      .slice(0, 100);
  } catch {
    return [];
  }
}

/** The thoughts of a response that are well formed and were not handed over yet. */
export function readThoughts(value: unknown, acked: number): Thought[] {
  return (Array.isArray(value) ? value : [])
    .filter(
      (x): x is Thought =>
        !!x &&
        typeof x === "object" &&
        Number.isSafeInteger(x.seq) &&
        x.seq > acked &&
        typeof x.text === "string" &&
        !!x.text,
    )
    .sort((a, b) => a.seq - b.seq);
}

const wrapped = (t: Thought) => wrapContext("th_" + t.seq, t.text);
/** The agent reads what is added to these events. Of others, such as the end of a turn, nobody would see a thought. */
export const tells = (envelope: HarnessEnvelope) =>
  envelope.kind === "prompt" || envelope.kind === "post_read";
/** Room to leave for thoughts, so that a full recall does not keep them out. */
export const thoughtRoom = (thoughts: readonly Thought[]) =>
  thoughts.length ? wrapped(thoughts[0]).length + 1 : 0;

/**
 * Adds thoughts to what a step tells the agent and notes the last one as handed over; the next append acknowledges it.
 * One that finds no room is left for a later event, and so are those after it. One about a memory the agent has just been
 * shown counts as handed over.
 */
export function addThoughts(
  out: StepResult,
  envelope: HarnessEnvelope,
  thoughts: readonly Thought[],
  shown: readonly number[] = [],
): StepResult {
  if (!tells(envelope)) return out;
  const max = EVENT_BUDGETS[envelope.kind].maxChars;
  let inject = out.directive.inject ?? "",
    acked = 0,
    told = 0;
  for (const t of thoughts) {
    if (shown.includes(t.memoryId)) {
      acked = t.seq;
      continue;
    }
    const next = (inject ? inject + "\n" : "") + wrapped(t);
    if (next.length > max) break;
    inject = next;
    acked = told = t.seq;
  }
  if (!acked) return out;
  const noted = (state: HarnessState) =>
    withNotes(state, envelope.sessionId, {
      ...notesOf(state, envelope.sessionId),
      acked,
    });
  if (!told) return { ...out, state: noted(out.state) };
  const recallId = "th_" + told;
  const entry = {
    seq: out.state.nextSeq,
    kind: envelope.kind,
    status: "delivered" as const,
    recallId,
    reason: "thought",
    atMs: envelope.nowMs,
  };
  return {
    directive: {
      ...out.directive,
      inject,
      // A recall that failed stays visible as such beside the thought.
      ...(out.directive.unverified
        ? {}
        : {
            delivery: "delivered" as const,
            recallId: out.directive.recallId ?? recallId,
          }),
    },
    effects: [
      ...out.effects,
      {
        type: "record_delivery",
        payload: {
          kind: entry.kind,
          status: entry.status,
          recallId,
          reason: entry.reason,
          atMs: entry.atMs,
        },
      },
    ],
    state: noted({
      ...out.state,
      nextSeq: out.state.nextSeq + 1,
      ledger: [...out.state.ledger, entry].slice(-500),
    }),
  };
}
