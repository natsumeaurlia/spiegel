import { WIKI_LIMIT } from "./wiki";
import type {
  SpiegelDeps,
  Principal,
  RetainInput,
  RetainResult,
  RevisePatch,
  DecideOptions,
  MemoryStatus,
  MemoryOrigin,
  Authority,
  Statement,
  SqlFragment,
  BatchResult,
  ListRequest,
  RevisionView,
  MemoryView,
  ProtectApi,
  SourceChange,
  TagView,
  PrivacyTerms,
} from "./types";
import {
  and,
  sql,
  raw,
  stmt,
  ids,
  read,
  bounded,
  ms,
  hash,
  check,
} from "./driver";
import {
  visible,
  covered,
  coveredBy,
  directs,
  fromOutside,
  asksFirst,
  waits,
  columns,
  view,
  safeTerms,
  scrub,
  internal,
  can,
  hasMemoryInjection,
  holdsAt,
  sourceTypeOf,
  type Row,
} from "./policy";
import { tagParts, trigrams, fuzzyWord, tagPlan } from "./tags";
import {
  identifiers,
  identTokens,
  bodyTokens,
  language,
  lifecycleOf,
  extractRules,
  hasRedactionLabel,
  namesOf,
  subjectNames,
  unique,
  normTag,
  queryTerms,
} from "./text";
import { detectInstructionInjection } from "./poisoning";
import {
  splitAsBefore,
  splitSections,
  splitSession,
  splitExchanges,
  transcriptTurns,
  weigh,
  chunkHeaders,
  extractContextHeader,
  type ExchangeUnit,
} from "./sessions";
import { parseTimeIntent } from "./time";
import {
  personText,
  placeQuotes,
  placeStanding,
  type SaidStanding,
} from "./standing";
import { readSaid, type Said } from "./said";
import { valueTerms } from "./values";
import { redactSourceRef } from "./redact";
export const now = (d: SpiegelDeps) => (d.clock ?? Date.now)();
export const scopeClause = (scope?: string[]) =>
  scope ? sql`m.scope_key IN ${ids(scope)}` : raw("1");
export const clean = raw("m.privacy_state IN ('clean','redacted')");
const reset = raw(
  "vector_id=NULL,blob_key=NULL,external_memory_id=NULL,sync_state='local_only',scope_generation=scope_generation+1",
);
const put = (name: string, s: SqlFragment) => stmt(name, s, "write");
const revision = (where: SqlFragment, tags: string[], editor: string) =>
  put(
    "revision.append",
    sql`INSERT INTO sp_memory_revisions(memory_id,version,title,body,canonical_name,aliases,tags_json,kind,lifecycle,occurred_start,occurred_end,mentioned_at,valid_from,valid_until,content_hash,privacy_state,edited_by,created_at)
 SELECT m.id,m.version,title,body,canonical_name,aliases,${JSON.stringify(tags)},kind,lifecycle,occurred_start,occurred_end,mentioned_at,valid_from,valid_until,content_hash,privacy_state,${editor},updated_at FROM sp_memories m WHERE ${where}`,
  );
export const enqueue = (where: SqlFragment, task = "sync") =>
  put(
    "queue." + task,
    sql`INSERT INTO sp_queue(task,target_type,target_id,generation)
 SELECT ${task},'memory',m.id,m.scope_generation FROM sp_memories m WHERE ${where} AND m.status='approved' AND ${clean} AND (EXISTS(SELECT 1 FROM sp_settings WHERE consent_at IS NOT NULL AND enabled=1) OR ${task}='ingest') ON CONFLICT(task,target_type,target_id) DO UPDATE SET state='pending',generation=excluded.generation,attempts=0,run_after=0`,
  );
const enqueueExtract = (d: SpiegelDeps, where: SqlFragment) => {
  if (d.config?.extract?.enabled === false) return [];
  const eligible = and(where, raw("m.origin NOT IN ('digest','dream','ai')"));
  if (d.config?.extract?.enabled) return [enqueue(eligible, "extract_facts")];
  return [
    put(
      "queue.extract_facts",
      sql`INSERT INTO sp_queue(task,target_type,target_id,generation)
 SELECT 'extract_facts','memory',m.id,m.scope_generation FROM sp_memories m WHERE ${eligible} AND m.status='approved' AND ${clean} AND EXISTS(SELECT 1 FROM sp_settings WHERE consent_at IS NOT NULL AND enabled=1 AND json_extract(config_json,'$.extract.enabled')=1) ON CONFLICT(task,target_type,target_id) DO UPDATE SET state='pending',generation=excluded.generation,attempts=0,run_after=0`,
    ),
  ];
};
/** Keeps the places of what a person asked for once and for all. They hold for the version they were read in. */
export const storeStanding = (
  where: SqlFragment,
  body: string,
  said: SaidStanding,
  by: "rules" | "model" = "rules",
) => {
  const places = placeStanding(body, said.quotes);
  return places.length
    ? [
        put(
          "standing.store",
          sql`INSERT OR IGNORE INTO sp_standing(memory_id,n,version,scope_key,said_at,kind,op,at,len,found_by) SELECT m.id,j.key+${by === "model" ? 100 : 0},m.version,m.scope_key,coalesce(m.mentioned_at,m.created_at),j.value->>'kind',j.value->>'op',j.value->>'at',j.value->>'len',${by} FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(places)}) j WHERE ${where}`,
        ),
      ]
    : [];
};
/** Whether a ledger that is off by default is on: by the host, or else in the stored configuration. */
export const ledgerOn = (d: SpiegelDeps, name: "values" | "topics") => {
  const own = d.config?.[name]?.enabled;
  return own === undefined
    ? sql`EXISTS(SELECT 1 FROM sp_settings WHERE id=1 AND json_extract(config_json,${"$." + name + ".enabled"})=1)`
    : raw(own ? "1" : "0");
};
/** Keeps the places of sentences by the words they are looked up with. */
const storeLedger = (
  d: SpiegelDeps,
  where: SqlFragment,
  body: string,
  name: "values" | "topics",
  rows: { text: string; terms: string[] }[],
) => {
  if (!rows.length || d.config?.[name]?.enabled === false) return [];
  const places = placeQuotes(body, rows).flatMap(({ at, len, terms }) =>
    terms.map((term) => ({ term, at, len })),
  );
  return places.length
    ? [
        put(
          "ledger.store",
          sql`INSERT OR IGNORE INTO sp_ledger(scope_key,kind,term,said_at,memory_id,version,at,len) SELECT m.scope_key,${name === "values" ? "value" : "topic"},j.value->>'term',coalesce(m.mentioned_at,m.created_at),m.id,m.version,j.value->>'at',j.value->>'len' FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(places)}) j WHERE ${where} AND ${ledgerOn(d, name)}`,
        ),
      ]
    : [];
};
export const storeValues = (
  d: SpiegelDeps,
  where: SqlFragment,
  body: string,
  said: Said,
) =>
  storeLedger(
    d,
    where,
    body,
    "values",
    said.values.map((text) => ({ text, terms: valueTerms(text) })),
  );
/** Each topic is also kept under no word, for a question about all of them. */
export const storeTopics = (
  d: SpiegelDeps,
  where: SqlFragment,
  body: string,
  said: Said,
) =>
  storeLedger(
    d,
    where,
    body,
    "topics",
    said.topics.map(({ text, terms }) => ({ text, terms: ["", ...terms] })),
  );
/** Everything read from a person's words in one text. */
const storeSaid = (
  d: SpiegelDeps,
  where: SqlFragment,
  body: string,
  said: Said,
) => [
  ...storeStanding(where, body, said),
  ...storeValues(d, where, body, said),
  ...storeTopics(d, where, body, said),
];
/** The rules left sentences open, and the owner lets a model read them. */
const enqueueStanding = (
  d: SpiegelDeps,
  where: SqlFragment,
  said: SaidStanding,
) =>
  !said.open || d.config?.standing?.model === false
    ? []
    : [
        put(
          "queue.standing",
          sql`INSERT INTO sp_queue(task,target_type,target_id,generation) SELECT 'standing','memory',m.id,m.scope_generation FROM sp_memories m WHERE ${where} AND m.status='approved' AND ${clean} AND EXISTS(SELECT 1 FROM sp_settings WHERE consent_at IS NOT NULL AND enabled=1 AND ai_enabled=1 AND ${d.config?.standing?.model ? raw("1") : raw("json_extract(config_json,'$.standing.model')=1")}) ON CONFLICT(task,target_type,target_id) DO UPDATE SET state='pending',generation=excluded.generation,attempts=0,run_after=0`,
        ),
      ];
/** A rule or preference is delivered whole, so its sentences are not kept a second time. */
export const mergeSaid = (texts: string[], kind: string): Said => {
  const each = texts.map(readSaid),
    whole = directs(kind);
  return {
    quotes: whole ? [] : each.flatMap((x) => x.quotes),
    open: !whole && each.some((x) => x.open),
    values: each.flatMap((x) => x.values),
    topics: each.flatMap((x) => x.topics),
  };
};
/** Index plain agent reports and Hindsight documents as values only. Their words
 * cannot create standing instructions or a user's timeline. Use the same rule
 * on insert, edit and background re-indexing, including a pending review. */
export function withReportedValues(
  said: Said,
  m: { origin: string; kind: string; body: string; source_ref?: string | null },
  type?: string | null,
): Said {
  return (m.origin === "agent" || m.origin === "source") &&
    ((!m.source_ref && m.origin === "agent") || type === "hindsight") &&
    ["decision", "fact", "observation"].includes(m.kind)
    ? { ...said, values: readSaid(m.body).values }
    : said;
}
/** Check the logical page key inside the write transaction. Two proposals can
 * both be valid when drafted. Only one may publish against a given page. */
