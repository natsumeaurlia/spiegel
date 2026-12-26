import type {
  TagFilter,
  TagExpression,
  SpiegelDeps,
  Principal,
  RecallExplain,
  SqlFragment,
} from "./types";
import { check, raw, sql, stmt, and, or, ids } from "./driver";
import { normTag, unique } from "./text";
import { visible } from "./policy";
// A name can be fuzzy when it is Latin letters and digits and has a word long enough to carry a typo. Shorter words
// in it (api, ci, go) must still match exactly.
export const fuzzyWord = (s: string) =>
  /^[a-z0-9]+(?: [a-z0-9]+)*$/.test(s) &&
  s.split(" ").some((w) => w.length >= 4);
export function trigrams(s: string) {
  const t = "^" + s + "$";
  return unique(Array.from({ length: s.length }, (_, i) => t.slice(i, i + 3)));
}
export function similarity(a: string, b: string) {
  const x = new Set(trigrams(a)),
    y = trigrams(b);
  const shared = y.filter((t) => x.has(t)).length;
  return shared / (x.size + y.length - shared || 1);
}
function oneEdit(a: string, b: string) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length)
    return a.length > b.length
      ? a.slice(i + 1) === b.slice(i)
      : b.slice(i + 1) === a.slice(i);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2))
  );
}
export function fuzzyExplain(q: string, c: string) {
  if (q === c) return "exact";
  if (!fuzzyWord(q) || !fuzzyWord(c) || Math.abs(q.length - c.length) > 1)
    return "length or alphabet";
  const a = q.split(" "),
    b = c.split(" "),
    diff = a.map((x, i) => (x === b[i] ? -1 : i)).filter((i) => i >= 0);
  if (a.length !== b.length || diff.length !== 1) return "word count";
  const x = a[diff[0]],
    y = b[diff[0]];
  if (Math.min(x.length, y.length) < 4) return "length or alphabet";
  if (x.slice(0, 2) !== y.slice(0, 2) || y.startsWith(x)) return "prefix";
  if (x.replace(/\D/g, "") !== y.replace(/\D/g, "")) return "digits";
  return oneEdit(x, y) ? "fuzzy" : "distance";
}
export function fuzzyMatch(q: string, c: string) {
  const r = fuzzyExplain(normTag(q), normTag(c));
  return r === "exact" || r === "fuzzy" ? r : null;
}
export function tagParts(tag: string) {
  const k = tag.indexOf(":");
  check(k > 0 && /^[a-z0-9_]+$/.test(tag.slice(0, k)) && tag.length <= 128);
  const norm = normTag(tag.slice(k + 1));
  check(norm.length > 0);
  return { key: tag.slice(0, k), norm, display: tag.slice(k + 1) };
}
type Vocab = { id: number; key: string; norm: string; idx: number };
/** Keep exact tag-set tests inside the candidate query, including during reflection.
 * Use the original spellings on the current revision, never fuzzy vocabulary matches. */
