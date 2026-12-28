// Matching session turns beside a recall. Tool results never enter memory text, so this is the only way recall can show
// one. It calls no model, reads through `sessions.search` and only adds a field: the memories, their order and whether
// recall abstained are settled before it runs.
import type {
  Principal,
  RecallRequest,
  RecallResult,
  RecalledMemory,
  SessionEvidence,
  SessionEvidenceItem,
  SessionEvidenceOptions,
  SpiegelDeps,
} from "../types";
import type { SessionSearchHit, SessionsApi } from "../session-store";
import { bounded, check, ms } from "../driver";
import { safeTerms, scrub } from "../policy";
import { detectInstructionInjection } from "../poisoning";
import { readerCost, readerTokens } from "../sessions";
import { fold, identifiers, queryTerms, unique } from "../text";
import { excerptWindows } from "./ranking";

const LIMIT = 3,
  MAX_LIMIT = 10,
  TOKENS = 800,
  MAX_TOKENS = 4000,
  /** The best matches of all scopes that are looked at. A chatty neighbour must not make every recall read its turns. */
  MATCHES = 5000,
  /** Below this an excerpt says too little to be worth its place. */
  MIN_TOKENS = 24;
/** Share of the question's words a turn must hold. BM25 alone returns a turn for any single common word. */
const COVERAGE = 0.4;
/** What Spiegel itself answered is a copy of memories and older evidence, not something that happened. */
const OWN_TOOL =
  /(?:^|_)spiegel_(?:recall|reflect|brief|get_memory|search_sessions|get_session|list_sessions)$/;

export function evidenceOptions(
  v: RecallRequest["sessions"],
): SessionEvidenceOptions | null {
  if (v === undefined || v === false) return null;
  if (v === true) return {};
  check(!!v && typeof v === "object" && !Array.isArray(v));
  bounded(v.limit, LIMIT, MAX_LIMIT);
  bounded(v.maxTokens, TOKENS, MAX_TOKENS);
  check(
    v.excludeSessionId === undefined ||
      (typeof v.excludeSessionId === "string" &&
        v.excludeSessionId.length <= 128),
  );
  return v;
}

const latin = /^[a-z0-9]/;
/** A question as groups of index terms; a word and its stem are one group. */
function concepts(q: string) {
  const t = queryTerms(q),
    groups: string[][] = [];
  for (const u of t.body.length ? t.body : t.starts) {
    const last = groups.at(-1);
    if (last && latin.test(u) && last[0].startsWith(u)) last.push(u);
    else groups.push([u]);
  }
  // An error code or a file name says by itself what is asked for.
  const exact = identifiers(q)
    .filter((x) => /[a-z]/i.test(x) && /[-_./\d]|[a-z][A-Z]/.test(x))
    .map(squeeze)
    .filter((x) => x.length >= 5);
  return { groups, exact, units: unique([...groups.flat(), ...t.ident]) };
}
const tight = (folded: string) => folded.replace(/[^\p{L}\p{N}]+/gu, "");
const squeeze = (s: string) => tight(fold(s));
type Question = ReturnType<typeof concepts>;
const holds = (folded: string, u: string) =>
  latin.test(u)
    ? new RegExp("(?<![a-z0-9])" + u).test(folded)
    : folded.includes(u);
const covered = (folded: string, q: Question) =>
  q.groups.filter((g) => g.some((u) => holds(folded, u))).length;
function bears(folded: string, questions: Question[]) {
  let plain: string | undefined;
  return questions.some(
    (q) =>
      (q.groups.length > 0 &&
        covered(folded, q) >= Math.ceil(q.groups.length * COVERAGE)) ||
      q.exact.some((x) => (plain ??= tight(folded)).includes(x)),
  );
}

type Part = { kind: SessionEvidenceItem["kind"]; text: string };
function partsOf(h: SessionSearchHit): Part[] {
  const calls = h.toolCalls.map(
    (c) =>
      c.name +
      " " +
      (typeof c.arguments === "string"
        ? c.arguments
        : JSON.stringify(c.arguments ?? {})),
  );
  const parts: Part[] = [
    { kind: h.role === "tool" ? "tool_output" : "message", text: h.content },
    { kind: "tool_output", text: h.toolOutput },
    { kind: "tool_call", text: calls.join("\n") },
  ];
  return parts.filter((x) => x.text.trim());
}
/** Everything the caller will read, neighbouring and supporting texts included. */
const costOf = (list: RecalledMemory[] = []) =>
  list.reduce(
    (a, m) =>
      a +
      readerTokens(m.title + m.body) +
      [
        m.frame?.before,
        m.frame?.after,
        m.exchange?.prompt,
        m.exchange?.answer,
        m.exchange?.next,
        ...m.supporting.map((x) => x.excerpt),
      ].reduce((b, x) => b + (x ? readerTokens(x) : 0), 0),
    0,
  );