function otherPage(
  scope: string,
  path: string,
  time: number,
  exclude: number[] = [],
): SqlFragment {
  return sql`EXISTS(SELECT 1 FROM sp_memory_sources s JOIN sp_memories w ON w.id=s.memory_id WHERE s.source_type='wiki' AND s.source_ref=${path} AND w.scope_key=${scope} AND w.source_ref=s.source_ref AND w.status='approved' AND w.authority='stated' AND w.lifecycle IN ('current','open_question') AND w.privacy_state<>'held' AND (w.expires_at IS NULL OR w.expires_at>${time}) AND (w.valid_until IS NULL OR w.valid_until>${time}) ${exclude.length ? sql`AND w.id NOT IN ${ids(exclude)}` : raw("")})`;
}
/** A named bank document has one current record per scope. Check when
 * writing, including approval of a draft submitted before a competing write.
 * Older automatic versions can still be 'current' underneath a later edit. */
function otherBankDocument(
  d: SpiegelDeps,
  scope: string,
  ref: string,
  time: number,
  exclude: number[],
): SqlFragment {
  return sql`EXISTS(SELECT 1 FROM sp_memory_sources src JOIN sp_memories doc ON doc.id=src.memory_id WHERE src.source_type='hindsight' AND src.source_ref=${ref} AND doc.scope_key=${scope} AND doc.source_ref=src.source_ref AND doc.origin NOT IN ('digest','dream','ai') AND doc.status='approved' AND doc.lifecycle='current' AND doc.privacy_state<>'held' AND (doc.expires_at IS NULL OR doc.expires_at>${time}) AND (doc.valid_until IS NULL OR doc.valid_until>${time}) ${exclude.length ? sql`AND doc.id NOT IN ${ids(exclude)}` : raw("")} AND NOT ${covered(d, "doc", time)})`;
}
const MARK = /^\[m\d+ v\d+\] /gm;
export const audit = (actor: string, action: string, target: unknown = "") =>
  put(
    "audit." + action,
    sql`INSERT INTO sp_audit_log(actor_ref,action,target) VALUES(${actor},${action},${String(target)})`,
  );
function prepare(
  d: SpiegelDeps,
  t: PrivacyTerms | null,
  i: (RetainInput | RevisePatch) & {
    stored?: string[];
    preserveMarkdown?: boolean;
  },
  generated = false,
  /** Imported documents may say they are out of date; a new note about a change is not itself out of date. */
  imported = false,
) {
  const parts = [
    i.title ?? "",
    i.body ?? "",
    i.canonicalName ?? "",
    ...(i.aliases ?? []),
    ...(i.tags ?? []),
  ];
  check(
    parts.every(
      (x, k) =>
        typeof x === "string" &&
        x.length <= (k === 1 && i.preserveMarkdown ? WIKI_LIMIT : 20000),
    ) &&
      !!i.body?.trim() &&
      (i.tags?.length ?? 0) <= 64 &&
      (i.aliases?.length ?? 0) <= 32,
  );
  const values = parts.map((s, k) => {
    const r = scrub(
      d.privacy,
      t,
      s,
      k === 1 && i.preserveMarkdown ? "markdown" : undefined,
    );
    // Digest and card lines start with a member reference, which is not a personal number.
    if (k !== 1 || !generated || r.state !== "held") return r;
    const bare = scrub(d.privacy, t, s.replace(MARK, ""));
    if (bare.state === "held") return r;
    return bare.state === "clean"
      ? { ...bare, text: s }
      : { ...r, state: bare.state };
  });
  // A source reference is shown with every recalled memory, so one that reaches a person holds the memory.
  const refs = [...(i.stored ?? [])];
  if ("source" in i && i.source) refs.push(i.source.ref);
  const exposed = refs.some(
    (r) => !t || redactSourceRef(r, t).state !== "clean",
  );
  const state =
    values.some((x) => x.state === "held") || exposed
      ? "held"
      : values.some((x) => x.state === "redacted")
        ? "redacted"
        : "clean";
  // Indentation and trailing spaces are significant in Markdown.
  const [title, body, name] = values.map((r, k) =>
    k === 1 && i.preserveMarkdown ? r.text : r.text.trim(),
  );
  const aliases = values
    .slice(3, 3 + (i.aliases?.length ?? 0))
    .filter((r) => r.state === "clean" && r.text.length <= 110)
    .map((r) => r.text);
  const tags = values
    .slice(3 + (i.aliases?.length ?? 0))
    .filter((r) => r.state === "clean")
    .map((r) => r.text);
  tags.forEach(tagParts);
  const kind = i.kind ?? "observation";
  check(
    [
      "rule",
      "denial",
      "decision",
      "exception",
      "observation",
      "handoff",
      "fact",
      "preference",
      "card",
      "digest",
    ].includes(kind),
  );
  check(name.length <= 110 && title.length <= 1024);
  const text = title + "\n" + body,
    lang = language(text);
  // A reader sees the header right above the text, so an instruction split across both is still one instruction.
  const header = ("contextHeader" in i && i.contextHeader) || "";
  const injection = hasMemoryInjection({
    title,
    body,
    canonical_name: name,
    aliases,
    tags,
    context_header: header,
  });
  const stamp = ms(i.mentionedAt);
  // A timestamp past tomorrow would win every later comparison of what is newer.
  check(stamp === null || stamp <= now(d) + 86400000);
  const intent =
    stamp !== null && !i.occurred ? parseTimeIntent(body, stamp) : null;
  const span = intent?.matched.length === 1 ? intent.window : null;
  const lifecycle =
    i.lifecycle ??
    (imported && i.body && i.body.length < 800 ? lifecycleOf(body) : "current");
  const fields = {
    title,
    body,
    kind,
    canonical_name: values[2].state === "clean" && name ? name : null,
    aliases: JSON.stringify(aliases),
    lang,
    privacy_state: state,
    lifecycle,
    occurred_start: ms(i.occurred?.start) ?? span?.from ?? null,
    occurred_end: ms(i.occurred?.end) ?? span?.to ?? null,
    mentioned_at: stamp,
    valid_from: ms(i.valid?.from),
    valid_until: ms(i.valid?.until),
  };
  check(
    fields.valid_until === null ||
      fields.valid_from === null ||
      fields.valid_until > fields.valid_from,
  );
  return { fields, tags, injection, state } as const;
}
/** A header is shown and indexed with its memory, so it passes the same privacy and injection checks. */
function headerOf(
  d: SpiegelDeps,
  terms: PrivacyTerms | null,
  header: string | null | undefined,
) {
  const r = header?.trim()
    ? scrub(
        d.privacy,
        terms,
        header
          .trim()
          .slice(0, 320)
          .replace(/[\uD800-\uDBFF]$/, ""),
      )
    : null;
  return r && r.state !== "held" && !detectInstructionInjection(r.text)
    ? r.text.trim() || null
    : null;
}
const storeHeader = (where: SqlFragment, header: string | null) =>
  header
    ? put(
        "context.store",
        sql`INSERT OR REPLACE INTO sp_memory_context(memory_id,context_header) SELECT m.id,${header} FROM sp_memories m WHERE ${where}`,
      )
    : put(
        "context.clear",
        sql`DELETE FROM sp_memory_context WHERE memory_id IN (SELECT m.id FROM sp_memories m WHERE ${where})`,
      );
