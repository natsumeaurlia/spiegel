import type { HarnessDirective } from "./protocol";

/** Events whose output may add text for the model. */
const TAKES_CONTEXT = new Set([
  "SessionStart",
  "SubagentStart",
  "UserPromptSubmit",
  "PostToolUse",
  "PostToolUseFailure",
]);
/** Events both clients name alike. A name outside this list comes from a wrapper, which reads the adapter's own shape. */
const EVENTS = new Set([...TAKES_CONTEXT, "PreToolUse", "PreCompact", "Stop"]);

export const isClientEvent = (event: unknown): event is string =>
  typeof event === "string" && EVENTS.has(event);

/**
 * The output Claude Code and Codex themselves read, after https://code.claude.com/docs/en/hooks and
 * https://learn.chatgpt.com/docs/hooks. Both refuse a `decision` other than "block" and leave unknown fields unread.
 * `{}` says nothing; null means that nothing may be printed.
 */
export function hookOutput(
  directive: HarnessDirective,
  event: string,
  client: "claude-code" | "codex",
): Record<string, unknown> | null {
  // Claude Code takes whatever is printed here for instructions to the summary.
  if (event === "PreCompact") return null;
  if (event === "Stop")
    return directive.continueTurn
      ? {
          decision: "block",
          reason: [
            "Missing checks:",
            ...(directive.checks ?? []).map((c) => "- " + c),
          ].join("\n"),
        }
      : {};
  if (event === "PreToolUse") {
    // Never "allow": that would skip the client's own permission prompt.
    if (directive.block || directive.ask)
      return {
        hookSpecificOutput: {
          hookEventName: event,
          // Codex cannot ask yet and would run the call, so it is refused there.
          permissionDecision:
            directive.block || client === "codex" ? "deny" : "ask",
          permissionDecisionReason:
            directive.reason || "Stopped by a Spiegel guard.",
        },
      };
    return context(event, directive.warn?.join("\n"));
  }
  return TAKES_CONTEXT.has(event) ? context(event, directive.inject) : {};
}

const context = (event: string, text: string | undefined) =>
  text
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } }
    : {};
