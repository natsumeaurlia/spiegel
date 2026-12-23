import type {
  Authority,
  Lifecycle,
  PassageStance,
  RecallPlan,
  StageCand,
} from "../types.ts";
import { fromOutside } from "../policy.ts";
import { queryTerms, unique } from "../text.ts";

const DENSE_TOKEN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

/** Estimates passage tokens using 0.6/char for CJK/Hangul/Thai scripts and 0.35 otherwise. */
export function estimatePassageTokens(text: string): number {
  let total = 0;
  for (const ch of text) total += DENSE_TOKEN_RE.test(ch) ? 0.6 : 0.35;
  return Math.max(0, Math.ceil(total - 1e-9));
}

export const PASSAGE_MAX_TOKENS = 380;
export const PASSAGE_SPLIT_THRESHOLD = Math.floor(PASSAGE_MAX_TOKENS * 0.9);

export interface ConversationTurn {
  role: string;
  content: string;
  at?: number;
}

export interface ConversationPair {
  pairIndex: number;
  text: string;
  startTurn: number;
  endTurn: number;
  at: number | null;
}

/**
 * Groups conversation turns as `u(k) + a(k) + head400(u(k+1))` so proposals and immediate rejections
 * always stay inside the same returned unit.
 */
export function pairConversationTurns(
  turns: readonly ConversationTurn[],
): ConversationPair[] {
  const pairs: ConversationPair[] = [];
  let i = 0;
  let pairIndex = 0;
  while (i < turns.length) {
    const startTurn = i;
    const parts: string[] = [];
    const at = turns[i].at ?? null;
    if (turns[i].role === "user") {
      parts.push(`user: ${turns[i].content}`);
      i++;
    }
    while (i < turns.length && turns[i].role !== "user") {
      parts.push(`${turns[i].role}: ${turns[i].content}`);
      i++;
    }
    if (i < turns.length && turns[i].role === "user") {
      parts.push(`user: ${turns[i].content.slice(0, 400)}`);
    }
    pairs.push({
      pairIndex: pairIndex++,
      text: parts.join("\n"),
      startTurn,
      endTurn: Math.max(startTurn, i - 1),
      at,
    });
  }
  return pairs;
}

