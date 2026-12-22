import { evaluateGuards, normalizeGuard } from "./guard";
import {
  EVENT_BUDGETS,
  UNAVAILABLE_RECALL_LINE,
  classifyCorrection,
  clipChars,
  isExternalCopy,
  stripSpiegelTags,
  wrapContext,
  wrapRules,
  type DeliveryStatus,
  type HarnessCache,
  type HarnessDirective,
  type HarnessEffect,
  type HarnessEnvelope,
  type HarnessState,
  type PendingWrite,
} from "./protocol";

const MAX_EXTERNAL_TEXTS = 32;
const MAX_LEDGER = 500;
const MAX_SEEN_IDENTS = 256;

export function initialState(): HarnessState {
  return {
    version: 1,
    deliveredRecallIds: [],
    seenReadIdents: [],
    externalTexts: [],
    turnContinuations: 0,
    ledger: [],
    changedRules: [],
    pendingWrites: [],
    activeGuards: [],
    nextSeq: 1,
  };
}

function record(
  state: HarnessState,
  envelope: HarnessEnvelope,
  status: DeliveryStatus,
  recallId?: string,
  reason?: string,
): { state: HarnessState; effect: HarnessEffect } {
  const entry = {
    seq: state.nextSeq,
    kind: envelope.kind,
    status,
    ...(recallId ? { recallId } : {}),
    ...(reason ? { reason } : {}),
    atMs: envelope.nowMs,
  };
  const ledger = [...state.ledger, entry].slice(-MAX_LEDGER);
  const deliveredRecallIds =
    recallId && !state.deliveredRecallIds.includes(recallId)
      ? [...state.deliveredRecallIds, recallId].slice(-MAX_LEDGER)
      : state.deliveredRecallIds;
  return {
    state: {
      ...state,
      nextSeq: state.nextSeq + 1,
      ledger,
      deliveredRecallIds,
    },
    effect: {
      type: "record_delivery",
      payload: {
        kind: envelope.kind,
        status,
        ...(recallId ? { recallId } : {}),
        ...(reason ? { reason } : {}),
        atMs: envelope.nowMs,
      },
    },
  };
}

function applyCorrectionText(
  priorBrief: string | undefined,
  body: string,
  replaces?: string,
): string {
  const clean = stripSpiegelTags(body).trim();
  if (!clean) return priorBrief ?? "";
  if (!priorBrief) return clean;
  if (replaces && priorBrief.includes(replaces)) {
    const lines = priorBrief
      .split("\n")
      .filter((line) => !line.includes(replaces));
    lines.push(clean);
    return lines.join("\n").trim();
  }
  return `${priorBrief}\n${clean}`.trim();
}

export interface StepResult {
  directive: HarnessDirective;
  effects: HarnessEffect[];
  state: HarnessState;
}

/**
 * Pure harness transition function: no network I/O, no wall-clock access, zero dependencies.
 */
