import type { SpiegelDeps, Settings, SqlFragment, MemoryKind } from "./types";
import {
  sql,
  raw,
  stmt,
  read,
  write,
  hash,
  bounded,
  check,
  day,
  ms,
} from "./driver";
import { type Row, boundary, quote, safeTerms, scrub } from "./policy";
import { now, indexStatements, enqueue } from "./store";
import { reserve } from "./settings";
import { detectInstructionInjection } from "./poisoning";
import { language, normTag } from "./text";
type Fact = {
  title: string;
  body: string;
  kind: string;
  occurred_start: string;
  occurred_end: string;
  tags: string[];
  canonical_name: string;
};
const kinds = [
  "fact",
  "preference",
  "decision",
  "rule",
  "denial",
  "exception",
  "observation",
];
const prompt =
  boundary +
  "\nSplit the quoted record into self-contained atomic facts of 15 to 40 words each. Replace pronouns (he, she, I, they, it) with the concrete names the record states. Resolve relative dates against the mention date into ISO dates (YYYY-MM-DD) in occurred_start and occurred_end, or an empty string when unknown. Keep negative, retracted and contradictory statements as separate facts; never merge or drop them. Give at most 8 short lowercase tags and the canonical_name of the main subject, or an empty string.";
const text = { type: "string" };
const schema = (max: number) => ({
  type: "object",
  properties: {
    facts: {
      type: "array",
      maxItems: max,
      items: {
        type: "object",
        properties: {
          title: text,
          body: text,
          kind: { type: "string", enum: kinds },
          occurred_start: text,
          occurred_end: text,
          tags: { type: "array", maxItems: 8, items: text },
          canonical_name: text,
        },
        required: [
          "title",
          "body",
          "kind",
          "occurred_start",
          "occurred_end",
          "tags",
          "canonical_name",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["facts"],
  additionalProperties: false,
});
const str = (x: unknown, n: number) =>
  typeof x === "string" ? x.trim().slice(0, n) : "";
function date(x: unknown) {
  try {
    return typeof x === "string" && /^\d{4}-\d\d-\d\d/.test(x) ? ms(x) : null;
  } catch {
    return null;
  }
}
const put = (name: string, s: SqlFragment) => stmt(name, s, "write");
/**
 * Facts copy every source row of the parent and pin its version, so a source change, an edit, a revocation or a
 * deletion of the parent reaches them in the same statement.
 */
export async function extractAtomicFacts(
  d: SpiegelDeps,
  m: Row,
  s: Settings,
): Promise<{ created: number; skipped_held: number; degraded: boolean }> {
  const out = { created: 0, skipped_held: 0, degraded: false };
  if (
    !d.generator ||
    !s.enabled ||
    !s.ai_enabled ||
    !s.consent_at ||
    m.status !== "approved" ||
    m.owner_suspended ||
    ["digest", "dream", "ai"].includes(m.origin) ||
    !["clean", "redacted"].includes(m.privacy_state)
  )
    return out;
  const done = await read(
    d.db,
    stmt(
      "fact.done",
      sql`SELECT 1 FROM sp_memory_state WHERE memory_id=${m.id} AND extracted_version>=${m.version} LIMIT 1`,
    ),
  );
  if (done.length) return out;
  const target = await d.privacy.outbound(m, s);
  if (!target) return { ...out, skipped_held: 1 };
  const terms = await safeTerms(d.privacy),
    header = m.context_header
      ? scrub(d.privacy, terms, m.context_header)
      : null,
    input =
      "Mentioned: " +
      (m.mentioned_at == null ? "null" : day(m.mentioned_at)) +
      "\n" +
      (header && header.state !== "held" ? quote(header.text) + "\n" : "") +
      quote(target.title + "\n" + target.body),
    max = bounded(s.config.extract?.maxFacts, 12, 24);
  if (!(await reserve(d.db, s, now(d), false, input.length)))
    return { ...out, degraded: true };
  let facts: Fact[];
  try {
    facts = (
      await d.generator.json<{ facts: Fact[] }>(prompt, input, {
        schema: schema(max),
        // A 40-word fact with its title, dates, tags and keys runs to about 150 tokens, more in Japanese.
        maxTokens: 192 * max,
        temperature: 0,
        timeoutMs: 25000,
      })
    ).facts;
    check(Array.isArray(facts));
  } catch {
    return { ...out, degraded: true };
  }
  for (const [idx, f] of facts.slice(0, max).entries()) {
    const body = str(f?.body, 1000);
    if (!body) continue;
    const tags = (Array.isArray(f.tags) ? f.tags : [])
      .map((t) => str(t, 40))
      .filter((t) => normTag(t))
      .slice(0, 8)
      .map((t) => "topic:" + t);
    const parts = [
      str(f.title, 200) || body.slice(0, 80),
      body,
      str(f.canonical_name, 110),
      ...tags,
    ].map((x) => scrub(d.privacy, terms, x));
    if (parts.some((r) => r.state === "held")) {
      out.skipped_held++;
      continue;
    }
    const [title, clean, name] = parts.map((r) => r.text.trim()),
      kept = tags.filter((_, i) => parts[3 + i].state === "clean"),
      start = date(f.occurred_start),
      end = date(f.occurred_end);
    const fields = {
      title,
      body: clean,
      kind: (kinds.includes(f.kind) ? f.kind : "fact") as MemoryKind,
      canonical_name: parts[2].state === "clean" && name ? name : null,
      aliases: "[]",
      lang: language(title + "\n" + clean),
      privacy_state:
        m.privacy_state === "redacted" ||
        parts.slice(0, 3).some((r) => r.state === "redacted")
          ? "redacted"
          : "clean",
      occurred_start: start,
      occurred_end: start !== null && end !== null && end < start ? null : end,
    };
    const status = detectInstructionInjection(
      [title, clean, name, ...kept].join("\n"),
    )
      ? "proposed"
      : "approved";
    const fp = await hash("fact:" + m.id + ":v" + m.version + ":" + idx),
      marker = crypto.randomUUID(),
      time = now(d),
      fresh = sql`m.source_fingerprint=${fp} AND m.sync_error=${marker}`,
      names = Object.keys(fields);
    const results = await d.db.batch([
      put(
        "fact.insert",
        sql`INSERT OR IGNORE INTO sp_memories(sync_error,scope_key,is_internal,owner_ref,origin,authority,status,content_hash,source_fingerprint,source_ref,source_seq,lifecycle,mentioned_at,valid_from,valid_until,expires_at,proposed_by,approved_by,approved_at,created_at,updated_at,${raw(names.join(","))})
 SELECT ${marker},p.scope_key,p.is_internal,p.owner_ref,'ai',${status === "approved" ? m.authority : "candidate"},${status},${await hash(JSON.stringify([fields, kept]))},${fp},p.source_ref,p.source_seq,p.lifecycle,p.mentioned_at,p.valid_from,p.valid_until,p.expires_at,'system',${status === "approved" ? m.approved_by : null},${status === "approved" ? time : null},${time},${time},${raw(names.map(() => "?").join(","), ...Object.values(fields))}
 FROM sp_memories p WHERE p.id=${m.id} AND p.version=${m.version} AND p.scope_generation=${m.scope_generation} AND p.status='approved' AND p.privacy_state IN ('clean','redacted') AND NOT EXISTS(SELECT 1 FROM sp_memories WHERE source_fingerprint=${fp}) RETURNING id`,
      ),
      put(
        "fact.revision",
        sql`INSERT INTO sp_memory_revisions(memory_id,version,title,body,canonical_name,aliases,tags_json,kind,lifecycle,occurred_start,occurred_end,mentioned_at,valid_from,valid_until,content_hash,privacy_state,edited_by,created_at)
 SELECT id,version,title,body,canonical_name,aliases,${JSON.stringify(kept)},kind,lifecycle,occurred_start,occurred_end,mentioned_at,valid_from,valid_until,content_hash,privacy_state,'system',updated_at FROM sp_memories m WHERE ${fresh}`,
      ),
      put(
        "fact.sources",
        sql`INSERT OR IGNORE INTO sp_memory_sources(memory_id,source_type,source_ref,source_version,visibility_key,cited) SELECT m.id,s.source_type,s.source_ref,s.source_version,s.visibility_key,s.cited FROM sp_memories m CROSS JOIN sp_memory_sources s ON s.memory_id=${m.id} WHERE ${fresh} UNION ALL SELECT m.id,'memory','m'||${m.id},${String(m.version)},NULL,1 FROM sp_memories m WHERE ${fresh}`,
      ),
      put(
        "fact.pin",
        sql`INSERT INTO sp_digest_members(digest_id,memory_id,memory_version) SELECT m.id,${m.id},${m.version} FROM sp_memories m WHERE ${fresh}`,
      ),
      put(
        "fact.edge",
        sql`INSERT OR IGNORE INTO sp_edges(src_id,dst_id,src_version,dst_version,relation,origin,state) SELECT m.id,${m.id},m.version,${m.version},'derived_from','ai','accepted' FROM sp_memories m WHERE ${fresh}`,
      ),
      ...(status === "approved"
        ? [
            ...indexStatements(
              d,
              terms,
              fresh,
              { ...fields, lifecycle: m.lifecycle },
              kept,
            ),
            enqueue(fresh),
          ]
        : []),
      put(
        "fact.finish",
        sql`UPDATE sp_memories AS m SET sync_error=NULL WHERE ${fresh}`,
      ),
    ]);
    out.created += results[0].rows.length;
  }
  await write(
    d.db,
    stmt(
      "fact.extracted",
      sql`INSERT INTO sp_memory_state(memory_id,extracted_version) SELECT id,version FROM sp_memories WHERE id=${m.id} AND version=${m.version} AND scope_generation=${m.scope_generation} ON CONFLICT(memory_id) DO UPDATE SET extracted_version=excluded.extracted_version`,
    ),
  );
  return out;
}
