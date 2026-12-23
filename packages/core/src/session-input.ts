// Agents keep messages in the chat-completions shape. Without this its `tool_calls` and `tool_call_id` are unknown fields,
// which `append` ignores: the turn is stored and the call is lost without a word.
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function call(c: unknown): unknown {
  if (!object(c) || !object(c.function)) return c;
  const { function: f, type: _, ...rest } = c;
  return { ...rest, name: f.name, arguments: f.arguments };
}
/** A session message with chat-completions names changed to Spiegel's. Fields already in Spiegel's names win. */
export function sessionMessage(m: unknown): unknown {
  if (!object(m)) return m;
  const { tool_calls, tool_call_id, ...out } = m;
  if (Array.isArray(tool_calls)) out.toolCalls ??= tool_calls.map(call);
  if (typeof tool_call_id === "string") out.toolCallId ??= tool_call_id;
  if (m.role === "tool" && typeof m.name === "string") out.toolName ??= m.name;
  // An assistant message that only calls tools has `content: null` there.
  if (out.content === null) delete out.content;
  else if (Array.isArray(out.content))
    out.content = out.content
      .map((x) => (object(x) && typeof x.text === "string" ? x.text : ""))
      .filter(Boolean)
      .join("\n");
  return out;
}