export function step(
  inputState: HarnessState,
  envelope: HarnessEnvelope,
  cache: HarnessCache = {},
): StepResult {
  const budget = EVENT_BUDGETS[envelope.kind];
  const effects: HarnessEffect[] = [];
  let state: HarnessState = {
    ...inputState,
    activeGuards: cache.guards
      ? cache.guards.map(normalizeGuard)
      : inputState.activeGuards,
  };

  if (envelope.kind === "session_start" || envelope.kind === "compact") {
    const rulesText = cache.rules?.text ?? state.lastRules?.text ?? "";
    const briefText = cache.brief?.text ?? state.lastBrief?.text ?? "";
    const parts: string[] = [];
    const ruleCap = budget.shares?.rules ?? 2900;
    const contextCap = Math.max(0, budget.maxChars - ruleCap - 80);
    if (rulesText) {
      parts.push(wrapRules(rulesText, ruleCap));
    }
    if (briefText) {
      const fromCache = !cache.brief && !!state.lastBrief;
      const stamped = fromCache
        ? `(cached at ${new Date(state.lastBrief!.atMs).toISOString()})\n${briefText}`
        : briefText;
      parts.push(
        wrapContext(
          fromCache ? "rc_cached_brief" : "rc_session_brief",
          stamped,
          contextCap,
        ),
      );
    }
    if (cache.brief) state = { ...state, lastBrief: cache.brief };
    if (cache.rules) state = { ...state, lastRules: cache.rules };
    if (cache.unavailable && !parts.length) {
      effects.push({
        type: "fetch_brief",
        payload: { sessionId: envelope.sessionId, maxChars: budget.maxChars },
      });
      const rec = record(
        state,
        envelope,
        "unverified",
        undefined,
        "brief_unavailable",
      );
      return {
        directive: {
          inject: UNAVAILABLE_RECALL_LINE,
          delivery: "unverified",
          unverified: true,
          reason: "brief_unavailable",
        },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    if (!parts.length) {
      effects.push({
        type: "fetch_brief",
        payload: { sessionId: envelope.sessionId, maxChars: budget.maxChars },
      });
      const rec = record(state, envelope, "not_applicable", undefined, "empty");
      return {
        directive: { delivery: "not_applicable", reason: "empty" },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const inject = clipChars(parts.join("\n"), budget.maxChars);
    const recallId = cache.brief ? "rc_session_brief" : "rc_cached_brief";
    const rec = record(state, envelope, "delivered", recallId);
    return {
      directive: { inject, recallId, delivery: "delivered" },
      effects: [...effects, rec.effect],
      state: rec.state,
    };
  }

  if (envelope.kind === "subagent_start") {
    const source = cache.brief ?? state.lastBrief;
    if (!source) {
      effects.push({
        type: "fetch_brief",
        payload: { sessionId: envelope.sessionId, maxChars: budget.maxChars },
      });
      const rec = record(
        state,
        envelope,
        cache.unavailable ? "unverified" : "not_applicable",
        undefined,
        cache.unavailable ? "parent_brief_unavailable" : "no_parent_brief",
      );
      return {
        directive: cache.unavailable
          ? {
              inject: UNAVAILABLE_RECALL_LINE,
              delivery: "unverified",
              unverified: true,
            }
          : { delivery: "not_applicable" },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const inject = clipChars(
      wrapContext("rc_subagent", source.text, budget.maxChars - 64),
      budget.maxChars,
    );
    const rec = record(state, envelope, "delivered", "rc_subagent");
    return {
      directive: { inject, recallId: "rc_subagent", delivery: "delivered" },
      effects: [...effects, rec.effect],
      state: rec.state,
    };
  }

  if (envelope.kind === "prompt") {
    const turnId = envelope.turnId ?? `t_${envelope.nowMs}`;
    const isNewTurn = state.currentTurnId !== turnId;
    if (isNewTurn) {
      state = {
        ...state,
        currentTurnId: turnId,
        turnContinuations: 0,
      };
    }
    const cleanPrompt = stripSpiegelTags(envelope.prompt ?? "");

    // Immediate zero-approval correction writeback: never emits a confirmation screen or passkey prompt.
    const correctionBody = envelope.correction
      ? stripSpiegelTags(envelope.correction.body)
      : cleanPrompt;
    const cls = envelope.correction
      ? classifyCorrection(correctionBody, {
          explicit: true,
          deliveredRuleIds: state.deliveredRecallIds,
        })
      : classifyCorrection(cleanPrompt, {
          deliveredRuleIds: state.deliveredRecallIds,
        });
    if (envelope.correction || cls !== "none") {
      const external = isExternalCopy(correctionBody, state.externalTexts, 12);
      const write: PendingWrite = {
        id: `pw_${envelope.nowMs}_${state.nextSeq}`,
        kind: external ? "observe" : "correction",
        body: correctionBody,
        ...(envelope.correction?.targetId !== undefined
          ? { targetId: envelope.correction.targetId }
          : {}),
        ...(envelope.correction?.supersedes
          ? { supersedes: envelope.correction.supersedes }
          : {}),
        external,
        createdAtMs: envelope.nowMs,
      };
      effects.push({
        type: "submit_write",
        payload: {
          ...write,
          authority: external ? "observed" : "stated",
          immediate: !external,
        },
      });
      state = {
        ...state,
        pendingWrites: [...state.pendingWrites, write].slice(-100),
      };
      if (!external) {
        const updatedBrief = applyCorrectionText(
          cache.brief?.text ?? state.lastBrief?.text,
          correctionBody,
          envelope.correction?.replaces,
        );
        const updatedRules = applyCorrectionText(
          cache.rules?.text ?? state.lastRules?.text,
          correctionBody,
          envelope.correction?.replaces,
        );
        state = {
          ...state,
          lastBrief: { text: updatedBrief, atMs: envelope.nowMs },
          lastRules: { text: updatedRules, atMs: envelope.nowMs },
          changedRules: [
            ...state.changedRules.filter(
              (r) =>
                !envelope.correction?.replaces ||
                !r.includes(envelope.correction.replaces),
            ),
            correctionBody,
          ].slice(-50),
        };
      }
    }

    // Reuse recall only within the same turn (decision 42).
    const usableRecall =
      cache.recall && cache.recall.turnId === turnId ? cache.recall : undefined;
    if (cache.unavailable && !usableRecall) {
      effects.push({
        type: "fetch_recall",
        payload: {
          query: cleanPrompt,
          serverDeadlineMs: budget.serverDeadlineMs,
          maxChars: budget.maxChars,
        },
      });
      const rec = record(
        state,
        envelope,
        "unverified",
        undefined,
        "recall_unavailable",
      );
      return {
        directive: {
          inject: UNAVAILABLE_RECALL_LINE,
          delivery: "unverified",
          unverified: true,
          reason: "recall_unavailable",
        },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    if (!usableRecall) {
      effects.push({
        type: "fetch_recall",
        payload: {
          query: cleanPrompt,
          serverDeadlineMs: budget.serverDeadlineMs,
          maxChars: budget.maxChars,
        },
      });
      const rec = record(
        state,
        envelope,
        "unverified",
        undefined,
        "recall_pending",
      );
      return {
        directive: {
          inject: UNAVAILABLE_RECALL_LINE,
          delivery: "unverified",
          unverified: true,
          reason: "recall_pending",
        },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const inject = clipChars(
      wrapContext(
        usableRecall.recallId,
        usableRecall.text,
        budget.maxChars - 64,
      ),
      budget.maxChars,
    );
    const rec = record(state, envelope, "delivered", usableRecall.recallId);
    return {
      directive: {
        inject,
        recallId: usableRecall.recallId,
        delivery: "delivered",
      },
      effects: [...effects, rec.effect],
      state: rec.state,
    };
  }

  if (envelope.kind === "post_read") {
    if (envelope.externalText) {
      const nextExt = [...state.externalTexts, envelope.externalText].slice(
        -MAX_EXTERNAL_TEXTS,
      );
      state = { ...state, externalTexts: nextExt };
    }
    const idents = (envelope.identifiers ?? []).filter(
      (id) => !state.seenReadIdents.includes(id),
    );
    if (!idents.length) {
      const rec = record(
        state,
        envelope,
        "not_applicable",
        undefined,
        "already_seen_or_empty",
      );
      return {
        directive: { delivery: "not_applicable" },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const seenReadIdents = [...state.seenReadIdents, ...idents].slice(
      -MAX_SEEN_IDENTS,
    );
    state = { ...state, seenReadIdents };
    const hints = idents
      .map((id) => cache.readHints?.[id])
      .filter((h): h is string => !!h);
    if (!hints.length) {
      const rec = record(
        state,
        envelope,
        "not_applicable",
        undefined,
        "no_matching_hints",
      );
      return {
        directive: { delivery: "not_applicable" },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const inject = clipChars(
      wrapContext("rc_post_read", hints.join("\n"), budget.maxChars - 64),
      budget.maxChars,
    );
    const rec = record(state, envelope, "delivered", "rc_post_read");
    return {
      directive: { inject, recallId: "rc_post_read", delivery: "delivered" },
      effects: [...effects, rec.effect],
      state: rec.state,
    };
  }

  if (envelope.kind === "pre_edit" || envelope.kind === "pre_command") {
    // Strictly local evaluation (<= 200 ms, zero network effects).
    const evalRes = evaluateGuards(state.activeGuards, {
      path: envelope.filePath,
      command: envelope.command,
      diff: envelope.diff,
      ranCommands: envelope.ranCommands,
    });
    if (!evalRes.matched.length) {
      const rec = record(
        state,
        envelope,
        "not_applicable",
        undefined,
        "no_guard_matched",
      );
      return {
        directive: { delivery: "not_applicable" },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const warn = evalRes.matched
      .filter((m) => m.action === "warn" || m.action === "recheck")
      .map((m) => m.message);
    const block = evalRes.action === "deny" || evalRes.action === "deny-once";
    const ask = evalRes.action === "ask";
    const reason = evalRes.matched.map((m) => m.message).join("; ");
    const rec = record(state, envelope, "delivered", undefined, evalRes.action);
    return {
      directive: {
        ...(block ? { block: true } : {}),
        ...(ask ? { ask: true } : {}),
        ...(warn.length ? { warn } : {}),
        reason,
        delivery: "delivered",
      },
      effects: [...effects, rec.effect],
      state: rec.state,
    };
  }

  if (envelope.kind === "pre_irreversible") {
    if (cache.unavailable) {
      effects.push({
        type: "fetch_changed_rules",
        payload: { sessionId: envelope.sessionId },
      });
      const rec = record(
        state,
        envelope,
        "unverified",
        undefined,
        "irreversible_rules_unavailable",
      );
      return {
        directive: {
          block: true,
          ask: true,
          reason: "Rules could not be verified before irreversible command.",
          delivery: "unverified",
          unverified: true,
        },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const changed = cache.changedRules ?? state.changedRules;
    if (!changed.length) {
      const rec = record(
        state,
        envelope,
        "not_applicable",
        undefined,
        "no_changed_rules",
      );
      return {
        directive: { delivery: "not_applicable" },
        effects: [...effects, rec.effect],
        state: rec.state,
      };
    }
    const inject = clipChars(
      wrapRules(changed.join("\n"), budget.maxChars - 40),
      budget.maxChars,
    );
    const rec = record(state, envelope, "delivered", "rc_changed_rules");
    return {
      directive: {
        inject,
        recallId: "rc_changed_rules",
        delivery: "delivered",
      },
      effects: [...effects, rec.effect],
      state: rec.state,
    };
  }

  // turn_end: up to 2 continuations, 1–3 missing checks.
  const maxCont = budget.maxContinuations ?? 2;
  const checks = (envelope.missingChecks ?? []).slice(0, 3);
  if (!checks.length || state.turnContinuations >= maxCont) {
    const rec = record(
      state,
      envelope,
      "not_applicable",
      undefined,
      checks.length ? "continuation_cap_reached" : "no_missing_checks",
    );
    return {
      directive: { delivery: "not_applicable" },
      effects: [...effects, rec.effect],
      state: rec.state,
    };
  }
  state = { ...state, turnContinuations: state.turnContinuations + 1 };
  const rec = record(
    state,
    envelope,
    "delivered",
    undefined,
    `continue_${state.turnContinuations}`,
  );
  return {
    directive: {
      continueTurn: true,
      checks,
      inject: clipChars(
        wrapContext(
          "rc_turn_checks",
          `Missing checks:\n${checks.map((c) => `- ${c}`).join("\n")}`,
          budget.maxChars - 64,
        ),
        budget.maxChars,
      ),
      delivery: "delivered",
    },
    effects: [...effects, rec.effect],
    state: rec.state,
  };
}