export function indexStatements(
  d: SpiegelDeps,
  terms: PrivacyTerms | null,
  where: SqlFragment,
  m: Pick<
    MemoryView,
    "body" | "title" | "lang" | "kind" | "canonical_name" | "lifecycle"
  > & {
    aliases: string;
    context_header?: string | null;
    authority?: MemoryView["authority"];
  },
  tags: string[],
  labels: RetainInput["labels"] = [],
  llm: string[] = [],
) {
  const text = m.title + "\n" + m.body,
    given = namesOf(text),
    safe = (n: string) =>
      !!n &&
      !hasRedactionLabel(n) &&
      scrub(d.privacy, terms, n).state === "clean";
  // Only header parts the memory's own text lacks; dates are indexed as times, not words.
  const extra = (headerOf(d, terms, m.context_header) ?? "")
    .split(" | ")
    .filter(
      (s) =>
        s &&
        !/^\d{4}-\d{2}-\d{2}$/.test(s) &&
        !text.toLowerCase().includes(s.toLowerCase()),
    )
    .join("\n");
  const observedNames =
    m.authority === "observed"
      ? unique([
          m.canonical_name ?? "",
          ...(JSON.parse(m.aliases) as string[]),
        ]).filter(safe)
      : [];
  const canonical =
      m.authority === "observed"
        ? []
        : [m.canonical_name || given.canonical].filter(safe),
    aliases =
      m.authority === "observed"
        ? []
        : unique([...JSON.parse(m.aliases), ...given.aliases]).filter(safe);
  const names = identifiers(text).filter(safe);
  const identTokensList = identTokens([
    ...canonical,
    ...canonical,
    ...canonical,
    ...aliases,
    ...aliases,
    ...names,
    ...observedNames,
    ...identifiers(extra).filter(safe),
  ]);
  const ident = identTokensList.join(" ");
  const own = bodyTokens(text, m.lang ?? undefined),
    body = extra ? [...bodyTokens(extra, m.lang ?? undefined), ...own] : own;
  const tokenCount = identTokensList.length + body.length;
  const items = new Map<string, unknown>();
  function add(tag: string, role = "value", origin = "system") {
    if (hasRedactionLabel(tag)) return;
    if (!normTag(tag.slice(tag.indexOf(":") + 1))) return;
    const { key, norm, display } = tagParts(tag),
      id = key + ":" + norm;
    if (!items.has(id) && norm.length > 0)
      items.set(id, [
        key,
        norm,
        display,
        norm.slice(0, 2),
        norm.length,
        +fuzzyWord(norm),
        role,
        origin,
      ]);
  }
  canonical.forEach((n) => add("name:" + n, "canonical"));
  aliases.forEach((n) => add("name:" + n, "alias"));
  add("state:" + m.lifecycle);
  add("kind:" + m.kind);
  add("lang:" + (m.lang ?? "und"));
  tags.forEach((v) => add(v, "value", "user"));
  for (const tag of llm)
    if (scrub(d.privacy, terms, tag).state === "clean")
      add(tag, "value", "llm");
  for (const tag of extractRules(text, labels))
    if (scrub(d.privacy, terms, tag).state === "clean")
      add(tag, "value", "rule");
  // Body identifiers stay in ident_tokens and entities; fallback name tags come from subjectNames().
  if (labels.some((l) => l.key === "name" && l.tag) && !canonical.length)
    for (const n of subjectNames(text).filter(safe))
      add("name:" + n, "alias", "rule");
  const data = JSON.stringify([...items.values()]);
  const counts = new Map<string, number>();
  for (const t of own)
    if (t.length >= 4 && !/^\d+$/.test(t))
      counts.set(t, (counts.get(t) ?? 0) + 1);
  const words = queryTerms(
    [...counts.keys()]
      .sort((a, b) => counts.get(b)! - counts.get(a)! || b.length - a.length)
      .slice(0, 24)
      .join(" "),
  ).body.slice(0, 8);
  const entities = unique(
    [...canonical, ...names.slice(0, 8), ...words].map(normTag),
  )
    .filter((x) => x.length > 1 && scrub(d.privacy, terms, x).state === "clean")
    .slice(0, 16);
  const valid = and(where, raw("m.status='approved'"), clean);
  const tris = [...(items.values() as IterableIterator<string[]>)].flatMap(
    (x) => (x[5] ? trigrams(x[1]).map((t) => [x[0], x[1], t]) : []),
  );
  const result = [
    put(
      "fts.store",
      sql`INSERT OR REPLACE INTO sp_memory_fts(rowid,ident_tokens,body_tokens) SELECT m.id,${ident},${body.join(" ")} FROM sp_memories m WHERE ${valid}`,
    ),
    // Delete then insert so AFTER DELETE and AFTER INSERT triggers both run without recursive triggers.
    put(
      "stats.clear",
      sql`DELETE FROM sp_memory_stats WHERE memory_id IN (SELECT m.id FROM sp_memories m WHERE ${where})`,
    ),
    put(
      "stats.store",
      sql`INSERT INTO sp_memory_stats(memory_id,scope_key,source_key,tokens) SELECT m.id,m.scope_key,coalesce(m.source_ref,'#'||m.id),${tokenCount} FROM sp_memories m WHERE ${valid}`,
    ),
    put(
      "vocab.store",
      sql`INSERT OR IGNORE INTO sp_tag_vocab(scope_key,key,norm,display,prefix2,len,fuzzy) SELECT m.scope_key,j.value->>0,j.value->>1,j.value->>2,j.value->>3,j.value->>4,j.value->>5 FROM sp_memories m CROSS JOIN json_each(${data}) j WHERE ${valid}`,
    ),
    put(
      "tags.store",
      sql`INSERT OR IGNORE INTO sp_memory_tags(memory_id,vocab_id,role,origin) SELECT m.id,v.id,j.value->>6,j.value->>7 FROM sp_memories m CROSS JOIN json_each(${data}) j CROSS JOIN sp_tag_vocab v ON v.scope_key=m.scope_key AND v.key=j.value->>0 AND v.norm=j.value->>1 WHERE ${valid}`,
    ),
    put(
      "entity.store",
      sql`INSERT OR IGNORE INTO sp_entities(scope_key,norm,display) SELECT m.scope_key,j.value,j.value FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(entities)}) j WHERE ${valid}`,
    ),
    put(
      "mentions.store",
      sql`INSERT OR IGNORE INTO sp_entity_mentions(entity_id,memory_id) SELECT e.id,m.id FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(entities)}) j CROSS JOIN sp_entities e ON e.scope_key=m.scope_key AND e.norm=j.value WHERE ${valid}`,
    ),
  ];
  for (let i = 0; i < tris.length; i += 350)
    result.push(
      put(
        "trigrams.store",
        sql`INSERT OR IGNORE INTO sp_tag_trigrams(tri,vocab_id) SELECT j.value->>2,v.id FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(tris.slice(i, i + 350))}) j CROSS JOIN sp_tag_vocab v ON v.scope_key=m.scope_key AND v.key=j.value->>0 AND v.norm=j.value->>1 WHERE ${valid}`,
      ),
    );
  // This table names no writer, so a row here would outlive an undo. Until a person confirms it, the name finds its own memory only.
  if (canonical.length && aliases.length && m.authority !== "observed")
    result.push(
      put(
        "aliases.store",
        sql`INSERT OR IGNORE INTO sp_entity_aliases(entity_id,norm) SELECT e.id,j.value FROM sp_memories m CROSS JOIN sp_entities e ON e.scope_key=m.scope_key AND e.norm=${normTag(canonical[0])} CROSS JOIN json_each(${JSON.stringify(aliases.map(normTag))}) j WHERE ${valid}`,
      ),
    );
  return result;
}
type Target = [id: number, version: number | null];
function targets(
  list: RetainInput["supersedes"] = [],
  versions?: Record<string, number>,
): Target[] {
  const out = list.map((x): Target => {
    if (typeof x === "number") {
      const v = versions?.[String(x)];
      return [x, v === undefined ? null : v];
    }
    return [x?.id, x?.version];
  });
  check(
    out.length <= 64 &&
      out.every(
        ([id, v]) =>
          Number.isSafeInteger(id) &&
          (v === null || (Number.isSafeInteger(v) && v > 0)),
      ),
  );
  return out;
}
/** A memory to replace that already has a successor, or that changed since the writer read it. */
const outdated = (
  d: SpiegelDeps,
  p: Principal,
  key: string,
  list: Target[],
  mode: "visible" | "manage",
) =>
  sql`EXISTS(SELECT 1 FROM json_each(${JSON.stringify(list)}) j CROSS JOIN sp_memories b ON b.id=j.value->>0 WHERE b.scope_key=${key} AND b.status='approved' AND (b.superseded_by IS NOT NULL OR b.lifecycle='superseded' OR b.version<>j.value->>1 OR ${covered(d, "b", now(d))}) AND ${visible(d, p, "b", mode, now(d), null)})`;
export const closeSuperseded = (
  where: SqlFragment,
  time: number,
  edgeGuard: SqlFragment = raw("1"),
) =>
  put(
    "supersedes.close",
    sql`UPDATE sp_memories AS b SET lifecycle=iif(m.valid_from>${time},b.lifecycle,'superseded'),valid_until=min(coalesce(b.valid_until,m.valid_from,${time}),coalesce(m.valid_from,${time})),superseded_by=m.id,updated_at=${time},scope_generation=b.scope_generation+1 FROM sp_memories m JOIN sp_edges e ON e.src_id=m.id WHERE ${where} AND e.relation='supersedes' AND e.state='accepted' AND (e.src_version IS NULL OR e.src_version=m.version) AND (e.dst_version IS NULL OR e.dst_version=b.version) AND (${edgeGuard}) AND b.id=e.dst_id AND b.status='approved' AND b.superseded_by IS NULL AND b.lifecycle<>'superseded' AND m.scope_key=b.scope_key RETURNING id`,
  );
/** A writer who may not manage the old memory requests replacement; a person decides alongside that new row. */
function proposeSuccessor(
  d: SpiegelDeps,
  p: Principal,
  where: SqlFragment,
  previous: number[],
) {
  check(previous.length <= 64 && previous.every(Number.isSafeInteger));
  if (!previous.length) return [];
  return [
    put(
      "supersedes.propose",
      sql`INSERT OR IGNORE INTO sp_edges(src_id,dst_id,relation,origin,state,src_version,dst_version) SELECT m.id,b.id,'supersedes','agent','proposed',m.version,b.version FROM sp_memories m CROSS JOIN sp_memories b ON b.scope_key=m.scope_key AND b.id<>m.id WHERE ${where} AND b.id IN ${ids(previous)} AND b.status='approved' AND b.lifecycle<>'superseded' AND ${visible(d, p, "b")} RETURNING dst_id`,
    ),
  ];
}
/** An unconfirmed write hides what it names and closes nothing: it joins the chain of each memory it named. */
function hide(
  d: SpiegelDeps,
  p: Principal,
  where: SqlFragment,
  previous: number[],
) {
  check(previous.length <= 64 && previous.every(Number.isSafeInteger));
  if (!previous.length) return [];
  const named = sql`${where} AND b.id IN ${ids(previous)} AND b.scope_key=m.scope_key AND b.id<m.id AND b.status='approved' AND b.pinned=0 AND b.lifecycle<>'superseded' AND ${visible(d, p, "b")}`;
  return [
    put(
      "covers.first",
      sql`INSERT INTO sp_covers(memory_id,chain) SELECT b.id,b.id FROM sp_memories m CROSS JOIN sp_memories b WHERE ${named} AND NOT EXISTS(SELECT 1 FROM sp_covers c WHERE c.memory_id=b.id)`,
    ),
    put(
      "covers.add",
      sql`INSERT OR IGNORE INTO sp_covers(memory_id,chain,replaced) SELECT m.id,c.chain,b.id FROM sp_memories m CROSS JOIN sp_memories b CROSS JOIN sp_covers c WHERE c.memory_id=b.id AND ${named} RETURNING replaced id`,
    ),
  ];
}
/** Once a person stands behind one member of a chain, the others end for good. */
const settle = (where: SqlFragment, id: number, time: number) =>
  put(
    "covers.close",
    sql`UPDATE sp_memories SET lifecycle='superseded',valid_until=min(coalesce(valid_until,${time}),${time}),superseded_by=${id},updated_at=${time},scope_generation=scope_generation+1 WHERE id<>${id} AND superseded_by IS NULL AND status='approved' AND id IN (SELECT c.memory_id FROM sp_covers mine CROSS JOIN sp_covers c WHERE mine.memory_id=${id} AND c.chain=mine.chain) AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${where})`,
  );
/** The write named a locked memory. Both stay, and the link shows a person the disagreement. */
const clash = (
  d: SpiegelDeps,
  p: Principal,
  where: SqlFragment,
  previous: number[],
) =>
  put(
    "supersedes.locked",
    sql`INSERT OR IGNORE INTO sp_edges(src_id,dst_id,relation,origin,state,src_version,dst_version) SELECT m.id,b.id,'contradicts','agent','accepted',m.version,b.version FROM sp_memories m CROSS JOIN sp_memories b ON b.scope_key=m.scope_key AND b.id<>m.id WHERE ${where} AND b.id IN ${ids(previous)} AND b.pinned=1 AND b.status='approved' AND ${visible(d, p, "b")}`,
  );
