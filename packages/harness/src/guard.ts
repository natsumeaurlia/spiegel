import type { GuardAction, GuardKind, GuardRuleSpec } from "./protocol";

export interface GuardCheckContext {
  path?: string;
  command?: string;
  diff?: string;
  ranCommands?: readonly string[];
}

export interface GuardMatch {
  id: string;
  kind: GuardKind;
  action: GuardAction;
  message: string;
}

export interface GuardEvalResult {
  action: "allow" | GuardAction;
  matched: GuardMatch[];
}

export interface CommitSample {
  id: string;
  paths?: readonly string[];
  commands?: readonly string[];
  diff?: string;
  ranCommands?: readonly string[];
  /** True if the commit actually broke or violated the policy; false for normal commits. */
  violated?: boolean;
}

export interface GuardReplayStats {
  id: string;
  total: number;
  warned: number;
  falsePositives: number;
  fpRate: number;
  eligible: boolean;
  autoDisable: boolean;
}

export interface GuardReplayReport {
  perGuard: GuardReplayStats[];
  overallFpRate: number;
  eligible: boolean;
}

/**
 * Z1 §3.6: automatically installed guards can only emit "warn".
 * Stronger actions ("deny-once", "deny", "ask", "recheck") require source === "owner".
 */
export function normalizeGuard(rule: GuardRuleSpec): GuardRuleSpec {
  const source = rule.source === "owner" ? "owner" : "auto";
  const action: GuardAction = source === "owner" ? rule.action : "warn";
  return {
    ...rule,
    source,
    action,
    enabled: rule.enabled !== false,
  };
}

function matchGlobOrSubstring(value: string, pattern: string): boolean {
  if (!pattern) return false;
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return value.includes(pattern);
  }
  // Safe linear glob matcher without catastrophic backtracking.
  const p = pattern.toLowerCase();
  const s = value.toLowerCase();
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

const ACTION_SEVERITY: Record<GuardAction, number> = {
  warn: 1,
  recheck: 2,
  ask: 3,
  "deny-once": 4,
  deny: 5,
};

function ruleMatches(rule: GuardRuleSpec, ctx: GuardCheckContext): boolean {
  switch (rule.kind) {
    case "deny_path":
      return !!ctx.path && matchGlobOrSubstring(ctx.path, rule.pattern);
    case "deny_command":
      return !!ctx.command && matchGlobOrSubstring(ctx.command, rule.pattern);
    case "require_command": {
      if (!ctx.command && !ctx.diff && !ctx.path) return false;
      const ran = ctx.ranCommands ?? [];
      return !ran.some((cmd) => matchGlobOrSubstring(cmd, rule.pattern));
    }
    case "diff_forbids": {
      if (!ctx.diff) return false;
      const added = ctx.diff
        .split("\n")
        .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
        .join("\n");
      return matchGlobOrSubstring(added, rule.pattern);
    }
    case "diff_requires":
      return !!ctx.diff && !matchGlobOrSubstring(ctx.diff, rule.pattern);
  }
}

export function evaluateGuards(
  guards: readonly GuardRuleSpec[],
  ctx: GuardCheckContext,
): GuardEvalResult {
  const matched: GuardMatch[] = [];
  let strongest: GuardAction | null = null;
  for (const raw of guards) {
    const rule = normalizeGuard(raw);
    if (rule.enabled === false) continue;
    if (!ruleMatches(rule, ctx)) continue;
    matched.push({
      id: rule.id,
      kind: rule.kind,
      action: rule.action,
      message:
        rule.message ??
        `Guard ${rule.id} (${rule.kind}) matched ${rule.pattern}`,
    });
    if (
      !strongest ||
      ACTION_SEVERITY[rule.action] > ACTION_SEVERITY[strongest]
    ) {
      strongest = rule.action;
    }
  }
  return {
    action: strongest ?? "allow",
    matched,
  };
}

/**
 * Replays guard specs over historical commits.
 * <= 1% false positives is eligible to enable in warn mode.
 * > 2% false positives triggers autoDisable for that guard.
 */
export function replayGuardsOnCommits(
  guards: readonly GuardRuleSpec[],
  commits: readonly CommitSample[],
): GuardReplayReport {
  const perGuard: GuardReplayStats[] = guards.map((raw) => {
    const rule = normalizeGuard(raw);
    let warned = 0;
    let falsePositives = 0;
    for (const c of commits) {
      const hit =
        (c.paths?.length
          ? c.paths.some((path) => ruleMatches(rule, { ...c, path }))
          : false) ||
        (c.commands?.length
          ? c.commands.some((command) => ruleMatches(rule, { ...c, command }))
          : false) ||
        ruleMatches(rule, { diff: c.diff, ranCommands: c.ranCommands });
      if (hit) {
        warned++;
        if (!c.violated) falsePositives++;
      }
    }
    const total = commits.length;
    const fpRate = total ? falsePositives / total : 0;
    return {
      id: rule.id,
      total,
      warned,
      falsePositives,
      fpRate,
      eligible: fpRate <= 0.01,
      autoDisable: fpRate > 0.02,
    };
  });
  const totalChecks = perGuard.reduce((a, g) => a + g.total, 0);
  const totalFp = perGuard.reduce((a, g) => a + g.falsePositives, 0);
  const overallFpRate = totalChecks ? totalFp / totalChecks : 0;
  return {
    perGuard,
    overallFpRate,
    eligible: perGuard.every((g) => g.eligible),
  };
}

export interface SkillExportCandidate {
  runnable?: boolean;
  body?: string;
  authority?: string;
  status?: string;
  sourceType?: string;
}

const EXTERNAL_SOURCE_TYPES = new Set([
  "web",
  "issue",
  "pr",
  "comment",
  "email",
  "external",
]);

/**
 * Z1 §3.6: a skill must pass runnable() before being exported to a file.
 */
export function canExportSkillFile(skill: SkillExportCandidate): {
  ok: boolean;
  reason?: string;
} {
  if (skill.runnable !== true) {
    return { ok: false, reason: "skill_not_runnable" };
  }
  if (!skill.body || !skill.body.trim()) {
    return { ok: false, reason: "empty_skill_body" };
  }
  if (skill.status && ["rejected", "held", "revoked"].includes(skill.status)) {
    return { ok: false, reason: "skill_status_" + skill.status };
  }
  if (skill.sourceType && EXTERNAL_SOURCE_TYPES.has(skill.sourceType)) {
    return { ok: false, reason: "external_source" };
  }
  return { ok: true };
}
