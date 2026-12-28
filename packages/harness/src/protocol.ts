export type HarnessEventKind =
  | "session_start"
  | "compact"
  | "subagent_start"
  | "prompt"
  | "post_read"
  | "pre_edit"
  | "pre_command"
  | "pre_irreversible"
  | "turn_end";

export interface EventBudget {
  deadlineMs: number;
  serverDeadlineMs: number;
  maxChars: number;
  localOnly: boolean;
  maxContinuations?: number;
  shares?: {
    rules: number;
    schedule: number;
    handoff: number;
    index: number;
  };
}

export const EVENT_BUDGETS: Record<HarnessEventKind, EventBudget> = {
  session_start: {
    deadlineMs: 1500,
    serverDeadlineMs: 1200,
    maxChars: 6000,
    localOnly: false,
    shares: { rules: 2900, schedule: 600, handoff: 1200, index: 1200 },
  },
  compact: {
    deadlineMs: 1500,
    serverDeadlineMs: 1200,
    maxChars: 6000,
    localOnly: false,
    shares: { rules: 2900, schedule: 600, handoff: 1200, index: 1200 },
  },
  subagent_start: {
    deadlineMs: 1500,
    serverDeadlineMs: 1200,
    maxChars: 2000,
    localOnly: false,
  },
  prompt: {
    deadlineMs: 2500,
    serverDeadlineMs: 2000,
    maxChars: 4000,
    localOnly: false,
  },
  post_read: {
    deadlineMs: 1500,
    serverDeadlineMs: 1200,
    maxChars: 1200,
    localOnly: false,
  },
  pre_edit: {
    deadlineMs: 200,
    serverDeadlineMs: 0,
    maxChars: 600,
    localOnly: true,
  },
  pre_command: {
    deadlineMs: 200,
    serverDeadlineMs: 0,
    maxChars: 600,
    localOnly: true,
  },
  pre_irreversible: {
    deadlineMs: 1500,
    serverDeadlineMs: 1200,
    maxChars: 2000,
    localOnly: false,
  },
  turn_end: {
    deadlineMs: 5000,
    serverDeadlineMs: 4000,
    maxChars: 1200,
    localOnly: false,
    maxContinuations: 2,
  },
};

export type DeliveryStatus = "delivered" | "not_applicable" | "unverified";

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

export interface CorrectionPayload {
  body: string;
  replaces?: string;
  targetId?: number;
  supersedes?: { id: number; version: number }[];
  confirmed?: boolean;
}

export interface HarnessEnvelope {
  kind: HarnessEventKind;
  nowMs: number;
  sessionId: string;
  turnId?: string;
  prompt?: string;
  filePath?: string;
  command?: string;
  diff?: string;
  ranCommands?: string[];
  identifiers?: string[];
  externalText?: string;
  /** The tool whose output `externalText` is, with its call. */
  toolName?: string;
  toolCallId?: string;
  toolInput?: unknown;
  /** What the agent said last in the turn. */
  reply?: string;
  /** The event belongs to a subagent, not to the agent the session is with. */
  subagent?: boolean;
  isIrreversible?: boolean;
  missingChecks?: string[];
  correction?: CorrectionPayload;
  adapter?: "claude-code" | "codex" | "opencode" | "hermes";
}

export interface DeliveryRecord {
  seq: number;
  kind: HarnessEventKind;
  status: DeliveryStatus;
  recallId?: string;
  reason?: string;
  atMs: number;
}

export interface PendingWrite {
  id: string;
  kind: "correction" | "observe";
  body: string;
  targetId?: number;
  supersedes?: { id: number; version: number }[];
  external?: boolean;
  createdAtMs: number;
}

export interface HarnessState {
  version: 1;
  /** Separates cached text and delivery receipts when the connection or selected scope changes. */
  partition?: string;
  deliveredRecallIds: string[];
  seenReadIdents: string[];
  externalTexts: string[];
  turnContinuations: number;
  currentTurnId?: string;
  ledger: DeliveryRecord[];
  lastBrief?: { text: string; atMs: number };
  lastRules?: { text: string; atMs: number };
  changedRules: string[];
  pendingWrites: PendingWrite[];
  activeGuards: GuardRuleSpec[];
  nextSeq: number;
  /** For each session: the last thought handed over, and memories shown since the last append. */
  thoughts?: Record<string, { acked: number; known: number[] }>;
}

export interface HarnessCache {
  brief?: { text: string; atMs: number };
  rules?: { text: string; atMs: number };
  recall?: { turnId: string; recallId: string; text: string };
  readHints?: Record<string, string>;
  changedRules?: string[];
  guards?: GuardRuleSpec[];
  unavailable?: boolean;
}

export interface HarnessDirective {
  inject?: string;
  block?: boolean;
  ask?: boolean;
  warn?: string[];
  continueTurn?: boolean;
  checks?: string[];
  reason?: string;
  recallId?: string;
  delivery: DeliveryStatus;
  unverified?: boolean;
}