function successor(
  d: SpiegelDeps,
  p: Principal,
  where: SqlFragment,
  previous: number[],
  time: number,
) {
  check(previous.length <= 64 && previous.every(Number.isSafeInteger));
  if (!previous.length) return [];
  return [
    // Only memories the writer may manage can be closed; other IDs are ignored.
    put(
      "supersedes.link",
      sql`INSERT INTO sp_edges(src_id,dst_id,relation,src_version,dst_version,decided_by,decided_at) SELECT m.id,b.id,'supersedes',m.version,b.version,${p.ref},${time} FROM sp_memories m CROSS JOIN sp_memories b ON b.scope_key=m.scope_key AND b.id<>m.id WHERE ${where} AND m.status='approved' AND b.status='approved' AND b.lifecycle<>'superseded' AND b.id IN ${ids(previous)} AND ${visible(d, p, "b", "manage")} ON CONFLICT(src_id,dst_id,relation) DO UPDATE SET state='accepted',src_version=excluded.src_version,dst_version=excluded.dst_version,decided_by=excluded.decided_by,decided_at=excluded.decided_at RETURNING dst_id,state`,
    ),
    closeSuperseded(
      where,
      time,
      sql`e.dst_id IN ${ids(previous)} AND e.decided_by=${p.ref} AND e.decided_at=${time}`,
    ),
  ];
}
export interface RetainInternal {
  /** Names the entries one job stored, so one call can take all of them back. */
  run?: string;
  /** Who wrote the text, when a system job stores it on their behalf. */
  author?: string | null;
  forceAuthority?: Authority;
  origin?: MemoryOrigin;
  fingerprint?: string;
  members?: Row[];
  forceHeld?: boolean;
  forceInternal?: boolean;
  forceOwnerRef?: string | null;
  requireScopeMatch?: boolean;
  requireAutoApprove?: boolean;
  actorIndependentKey?: boolean;
  extraGuard?: SqlFragment;
  /** What a person said in this text, found where the speakers were still known. */
  said?: Said;
  extraStatements?: (fresh: SqlFragment) => Statement[];
  afterReceipt?: (fresh: SqlFragment, existing: SqlFragment) => Statement[];
  onAfterResults?: (results: BatchResult[]) => void;
  /** Where the text sits in a conversation, so recall can show it with its request and its outcome. */
  exchange?: Pick<ExchangeUnit, "exchange" | "piece" | "part"> & {
    turn: number;
    /** Names the conversation. Defaults to the source in its scope. */
    thread?: string;
  };
}
export function store(d: SpiegelDeps) {
  const db = d.db;
  async function row(
    p: Principal,
    id: number,
    mode: "visible" | "listed" | "manage" = "visible",
  ) {
    return (
      await read<Row>(
        db,
        stmt(
          "memory." + mode,
          sql`SELECT ${columns}${mode === "visible" ? raw("") : sql`,${coveredBy(d, "m", now(d))} covered_by`} FROM sp_memories m WHERE m.id=${id} AND ${visible(d, p, "m", mode)} LIMIT 1`,
          mode === "manage" ? "review" : "visible",
        ),
      )
    )[0];
  }
  /** Whether this document was first stored before exchanges were recorded, when long texts were cut differently. */
  async function storedBefore(
    p: Principal,
    i: RetainInput,
    derived?: RetainInternal,
  ) {
    if (!i.source && !i.idempotencyKey) return false;
    const key = (await d.scope.writable(p, i.scope, i)).forceScope ?? i.scope;
    const fps = i.idempotencyKey
      ? await Promise.all(
          [
            i.idempotencyKey,
            // Any of its chunks may have been forgotten since, the first one too.
            ...splitAsBefore(i.body).map((_, n) => i.idempotencyKey + ":" + n),
          ].map((k) =>
            hash(
              JSON.stringify(
                derived?.actorIndependentKey ? [key, k] : [key, p.ref, k],
              ),
            ),
          ),
        )
      : [];
    const early = raw(
      "m.created_at<(SELECT applied_at FROM sp_migrations WHERE name='0016_exchanges')",
    );
    return !!(
      await read(
        db,
        stmt(
          "memory.stored_before",
          i.idempotencyKey
            ? sql`SELECT 1 n FROM sp_memories m WHERE m.source_fingerprint IN (SELECT value FROM json_each(${JSON.stringify(fps)})) AND ${early} LIMIT 1`
            : sql`SELECT 1 n FROM sp_memories m WHERE m.scope_key=${key} AND m.source_ref=${i.source!.ref} AND ${early} LIMIT 1`,
          "review",
        ),
      )
    ).length;
  }
  async function retain(
    p: Principal,
    i: RetainInput,
    derived?: RetainInternal,
  ): Promise<RetainResult> {
    check(
      typeof i.scope === "string" &&
        i.scope.length > 0 &&
        i.scope.length <= 64 &&
        !i.scope.startsWith("!") &&
        typeof i.body === "string" &&
        (i.contextHeader === undefined ||
          typeof i.contextHeader === "string") &&
        (!i.source || (typeof i.source.ref === "string" && !!i.source.ref)),
    );
    const paragraphs = i.chunk === "paragraph";
    if (
      (paragraphs && i.body.length > 800) ||
      (i.chunk === "auto" && weigh(i.body) > 1200)
    ) {
      const turns = transcriptTurns(i.body);
      let units = turns && splitExchanges(turns, { join: "" }),
        chunks = units
          ? units.map((u) => u.text)
          : paragraphs
            ? splitSections(i.body)
            : splitSession(i.body);
      const older = paragraphs ? undefined : splitAsBefore(i.body);
      if (
        older &&
        (older.length !== chunks.length ||
          older.some((x, k) => x !== chunks[k])) &&
        (await storedBefore(p, i, derived))
      ) {
        if (older.length === 1)
          return retain(p, { ...i, chunk: "none" }, derived);
        units = null;
        chunks = older;
      }
      const ref = i.source?.ref ?? crypto.randomUUID();
      const headers = chunkHeaders(
        chunks,
        i.contextHeader?.trim() ||
          extractContextHeader(
            i.body,
            i.title,
            i.source?.ref,
            ms(i.mentionedAt),
          ),
      );
      const run = derived?.run ?? "document:" + crypto.randomUUID();
      let out: RetainResult | undefined;
      for (const [idx, body] of chunks.entries()) {
        if (!body.trim()) continue;
        const x = await retain(
          p,
          {
            ...i,
            // The first stored chunk replaces the old memory; the others would find it already replaced.
            supersedes: out ? undefined : i.supersedes,
            chunk: "none",
            body,
            contextHeader: headers[idx] ?? undefined,
            source: { ...i.source, ref, seq: idx },
            idempotencyKey: i.idempotencyKey
              ? i.idempotencyKey + ":" + idx
              : undefined,
          },
          {
            ...derived,
            run,
            ...(units
              ? { exchange: { ...units[idx], turn: units[idx].startSeq } }
              : {}),
          },
        );
        if (!out) out = x;
        else {
          out.created += x.created;
          out.unchanged += x.unchanged;
          out.memories.push(...x.memories);
          out.injection_review ||= x.injection_review;
        }
      }
      check(out);
      return out;
    }
    const decision = await d.scope.writable(p, i.scope, i);
    check(decision.allowed, "FORBIDDEN");
    const key = decision.forceScope ?? i.scope;
    check(
      typeof key === "string" &&
        key.length > 0 &&
        key.length <= 64 &&
        !key.startsWith("!"),
      "FORBIDDEN",
    );
    if (derived?.requireScopeMatch) check(key === i.scope, "FORBIDDEN");
    const time = now(d),
      terms = await safeTerms(d.privacy);
    const isDerived = !!(derived?.origin && derived?.members);
    // An agent that cites a page without saying so is still citing a page.
    const source =
      i.source &&
      !i.source.type &&
      (p.kind === "agent" || derived?.requireAutoApprove) &&
      /^https?:/i.test(i.source.ref)
        ? { ...i.source, type: "web" }
        : i.source;
    const rawHeader =
      i.contextHeader ||
      (typeof i.body === "string"
        ? extractContextHeader(i.body, i.title, source?.ref, ms(i.mentionedAt))
        : null) ||
      "";
    const prepared = prepare(
      d,
      terms,
      {
        ...i,
        contextHeader: rawHeader || undefined,
        preserveMarkdown: source?.type === "wiki",
      },
      derived?.origin === "digest" || derived?.origin === "dream",
      p.kind !== "agent" && !!i.source && i.source.type !== "session",
    );
    const { fields: f, tags } = prepared,
      replaced = targets(i.supersedes),
      replaceIds = replaced.map((x) => x[0]);
    let state = prepared.state;
    if (derived?.forceHeld) {
      state = "held";
      f.privacy_state = "held";
    }
    const header =
      state === "held"
        ? null
        : headerOf(
            d,
            terms,
            i.contextHeader ||
              extractContextHeader(
                f.body,
                f.title,
                source?.ref,
                f.mentioned_at,
              ),
          );
    const injection =
      prepared.injection ||
      (!!header &&
        hasMemoryInjection({
          title: f.title,
          body: f.body,
          canonical_name: f.canonical_name,
          aliases: JSON.parse(f.aliases),
          tags,
          context_header: header,
        }));
    // Nobody stands behind these yet: an agent's own write, or one a job makes for somebody.
    const job = !!derived?.requireAutoApprove,
      unattended =
        !injection &&
        state !== "held" &&
        (!isDerived || job) &&
        i.status !== "proposed" &&
        (decision.status === "approved"
          ? job
          : decision.autoApproveEligible === true),
      auto = unattended && !(await waits(d, key));
    const status: MemoryStatus = auto
      ? "approved"
      : job ||
          injection ||
          // A held memory stays hidden, so it cannot replace one that people read.
          (state === "held" &&
            (!i.confirmPrivacy || !terms || replaced.length > 0)) ||
          isDerived ||
          i.status === "proposed"
        ? "proposed"
        : decision.status;
    const observed =
      auto || (derived?.forceAuthority === "observed" && status === "approved");
    const outside = status === "approved" && fromOutside(source?.type),
      locked =
        observed &&
        replaceIds.length > 0 &&
        (
          await read(
            db,
            stmt(
              "supersedes.pinned",
              sql`SELECT 1 n FROM sp_memories m WHERE m.id IN ${ids(replaceIds)} AND m.scope_key=${key} AND m.pinned=1 AND m.status='approved' AND m.lifecycle<>'superseded' LIMIT 1`,
              "review",
            ),
          )
        ).length > 0,
      // Kept as a note: it directs nobody and replaces nothing, and the writer hears which memories stayed.
      inert = outside || locked;
    if (inert && directs(f.kind)) f.kind = "observation";
    if (outside) f.aliases = "[]";
    const author = derived?.author === undefined ? p.ref : derived.author;
    const content = await hash(JSON.stringify([f, tags]));
    let fp =
      derived?.fingerprint ??
      (await hash(
        JSON.stringify(
          derived?.actorIndependentKey
            ? [
                key,
                i.idempotencyKey ??
                  (i.source ? [i.source, content] : crypto.randomUUID()),
              ]
            : [
                key,
                p.ref,
                i.idempotencyKey ??
                  (i.source ? [i.source, content] : crypto.randomUUID()),
              ],
        ),
      ));
    if (!derived?.fingerprint && !i.idempotencyKey && i.source) {
      for (let hop = 0; hop < 3; hop++) {
        const [prior] = await read<{
          id: number;
          status: MemoryStatus;
          lifecycle: string;
        }>(
          db,
          stmt(
            "memory.fp_prior",
            sql`SELECT id,status,lifecycle FROM sp_memories WHERE source_fingerprint=${fp} AND scope_key=${key} LIMIT 1`,
          ),
        );
        if (
          !prior ||
          (prior.lifecycle === "current" &&
            ["approved", "proposed"].includes(prior.status))
        )
          break;
        fp = await hash(
          JSON.stringify([
            fp,
            "after",
            hop === 0 && replaceIds.length ? replaceIds : prior.id,
            ...(hop > 0 ? [time, hop] : []),
          ]),
        );
      }
    }
    const isInternal =
        derived?.forceInternal !== undefined
          ? derived.forceInternal
          : internal(key),
      owner =
        derived?.forceOwnerRef !== undefined
          ? derived.forceOwnerRef
          : (decision.ownerRef ?? null);
    const origin =
      derived?.origin ??
      (p.kind === "agent" ? "agent" : source ? "source" : "user");
    const where = sql`m.source_fingerprint=${fp}`;
    const fields = Object.keys(f),
      values = Object.values(f);
    const marker = crypto.randomUUID();
    const pinned = isDerived
      ? sql`(SELECT count(*) FROM json_each(${JSON.stringify(derived!.members!.map((x) => [x.id, x.version]))}) j CROSS JOIN sp_memories b ON b.id=j.value->>0 AND b.version=j.value->>1 WHERE b.status='approved' AND b.scope_key=${key} AND (b.valid_until IS NULL OR b.valid_until>${time}) AND (b.valid_from IS NULL OR b.valid_from<=${time}))=${derived!.members!.length}`
      : raw("1");
    const scopeGuard = derived?.requireScopeMatch
      ? sql` AND NOT EXISTS(SELECT 1 FROM sp_scopes sc WHERE sc.scope_key=${key} AND (sc.is_internal<>${+isInternal} OR (${owner !== null ? sql`sc.owner_ref IS NOT ${owner}` : raw("0")})))`
      : raw("");
    const extraGuard = derived?.extraGuard
      ? sql` AND (${derived.extraGuard})`
      : raw("");
    const autoApproveGuard = auto
      ? sql` AND NOT ${asksFirst(d, key)}`
      : raw("");
    const stale = replaced.length
      ? outdated(
          d,
          p,
          key,
          replaced,
          status === "approved" && !observed ? "manage" : "visible",
        )
      : null;
    const pageGuard =
      source?.type === "wiki" && status === "approved" && !observed
        ? sql` AND NOT ${otherPage(key, source.ref, time)}`
        : source?.type === "hindsight" && !isDerived && status === "approved"
          ? sql` AND NOT ${otherBankDocument(d, key, source.ref, time, replaceIds)}`
          : raw("");
    const insert = sql`INSERT OR IGNORE INTO sp_memories(sync_error,scope_key,is_internal,owner_ref,origin,authority,status,content_hash,source_fingerprint,source_ref,source_seq,proposed_by,approved_by,approved_at,created_at,updated_at,${raw(fields.join(","))})
 SELECT ${marker},${key},${+isInternal},coalesce((SELECT owner_ref FROM sp_scopes WHERE scope_key=${key}),${owner}),${origin},${status === "proposed" ? "candidate" : observed ? "observed" : "stated"},${status},${content},${fp},${source?.ref ?? null},${source?.seq ?? null},${author ?? p.ref},${status === "approved" ? p.ref : null},${status === "approved" ? time : null},${time},${time},${raw(fields.map(() => "?").join(","), ...values)}
 WHERE ${pinned}${scopeGuard}${extraGuard}${autoApproveGuard}${pageGuard}${stale ? sql` AND NOT ${stale}` : raw("")} AND NOT EXISTS(SELECT 1 FROM sp_principals WHERE ref IN (${p.ref},${author ?? p.ref}) AND state='suspended') AND NOT EXISTS(SELECT 1 FROM sp_dismissed WHERE fingerprint=${fp}) AND NOT EXISTS(SELECT 1 FROM sp_memories WHERE source_fingerprint=${fp}) RETURNING id,version,status,scope_key scope`;
    const fresh = and(where, sql`m.sync_error=${marker}`);
    const ss = [
      put(
        "scope.create",
        sql`INSERT OR IGNORE INTO sp_scopes(scope_key,kind,is_internal,owner_ref) VALUES(${key},${key === "space" ? "space" : key.startsWith("user:") || key.startsWith("personal-") ? "personal" : key.startsWith("agent:") || key.startsWith("bot-") ? "agent" : isInternal ? "project_internal" : "project"},${+isInternal},${owner})`,
      ),
      put("memory.insert", insert),
      revision(fresh, tags, p.ref),
      ...(header ? [storeHeader(fresh, header)] : []),
    ];
    if (source)
      ss.push(
        put(
          "source.attach",
          sql`INSERT INTO sp_memory_sources(memory_id,source_type,source_ref,source_version,visibility_key,cited) SELECT m.id,${source.type ?? "document"},${source.ref},${source.version ?? null},${source.visibilityKey ?? null},1 FROM sp_memories m WHERE ${fresh}`,
        ),
      );
    if (source && derived?.exchange) {
      const { exchange, turn, piece, part } = derived.exchange,
        thread =
          derived.exchange.thread ??
          JSON.stringify([key, source.type ?? "document", source.ref]);
      ss.push(
        put(
          "exchange.store",
          sql`INSERT OR IGNORE INTO sp_memory_exchange(memory_id,thread,exchange,turn,piece,part) SELECT m.id,${thread},${exchange},${turn},${piece},${part} FROM sp_memories m WHERE ${fresh} AND m.source_ref IS NOT NULL`,
        ),
      );
    }
    if (derived?.members) {
      const members = derived.members.map((x) => [x.id, x.version]);
      ss.push(
        put(
          "digest.pin",
          sql`INSERT INTO sp_digest_members(digest_id,memory_id,memory_version) SELECT m.id,j.value->>0,j.value->>1 FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(members)}) j WHERE ${fresh}`,
        ),
        put(
          "digest.sources",
          sql`INSERT OR IGNORE INTO sp_memory_sources(memory_id,source_type,source_ref,source_version,visibility_key) SELECT m.id,s.source_type,s.source_ref,s.source_version,s.visibility_key FROM sp_memories m CROSS JOIN sp_memory_sources s WHERE ${fresh} AND s.memory_id IN ${ids(members.map((x) => x[0]))}`,
        ),
      );
    }
    // An injected or held text asks for nothing, and only a person's own words count as their wish.
    const said =
      injection || state === "held" || inert
        ? null
        : (derived?.said ??
          (derived && !derived.exchange?.thread
            ? isDerived
              ? null
              : mergeSaid([], f.kind)
            : mergeSaid(
                personText({
                  ...f,
                  ...derived?.exchange,
                  origin,
                  authority: observed ? "observed" : "stated",
                  source_ref: source?.ref ?? null,
                }),
                f.kind,
              )));
    if (said) {
      const record =
        isDerived || derived?.exchange
          ? said
          : withReportedValues(
              said,
              { ...f, origin, source_ref: source?.ref },
              source?.type,
            );
      ss.push(...storeSaid(d, fresh, f.body, record));
    }
    if (derived?.extraStatements) ss.push(...derived.extraStatements(fresh));
    if (observed)
      ss.push(
        put(
          "commit.add",
          sql`INSERT INTO sp_commits(target_type,target_id,version,scope_key,actor_ref,run,created_at) SELECT 'memory',m.id,m.version,m.scope_key,m.proposed_by,${derived?.run ?? null},${time} FROM sp_memories m WHERE ${fresh}`,
        ),
      );
    const closing = ss.length;
    if (status === "approved" && state !== "held") {
      ss.push(
        ...(inert
          ? locked
            ? [clash(d, p, fresh, replaceIds)]
            : []
          : observed
            ? hide(d, p, fresh, replaceIds)
            : successor(d, p, fresh, replaceIds, time)),
        ...indexStatements(
          d,
          terms,
          fresh,
          {
            ...f,
            context_header: header,
            authority: observed ? "observed" : "stated",
          },
          tags,
          i.labels,
        ),
        enqueue(fresh),
        ...(said ? enqueueStanding(d, fresh, said) : []),
      );
      if (!isDerived && origin !== "ai" && i.extractFacts !== false) {
        if (i.extractFacts === true || d.config?.extract?.enabled)
          ss.push(enqueue(fresh, "extract_facts"));
        else
          ss.push(
            put(
              "queue.extract_facts",
              sql`INSERT INTO sp_queue(task,target_type,target_id,generation)
 SELECT 'extract_facts','memory',m.id,m.scope_generation FROM sp_memories m WHERE ${fresh} AND m.status='approved' AND ${clean} AND EXISTS(SELECT 1 FROM sp_settings WHERE consent_at IS NOT NULL AND enabled=1 AND json_extract(config_json,'$.extract.enabled')=1) ON CONFLICT(task,target_type,target_id) DO UPDATE SET state='pending',generation=excluded.generation,attempts=0,run_after=0`,
            ),
          );
      }
    } else if (replaceIds.length)
      ss.push(...proposeSuccessor(d, p, fresh, replaceIds));
    const existing = and(where, sql`m.scope_key=${key}`);
    ss.push(
      put(
        "memory.finish",
        sql`UPDATE sp_memories AS m SET sync_error=NULL WHERE ${fresh}`,
      ),
      stmt(
        "memory.receipt",
        sql`SELECT id,version,status,scope_key scope,lifecycle,(SELECT r.content_hash FROM sp_memory_revisions r WHERE r.memory_id=m.id AND r.version=1) first_hash,(SELECT max(c.id) FROM sp_commits c WHERE c.target_type='memory' AND c.target_id=m.id AND c.undone_at IS NULL) commit_id,(SELECT min(c.replaced) FROM sp_covers c WHERE c.memory_id=m.id) previous_id FROM sp_memories m WHERE ${existing}${extraGuard} LIMIT 1`,
        "write",
      ),
    );
    const receiptIdx = ss.length - 1;
    if (derived?.afterReceipt)
      ss.push(...derived.afterReceipt(fresh, existing));
    const results = await db.batch(ss),
      receipt = results[receiptIdx]
        .rows as (RetainResult["memories"][number] & {
        first_hash: string;
        commit_id: number | null;
        previous_id: number | null;
      })[],
      memories = receipt.map(({ id, version, status, scope, lifecycle }) => ({
        id,
        version,
        status,
        scope,
        lifecycle,
      })),
      created = results[1].rows.length;
    // The same key with another body would drop the new text without a word. Session chunks keep their stored text.
    check(
      created ||
        !receipt.length ||
        !i.idempotencyKey ||
        derived?.fingerprint ||
        derived?.actorIndependentKey ||
        receipt[0].first_hash === content,
      "CONFLICT",
    );
    if (!memories.length && auto && (await waits(d, key)))
      return retain(
        p,
        { ...i, status: "proposed" },
        derived ? { ...derived, requireAutoApprove: false } : undefined,
      );
    if (!memories.length && stale)
      check(
        !(
          await read(
            db,
            stmt("supersedes.stale", sql`SELECT 1 n WHERE ${stale}`, "review"),
          )
        ).length,
        "CONFLICT",
      );
    check(
      memories.length,
      source?.type === "wiki" || source?.type === "hindsight"
        ? "CONFLICT"
        : "FORBIDDEN",
    );
    if (derived?.onAfterResults)
      derived.onAfterResults(results.slice(receiptIdx + 1));
    const linked = (k: number) =>
      (results[closing + k]?.rows ?? []) as { id: number; dst_id: number }[];
    const applied = ["covers.add", "supersedes.close"].includes(
      ss[closing + 1]?.name,
    )
      ? unique(linked(1).map((x) => x.id))
      : [];
    const pending =
      ss[closing]?.name === "supersedes.propose"
        ? linked(0).map((x) => x.dst_id)
        : [];
    const { commit_id, previous_id } = receipt[0];
    return {
      memories,
      created,
      unchanged: 1 - created,
      superseded: applied.length,
      ...(i.supersedes?.length
        ? {
            supersedes: {
              applied,
              pending,
            },
          }
        : {}),
      ...(commit_id ? { commit_id } : {}),
      ...(previous_id ? { previous_id } : {}),
      ...(derived?.run ? { run: derived.run } : {}),
      ...(inert && replaceIds.length ? { conflicts: replaceIds } : {}),
      privacy_state: state,
      injection_review: injection,
      forced_scope: decision.forceScope ?? null,
      queued: [],
    };
  }
  async function revise(p: Principal, id: number, patch: RevisePatch) {
    const old = await row(p, id, "manage");
    check(old, "FORBIDDEN");
    check(old.version === (patch.expectedVersion ?? old.version), "CONFLICT");
    const t = await safeTerms(d.privacy),
      o = view(old);
    // An edit keeps the hold of a stored source reference.
    const [refsRes, placeRes] = await db.batch([
      stmt(
        "memory.refs",
        sql`SELECT source_ref FROM sp_memory_sources WHERE memory_id=${id} LIMIT 200`,
      ),
      stmt(
        "memory.place",
        sql`SELECT thread,part,piece FROM sp_memory_exchange WHERE memory_id=${id} LIMIT 1`,
      ),
    ]);
    const refs = refsRes.rows as { source_ref: string }[];
    const nextTitle = patch.title ?? o.title,
      nextBody = patch.body ?? o.body,
      nextMentioned =
        patch.mentionedAt === undefined ? old.mentioned_at : patch.mentionedAt;
    // A chunk's header came from its whole document, which the chunk alone cannot rebuild.
    const rawHeader =
      old.source_seq != null && old.context_header
        ? old.context_header
        : extractContextHeader(
            nextBody,
            nextTitle,
            old.source_ref,
            ms(nextMentioned),
          );
    const {
      fields: f,
      tags,
      injection,
      state,
    } = prepare(d, t, {
      stored: refs.map((r) => r.source_ref),
      ...patch,
      preserveMarkdown: o.sources.some((s) => s.type === "wiki"),
      contextHeader: rawHeader ?? undefined,
      title: nextTitle,
      body: nextBody,
      kind: patch.kind ?? o.kind,
      canonicalName:
        patch.canonicalName === undefined
          ? o.canonical_name
          : patch.canonicalName,
      aliases: patch.aliases ?? o.aliases,
      tags: patch.tags ?? o.tags,
      lifecycle:
        patch.lifecycle ??
        (old.lifecycle === "superseded" ? "historical" : old.lifecycle),
      valid: { from: old.valid_from, until: old.valid_until, ...patch.valid },
      occurred: {
        start: old.occurred_start,
        end: old.occurred_end,
        ...patch.occurred,
      },
      mentionedAt: nextMentioned,
    });
    const header = state === "held" ? null : headerOf(d, t, rawHeader);
    const hasInj =
      injection ||
      (!!header &&
        hasMemoryInjection({
          title: f.title,
          body: f.body,
          canonical_name: f.canonical_name,
          aliases: JSON.parse(f.aliases),
          tags,
          context_header: header,
        }));
    const content = await hash(JSON.stringify([f, tags])),
      time = now(d),
      status =
        (hasInj && old.injection_approved_hash !== content) || state === "held"
          ? "proposed"
          : old.status;
    const where = sql`m.id=${id} AND m.version=${old.version + 1} AND m.content_hash=${content}`;
    const guard = and(
      sql`m.id=${id} AND m.version=${old.version}`,
      visible(d, p, "m", "manage"),
      ...(status === "approved" &&
      old.source_ref &&
      view(old).sources.some(
        (s) => s.type === "wiki" && s.ref === old.source_ref,
      ) &&
      ["current", "open_question"].includes(f.lifecycle)
        ? [sql`NOT ${otherPage(old.scope_key, old.source_ref, time, [id])}`]
        : []),
      ...(status === "approved" &&
      old.source_ref &&
      f.lifecycle === "current" &&
      view(old).sources.some(
        (s) => s.type === "hindsight" && s.ref === old.source_ref,
      )
        ? [
            sql`NOT ${otherBankDocument(d, old.scope_key, old.source_ref, time, [id])}`,
          ]
        : []),
    );
    const said =
      hasInj || state === "held"
        ? { quotes: [], open: false, values: [], topics: [] }
        : withReportedValues(
            mergeSaid(
              personText({
                ...old,
                ...f,
                authority: "stated",
                ...(placeRes.rows[0] as object | undefined),
              }),
              f.kind,
            ),
            { ...old, ...f },
            view(old).sources.find((s) => s.ref === old.source_ref)?.type,
          );
    const result = await db.batch([
      put(
        "memory.edit",
        sql`UPDATE sp_memories AS m SET ${raw(
          Object.keys(f)
            .map((k) => k + "=?")
            .join(","),
          ...Object.values(f),
        )},content_hash=${content},status=${status},version=version+1,updated_at=${time},expires_at=${patch.expiresAt === undefined ? old.expires_at : ms(patch.expiresAt)},pinned=${Number(patch.pinned ?? old.pinned)},authority=iif(m.authority='observed','stated',m.authority),approved_by=${status === "approved" ? p.ref : null},${reset} WHERE ${guard} RETURNING id`,
      ),
      // A person's edit wins over whatever was hiding this memory.
      ...(status === "approved" &&
      ["current", "open_question"].includes(f.lifecycle)
        ? [settle(where, id, time)]
        : []),
      put(
        "supersedes.carry",
        sql`UPDATE sp_edges SET src_version=${old.version + 1} WHERE src_id=${id} AND src_version=${old.version} AND relation='supersedes' AND state='proposed' AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${where})`,
      ),
      put(
        "revision.close",
        sql`UPDATE sp_memory_revisions SET closed_at=${time} WHERE memory_id=${id} AND version=${old.version} AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${where})`,
      ),
      revision(where, tags, p.ref),
      storeHeader(where, header),
      put(
        "standing.clear",
        sql`DELETE FROM sp_standing WHERE memory_id=${id} AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${where})`,
      ),
      put(
        "ledger.clear",
        sql`DELETE FROM sp_ledger WHERE memory_id=${id} AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${where})`,
      ),
      ...storeSaid(d, where, f.body, said),
      ...enqueueStanding(d, where, said),
      ...indexStatements(
        d,
        t,
        where,
        {
          ...f,
          context_header: header,
          authority: old.authority === "observed" ? "stated" : old.authority,
        },
        tags,
      ),
      enqueue(where),
      ...(!["digest", "dream", "ai"].includes(old.origin)
        ? enqueueExtract(d, where)
        : []),
    ]);
    check(result[0].rows.length, "CONFLICT");
    return view((await row(p, id, "manage"))!);
  }
  async function decide(
    p: Principal,
    id: number,
    action: "approve" | "reject" | "retire" | "revoke",
    opts: DecideOptions = {},
  ) {
    const m = await row(p, id, "manage");
    check(m, "FORBIDDEN");
    check(m.version === (opts.expectedVersion ?? m.version), "CONFLICT");
    const status = (
      {
        approve: "approved",
        reject: "rejected",
        retire: "retired",
        revoke: "revoked",
      } as const
    )[action];
    check(typeof status === "string");
    const v = view(m),
      time = now(d);
    if (opts.supersedesVersions !== undefined)
      check(
        !!opts.supersedesVersions &&
          typeof opts.supersedesVersions === "object" &&
          !Array.isArray(opts.supersedesVersions),
      );
    // An approval replaces what the proposal named, unless the approver names other memories (or none).
    const replaced = targets(
      status !== "approved"
        ? []
        : (opts.supersedes ??
            (await read<{ id: number; version: number }>(
              db,
              stmt(
                "supersedes.pending",
                sql`SELECT e.dst_id id,e.dst_version version FROM sp_edges e WHERE e.src_id=${id} AND e.relation='supersedes' AND e.state='proposed' LIMIT 64`,
                "review",
              ),
            ))),
      opts.supersedesVersions,
    );
    const replaceIds = replaced.map((x) => x[0]);
    if (status === "approved") {
      check(
        m.privacy_state !== "held" || (opts.confirmPrivacy && !replaced.length),
        "PRIVACY_HOLD",
      );
      check(
        !v.injection_warning ||
          opts.confirmInjection ||
          m.injection_approved_hash === m.content_hash,
        "INJECTION_REVIEW",
      );
    }
    let supersedeGuard = raw("");
    if (status === "approved" && replaced.length) {
      const edgeDrift = sql` AND NOT EXISTS(SELECT 1 FROM sp_edges pe CROSS JOIN sp_memories b ON b.id=pe.dst_id WHERE pe.src_id=${id} AND pe.relation='supersedes' AND pe.state='proposed' AND pe.dst_id IN ${ids(replaceIds)} AND pe.dst_version IS NOT NULL AND (pe.dst_version<>b.version OR b.lifecycle='superseded'))`;
      const staleTargets = sql` AND NOT ${outdated(d, p, m.scope_key, replaced, "manage")}`;
      supersedeGuard = sql`${edgeDrift}${staleTargets}`;
    }
    if (
      status === "approved" &&
      m.source_ref &&
      v.sources.some((s) => s.type === "wiki" && s.ref === m.source_ref)
    ) {
      check(replaceIds.length <= 1, "CONFLICT");
      // A page may only replace the page at its own path and in its own bank.
      const prior = replaceIds.length
        ? sql` AND EXISTS(SELECT 1 FROM sp_memories w WHERE w.id=${replaceIds[0]} AND w.source_ref=${m.source_ref} AND w.scope_key=${m.scope_key} AND ${sourceTypeOf("w")}='wiki' AND w.status='approved' AND w.authority='stated' AND w.lifecycle IN ('current','open_question'))`
        : raw("");
      supersedeGuard = sql`${supersedeGuard}${prior} AND NOT ${otherPage(m.scope_key, m.source_ref, time, [id, ...replaceIds])}`;
    }
    if (
      status === "approved" &&
      m.source_ref &&
      m.lifecycle === "current" &&
      !["digest", "dream", "ai"].includes(m.origin) &&
      v.sources.some((s) => s.type === "hindsight" && s.ref === m.source_ref)
    ) {
      supersedeGuard = sql`${supersedeGuard} AND NOT ${otherBankDocument(d, m.scope_key, m.source_ref, time, [id, ...replaceIds])}`;
    }
    // Something has replaced it since, so approving it now would only close what people read instead.
    check(status !== "approved" || !m.superseded_by, "CONFLICT");
    // Bringing back a write that was taken back must not hide a newer one of the same chain.
    if (status === "approved" && m.status !== "approved")
      supersedeGuard = sql`${supersedeGuard} AND NOT ${covered(d, "m", time)}`;
    const marker = crypto.randomUUID();
    const where = and(
      sql`m.id=${id} AND m.version=${m.version}`,
      visible(d, p, "m", "manage"),
    );
    const decided = and(
      where,
      sql`m.sync_error=${marker} AND m.scope_generation=${m.scope_generation + 1}`,
    );
    const ss = [
      put(
        "memory.decide",
        sql`UPDATE sp_memories AS m SET status=${status},approved_by=${status === "approved" ? p.ref : null},approved_at=${status === "approved" ? time : null},authority=${status === "approved" ? "stated" : m.authority},injection_approved_hash=${opts.confirmInjection ? m.content_hash : m.injection_approved_hash},sync_error=${marker},updated_at=${time},${reset} WHERE ${where} AND m.status=${m.status} AND m.scope_generation=${m.scope_generation}${supersedeGuard} RETURNING id`,
      ),
    ];
    if (status === "approved")
      ss.push(
        ...indexStatements(
          d,
          await safeTerms(d.privacy),
          decided,
          { ...m, authority: "stated" },
          v.tags,
        ),
        ...successor(d, p, decided, replaceIds, time),
        settle(decided, id, time),
        put(
          "supersedes.decline",
          sql`UPDATE sp_edges AS e SET state='rejected',decided_by=${p.ref},decided_at=${time} WHERE e.src_id=${id} AND e.relation='supersedes' AND e.state='proposed' AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${decided} AND m.status='approved')`,
        ),
        put(
          "fact.confirm",
          // The text is a person's now, but a model still worded the facts, so they answer to the job and not to the writer.
          sql`UPDATE sp_memories SET proposed_by='system' WHERE origin='ai' AND authority='observed' AND id IN (SELECT digest_id FROM sp_digest_members WHERE memory_id=${id} AND memory_version=${m.version}) AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${decided} AND m.status='approved')`,
        ),
        enqueue(decided),
        ...(!["digest", "dream", "ai"].includes(m.origin)
          ? enqueueExtract(d, decided)
          : []),
      );
    else
      ss.push(
        put(
          "fact.reset",
          sql`UPDATE sp_memory_state SET extracted_version=0 WHERE memory_id=${id} AND EXISTS(SELECT 1 FROM sp_memories m WHERE m.id=${id} AND m.version=${m.version} AND m.scope_generation=${m.scope_generation + 1} AND m.status=${status} AND m.sync_error=${marker})`,
        ),
        put(
          "fact.prune",
          sql`DELETE FROM sp_memories WHERE origin='ai' AND status='proposed' AND id IN (SELECT digest_id FROM sp_digest_members WHERE memory_id=${id}) AND EXISTS(SELECT 1 FROM sp_memories m WHERE m.id=${id} AND m.version=${m.version} AND m.scope_generation=${m.scope_generation + 1} AND m.status=${status} AND m.sync_error=${marker})`,
        ),
      );
    ss.push(
      put(
        "audit.memory.decide",
        sql`INSERT INTO sp_audit_log(actor_ref,action,target) SELECT ${p.ref},'memory.decide',${id + ":" + status} WHERE EXISTS(SELECT 1 FROM sp_memories m WHERE m.id=${id} AND m.sync_error=${marker})`,
      ),
      put(
        "memory.decide_finish",
        sql`UPDATE sp_memories SET sync_error=NULL WHERE id=${id} AND sync_error=${marker}`,
      ),
    );
    check((await db.batch(ss))[0].rows.length, "CONFLICT");
    return view((await row(p, id, "manage"))!);
  }
  async function list(p: Principal, req: ListRequest = {}) {
    const limit = bounded(req.limit, 50, 200),
      mode = req.status === "proposed" ? "review" : listing(p);
    const clauses = [visible(d, p, "m", mode), scopeClause(req.scope)];
    if (req.sourceType !== undefined) {
      check(typeof req.sourceType === "string" && !!req.sourceType);
      clauses.push(
        sql`m.id IN (SELECT memory_id FROM sp_memory_sources s WHERE s.source_type=${req.sourceType} ${req.sourceRef ? sql`AND s.source_ref=${req.sourceRef}` : raw("")}) AND ${sourceTypeOf("m")}=${req.sourceType}`,
      );
    }
    if (req.sourceRef !== undefined) {
      check(typeof req.sourceRef === "string" && !!req.sourceRef);
      clauses.push(sql`m.source_ref=${req.sourceRef}`);
    }
    if (req.currentOnly) {
      const time = now(d);
      clauses.push(
        sql`m.lifecycle IN ('current','open_question') AND (m.valid_from IS NULL OR m.valid_from<=${time}) AND (m.valid_until IS NULL OR m.valid_until>${time})`,
      );
    }
    if (req.contains !== undefined) {
      check(typeof req.contains === "string" && req.contains.length <= 1024);
      clauses.push(
        sql`(instr(lower(m.title),lower(${req.contains})) OR instr(lower(m.body),lower(${req.contains})) ${req.sourceType === "hindsight" ? sql`OR instr(lower(m.source_ref),lower(${req.contains}))` : raw("")})`,
      );
    }
    if (req.kind) clauses.push(sql`m.kind=${req.kind}`);
    if (req.status) clauses.push(sql`m.status=${req.status}`);
    if (req.lifecycle) clauses.push(sql`m.lifecycle=${req.lifecycle}`);
    if (req.authority !== undefined) {
      check(["stated", "candidate", "observed"].includes(req.authority));
      clauses.push(sql`m.authority=${req.authority}`);
    }
    if (req.cursor) {
      const [time, id] = req.cursor.split(":").map(Number);
      check(Number.isSafeInteger(time) && Number.isSafeInteger(id));
      clauses.push(sql`(m.updated_at,m.id)<(${time},${id})`);
    }
    if (req.filter) {
      const plan = tagPlan(d, p, [], req.filter, false, req.scope);
      clauses.push(
        plan.resolve((await db.batch(plan.statements)).map((x) => x.rows))
          .predicate,
      );
    }
    const a = await read<Row>(
      db,
      stmt(
        "memory.list",
        sql`SELECT ${columns}${mode === "visible" ? raw("") : sql`,${coveredBy(d, "m", now(d))} covered_by`} FROM sp_memories m WHERE ${and(...clauses)} ORDER BY m.updated_at DESC,m.id DESC LIMIT ${limit + 1}`,
        mode === "review" ? "review" : "visible",
      ),
    );
    return {
      items: a.slice(0, limit).map(view),
      next_cursor:
        a.length > limit
          ? a[limit - 1].updated_at + ":" + a[limit - 1].id
          : null,
    };
  }
  async function forget(
    p: Principal,
    target: { id: number } | { sourceRef: string },
  ) {
    const where =
      "id" in target
        ? sql`m.id=${target.id}`
        : sql`m.source_ref=${target.sourceRef}`;
    const [copies, gone] = await db.batch([
      stmt(
        "memory.forget_copies",
        sql`SELECT DISTINCT s.session_id id,s.scope_key scope FROM sp_memories m CROSS JOIN sp_sessions s ON s.scope_key=m.scope_key AND s.session_id=substr(m.source_ref,9) WHERE m.source_ref LIKE 'session:%' AND ${where} AND ${visible(d, p, "m", "manage")} AND EXISTS(SELECT 1 FROM sp_session_turns t WHERE t.session_pk=s.id) LIMIT 100`,
        "visible",
      ),
      put(
        "memory.forget",
        sql`DELETE FROM sp_memories AS m WHERE ${where} AND ${visible(d, p, "m", "manage")} RETURNING id`,
      ),
      audit(p.ref, "memory.forget", "id" in target ? target.id : "source"),
    ]);
    // The sessions it was learned from still hold the words, and session search still finds them.
    const sessions = copies.rows as { id: string; scope: string }[];
    return {
      removed: gone.rows.length,
      ...(sessions.length ? { sessions } : {}),
    };
  }
  async function revisions(p: Principal, id: number) {
    return (
      await read<RevisionView & { tags_json: string }>(
        db,
        stmt(
          "revision.list",
          sql`SELECT r.version,r.title,r.body,r.kind,r.lifecycle,r.tags_json,r.occurred_start,r.occurred_end,r.mentioned_at,r.valid_from,r.valid_until,r.edited_by,r.created_at,r.closed_at FROM sp_memories m CROSS JOIN sp_memory_revisions r ON r.memory_id=m.id WHERE m.id=${id} AND ${visible(d, p)} AND r.privacy_state IN ('redacted','clean') ORDER BY r.version DESC LIMIT 200`,
          "visible",
        ),
      )
    ).map(({ tags_json, ...r }) => ({ ...r, tags: JSON.parse(tags_json) }));
  }
  async function tags(
    p: Principal,
    req: { key?: string; q?: string; limit?: number },
  ) {
    return read<TagView>(
      db,
      stmt(
        "tags.list",
        sql`SELECT v.key,v.norm value,v.display,count(*) count FROM sp_tag_vocab v CROSS JOIN sp_memory_tags t ON t.vocab_id=v.id CROSS JOIN sp_memories m ON m.id=t.memory_id WHERE ${visible(d, p)} AND ${req.key ? sql`v.key=${req.key}` : raw("1")} AND instr(v.norm,${normTag(req.q ?? "")})>0 GROUP BY v.key,v.norm ORDER BY count DESC LIMIT ${bounded(req.limit, 50, 200)}`,
        "visible",
      ),
    );
  }
  return {
    retain,
    revise,
    decide,
    list,
    forget,
    revisions,
    tags,
    async get(
      p: Principal,
      id: number,
      { around = 0 }: { around?: number } = {},
    ) {
      check(Number.isInteger(around) && around >= 0 && around <= 10);
      const m = await row(p, id, listing(p));
      if (!m) return null;
      const memory = view(m);
      if (!around || m.source_ref === null || m.source_seq === null)
        return memory;
      // What a later memory replaced, or a rule that no longer holds, is not told as if it did, unless it is what was asked for.
      const current =
        m.lifecycle === "historical" || m.lifecycle === "superseded"
          ? raw("1")
          : and(
              raw("m.lifecycle NOT IN ('historical','superseded')"),
              holdsAt(now(d)),
            );
      const side = (before: boolean) =>
        sql`SELECT id FROM (SELECT m.id FROM sp_memories t CROSS JOIN sp_memories m WHERE t.id=${m.id} AND m.scope_key=t.scope_key AND m.source_ref=t.source_ref AND ${sourceTypeOf("m")} IS ${sourceTypeOf("t")} AND m.source_seq${raw(before ? "<" : ">")}${m.source_seq} AND m.origin NOT IN ('dream','digest','ai') AND (m.authority<>'observed' OR m.proposed_by IS t.proposed_by) AND ${current} AND ${visible(d, p, "m")} ORDER BY m.source_seq ${raw(before ? "DESC" : "ASC")} LIMIT ${around})`;
      const near = await read<Row>(
        db,
        stmt(
          "memory.around",
          sql`SELECT ${columns} FROM sp_memories m WHERE m.id IN (${side(true)} UNION ALL ${side(false)}) ORDER BY m.source_seq`,
          "visible",
        ),
      );
      return {
        ...memory,
        around: near
          .map(view)
          .filter((x) => !x.injection_warning)
          .map(({ id, title, body, source_seq }) => ({
            id,
            title,
            body,
            source_seq: source_seq!,
          })),
      };
    },
    row,
  };
}
/** Managers also see approved memories that are held for privacy; search and copies never do. */
const listing = (p: Principal) =>
  can(p, "write:approved") && p.kind !== "agent" ? "listed" : "visible";
