import type {
  BriefRequest,
  BriefResult,
  Health,
  MemoryKind,
  Principal,
  RecallRequest,
  RecallResult,
  UndoResult,
  UndoTarget,
} from "./types";

export type EventKind =
  | "outcome.test"
  | "outcome.review"
  | "commit"
  | "rename"
  | "correction"
  | "decision"
  | "announcement"
  | "verification";

export type EventItemStatus =
  "stored" | "duplicate" | "held" | "review" | "conflict" | "rejected";

export interface EventEnvelopeInput {
  kind: EventKind;
  idempotencyKey?: string;
  recallId?: string;
  outcome?: "pass" | "fail" | "approved" | "changes_requested" | "neutral";
  commit?: string;
  path?: string;
  oldPath?: string;
  newPath?: string;
  body?: string;
  title?: string;
  tags?: string[];
  source?: {
    ref?: string;
    type?: string;
    version?: string;
  };
  role?: string;
  verified?: boolean;
  supersedes?: { id: number; version: number }[];
  occurredAt?: string | number;
}

export interface EventItemResult {
  index: number;
  status: EventItemStatus;
  id?: number;
  commit_id?: number;
  reason?: string;
}

export interface EventsResult {
  results: EventItemResult[];
}

export type GuardKind =
  | "deny_path"
  | "deny_command"
  | "require_command"
  | "diff_forbids"
  | "diff_requires";

export type GuardAction = "warn" | "deny-once" | "deny" | "ask" | "recheck";

export interface GuardRuleSpec {
  id: string;
  kind: GuardKind;
  pattern: string;
  action: GuardAction;
  message?: string;
  source?: "auto" | "owner";
  enabled?: boolean;
  tags?: string[];
  fpRate?: number;
}

export interface ObserveInput {
  scope?: string;
  body?: string;
  title?: string;
  kind?: MemoryKind;
  tags?: string[];
  supersedes?: { id: number; version: number }[];
  source?: {
    ref: string;
    seq?: number;
    type?: string;
    version?: string;
    visibilityKey?: string | null;
  };
  externalTexts?: string[];
  undo?: UndoTarget;
  idempotencyKey?: string;
}

export interface SpiegelPort {
  recall(p: Principal, req: RecallRequest): Promise<RecallResult>;
  brief(p: Principal, req?: BriefRequest): Promise<BriefResult>;
  undo(p: Principal, target: UndoTarget): Promise<UndoResult>;
  events(p: Principal, items: EventEnvelopeInput[]): Promise<EventsResult>;
  health(p: Principal): Promise<Health>;
}