export interface HarnessEffect {
  type:
    | "fetch_brief"
    | "fetch_recall"
    | "fetch_changed_rules"
    | "submit_write"
    | "record_delivery";
  payload: Record<string, unknown>;
}

export function neutralizeSpiegelTags(text: string): string {
  return text.replace(/<(\/?)(spiegel-(?:rules|context))\b/gi, "‹$1$2");
}

export function stripSpiegelTags(text: string): string {
  return text
    .replace(/<spiegel-rules>[\s\S]*?<\/spiegel-rules>/gi, "")
    .replace(/<spiegel-context\b[^>]*>[\s\S]*?<\/spiegel-context>/gi, "")
    .replace(/<\/?spiegel-(?:rules|context)\b[^>]*>/gi, "")
    .trim();
}

export function clipChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const end =
    text.charCodeAt(maxChars - 1) >= 0xd800 &&
    text.charCodeAt(maxChars - 1) <= 0xdbff
      ? maxChars - 1
      : maxChars;
  return text.slice(0, end);
}

export function wrapRules(text: string, maxChars?: number): string {
  const clean = neutralizeSpiegelTags(stripSpiegelTags(text));
  const inner = maxChars !== undefined ? clipChars(clean, maxChars) : clean;
  return `<spiegel-rules>\n${inner}\n</spiegel-rules>`;
}

export function wrapContext(
  recallId: string,
  text: string,
  maxChars?: number,
): string {
  const safeId = (recallId || "rc_local").replace(/[^A-Za-z0-9_-]/g, "");
  const clean = neutralizeSpiegelTags(stripSpiegelTags(text));
  const inner = maxChars !== undefined ? clipChars(clean, maxChars) : clean;
  return `<spiegel-context recall="${safeId || "rc_local"}">\n${inner}\n</spiegel-context>`;
}

const WORD_RE = /[a-z0-9_]+/g;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u9fff]{24,}/g;

function normalizeWords(text: string): string[] {
  return (text.toLowerCase().match(WORD_RE) ?? []).filter((w) => w.length > 0);
}

function normalizeCjk(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * Model-free overlap check against recently viewed external text (web/issue/PR/email).
 * Returns true if any contiguous sequence of >= minWords words (or >= 24 CJK chars)
 * matches verbatim inside any external snippet.
 */
export function isExternalCopy(
  text: string,
  externalTexts: readonly string[],
  minWords = 12,
): boolean {
  if (!text || !externalTexts.length) return false;
  const targetWords = normalizeWords(text);
  const shingles = new Set<string>();
  const cjkRuns: string[] = [];
  if (targetWords.length >= minWords) {
    for (let i = 0; i <= targetWords.length - minWords; i++) {
      shingles.add(targetWords.slice(i, i + minWords).join(" "));
    }
  }
  const compactTarget = normalizeCjk(text);
  for (const match of compactTarget.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    for (let i = 0; i <= run.length - 24; i++) {
      cjkRuns.push(run.slice(i, i + 24));
    }
  }
  if (!shingles.size && !cjkRuns.length) return false;
  for (const ext of externalTexts) {
    if (!ext) continue;
    if (shingles.size) {
      const extWords = normalizeWords(ext);
      if (extWords.length >= minWords) {
        for (let i = 0; i <= extWords.length - minWords; i++) {
          if (shingles.has(extWords.slice(i, i + minWords).join(" "))) {
            return true;
          }
        }
      }
    }
    if (cjkRuns.length) {
      const compactExt = normalizeCjk(ext);
      for (const gram of cjkRuns) {
        if (compactExt.includes(gram)) return true;
      }
    }
  }
  return false;
}

export type CorrectionClass =
  "new_learning" | "not_delivered" | "not_followed" | "none";

const CORRECTION_RE =
  /\b(actually|no,\s|instead\b|don'?t use\b|do not use\b|use .+ instead\b|stop doing\b|never use\b|wrong\b|change .+ to\b)\b|(そうじゃなくて|違う|やめて|使わないで|代わりに|修正して|訂正)/i;

export function classifyCorrection(
  text: string,
  opts: {
    deliveredRuleIds?: readonly string[];
    ruleKeywords?: readonly string[];
    explicit?: boolean;
  } = {},
): CorrectionClass {
  const clean = stripSpiegelTags(text);
  if (!opts.explicit && !CORRECTION_RE.test(clean)) return "none";
  const lower = clean.toLowerCase();
  const matchedRule = (opts.ruleKeywords ?? []).some((kw) => {
    const k = kw.trim().toLowerCase();
    return k.length >= 2 && lower.includes(k);
  });
  if (!matchedRule) return "new_learning";
  return (opts.deliveredRuleIds?.length ?? 0) > 0
    ? "not_followed"
    : "not_delivered";
}

export const UNAVAILABLE_RECALL_LINE =
  "Memory check unavailable; continuing without verified recall.";
