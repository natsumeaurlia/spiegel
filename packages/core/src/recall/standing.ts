import type {
  Principal,
  SpiegelConfig,
  SpiegelDeps,
  StandingItem,
  Statement,
} from "../types";
import { bounded, ids, raw, sql, stmt } from "../driver";
import { asksFirst, holdsAt, visible } from "../policy";
import { readerTokens } from "../sessions";
import {
  aboutOf,
  holdingStanding,
  standingTerms,
  type StandingKind,
  type StandingOp,
} from "../standing";

/** Entries one recall reads. What is older than these is still found by search. */
const READ = 120,
  READ_RULES = 40,
  /** Characters of a rule memory shown; the rest is one `spiegel_get` away. */
  RULE_CHARS = 400;
type Found = {
  id: number;
  version: number;
  scope: string;
  by: string | null;
  shared: number;
  kind: StandingKind;
  op: StandingOp;
  text: string;
  said_at: number;
};
/**
 * What the user asked for in passing, and what a person saved as a rule or preference. Both pass every check a search
 * result passes. Where a scope asks first, a request in a text no person confirmed waits as a rule would.
 */
export function standingStatements(
  d: SpiegelDeps,
  p: Principal,
  scopes: string[],
  time: number,
  at: number,
): Statement[] {
  const shown = sql`${visible(d, p, "m", "visible", time, at)} AND m.lifecycle='current' AND ${holdsAt(at)}`;
  return [
    stmt(
      "recall.standing",
      sql`SELECT m.id,m.version,m.scope_key scope,m.proposed_by "by",m.owner_ref IS NULL shared,w.kind,w.op,substr(m.body,w.at+1,w.len) text,w.said_at FROM (SELECT * FROM sp_standing WHERE scope_key IN ${ids(scopes)} AND said_at<=${at} ORDER BY op DESC,kind,said_at DESC LIMIT ${READ}) w CROSS JOIN sp_memories m ON m.id=w.memory_id AND m.version=w.version WHERE ${shown} AND iif(m.authority='observed',NOT ${asksFirst(d, raw("m.scope_key"))},1) ORDER BY w.said_at,m.id,w.n`,
      "visible",
    ),
    stmt(
      "recall.standing_rules",
      sql`SELECT m.id,m.version,m.scope_key scope,m.proposed_by "by",m.owner_ref IS NULL shared,iif(m.kind='preference','preference','instruction') kind,'set' op,iif(m.title='' OR instr(m.body,m.title)=1,'',m.title||': ')||substr(m.body,1,${RULE_CHARS + 1}) text,coalesce(m.mentioned_at,m.created_at) said_at FROM sp_memories m INDEXED BY idx_sp_memories_reviewed WHERE m.scope_key IN ${ids(scopes)} AND m.status='approved' AND m.lifecycle='current' AND m.authority<>'observed' AND m.origin NOT IN ('ai','digest','dream') AND m.kind IN ('rule','denial','decision','preference','exception') AND m.kind IN ('rule','denial','preference') AND coalesce(m.mentioned_at,m.created_at)<=${at} AND ${shown} ORDER BY m.pinned DESC,m.approved_at DESC,m.id DESC LIMIT ${READ_RULES}`,
      "visible",
    ),
  ];
}
/** Tokens the field may take. A caller with a tight limit keeps most of it for what it searched for. */
export const standingBudget = (
  config: SpiegelConfig["standing"],
  cap: number,
) => Math.floor(Math.min(bounded(config?.tokens, 400, 2000), cap * 0.15));

/** What an entry costs its reader, with room for the fields around the text. */
const cost = (x: { text: string }) => readerTokens(x.text) + 12;
export const standingCost = (items: { text: string }[] = []) =>
  items.reduce((a, x) => a + cost(x), 0);
/** The entries that hold, cut to the budget, newest first, and what they cost. */
export function standingItems(
  p: Principal,
  said: Found[],
  rules: Found[],
  query: string,
  budget: number,
): { items: StandingItem[]; tokens: number; omitted: number } {
  // One person's later wish says nothing about another's, nor about another project.
  const groups = new Map<string, Found[]>();
  for (const x of said) {
    const key = JSON.stringify([x.scope, x.shared ? x.by : ""]);
    groups.set(key, [...(groups.get(key) ?? []), x]);
  }
  const seen = new Set<string>(),
    all = [...rules, ...[...groups.values()].flatMap(holdingStanding).reverse()]
      .map((x) => ({
        ...x,
        text:
          x.text.length > RULE_CHARS
            ? x.text.slice(0, RULE_CHARS).replace(/[\uD800-\uDBFF]$/, "") + "…"
            : x.text.trim(),
      }))
      .filter((x) => {
        const same =
          x.scope +
          "\n" +
          x.text.toLowerCase().replace(/[\p{P}\p{S}\s]+$/u, "");
        return x.text && !seen.has(same) && seen.add(same);
      });
  const asked = standingTerms(query);
  let kept = all;
  if (standingCost(all) > budget) {
    // Not all fit: first those about the question, then what holds for every answer, then tastes, then what is tied to
    // another subject.
    const rank = new Map(
      all.map((x) => {
        const { terms, when } = aboutOf(x.text);
        let hits = 0;
        for (const w of terms) if (asked.has(w)) hits++;
        return [
          x,
          hits ? 10 + hits : x.kind === "preference" ? 1 : when.size ? 0 : 2,
        ];
      }),
    );
    let left = budget;
    const chosen = new Set(
      [...all]
        .sort((a, b) => rank.get(b)! - rank.get(a)! || b.said_at - a.said_at)
        .filter((x) => {
          const c = cost(x);
          if (c > left) return false;
          left -= c;
          return true;
        }),
    );
    kept = all.filter((x) => chosen.has(x));
  }
  kept = [...kept].sort((a, b) => b.said_at - a.said_at || b.id - a.id);
  return {
    items: kept.map((x) => ({
      id: x.id,
      version: x.version,
      scope: x.scope,
      kind: x.kind,
      text: x.text,
      said_at: x.said_at,
      ...(x.shared && x.by && x.by !== p.ref ? { by: x.by } : {}),
    })),
    tokens: standingCost(kept),
    omitted: all.length - kept.length,
  };
}
export type { Found as StandingFound };
