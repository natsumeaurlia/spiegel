import { stripSpiegelTags, type HarnessEnvelope } from "./protocol";

export interface SessionMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content?: string;
  toolCalls?: { id: string; name: string; arguments?: string }[];
  toolCallId?: string;
  toolName?: string;
  toolOutput?: string;
  createdAt: number;
}
export interface SessionBatch {
  messages: SessionMessage[];
  turnEnd?: boolean;
}

/** The server refuses a longer text, and a request over 256 KB. It shortens what it stores by itself. */
const MAX_BYTES = 180_000,
  MAX_ARGUMENTS = 40_000;

/** Reads a tool result of any shape as text, line breaks kept, so that its words can be searched. */
export function textOf(v: unknown, depth = 0): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined || depth > 8) return "";
  if (typeof v !== "object") return String(v);
  if (Array.isArray(v))
    return v
      .map((x) => textOf(x, depth + 1))
      .filter(Boolean)
      .join("\n");
  return Object.entries(v)
    .flatMap(([k, x]) => {
      const text = textOf(x, depth + 1);
      return text ? [k + ": " + text] : [];
    })
    .join("\n");
}

/** Letters only: the server refuses an ID whose digits could be a phone or card number. */
function letters(text: string): string {
  let out = "";
  for (const seed of [0x811c9dc5, 0x1b873593, 0x9e3779b9, 0x85ebca6b]) {
    let h = seed;
    for (let i = 0; i < text.length; i++)
      h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
    for (let i = 0; i < 7; i++) {
      out += String.fromCharCode(97 + (h % 16));
      h = Math.floor(h / 16);
    }
  }
  return out;
}

const bytes = (s: string) => new TextEncoder().encode(JSON.stringify(s)).length;
/**
 * Whole lines from the start. Joining a start and an end here could part a secret from the words that give it away, which
 * only the server can judge; it keeps both ends of what it gets.
 */
function clipLines(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  const head: string[] = [];
  let room = max - 16;
  for (const line of text.split("\n")) {
    room -= bytes(line);
    if (room < 0) break;
    head.push(line);
  }
  return [...head, "[...]"].join("\n");
}

/**
 * Arguments that are too long keep their shape and lose the ends of long values: the server finds a secret by the name of
 * its key, which only JSON tells it.
 */
function clipArguments(v: unknown): string {
  for (let max = 8000; max >= 250; max /= 2) {
    const text = JSON.stringify(v, (_, x: unknown) =>
      typeof x !== "string" || bytes(x) <= max
        ? x
        : // JSON inside a string is read by its keys too, and half of it is no JSON.
          /^\s*[[{]/.test(x)
          ? "[...]"
          : clipLines(x, max),
    );
    if (bytes(text) <= MAX_ARGUMENTS) return text;
  }
  return "[...]";
}
/** The arguments of a call as the server reads them. Some clients hand them over as JSON text already. */
function argumentsOf(v: unknown): string {
  if (v === undefined) return "";
  const text = typeof v === "string" ? v : JSON.stringify(v);
  if (bytes(text) <= MAX_ARGUMENTS) return text;
  if (typeof v !== "string") return clipArguments(v);
  if (!/^\s*[[{]/.test(v)) return clipLines(v, MAX_ARGUMENTS);
  try {
    return clipArguments(JSON.parse(v));
  } catch {
    return "[...]";
  }
}

/** Spiegel's own answers are not sent back: recall would then find its earlier answers instead of what happened. */
const OWN_TOOL = /(?:^|_)spiegel_\w+$/;

/**
 * What one hook event adds to the session: the user's request, one tool call with its output, or the final reply. An event
 * delivered twice gives the same IDs when the client names its turns and calls, so it is stored once.
 */
export function sessionBatch(
  e: HarnessEnvelope,
  opts: { continues?: boolean } = {},
): SessionBatch | null {
  const id = (kind: string, own: string | undefined, text: string) =>
      kind +
      "." +
      letters([e.sessionId, own ?? String(e.nowMs), text].join("\n")),
    createdAt = e.nowMs;
  if (e.kind === "prompt") {
    const content = clipLines(stripSpiegelTags(e.prompt ?? ""), MAX_BYTES);
    return content
      ? {
          messages: [
            {
              id: id("user", e.turnId, content),
              role: "user",
              content,
              createdAt,
            },
          ],
        }
      : null;
  }
  if (e.kind === "post_read") {
    if (!e.toolName) return null;
    const name = e.toolName.slice(0, 128),
      input = argumentsOf(e.toolInput),
      output = OWN_TOOL.test(name) ? "" : (e.externalText ?? ""),
      call = id("call", e.toolCallId, e.toolCallId ? "" : name + input);
    return {
      messages: [
        {
          id: call,
          role: "assistant",
          toolCalls: [
            {
              id: call,
              name,
              ...(input ? { arguments: input } : {}),
            },
          ],
          createdAt,
        },
        ...(output
          ? [
              {
                id: call.replace("call", "result"),
                role: "tool" as const,
                toolCallId: call,
                toolName: name,
                toolOutput: clipLines(output, MAX_BYTES),
                createdAt,
              },
            ]
          : []),
      ],
    };
  }
  if (e.kind === "turn_end") {
    const content = clipLines(stripSpiegelTags(e.reply ?? ""), MAX_BYTES);
    return content
      ? {
          messages: [
            {
              id: id("reply", e.turnId, content),
              role: "assistant",
              content,
              createdAt,
            },
          ],
          // A turn the hook sends back to work is not over.
          turnEnd: !opts.continues,
        }
      : null;
  }
  return null;
}

/** The server's session ID. It ends up as the source of every memory, so it stands for the client's ID and does not show it. */
export const sessionIdOf = (e: HarnessEnvelope) =>
  (e.adapter ?? "agent") + "." + letters(e.sessionId);