export function literalTags(root: TagExpression) {
  let nodes = 0;
  function compile(x: TagExpression, depth: number): SqlFragment {
    check(x && typeof x === "object" && depth <= 5 && ++nodes <= 12);
    if ("not" in x) return sql`NOT (${compile(x.not, depth + 1)})`;
    if ("and" in x || "or" in x) {
      const children = "and" in x ? x.and : x.or;
      check(
        Array.isArray(children) && children.length && children.length <= 12,
      );
      return ("and" in x ? and : or)(
        ...children.map((y) => compile(y, depth + 1)),
      );
    }
    const match = x.match ?? "any";
    check(["any", "all", "any_strict", "all_strict", "exact"].includes(match));
    check(
      Array.isArray(x.tags) &&
        x.tags.length <= 64 &&
        x.tags.every(
          (t) => typeof t === "string" && t.length && t.length <= 128,
        ),
    );
    const tags = unique(x.tags);
    if (!tags.length && match !== "exact") return raw("1");
    const count = sql`COUNT(DISTINCT CASE WHEN j.value IN ${ids(tags)} THEN j.value END)`;
    const test =
      match === "exact"
        ? sql`${count}=${tags.length} AND COUNT(DISTINCT j.value)=${tags.length}`
        : match.startsWith("all")
          ? sql`${count}=${tags.length}`
          : sql`${count}>0`;
    const includeEmpty = match === "any" || match === "all";
    return sql`(SELECT ${includeEmpty ? sql`COUNT(*)=0 OR ${test}` : test} FROM sp_memory_revisions r CROSS JOIN json_each(r.tags_json) j WHERE r.memory_id=m.id AND r.version=m.version)`;
  }
  return compile(root, 1);
}
export function tagPlan(
  d: SpiegelDeps,
  p: Principal,
  names: string[],
  filter: TagFilter = {},
  named = false,
  scope?: string[],
) {
  const {
    all = [],
    any = [],
    none = [],
    narrow = [],
    narrow_any: leaves = [],
  } = filter;
  check(all.length <= 8 && any.length <= 6 && leaves.length <= 4);
  const groups = [all, ...any, none, narrow, ...leaves.map((l) => l.tags)];
  check(groups.every((g) => Array.isArray(g) && g.length <= 64));
  const nameTags = names.map((n) => "name:" + n);
  const tags = unique([...groups.flat(), ...nameTags]);
  const queries = tags.map(tagParts);
  const fuzzy = new Set(
    [
      ...leaves.filter((l) => l.resolve === "fuzzy").flatMap((l) => l.tags),
      ...nameTags,
    ]
      .filter((x) => fuzzyWord(tagParts(x).norm))
      .slice(0, 24),
  );
  const q = queries.map((x, i) => [
    x.key,
    x.norm,
    fuzzy.has(tags[i]) ? trigrams(x.norm) : [],
  ]);
  const allowed = sql`EXISTS(SELECT 1 FROM sp_memory_tags t CROSS JOIN sp_memories m ON m.id=t.memory_id WHERE t.vocab_id=v.id AND ${scope ? sql`m.scope_key IN ${ids(scope)}` : raw("1")} AND ${visible(d, p)})`;
  const statements = tags.length
    ? [
        stmt(
          "tag.exact",
          sql`SELECT v.id,v.key,v.norm,q.key idx FROM json_each(${JSON.stringify(q)}) q CROSS JOIN sp_tag_vocab v ON v.key=q.value->>0 AND v.norm=q.value->>1 WHERE ${allowed} LIMIT 4096`,
          "visible",
        ),
        stmt(
          "tag.fuzzy",
          sql`SELECT v.id,v.key,v.norm,q.key idx FROM json_each(${JSON.stringify(q)}) q CROSS JOIN json_each(q.value->2) z CROSS JOIN sp_tag_trigrams g ON g.tri=z.value CROSS JOIN sp_tag_vocab v ON v.id=g.vocab_id WHERE v.key=q.value->>0 AND v.fuzzy=1 AND v.prefix2=substr(q.value->>1,1,2) AND abs(v.len-length(q.value->>1))<=1 AND ${allowed} GROUP BY q.key,v.id ORDER BY count(*) DESC LIMIT 3072`,
          "visible",
        ),
      ]
    : [];
  function resolve(rows: unknown[][]) {
    const info: RecallExplain["tags"] = {
      resolved: [],
      fuzzy_truncated: false,
    };
    const matched = new Map<string, Vocab[]>(),
      exact = new Map<string, Vocab[]>();
    const weights: Record<number, number> = {};
    for (const v of (rows[0] ?? []) as Vocab[]) {
      const t = tags[v.idx];
      exact.set(t, [...(exact.get(t) ?? []), v]);
    }
    const candidates = new Map<string, Vocab[]>();
    for (const v of (rows[1] ?? []) as Vocab[]) {
      const t = tags[v.idx];
      if (!exact.has(t) && fuzzyMatch(queries[v.idx].norm, v.norm) === "fuzzy")
        candidates.set(t, [...(candidates.get(t) ?? []), v]);
    }
    info.fuzzy_truncated = rows[1]?.length === 3072;
    for (const t of tags) {
      const via = exact.has(t) ? "exact" : "fuzzy";
      let a = exact.get(t) ?? candidates.get(t) ?? [];
      // Several fuzzy candidates: keep the clear trigram leader, otherwise do not guess.
      const norms = unique(a.map((v) => v.norm));
      if (via === "fuzzy" && norms.length > 1) {
        const q = queries[tags.indexOf(t)].norm,
          [first, second] = norms
            .map((n) => [n, similarity(q, n)] as const)
            .sort((x, y) => y[1] - x[1]);
        a =
          first[1] >= 0.45 && first[1] - second[1] >= 0.1
            ? a.filter((v) => v.norm === first[0])
            : [];
      }
      if (
        !a.length ||
        new Set(a.map((v) => v.norm)).size !== 1 ||
        (via === "fuzzy" && info.fuzzy_truncated)
      )
        continue;
      matched.set(t, a);
      info.resolved.push({
        tag: t,
        via,
        vocab: a[0].norm,
        guards: via === "exact" ? ["G0"] : ["G1-G8"],
      });
      for (const v of a)
        if (
          v.key === "name" &&
          (nameTags.includes(t) || leaves.some((l) => l.tags.includes(t)))
        )
          weights[v.id] = Math.max(
            weights[v.id] ?? 0,
            (via === "exact" ? 1 : 0.6) *
              (1 + 0.25 * (v.norm.split(" ").length - 1)),
          );
    }
    const lookup = (group: string[], f = false) =>
      unique(
        group.flatMap(
          (t) => (f ? matched : exact).get(t)?.map((x) => x.id) ?? [],
        ),
      );
    const callerRequired = [
      ...all.map((x) => lookup([x])),
      ...any.map((g) => lookup(g)),
    ];
    const required = [...callerRequired];
    if (leaves.length)
      required.push(
        leaves.flatMap((l) => lookup(l.tags, l.resolve === "fuzzy")),
      );
    if (named) required.push(lookup(nameTags, true));
    if (narrow.length) required.push(lookup(narrow));
    const has = (v: number[]): SqlFragment =>
      sql`EXISTS(SELECT 1 FROM sp_memory_tags t WHERE t.memory_id=m.id AND t.vocab_id IN ${ids(v.length ? v : [-1])})`;
    const restrictions = [];
    if (none.length) restrictions.push(sql`NOT ${has(lookup(none))}`);
    if (filter.where !== undefined)
      restrictions.push(literalTags(filter.where));
    if (filter.kinds !== undefined) {
      check(
        Array.isArray(filter.kinds) &&
          filter.kinds.length <= 16 &&
          filter.kinds.every((x) => typeof x === "string"),
      );
      restrictions.push(sql`m.kind IN ${ids(filter.kinds)}`);
    }
    const exclude = and(...restrictions);
    const predicate = and(...required.map(has), exclude);
    const filterPredicate = and(...callerRequired.map(has), exclude);
    return {
      info,
      weights,
      predicate,
      filterPredicate,
      empty: required.some((g) => !g.length),
    };
  }
  return { statements, resolve };
}
