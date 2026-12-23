import type {
  HarnessDirective,
  HarnessEnvelope,
  HarnessEventKind,
} from "../protocol";
import { textOf } from "../session";
import * as claudeCode from "./claude-code";

/** What a wrapper around Codex sends. Codex itself sends the event names and fields of Claude Code. */
export interface CodexHookInput {
  event: string;
  sessionId: string;
  turnId?: string;
  input?: string;
  path?: string;
  cmd?: string;
  patch?: string;
  symbols?: string[];
  output?: unknown;
  tool?: string;
  callId?: string;
  args?: unknown;
  reply?: string;
  subagent?: boolean;
  history?: string[];
  irreversible?: boolean;
  checks?: string[];
  correction?: HarnessEnvelope["correction"];
}

const EVENT_MAP: Record<string, HarnessEventKind> = {
  "session.start": "session_start",
  "session.compact": "compact",
  "subagent.start": "subagent_start",
  "turn.prompt": "prompt",
  "tool.after_read": "post_read",
  "tool.before_edit": "pre_edit",
  "tool.before_exec": "pre_command",
  "tool.before_irreversible": "pre_irreversible",
  "turn.end": "turn_end",
};

export function toEnvelope(
  raw: CodexHookInput | claudeCode.ClaudeCodeHookInput,
  nowMs: number,
): HarnessEnvelope {
  if ("hook_event_name" in raw)
    return { ...claudeCode.toEnvelope(raw, nowMs), adapter: "codex" };
  return {
    kind: EVENT_MAP[raw.event] ?? "prompt",
    nowMs,
    sessionId: raw.sessionId,
    ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}),
    ...(raw.input !== undefined ? { prompt: raw.input } : {}),
    ...(raw.path !== undefined ? { filePath: raw.path } : {}),
    ...(raw.cmd !== undefined ? { command: raw.cmd } : {}),
    ...(raw.patch !== undefined ? { diff: raw.patch } : {}),
    ...(raw.symbols !== undefined ? { identifiers: raw.symbols } : {}),
    ...(raw.output !== undefined ? { externalText: textOf(raw.output) } : {}),
    ...(raw.history !== undefined ? { ranCommands: raw.history } : {}),
    ...(raw.irreversible !== undefined
      ? { isIrreversible: raw.irreversible }
      : {}),
    ...(raw.checks !== undefined ? { missingChecks: raw.checks } : {}),
    ...(raw.correction !== undefined ? { correction: raw.correction } : {}),
    ...(raw.tool !== undefined ? { toolName: raw.tool } : {}),
    ...(raw.callId !== undefined ? { toolCallId: raw.callId } : {}),
    ...(raw.args !== undefined ? { toolInput: raw.args } : {}),
    ...(raw.reply !== undefined ? { reply: raw.reply } : {}),
    ...(raw.subagent !== undefined ? { subagent: raw.subagent } : {}),
    adapter: "codex",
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
