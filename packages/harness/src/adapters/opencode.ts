import type {
  HarnessDirective,
  HarnessEnvelope,
  HarnessEventKind,
} from "../protocol";

export interface OpenCodeHookInput {
  type: string;
  session: string;
  turn?: string;
  text?: string;
  file?: string;
  shell?: string;
  diff?: string;
  idents?: string[];
  body?: string;
  executed?: string[];
  destructive?: boolean;
  pendingChecks?: string[];
  correction?: HarnessEnvelope["correction"];
}

const EVENT_MAP: Record<string, HarnessEventKind> = {
  start: "session_start",
  compact: "compact",
  spawn: "subagent_start",
  prompt: "prompt",
  after_read: "post_read",
  before_edit: "pre_edit",
  before_shell: "pre_command",
  before_destructive: "pre_irreversible",
  end: "turn_end",
};

export function toEnvelope(
  raw: OpenCodeHookInput,
  nowMs: number,
): HarnessEnvelope {
  return {
    kind: EVENT_MAP[raw.type] ?? "prompt",
    nowMs,
    sessionId: raw.session,
    ...(raw.turn !== undefined ? { turnId: raw.turn } : {}),
    ...(raw.text !== undefined ? { prompt: raw.text } : {}),
    ...(raw.file !== undefined ? { filePath: raw.file } : {}),
    ...(raw.shell !== undefined ? { command: raw.shell } : {}),
    ...(raw.diff !== undefined ? { diff: raw.diff } : {}),
    ...(raw.idents !== undefined ? { identifiers: raw.idents } : {}),
    ...(raw.body !== undefined ? { externalText: raw.body } : {}),
    ...(raw.executed !== undefined ? { ranCommands: raw.executed } : {}),
    ...(raw.destructive !== undefined
      ? { isIrreversible: raw.destructive }
      : {}),
    ...(raw.pendingChecks !== undefined
      ? { missingChecks: raw.pendingChecks }
      : {}),
    ...(raw.correction !== undefined ? { correction: raw.correction } : {}),
    adapter: "opencode",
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
