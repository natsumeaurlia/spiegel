import { ungrounded } from "./grounding";
import { fromOutside } from "./policy";
import { defaults, settings } from "./settings";
import { store } from "./store";
import type {
  Authority,
  LearningConfig,
  MemoryKind,
  Principal,
  Spiegel,
  SpiegelDeps,
  UndoResult,
} from "./types";

export type LearningOp = "add" | "amend" | "retire" | "counter";

export interface LearningSignal {
  id: string;
  /** Origin/conversation root; votes are deduplicated to 1 per origin. */
  origin: string;
  role: "user" | "assistant" | "system" | "tool" | "external";
  sourceType?: string | null;
  external?: boolean;
  text: string;
  isCorrection?: boolean;
  targetRule?: {
    id: number;
    version: number;
    body: string;
    authority?: Authority;
    locked?: boolean;
  };
}

export interface LearningDraft {
  op: LearningOp;
  scope: string;
  kind?: MemoryKind;
  title?: string;
  sourceText: string;
  quote: string;
  claim: string;
  dates?: string;
  target?: {
    id: number;
    version: number;
    body: string;
    authority?: Authority;
    locked?: boolean;
  };
  tags?: string[];
}

export interface LearningScopeState {
  cues: number;
  lastRunAtMs: number;
  priorRunVerified: boolean;
  consecutiveRollbacks: number;
  cooldownUntilMs: number;
}

export interface LearningDraftValidation {
  ok: boolean;
  reason?:
    | "invalid_op"
    | "ungrounded_passage"
    | "ungrounded_turned"
    | "ungrounded_invented"
    | "ungrounded_dropped"
    | "target_locked"
    | "cannot_close_stated_ground"
    | "empty_claim";
}

export interface LearningBoundsResult {
  accepted: LearningDraft[];
  dropped: { draft: LearningDraft; reason: "edit_cap" | "char_drop_cap" }[];
  maxEdits: number;
  charDropRatio: number;
}

export interface LearningRollbackMetrics {
  unexplainedProtectedDrops: number;
  repeatCorrections: number;
  preReplayScore: number;
  postReplayScore: number;
  humanUndoneCount: number;
}

export interface LearningCycleRequest {
  scope: string;
  run?: string;
  mode: "fast" | "slow";
  signals?: LearningSignal[];
  drafts: LearningDraft[];
  scopeRuleCount: number;
  existingRuleChars: number;
  state?: LearningScopeState;
  nowMs?: number;
}

export interface LearningCycleResult {
  run: string;
  mode: "fast" | "slow";
  launched: boolean;
  skipReason?: string;
  appliedIds: number[];
  commitIds: number[];
  rejected: { index: number; reason: string }[];
  boundedDropped: number;
  maxEdits: number;
  charDropRatio: number;
}

const VALID_OPS = new Set<LearningOp>(["add", "amend", "retire", "counter"]);

export function learningConfigOf(
  cfg?: Partial<LearningConfig>,
): LearningConfig {
  return {
    ...defaults.learning!,
    ...cfg,
  };
}

/**
 * Z1 §3.7 slow-path launch gate:
 * - slowPathEnabled must be true (defaults false until live 489-pair gate passes)
 * - scope must not be inside a 30-day cooldown window
 * - prior run verification must be complete
 * - cues >= 20 && elapsed >= 6h, OR cues >= 1 && elapsed >= 24h
 */
export function shouldLaunchSlowPath(
  cfg: LearningConfig,
  state: LearningScopeState,
  nowMs: number,
): { launch: boolean; reason?: string } {
  if (!cfg.slowPathEnabled) {
    return { launch: false, reason: "slow_path_disabled" };
  }
  if (state.cooldownUntilMs > nowMs) {
    return { launch: false, reason: "scope_cooldown" };
  }
  if (!state.priorRunVerified) {
    return { launch: false, reason: "prior_run_unverified" };
  }
  const elapsedHours = Math.max(0, nowMs - state.lastRunAtMs) / 3_600_000;
  if (
    (state.cues >= cfg.minCuesFast && elapsedHours >= cfg.minHoursFast) ||
    (state.cues >= cfg.minCuesSlow && elapsedHours >= cfg.minHoursSlow)
  ) {
    return { launch: true };
  }
  return { launch: false, reason: "insufficient_cues_or_elapsed" };
}

/**
 * Excludes external sources and assistant turns from learning votes and drafting.
 * Enforces strictly 1 vote per origin (`root`).
 */
