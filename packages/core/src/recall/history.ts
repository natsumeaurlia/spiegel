import type {
  HistoryItem,
  Principal,
  SpiegelConfig,
  SpiegelDeps,
  Statement,
  TagFilter,
} from "../types";
import { bounded, ids, sql, stmt, raw } from "../driver";
import { literalTags } from "../tags";
import { asksFirst, holdsAt, visible } from "../policy";
import { readerTokens } from "../sessions";
import { standingTerms } from "../standing";
import { ledgerOn } from "../store";
import { claimOf, sameValue, valueHistories } from "../values";

/** Entries read for each of the words a question is looked up with. */
const READ = 40,
  WORDS = 4,
  MAX_STATEMENTS = 5;
export type Said = {
  id: number;
  version: number;
  scope: string;
  by: string | null;
  shared: number;
  authority: string;
  pinned: number;
  // A user statement rendered as an exchange may share a record with other facts.
  standalone: number;
  session: number;
  text: string;
  said_at: number;
};
/** Longer words say more. None is no word at all, so the statement keeps one shape. */
export const lookupWords = (terms: Iterable<string>) =>
  [...terms, ...Array(WORDS).fill("\u0000")]
    .slice(0, 64)
    .sort((a, b) => b.length - a.length)
    .slice(0, WORDS);
/**
 * Sentences kept in `sp_ledger` under any of the words. They pass every check a search result passes, and in a scope that
 * asks first they wait for a person as a wish does.
 */
export function ledgerStatement(
  d: SpiegelDeps,
  p: Principal,
  scopes: string[],
  time: number,
  at: number,
  ledger: "values" | "topics",
  words: string[],
  limit = READ,
  filter?: TagFilter,
): Statement {
  const arms = words.map(
    (w) =>
      sql`SELECT * FROM (SELECT memory_id,version,at,len,said_at FROM sp_ledger WHERE scope_key IN ${ids(scopes)} AND kind=${ledger === "values" ? "value" : "topic"} AND term=${w} AND said_at<=${at} ORDER BY said_at DESC LIMIT ${limit})`,
  );
  const all = arms.reduce((a, b) => sql`${a} UNION ALL ${b}`);
  return stmt(
    "recall.ledger",
    sql`SELECT m.id,m.version,m.scope_key scope,m.proposed_by "by",m.owner_ref IS NULL shared,m.authority,m.pinned,EXISTS(SELECT 1 FROM sp_memory_exchange e WHERE e.memory_id=m.id AND e.thread LIKE 'session:%') session,(w.at=0 AND w.len=length(m.body) OR w.at=6 AND substr(m.body,1,6)='user: ' AND w.len+6=length(m.body)) standalone,substr(m.body,w.at+1,w.len) text,w.said_at FROM (SELECT DISTINCT * FROM (${all}) WHERE ${ledgerOn(d, ledger)}) w CROSS JOIN sp_memories m ON m.id=w.memory_id AND m.version=w.version WHERE ${visible(d, p, "m", "visible", time, at)} AND m.lifecycle='current' AND ${filter?.where ? literalTags(filter.where) : raw("1")} AND ${filter?.kinds ? sql`m.kind IN ${ids(filter.kinds)}` : raw("1")} AND ${holdsAt(at)} AND iif(m.authority='observed',NOT ${asksFirst(d, sql`m.scope_key`)},1) ORDER BY w.said_at,m.id,w.at`,
    "visible",
  );
}
export const speaker = (p: Principal, x: Said) =>
  x.shared && x.by && x.by !== p.ref ? { by: x.by } : {};

/** What values the question asks about, if the words of a question say it. */
export function historyStatements(
  d: SpiegelDeps,
  p: Principal,
  scopes: string[],
  time: number,
  at: number,
  query: string,
  filter?: TagFilter,
): Statement[] {
  const terms = standingTerms(query);
  return terms.size
    ? [
        ledgerStatement(
          d,
          p,
          scopes,
          time,
          at,
          "values",
          lookupWords(terms),
          READ,
          filter,
        ),
      ]
    : [];
}
export const historyBudget = (config: SpiegelConfig["values"], cap: number) =>
  Math.floor(Math.min(bounded(config?.tokens, 200, 2000), cap * 0.1));
const cost = (x: HistoryItem) =>
  x.statements.reduce((a, s) => a + readerTokens(s.text) + 12, 8);
