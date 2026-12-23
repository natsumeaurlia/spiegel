import type {
  HarnessDirective,
  HarnessEnvelope,
  HarnessEventKind,
} from "../protocol";
import { textOf } from "../session";

export interface HermesHookInput {
  hook: string;
  sid: string;
  tid?: string;
  message?: string;
  targetPath?: string;
  commandLine?: string;
  unifiedDiff?: string;
  refs?: string[];
  readText?: unknown;
  toolName?: string;
  toolCallId?: string;
  toolArgs?: unknown;
  finalMessage?: string;
  subagent?: boolean;
  priorCommands?: string[];
  irreversibleAction?: boolean;
  openChecks?: string[];
  correction?: HarnessEnvelope["correction"];
}

const EVENT_MAP: Record<string, HarnessEventKind> = {
  init: "session_start",
  compaction: "compact",
  subagent: "subagent_start",
  user_message: "prompt",
  post_read: "post_read",
  pre_edit: "pre_edit",
  pre_exec: "pre_command",
  pre_irreversible: "pre_irreversible",
  finish: "turn_end",
};

export function toEnvelope(
  raw: HermesHookInput,
  nowMs: number,
): HarnessEnvelope {
  return {
    kind: EVENT_MAP[raw.hook] ?? "prompt",
    nowMs,
    sessionId: raw.sid,
    ...(raw.tid !== undefined ? { turnId: raw.tid } : {}),
    ...(raw.message !== undefined ? { prompt: raw.message } : {}),
    ...(raw.targetPath !== undefined ? { filePath: raw.targetPath } : {}),
    ...(raw.commandLine !== undefined ? { command: raw.commandLine } : {}),
    ...(raw.unifiedDiff !== undefined ? { diff: raw.unifiedDiff } : {}),
    ...(raw.refs !== undefined ? { identifiers: raw.refs } : {}),
    ...(raw.readText !== undefined
      ? { externalText: textOf(raw.readText) }
      : {}),
    ...(raw.priorCommands !== undefined
      ? { ranCommands: raw.priorCommands }
      : {}),
    ...(raw.irreversibleAction !== undefined
      ? { isIrreversible: raw.irreversibleAction }
      : {}),
    ...(raw.openChecks !== undefined ? { missingChecks: raw.openChecks } : {}),
    ...(raw.correction !== undefined ? { correction: raw.correction } : {}),
    ...(raw.toolName !== undefined ? { toolName: raw.toolName } : {}),
    ...(raw.toolCallId !== undefined ? { toolCallId: raw.toolCallId } : {}),
    ...(raw.toolArgs !== undefined ? { toolInput: raw.toolArgs } : {}),
    ...(raw.finalMessage !== undefined ? { reply: raw.finalMessage } : {}),
    ...(raw.subagent !== undefined ? { subagent: raw.subagent } : {}),
    adapter: "hermes",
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