const REJECT_RE =
  /\b(?:reject(?:ed)?|declined|dropped|decided against|won't use|do not use|deprecated|reverted)\b|却下|見送り|廃止|やめた|使わない|拒绝|废弃|取消/i;
const DECIDE_RE =
  /\b(?:decided|agreed|approved|confirmed|merged|shipped|we will use|go with)\b|決定|合意|採用|承認|確定|にする|决定|同意|采用|合并/i;
const PROPOSE_RE =
  /\b(?:propose[ds]?|draft|rfc|suggest(?:ed|ion)?|consider(?:ing)?|maybe)\b|提案|案|検討|下書き|建议|草案|提议/i;
const OPEN_RE =
  /\b(?:tbd|todo|open question|pending|undecided|needs review|blocked)\b|未定|未決|確認中|保留|待定|未解决/i;

/** Deterministic stance classification for lane routing and display (never used for ranking). */
export function inferStance(
  text: string,
  meta: { kind?: string; lifecycle?: string; status?: string } = {},
): PassageStance {
  if (meta.lifecycle === "open_question") return "open";
  if (meta.status === "rejected" || meta.status === "revoked")
    return "rejected";
  if (meta.status === "proposed") return "proposed";
  if (
    meta.kind === "decision" ||
    meta.kind === "rule" ||
    meta.kind === "denial"
  )
    return REJECT_RE.test(text) ? "rejected" : "decided";
  if (REJECT_RE.test(text)) return "rejected";
  if (OPEN_RE.test(text)) return "open";
  if (DECIDE_RE.test(text)) return "decided";
  if (PROPOSE_RE.test(text)) return "proposed";
  if (meta.kind === "fact" || meta.kind === "observation") return "fact";
  return "unknown";
}

/** Extracts only subject names declared for a record (never casual mentions in body text). */
export function extractSubjectNames(meta: {
  title?: string | null;
  canonicalName?: string | null;
  aliases?: readonly string[];
}): string[] {
  const out: string[] = [];
  if (meta.canonicalName?.trim()) out.push(meta.canonicalName.trim());
  for (const a of meta.aliases ?? []) {
    if (a.trim()) out.push(a.trim());
  }
  if (meta.title?.trim() && meta.title.trim().length <= 64) {
    out.push(meta.title.trim());
  }
  return unique(out);
}

function damerauDistance1(a: string, b: string): boolean {
  if (a === b) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  const la = a.length;
  const lb = b.length;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (i === la || i === lb) return Math.abs(la - lb) === 1;
  // Adjacent transposition.
  if (
    la === lb &&
    i + 1 < la &&
    a[i] === b[i + 1] &&
    a[i + 1] === b[i] &&
    a.slice(i + 2) === b.slice(i + 2)
  ) {
    return true;
  }
  // Substitution.
  if (la === lb && a.slice(i + 1) === b.slice(i + 1)) return true;
  // Insertion / deletion.
  if (la < lb && a.slice(i) === b.slice(i + 1)) return true;
  if (la > lb && a.slice(i + 1) === b.slice(i)) return true;
  return false;
}

/**
 * Corrects a misspelling ONLY when the word has zero occurrences in scope, is >= 5 chars,
 * shares the first 2 characters, has Damerau-Levenshtein distance 1, and maps to a UNIQUE subject name.
 */
export function fuzzyCorrectName(
  term: string,
  subjectNames: readonly string[],
  scopeCount: (word: string) => number,
): string | null {
  const clean = term.trim().toLowerCase();
  if (clean.length < 5 || scopeCount(clean) > 0) return null;
  const prefix = clean.slice(0, 2);
  let match: string | null = null;
  for (const name of subjectNames) {
    const norm = name.trim().toLowerCase();
    if (norm.length < 5 || !norm.startsWith(prefix)) continue;
    if (damerauDistance1(clean, norm)) {
      if (match && match !== norm) return null;
      match = norm;
    }
  }
  return match;
}

export interface RawCandidateInput {
  id: number;
  m: {
    id: number;
    scope_key: string;
    source_ref: string | null;
    source_seq: number | null;
    origin: string;
    authority: Authority;
    proposed_by?: string | null;
    kind: string;
    title: string;
    body: string;
    status: string;
    lifecycle: Lifecycle;
    valid_from?: number | null;
    valid_until?: number | null;
    mentioned_at?: number | null;
    occurred_start?: number | null;
    covered_by?: number | null;
    canonical_name?: string | null;
    aliases?: string;
    source_type?: string | null;
    commit_id?: number | null;
  };
  legs: { leg: string; rank: number; raw: number; norm: number }[];
  ln_e?: number | null;
  rerank_logit: number | null;
  rule: "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | null;
  drilled?: boolean;
  floorDrop?: boolean;
  conflicts?: number[];
}

/**
 * Stage 2 (Generate adapter): converts hydrated retrieval rows into rank-only `StageCand` objects
 * capped at 40. Strictly drops covered claims on present-time queries (Z1 §3.5 invariant #1) and
 * flags them `priorValue: true` on historical queries (Z1 §3.5 invariant #3).
 */
export function buildStageCandidates(
  plan: RecallPlan,
  items: readonly RawCandidateInput[],
  opts: {
    maxCandidates?: number;
    asOf?: number | null;
    includeSuperseded?: boolean;
  } = {},
): StageCand[] {
  const maxCandidates = opts.maxCandidates ?? 40;
  const isHistorical =
    plan.history || opts.asOf != null || !!opts.includeSuperseded;
  const out: StageCand[] = [];
  const planIdents = new Set(plan.identifiers.map((x) => x.toLowerCase()));

  for (const item of items) {
    if (out.length >= maxCandidates) break;
    const isCovered =
      item.m.covered_by !== undefined && item.m.covered_by !== null;
    if (isCovered && !isHistorical) continue;

    const rank: Record<string, number> = {};
    for (const l of item.legs) rank[l.leg] = l.rank;

    const bodyText = `${item.m.title}\n${item.m.body}`;
    const docTerms = queryTerms(bodyText);
    const docSet = new Set([
      ...docTerms.ident.map((x) => x.toLowerCase()),
      ...docTerms.body.map((x) => x.toLowerCase()),
    ]);
    const covers: number[] = [];
    for (const f of plan.facets) {
      if (f.kind !== "content") continue;
      if (f.units.some((u) => docSet.has(u.toLowerCase()))) {
        covers.push(f.id);
      }
    }
    const exactIdent =
      item.rule === "R1" ||
      (planIdents.size > 0 &&
        docTerms.ident.some((t) => planIdents.has(t.toLowerCase())));

    const source = item.m.source_ref ?? `#${item.m.id}`;
    const origin =
      item.m.authority === "observed"
        ? `writer:${item.m.proposed_by ?? "unknown"}:${item.m.origin}`
        : source;

    out.push({
      id: item.id,
      source,
      origin,
      seq: item.m.source_seq,
      kind: item.m.kind,
      title: item.m.title,
      text: item.m.body,
      rank,
      lnE:
        typeof item.ln_e === "number" && Number.isFinite(item.ln_e)
          ? item.ln_e
          : Infinity,
      logit: item.rerank_logit,
      exactIdent,
      covers,
      existingRule: item.rule,
      floorDrop: item.floorDrop,
      stance: inferStance(item.m.body, {
        kind: item.m.kind,
        lifecycle: item.m.lifecycle,
        status: item.m.status,
      }),
      authority: item.m.authority,
      proposedBy: item.m.proposed_by ?? null,
      commitId: item.m.commit_id ?? null,
      scope: item.m.scope_key,
      at: item.m.occurred_start ?? item.m.mentioned_at ?? null,
      validFrom: item.m.valid_from ?? null,
      validUntil: item.m.valid_until ?? null,
      lifecycle: item.m.lifecycle,
      coveredBy: item.m.covered_by ?? null,
      external: fromOutside(item.m.source_type ?? null),
      priorValue: isCovered && isHistorical ? true : undefined,
      directProof:
        exactIdent ||
        (typeof item.ln_e === "number" && item.ln_e <= -6) ||
        item.rule === "R1" ||
        item.rule === "R2",
      drilled: item.drilled,
      conflicts: item.conflicts,
    });
  }
  return out;
}