export const historyCost = (items: HistoryItem[] = []) =>
  items.reduce((a, x) => a + cost(x), 0);
/** Histories of what the question is about, the best match first, cut to the budget. */
export function historyItems(
  p: Principal,
  rows: Said[],
  query: string,
  budget: number,
): {
  items: HistoryItem[];
  tokens: number;
  omitted: number;
  conflict: boolean;
  stale: Map<number, number>;
} {
  const stale = new Map<number, number>();
  const asked = standingTerms(query),
    scopes = new Map<string, (Said & { who: string })[]>();
  for (const x of rows)
    scopes.set(x.scope, [
      ...(scopes.get(x.scope) ?? []),
      { ...x, who: x.shared ? (x.by ?? "") : "" },
    ]);
  // An omitted qualifier is safe only when the name and field still identify
  // one slot in this scope. "Harbor's review" must never choose between two.
  const q = query.normalize("NFKC").trim().toLowerCase();
  const focus =
    /^([^、。!?？\n]{2,80}?)(?:は|って)(?:何|い(?:く|つ)|誰|ど)/u.exec(q)?.[1];
  function expanded(slot: string | undefined) {
    if (!focus || !slot) return false;
    const cut = focus.indexOf("の");
    return (
      cut >= 2 &&
      focus.length - cut >= 3 &&
      slot.startsWith(focus.slice(0, cut)) &&
      slot.endsWith(focus.slice(cut)) &&
      slot.length >= focus.length &&
      slot.length - focus.length <= 16
    );
  }
  const matching = new Map<string, Set<string>>();
  if (focus)
    for (const [name, notes] of scopes) {
      matching.set(
        name,
        new Set(
          notes.flatMap((x) => {
            const slot = claimOf(x.text)?.slot;
            return slot && expanded(slot) ? [slot] : [];
          }),
        ),
      );
    }
  const found = [...scopes].flatMap(([scope, notes]) =>
    valueHistories(notes).flatMap((h) => {
      // A question that names "budget" is about "marketing budget" but not about "budget meeting room size".
      const about = h.notes.map((x) => {
          const terms = claimOf(x.text)!.subject;
          return [...terms].filter((t) => asked.has(t)).length / terms.size;
        }),
        specific = claimOf(h.notes.at(-1)!.text)?.slot,
        targeted =
          !!focus &&
          (specific === focus ||
            (expanded(specific) && matching.get(scope)?.size === 1)),
        fit = targeted ? 1 : Math.max(...about);
      if (fit < 0.5) return [];
      const steps =
        h.notes.length > MAX_STATEMENTS
          ? [h.notes[0], ...h.notes.slice(1 - MAX_STATEMENTS)]
          : h.notes;
      const last = h.notes.at(-1)!;
      const newest = claimOf(last.text)!;
      const others = (h.evidence ?? h.notes).filter((n) => {
        const value = claimOf(n.text)!;
        return n !== last && !sameValue(value.value, newest.value);
      });
      const ambiguous = others.some(
        (n) =>
          n.pinned ||
          n.said_at >= last.said_at ||
          (n.authority === "stated" && last.authority !== "stated") ||
          (n.session && !last.session && last.authority !== "stated") ||
          claimOf(n.text)?.slot !== newest.slot,
      );
      const state =
        h.state === "changed" && newest.is === "value" && ambiguous
          ? "conflict"
          : h.state;
      const resolves =
        state === "changed" &&
        newest.is === "value" &&
        newest.changed &&
        fit === 1;
      if (resolves)
        for (const n of others)
          if ((n.standalone || targeted) && n.id !== last.id)
            stale.set(n.id, n.version);
      const item: HistoryItem = {
        scope,
        state,
        ...(resolves ? { current_id: last.id } : {}),
        statements: steps.map((x) => ({
          id: x.id,
          version: x.version,
          text: x.text,
          said_at: x.said_at,
          ...speaker(p, x),
        })),
      };
      return [{ item, fit, last: h.notes.at(-1)!.said_at }];
    }),
  );
  found.sort((a, b) => b.fit - a.fit || b.last - a.last);
  let left = budget;
  const items = found.flatMap(({ item }) => {
    const c = cost(item);
    if (c > left) return [];
    left -= c;
    return [item];
  });
  return {
    items,
    tokens: budget - left,
    omitted: found.length - items.length,
    conflict: found.some((x) => x.item.state === "conflict"),
    stale,
  };
}
