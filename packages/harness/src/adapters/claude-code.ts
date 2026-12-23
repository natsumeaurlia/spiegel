import type {
  HarnessDirective,
  HarnessEnvelope,
  HarnessEventKind,
} from "../protocol";
import { textOf } from "../session";

export interface ClaudeCodeHookInput {
  hook_event_name: string;
  session_id: string;
  turn_id?: string;
  /** Claude Code's name for the turn; Codex sends `turn_id`. */
  prompt_id?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    command?: string;
    diff?: string;
    identifiers?: string[];
  };
  tool_use_id?: string;
  /** Text, or the tool's own output object. */
  tool_response?: unknown;
  /** Why the call failed, on PostToolUseFailure. */
  error?: string;
  last_assistant_message?: string | null;
  /** Set when the event comes from a subagent. */
  agent_id?: string;
  ran_commands?: string[];
  is_irreversible?: boolean;
  missing_checks?: string[];
  correction?: HarnessEnvelope["correction"];
}

const EVENT_MAP: Record<string, HarnessEventKind> = {
  SessionStart: "session_start",
  PreCompact: "compact",
  SubagentStart: "subagent_start",
  UserPromptSubmit: "prompt",
  PostToolUse: "post_read",
  PostToolUseFailure: "post_read",
  PreToolUse: "pre_command",
  PreEdit: "pre_edit",
  PreIrreversible: "pre_irreversible",
  Stop: "turn_end",
};

export function toEnvelope(
  raw: ClaudeCodeHookInput,
  nowMs: number,
): HarnessEnvelope {
  const mapped =
    raw.hook_event_name === "PreToolUse" &&
    raw.tool_name &&
    /edit|write/i.test(raw.tool_name)
      ? "pre_edit"
      : (EVENT_MAP[raw.hook_event_name] ?? "prompt");
  return {
    kind: mapped,
    nowMs,
    sessionId: raw.session_id,
    ...((raw.turn_id ?? raw.prompt_id) !== undefined
      ? { turnId: raw.turn_id ?? raw.prompt_id }
      : {}),
    ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
    ...(raw.tool_input?.file_path !== undefined
      ? { filePath: raw.tool_input.file_path }
      : {}),
    ...(raw.tool_input?.command !== undefined
      ? { command: raw.tool_input.command }
      : {}),
    ...(raw.tool_input?.diff !== undefined
      ? { diff: raw.tool_input.diff }
      : {}),
    ...(raw.tool_input?.identifiers !== undefined
      ? { identifiers: raw.tool_input.identifiers }
      : {}),
    ...(raw.tool_response !== undefined
      ? { externalText: textOf(raw.tool_response) }
      : raw.error !== undefined
        ? { externalText: "error: " + textOf(raw.error) }
        : {}),
    ...(raw.ran_commands !== undefined
      ? { ranCommands: raw.ran_commands }
      : {}),
    ...(raw.is_irreversible !== undefined
      ? { isIrreversible: raw.is_irreversible }
      : {}),
    ...(raw.missing_checks !== undefined
      ? { missingChecks: raw.missing_checks }
      : {}),
    ...(raw.correction !== undefined ? { correction: raw.correction } : {}),
    ...(raw.tool_name !== undefined ? { toolName: raw.tool_name } : {}),
    ...(raw.tool_use_id !== undefined ? { toolCallId: raw.tool_use_id } : {}),
    ...(raw.tool_input !== undefined ? { toolInput: raw.tool_input } : {}),
    ...(raw.last_assistant_message
      ? { reply: raw.last_assistant_message }
      : {}),
    ...(raw.agent_id !== undefined ? { subagent: true } : {}),
    adapter: "claude-code",
  };
}

export function fromDirective(directive: HarnessDirective) {
  return {
    decision: directive.block
      ? "block"
      : directive.ask
        ? "ask"
        : directive.continueTurn
          ? "continue"
          : "allow",
    ...(directive.inject !== undefined ? { context: directive.inject } : {}),
    ...(directive.reason !== undefined ? { reason: directive.reason } : {}),
    ...(directive.warn !== undefined ? { warnings: directive.warn } : {}),
    ...(directive.checks !== undefined ? { checks: directive.checks } : {}),
    ...(directive.recallId !== undefined
      ? { recallId: directive.recallId }
      : {}),
    delivery: directive.delivery,
    ...(directive.unverified ? { unverified: true } : {}),
  };
}