const itemCost = (x: SessionEvidenceItem) => readerTokens(JSON.stringify(x));
/** `text` around the words asked for, in at most `max` tokens with the rest of the item, or null when none fit. */
function fitted(
  item: SessionEvidenceItem,
  units: string[],
  max: number,
): SessionEvidenceItem | null {
  if (itemCost(item) <= max) return item;
  const full = item.text;
  let text = full;
  const room = max - itemCost({ ...item, text: "", truncated: true });
  let chars = Math.floor((room * full.length) / (readerCost(full) || 1));
  // Characters differ in cost and quotes are escaped, so the first estimate can be too long. The next one is looked for
  // inside it, because a search through a long output is what costs time here.
  for (; room >= MIN_TOKENS && chars >= MIN_TOKENS;) {
    text = text.slice(...excerptWindows(text, units, { chars })[0]);
    const next = { ...item, text, truncated: true };
    if (itemCost(next) <= max) return next;
    chars = Math.floor(chars * 0.8);
  }
  return null;
}

export async function sessionEvidence(
  d: SpiegelDeps,
  search: SessionsApi["search"],
  p: Principal,
  req: RecallRequest,
  res: RecallResult,
  opts: SessionEvidenceOptions,
): Promise<SessionEvidence> {
  const out: SessionEvidence = { untrusted: true, items: [], withheld: [] };
  const limit = opts.limit ?? LIMIT;
  const cap =
    req.maxTokens === undefined
      ? Infinity
      : Math.min(32000, Math.max(200, req.maxTokens));
  let room = Math.min(
    opts.maxTokens ?? TOKENS,
    cap -
      costOf(res.memories) -
      costOf(res.context) -
      costOf(res.open_questions),
  );
  const f = req.filter;
  // A turn has no tags, so it cannot meet a filter that asks for some.
  if (
    room < MIN_TOKENS ||
    res.degraded.privacy_hold ||
    f?.where ||
    f?.kinds?.length ||
    f?.all?.length ||
    f?.any?.length ||
    f?.narrow?.length ||
    f?.narrow_any?.length
  )
    return out;
  const intent = res.time_intent,
    asked = intent?.cleanedQuery.trim() || req.query;
  try {
    let also: string[] = [];
    if (req.also?.length) {
      const terms = await safeTerms(d.privacy);
      also = req.also
        .map((x) => scrub(d.privacy, terms, x))
        .filter((x) => x.state !== "held" && x.text.trim())
        .map((x) => x.text);
    }
    const wordings = [asked, ...also],
      query = wordings.join("\n").slice(0, 1024);
    if (!query.trim()) return out;
    const window = intent?.hard ? intent.window : null,
      asOf = ms(req.asOf) ?? intent?.asOf ?? null,
      ends = [window?.to, asOf === null ? null : asOf + 1].filter(
        (x): x is number => x != null,
      );
    const { hits } = await search(
      p,
      {
        query,
        scope: req.scope,
        excludeSessionId: opts.excludeSessionId,
        after: window?.from ?? undefined,
        before: ends.length ? Math.min(...ends) : undefined,
        // Some hits only share a common word or repeat what is shown already.
        limit: Math.min(50, limit * 4),
        contextTurns: 0,
      },
      { matches: MATCHES },
    );
    const questions = wordings.map((x) => concepts(x.slice(0, 1024))),
      units = unique(questions.flatMap((q) => q.units)),
      echo = squeeze(req.query),
      shown = [...res.memories, ...(res.context ?? [])].map((m) => m.body),
      seen = new Set<string>();
    for (const h of hits) {
      if (out.items.length >= limit || room < MIN_TOKENS) break;
      if (h.toolName && OWN_TOOL.test(h.toolName)) continue;
      const parts = partsOf(h).map((part) => ({
          part,
          folded: fold(part.text),
        })),
        name = h.toolName ?? "";
      if (
        !parts.length ||
        !bears(
          [fold(name), ...parts.map((x) => x.folded)].join("\n"),
          questions,
        )
      )
        continue;
      const best = parts
        .map(({ part, folded }) => ({
          part,
          n: Math.max(...questions.map((q) => covered(folded, q))),
        }))
        .reduce((a, b) => (b.n > a.n ? b : a)).part;
      // A client that streams its session has just stored the question itself.
      if (h.role === "user" && squeeze(best.text) === echo) continue;
      const text = best.text.trim();
      if (
        seen.has(text) ||
        (best.kind === "message" && shown.some((b) => b.includes(text)))
      )
        continue;
      seen.add(text);
      // Judged on the whole turn, so an excerpt cannot hide what stands around it.
      if (
        detectInstructionInjection(
          [name, ...parts.map((x) => x.part.text)].join("\n"),
        )
      ) {
        if (out.withheld.length < limit)
          out.withheld.push({
            session_id: h.sessionId,
            scope: h.scope,
            seq: h.seq,
            reason: "injection",
          });
        continue;
      }
      const item = fitted(
        {
          session_id: h.sessionId,
          scope: h.scope,
          seq: h.seq,
          role: h.role,
          kind: best.kind,
          tool: h.toolName ?? (h.toolCalls[0]?.name || null),
          created_at: h.createdAt,
          text,
          truncated: false,
        },
        units,
        // One long output must not take the places of the others.
        Math.ceil(room / (limit - out.items.length)),
      );
      if (!item) continue;
      out.items.push(item);
      room -= itemCost(item);
    }
  } catch {
    // The memories are found already. Losing the turns must not lose them.
    return { untrusted: true, items: [], withheld: [], unavailable: true };
  }
  return out;
}