export function filterLearningSignals(
  signals: readonly LearningSignal[],
): LearningSignal[] {
  const seenOrigins = new Set<string>();
  const kept: LearningSignal[] = [];
  for (const s of signals) {
    if (s.external || s.role === "external" || s.role === "assistant") continue;
    if (fromOutside(s.sourceType)) continue;
    const origin = s.origin?.trim();
    if (!origin || seenOrigins.has(origin)) continue;
    seenOrigins.add(origin);
    kept.push(s);
  }
  return kept;
}

/**
 * Validates one learning draft against Z1 §3.7 invariants:
 * - only add | amend | retire | counter operations exist
 * - bidirectional grounding check via ungrounded()
 * - never touches locked rules or directly closes human stated ground rows
 */
export function validateLearningDraft(
  draft: LearningDraft,
): LearningDraftValidation {
  if (!VALID_OPS.has(draft.op)) {
    return { ok: false, reason: "invalid_op" };
  }
  if (!draft.claim?.trim()) {
    return { ok: false, reason: "empty_claim" };
  }
  const g = ungrounded(
    draft.sourceText,
    draft.quote,
    draft.claim,
    draft.dates ?? "",
  );
  if (g !== null) {
    return { ok: false, reason: `ungrounded_${g}` };
  }
  if (draft.target?.locked) {
    return { ok: false, reason: "target_locked" };
  }
  if (draft.op === "retire" && draft.target?.authority === "stated") {
    return { ok: false, reason: "cannot_close_stated_ground" };
  }
  return { ok: true };
}

/**
 * Enforces per-run edit cap `min(ceil(0.05 * N), 10)` and <= 5% character drop ratio.
 */
export function applyLearningRunBounds(
  drafts: readonly LearningDraft[],
  scopeRuleCount: number,
  existingRuleChars: number,
  cfg?: Partial<LearningConfig>,
): LearningBoundsResult {
  const c = learningConfigOf(cfg);
  const rawMax = Math.ceil(Math.max(0, scopeRuleCount) * c.maxEditRatio);
  const maxEdits = Math.max(1, Math.min(rawMax || 1, c.maxEditsCap));
  const accepted: LearningDraft[] = [];
  const dropped: {
    draft: LearningDraft;
    reason: "edit_cap" | "char_drop_cap";
  }[] = [];
  let droppedChars = 0;

  for (const draft of drafts) {
    if (accepted.length >= maxEdits) {
      dropped.push({ draft, reason: "edit_cap" });
      continue;
    }
    const oldLen = draft.target?.body.length ?? 0;
    const newLen = draft.op === "retire" ? 0 : draft.claim.length;
    const deltaDrop = Math.max(0, oldLen - newLen);
    const nextRatio =
      existingRuleChars > 0
        ? (droppedChars + deltaDrop) / existingRuleChars
        : 0;
    if (
      deltaDrop > 0 &&
      existingRuleChars > 0 &&
      nextRatio > c.maxCharDropRatio
    ) {
      dropped.push({ draft, reason: "char_drop_cap" });
      continue;
    }
    droppedChars += deltaDrop;
    accepted.push(draft);
  }
  const charDropRatio =
    existingRuleChars > 0 ? droppedChars / existingRuleChars : 0;
  return { accepted, dropped, maxEdits, charDropRatio };
}

/**
 * Runs a fast (immediate correction) or slow learning cycle via sheet-only writes tagged with `run`.
 * Human `stated` ground rows are never closed or mutated; `undo({ run })` atomically reverts untouched rows.
 */