export function protect(d: SpiegelDeps): ProtectApi {
  function source(c: SourceChange) {
    check(
      ["changed", "deleted", "restricted", "widened"].includes(c.kind) &&
        typeof c.sourceType === "string" &&
        typeof c.sourceRef === "string" &&
        !!c.sourceRef,
    );
    if (c.kind === "restricted")
      check(
        typeof c.visibilityKey === "string" &&
          typeof c.internalScope === "string",
      );
    return [...changes(c), audit("host", "protect.source", c.kind)];
  }
  function changes(c: SourceChange) {
    const match = sql`source_type=${c.sourceType} AND source_ref=${c.sourceRef}`;
    const where = sql`m.id IN (SELECT memory_id FROM sp_memory_sources WHERE ${match})`;
    if (c.kind === "changed")
      return [
        put(
          "source.changed",
          sql`UPDATE sp_memories AS m SET status='proposed',${reset} WHERE ${where} AND m.origin IN ('source','ai') AND EXISTS(SELECT 1 FROM sp_memory_sources WHERE memory_id=m.id AND ${match} AND source_version IS NOT ${c.version})`,
        ),
      ];
    const ss: Statement[] = [
      put(
        "source.visibility",
        sql`UPDATE sp_memory_sources SET visibility_key=${c.kind === "deleted" ? "!deleted" : c.visibilityKey} WHERE ${match} AND visibility_key IS NOT '!deleted'`,
      ),
    ];
    if (c.kind === "deleted")
      ss.push(
        put(
          "source.delete",
          sql`UPDATE sp_memories AS m SET status=CASE WHEN origin IN ('source','ai') THEN 'revoked' ELSE 'proposed' END,${reset} WHERE ${where}`,
        ),
      );
    if (c.kind === "restricted") {
      ss.push(
        put(
          "scope.restrict",
          sql`INSERT OR IGNORE INTO sp_scopes(scope_key,kind,is_internal) VALUES(${c.internalScope},'project_internal',1)`,
        ),
        put(
          "source.revoke",
          sql`UPDATE sp_memories AS m SET status='revoked',${reset} WHERE ${where} AND (origin='agent' OR scope_key LIKE 'agent:%' OR scope_key LIKE 'bot-%')`,
        ),
        put(
          "source.restrict",
          sql`UPDATE sp_memories AS m SET scope_key=${c.internalScope},is_internal=1,${reset} WHERE ${where} AND origin IN ('source','ai') AND status<>'revoked'`,
        ),
        enqueue(where, "ingest"),
      );
    }
    return ss;
  }
  return {
    source,
    scope(c) {
      check(
        ["restricted", "removed"].includes(c.kind) &&
          typeof c.scopeKey === "string",
      );
      return [
        put(
          "scope.suspend",
          sql`UPDATE sp_memories SET ${reset},status=${c.kind === "removed" ? "revoked" : "proposed"} WHERE scope_key=${c.scopeKey}`,
        ),
        audit("host", "protect.scope", c.kind),
      ];
    },
    async principal(ref, action) {
      check(
        typeof ref === "string" &&
          !!ref &&
          (action === "suspend" || action === "resume"),
      );
      check(ref !== "system" || action === "resume", "FORBIDDEN");
      const ss = [
        put(
          "principal.create",
          sql`INSERT OR IGNORE INTO sp_principals(ref,kind) VALUES(${ref},'member')`,
        ),
        put(
          "principal.state",
          sql`UPDATE sp_principals SET state=${action === "suspend" ? "suspended" : "active"} WHERE ref=${ref}`,
        ),
      ];
      if (action === "resume")
        ss.push(
          put(
            "principal.resume",
            sql`UPDATE sp_memories SET scope_generation=scope_generation+1 WHERE owner_ref=${ref}`,
          ),
          enqueue(sql`m.owner_ref=${ref}`),
        );
      ss.push(audit("host", "protect.principal", action));
      await d.db.batch(ss);
    },
  };
}