export async function runLearningCycle(
  deps: SpiegelDeps,
  p: Principal,
  req: LearningCycleRequest,
): Promise<LearningCycleResult> {
  const s = await settings(deps);
  const cfg = learningConfigOf(s.config.learning);
  const nowMs = req.nowMs ?? Date.now();
  const run = req.run ?? `learn_${req.mode}_${nowMs}`;

  if (req.mode === "slow") {
    const gate = shouldLaunchSlowPath(
      cfg,
      req.state ?? {
        cues: 0,
        lastRunAtMs: 0,
        priorRunVerified: true,
        consecutiveRollbacks: 0,
        cooldownUntilMs: 0,
      },
      nowMs,
    );
    if (!gate.launch) {
      return {
        run,
        mode: req.mode,
        launched: false,
        skipReason: gate.reason,
        appliedIds: [],
        commitIds: [],
        rejected: [],
        boundedDropped: 0,
        maxEdits: 0,
        charDropRatio: 0,
      };
    }
  }

  // If signals were provided, ensure we only keep eligible non-external/non-assistant unique-origin signals.
  if (req.signals) {
    const validSignals = filterLearningSignals(req.signals);
    if (!validSignals.length) {
      return {
        run,
        mode: req.mode,
        launched: false,
        skipReason: "no_eligible_signals",
        appliedIds: [],
        commitIds: [],
        rejected: [],
        boundedDropped: 0,
        maxEdits: 0,
        charDropRatio: 0,
      };
    }
  }

  const validDrafts: LearningDraft[] = [];
  const rejected: { index: number; reason: string }[] = [];
  for (let i = 0; i < req.drafts.length; i++) {
    const v = validateLearningDraft(req.drafts[i]);
    if (!v.ok) {
      rejected.push({ index: i, reason: v.reason ?? "invalid" });
    } else {
      validDrafts.push(req.drafts[i]);
    }
  }

  const bounds = applyLearningRunBounds(
    validDrafts,
    req.scopeRuleCount,
    req.existingRuleChars,
    cfg,
  );
  const appliedIds: number[] = [];
  const commitIds: number[] = [];
  const writer = store(deps);
  // Ensure auto-applied learning writes are always recorded as observed sheets with a rollbackable `run`.
  const sheetPrincipal: Principal =
    p.kind === "owner" ? { ...p, ref: p.ref + "/learning" } : p;

  for (const draft of bounds.accepted) {
    const kind: MemoryKind =
      draft.op === "counter" ? "observation" : (draft.kind ?? "rule");
    const supersedes =
      (draft.op === "amend" || draft.op === "retire") &&
      draft.target &&
      draft.target.authority !== "stated"
        ? [{ id: draft.target.id, version: draft.target.version }]
        : undefined;
    const saved = await writer.retain(
      sheetPrincipal,
      {
        scope: req.scope,
        kind,
        ...(draft.title ? { title: draft.title } : {}),
        body: draft.claim,
        ...(supersedes ? { supersedes } : {}),
        tags: [...(draft.tags ?? []), `learning:${req.mode}`, `op:${draft.op}`],
      },
      { run, requireAutoApprove: false },
    );
    const id = saved.memories[0]?.id;
    if (id !== undefined) appliedIds.push(id);
    if (saved.commit_id !== undefined) commitIds.push(saved.commit_id);
  }

  return {
    run,
    mode: req.mode,
    launched: true,
    appliedIds,
    commitIds,
    rejected,
    boundedDropped: bounds.dropped.length,
    maxEdits: bounds.maxEdits,
    charDropRatio: bounds.charDropRatio,
  };
}

/**
 * Z1 §3.7 automatic rollback conditions.
 * Returns rollback: true if ANY single condition fires.
 */
export function evaluateRollback(metrics: LearningRollbackMetrics): {
  rollback: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (metrics.unexplainedProtectedDrops > 0) {
    reasons.push("protected_token_dropped");
  }
  if (metrics.repeatCorrections > 0) {
    reasons.push("repeat_correction");
  }
  if (metrics.postReplayScore < metrics.preReplayScore) {
    reasons.push("replay_score_dropped");
  }
  if (metrics.humanUndoneCount > 0) {
    reasons.push("human_undid_entry");
  }
  return { rollback: reasons.length > 0, reasons };
}

/**
 * Automatically undoes a learning run when rollback triggers fire and enforces
 * a 30-day scope cooldown after 2 consecutive rollbacks.
 */
export async function rollbackLearningRun(
  api: Spiegel,
  p: Principal,
  run: string,
  state: LearningScopeState,
  nowMs: number,
  cfg?: Partial<LearningConfig>,
): Promise<{ undo: UndoResult; nextState: LearningScopeState }> {
  const c = learningConfigOf(cfg);
  const res = await api.undo(p, { run });
  const consecutiveRollbacks = state.consecutiveRollbacks + 1;
  const cooldownUntilMs =
    consecutiveRollbacks >= c.consecutiveRollbackLimit
      ? nowMs + c.cooldownDays * 86_400_000
      : state.cooldownUntilMs;
  return {
    undo: res,
    nextState: {
      ...state,
      consecutiveRollbacks,
      cooldownUntilMs,
      priorRunVerified: true,
    },
  };
}

export interface ParaphraseSample {
  sourceText: string;
  quote: string;
  paraphrase: string;
  dates?: string;
}

/**
 * Measures how often `ungrounded()` rejects valid paraphrases (telemetry only; non-gating).
 */
export function measureFalseRejectionRate(pairs: readonly ParaphraseSample[]): {
  total: number;
  rejected: number;
  rate: number;
  byReason: Record<string, number>;
} {
  const byReason: Record<string, number> = {};
  let rejected = 0;
  for (const pair of pairs) {
    const reason = ungrounded(
      pair.sourceText,
      pair.quote,
      pair.paraphrase,
      pair.dates ?? "",
    );
    if (reason !== null) {
      rejected++;
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
  }
  return {
    total: pairs.length,
    rejected,
    rate: pairs.length ? rejected / pairs.length : 0,
    byReason,
  };
}
