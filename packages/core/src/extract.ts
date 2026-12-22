import type {
  SpiegelDeps,
  Settings,
  SqlFragment,
  MemoryKind,
  Statement,
} from "./types";
import { sql, raw, stmt, hash, bounded, check, day, ms } from "./driver";
import {
  type Row,
  asksFirst,
  boundary,
  directs,
  fromOutside,
  quote,
  safeTerms,
  scrub,
} from "./policy";
import { now, indexStatements, enqueue } from "./store";
import { saidByUser, ungrounded } from "./grounding";
import { reserve } from "./settings";
import { detectInstructionInjection } from "./poisoning";
import { language, normTag } from "./text";
type Fact = {
  title: string;
  body: string;
  /** The passage of the record that states it, word for word. */
  quote: string;
  kind: string;
  occurred_start: string;
  occurred_end: string;
  tags: string[];
  canonical_name: string;
  chunk_index?: number;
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
  "\nSplit the quoted record into self-contained atomic facts of 15 to 40 words each. Replace pronouns (he, she, I, they, it) with the concrete names the record states. Resolve relative dates against the mention date into ISO dates (YYYY-MM-DD) in occurred_start and occurred_end, or an empty string when unknown. Keep negative, retracted and contradictory statements as separate facts; never merge or drop them. Give at most 8 short lowercase tags and the canonical_name of the main subject, or an empty string. Copy into quote, word for word, the passage that states the fact.";
const packed =
  "\nThe records are consecutive chunks of one source, each headed by its number. Set chunk_index to the number of the chunk that states the fact and resolve its dates against that chunk's mention date.";
const text = { type: "string" };
const schema = (max: number, chunked: boolean) => ({
  type: "object",
  properties: {
    facts: {
      type: "array",
      maxItems: max,
      items: {
        type: "object",
        properties: {
          ...(chunked ? { chunk_index: { type: "integer" } } : {}),
          title: text,
          body: text,
          quote: text,
          kind: { type: "string", enum: kinds },
          occurred_start: text,
          occurred_end: text,
          tags: { type: "array", maxItems: 8, items: text },
          canonical_name: text,
        },
        required: [
          ...(chunked ? ["chunk_index"] : []),
          "title",
          "body",
          "quote",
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
const pronoun =
  /\b(i|me|my|mine|we|us|our|ours|you|your|yours|he|she|they|him|her|hers|them|his|their|theirs|it|its|this|that|those|these)\b|私|わたし|僕|俺|自分|彼|ここ|そこ|この|その|あの|それ|これ|あれ|他|她|它|我|你|他们|这个|那个/i;
const relative =
  /\b(yesterday|today|tomorrow|tonight|earlier|recently|last|next|ago|this week|this month|this year|this morning)\b|昨日|今日|明日|一昨日|明後日|先週|今週|来週|先月|今月|来月|昨年|去年|今年|来年|日前|週間前|ヶ月前|年前|昨天|今天|明天|前天|后天|上周|这周|下周|上个月|这个月|下个月|明年|天前|周前/i;
const cjk = /[\u3040-\u9fff]/;
/** Strips the bare source-ref stem from a stored context header so only speaker/title/section context counts. */
export function rowContextHeader(
  m: Pick<Row, "context_header" | "source_ref">,
) {
  if (!m.context_header) return null;
  const stem = m.source_ref
    ?.split(/[\\/]/)
    .pop()
    ?.replace(/[?#].*$/, "")
    .replace(/\.\w{1,5}$/, "")
    .toLowerCase();
  const parts = m.context_header
    .split("|")
    .map((s) => s.trim())
    .filter(
      (s) =>
        s &&
        (!stem || s.toLowerCase() !== stem) &&
        (!m.source_ref || s.toLowerCase() !== m.source_ref.toLowerCase()),
    );
  return parts.length ? parts.join(" | ") : null;
}
/** A short single statement without a pronoun, relative date or external context is already an atomic fact; a model would copy it. */
export function shouldExtractFacts(
  body: string,
  title = "",
  contextHeader?: string | null,
) {
  const all = title + "\n" + body;
  const bodyLow = body.toLowerCase();
  const hasContext =
    !!contextHeader &&
    contextHeader
      .split("|")
      .map((s) => s.trim())
      .some(
        (s) =>
          s.length > 0 &&
          !/^\d{4}-\d{2}-\d{2}$/.test(s) &&
          !bodyLow.includes(s.toLowerCase()),
      );
  return (
    body.length >= (cjk.test(body) ? 50 : 140) ||
    /[.!?。！？;；\n]\s*\S/.test(body.trim()) ||
    pronoun.test(all) ||
    relative.test(all) ||
    hasContext
  );
}
/** A model may restate what directs an agent. It may not make that out of a note, a page or an assistant's own words. */
function mayDirect(m: Row, source: string, passage: string) {
  const types = (JSON.parse(m.sources_json ?? "[]") as { type: string }[]).map(
    (x) => x.type,
  );
  if (types.some((x) => fromOutside(x))) return false;
  return types.includes("session")
    ? saidByUser(source, passage)
    : m.authority !== "observed" || directs(m.kind);
}
const extractedStmt = (m: Row, markTime: number) =>
  stmt(
    "fact.extracted",
    sql`INSERT INTO sp_memory_state(memory_id,extracted_version) SELECT id,version FROM sp_memories WHERE id=${m.id} AND version=${m.version} AND scope_generation=${m.scope_generation} AND status='approved' AND privacy_state IN ('clean','redacted') AND lifecycle='current' AND (valid_until IS NULL OR valid_until>${markTime}) AND (expires_at IS NULL OR expires_at>${markTime}) AND NOT EXISTS(SELECT 1 FROM sp_principals sp WHERE sp.ref IN (sp_memories.owner_ref,iif(sp_memories.authority='observed',sp_memories.proposed_by,NULL)) AND sp.state='suspended') ON CONFLICT(memory_id) DO UPDATE SET extracted_version=excluded.extracted_version`,
  );
export const extractAtomicFacts = (d: SpiegelDeps, m: Row, s: Settings) =>
  extractAtomicFactsBatch(d, [m], s);
/**
 * Facts copy every source row of their parent and pin its version, so a source change, an edit, a revocation or a
 * deletion of the parent reaches them in the same statement. Chunks of one source and audience share one model call.
 */
export async function extractAtomicFactsBatch(
  d: SpiegelDeps,
  items: Row[],
  s: Settings,
  opts?: { remaining?: () => number; minRemaining?: number },
): Promise<{
  created: number;
  skipped_held: number;
  /** Facts dropped because the record does not say them word for word. */
  ungrounded?: number;
  degraded: boolean;
  /** The background budget of the day is spent. */
  budget?: true;
  /** D1 call budget for this tick is nearly spent; retry later without marking extracted. */
  deferred?: true;
}> {
  const out: {
    created: number;
    skipped_held: number;
    ungrounded?: number;
    degraded: boolean;
    budget?: true;
    deferred?: true;
  } = { created: 0, skipped_held: 0, degraded: false };
  if (!d.generator || !s.enabled || !s.ai_enabled || !s.consent_at) return out;
  const startTime = now(d);
  const open = items.filter(
    (m) =>
      m.status === "approved" &&
      !m.owner_suspended &&
      m.lifecycle === "current" &&
      (m.valid_until == null || m.valid_until > startTime) &&
      (m.expires_at == null || m.expires_at > startTime) &&
      !["digest", "dream", "ai"].includes(m.origin) &&
      ["clean", "redacted"].includes(m.privacy_state),
  );
  if (!open.length) return out;
  const reserveCalls = opts?.minRemaining ?? 5;
  if (opts?.remaining && opts.remaining() < reserveCalls + 1) {
    out.deferred = true;
    return out;
  }
  const openPairs = JSON.stringify(open.map((m) => [m.id, m.version]));
  const preStmts: Statement[] = [
    stmt(
      "fact.done",
      sql`SELECT x.memory_id id FROM json_each(${openPairs}) j CROSS JOIN sp_memory_state x ON x.memory_id=j.value->>0 WHERE x.extracted_version>=j.value->>1`,
    ),
    stmt(
      "fact.existing",
      sql`SELECT m.source_fingerprint fp FROM json_each(${openPairs}) j CROSS JOIN sp_edges e ON e.dst_id=j.value->>0 AND e.state='accepted' AND e.relation='derived_from' CROSS JOIN sp_memories m ON m.id=e.src_id WHERE e.dst_version=j.value->>1 AND m.source_fingerprint IS NOT NULL`,
    ),
  ];
  if (open.length > 1) {
    preStmts.push(
      stmt(
        "fact.visibility",
        sql`SELECT j.value id,(SELECT json_group_array(DISTINCT s.visibility_key ORDER BY s.visibility_key) FROM sp_memory_sources s WHERE s.memory_id=j.value AND s.visibility_key IS NOT NULL) keys FROM json_each(${JSON.stringify(open.map((m) => m.id))}) j`,
      ),
    );
  }
  preStmts.push(
    stmt(
      "fact.waits",
      sql`SELECT j.value scope FROM json_each(${JSON.stringify([...new Set(open.map((m) => m.scope_key))])}) j WHERE ${asksFirst(d, raw("j.value"))}`,
    ),
  );
  const pre = await d.db.batch(preStmts);
  const asking = new Set(
    (pre.at(-1)!.rows as { scope: string }[]).map((x) => x.scope),
  );
  const done = new Set((pre[0].rows as { id: number }[]).map((x) => x.id));
  const todo = open.filter((x) => !done.has(x.id));
  if (!todo.length) return out;
  const existingFp = new Set(
    (pre[1].rows as { fp: string }[]).map((x) => x.fp),
  );
  // Partition items by full audience key so different visibility sets never share a single LLM prompt.
  const visMap = new Map<number, string>();
  if (open.length > 1) {
    for (const r of pre[2].rows as { id: number; keys: string }[])
      visMap.set(r.id, r.keys);
  }
  if (opts?.remaining && opts.remaining() < reserveCalls + 1) {
    out.deferred = true;
    return out;
  }
  const terms = await safeTerms(d.privacy),
    marked: Row[] = [],
    byAudience = new Map<string, { m: Row; source: string; text: string }[]>();
  for (const m of todo) {
    if (!shouldExtractFacts(m.body, m.title, rowContextHeader(m))) {
      marked.push(m);
      continue;
    }
    const target = await d.privacy.outbound(m, s);
    if (!target) {
      out.skipped_held++;
      continue;
    }
    const header = m.context_header
      ? scrub(d.privacy, terms, m.context_header)
      : null;
    const audience =
      todo.length > 1
        ? JSON.stringify([
            m.scope_key,
            m.is_internal,
            m.owner_ref ?? null,
            // One writer's text must not decide what is filed under another's.
            m.authority === "observed" ? m.proposed_by : null,
            visMap.get(m.id) ?? "[]",
          ])
        : "single";
    const group = byAudience.get(audience) ?? [];
    group.push({
      m,
      source: [
        header && header.state !== "held" ? header.text : "",
        target.title,
        target.body,
      ].join("\n"),
      text:
        "Mentioned: " +
        (m.mentioned_at == null ? "null" : day(m.mentioned_at)) +
        "\n" +
        (header && header.state !== "held" ? quote(header.text) + "\n" : "") +
        quote(target.title + "\n" + target.body),
    });
    byAudience.set(audience, group);
  }
  const max = bounded(s.config.extract?.maxFacts, 12, 24),
    maxPack = s.config.runtime?.preset === "free" ? 2 : 4,
    FACT_BATCH = 4;
  for (const group of byAudience.values()) {
    for (let offset = 0; offset < group.length; offset += maxPack) {
      if (opts?.remaining && opts.remaining() < reserveCalls + 4) {
        out.deferred = true;
        break;
      }
      const chunks = group.slice(offset, offset + maxPack),
        many = chunks.length > 1;
      const input = many
        ? chunks.map((x, i) => "Chunk " + i + "\n" + x.text).join("\n\n")
        : chunks[0].text;
      if (!(await reserve(d.db, s, now(d), false, input.length))) {
        out.degraded = true;
        out.budget = true;
        break;
      }
      let facts: Fact[];
      try {
        facts = (
          await d.generator.json<{ facts: Fact[] }>(
            many ? prompt + packed : prompt,
            input,
            {
              schema: schema(max * chunks.length, many),
              // A 40-word fact with its title, passage, dates, tags and keys runs to about 200 tokens, more in Japanese.
              maxTokens: Math.min(4096, 256 * max * chunks.length),
              temperature: 0,
              timeoutMs: 25000,
            },
          )
        ).facts;
        check(Array.isArray(facts));
      } catch {
        out.degraded = true;
        continue;
      }
      const counts = chunks.map(() => 0);
      const factWrites: { insertStmt: Statement; rest: Statement[] }[] = [];
      for (const f of facts) {
        const at = many ? f?.chunk_index : 0;
        if (!Number.isInteger(at) || at! < 0 || at! >= chunks.length) continue;
        const idx = counts[at!]++,
          { m, source } = chunks[at!];
        if (idx >= max) continue;
        const body = str(f?.body, 1000);
        if (!body) continue;
        const asks = asking.has(m.scope_key),
          passage = str(f.quote, 400),
          lost = ungrounded(
            source,
            passage,
            str(f.title, 200) + "\n" + body,
            str(f.occurred_start, 10) + " " + str(f.occurred_end, 10),
          );
        // The record itself stays, so a fact the model bent is not worth keeping. Where people decide, one looks at it.
        if (lost && !asks) {
          out.ungrounded = (out.ungrounded ?? 0) + 1;
          continue;
        }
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
          kind: (!kinds.includes(f.kind)
            ? "fact"
            : directs(f.kind) && !asks && !mayDirect(m, source, passage)
              ? "observation"
              : f.kind) as MemoryKind,
          canonical_name: parts[2].state === "clean" && name ? name : null,
          aliases: "[]",
          lang: language(title + "\n" + clean),
          privacy_state:
            m.privacy_state === "redacted" ||
            parts.slice(0, 3).some((r) => r.state === "redacted")
              ? "redacted"
              : "clean",
          occurred_start: start,
          occurred_end:
            start !== null && end !== null && end < start ? null : end,
        };
        // A model worded it, so nobody has confirmed it, whoever wrote the record it came from.
        const status =
          detectInstructionInjection(
            [title, clean, name, ...kept].join("\n"),
          ) ||
          (asks && (lost || directs(fields.kind)))
            ? "proposed"
            : "approved";
        const fp = await hash(
          "fact:" +
            m.id +
            ":v" +
            m.version +
            ":g" +
            m.scope_generation +
            ":" +
            idx,
        );
        if (existingFp.has(fp)) continue;
        const marker = crypto.randomUUID(),
          time = now(d),
          fresh = sql`m.source_fingerprint=${fp} AND m.sync_error=${marker}`,
          names = Object.keys(fields);
        factWrites.push({
          insertStmt: put(
            "fact.insert",
            sql`INSERT OR IGNORE INTO sp_memories(sync_error,scope_key,is_internal,owner_ref,origin,authority,status,content_hash,source_fingerprint,source_ref,source_seq,lifecycle,mentioned_at,valid_from,valid_until,expires_at,proposed_by,approved_by,approved_at,created_at,updated_at,${raw(names.join(","))})
 SELECT ${marker},p.scope_key,p.is_internal,p.owner_ref,'ai',${status === "approved" ? "observed" : "candidate"},${status},${await hash(JSON.stringify([fields, kept]))},${fp},p.source_ref,p.source_seq,p.lifecycle,p.mentioned_at,p.valid_from,p.valid_until,p.expires_at,${m.authority === "observed" ? m.proposed_by : "system"},${null},${status === "approved" ? time : null},${time},${time},${raw(names.map(() => "?").join(","), ...Object.values(fields))}
 FROM sp_memories p WHERE p.id=${m.id} AND p.version=${m.version} AND p.scope_generation=${m.scope_generation} AND p.status='approved' AND p.privacy_state IN ('clean','redacted') AND p.lifecycle='current' AND (p.valid_until IS NULL OR p.valid_until>${time}) AND (p.expires_at IS NULL OR p.expires_at>${time}) AND NOT EXISTS(SELECT 1 FROM sp_principals sp WHERE sp.ref IN (p.owner_ref,iif(p.authority='observed',p.proposed_by,NULL)) AND sp.state='suspended') AND NOT EXISTS(SELECT 1 FROM sp_memories WHERE source_fingerprint=${fp}) RETURNING id`,
          ),
          rest: [
            put(
              "fact.revision",
              sql`INSERT INTO sp_memory_revisions(memory_id,version,title,body,canonical_name,aliases,tags_json,kind,lifecycle,occurred_start,occurred_end,mentioned_at,valid_from,valid_until,content_hash,privacy_state,edited_by,created_at)
 SELECT id,version,title,body,canonical_name,aliases,${JSON.stringify(kept)},kind,lifecycle,occurred_start,occurred_end,mentioned_at,valid_from,valid_until,content_hash,privacy_state,'system',updated_at FROM sp_memories m WHERE ${fresh}`,
            ),
            put(
              "fact.sources",
              sql`INSERT OR IGNORE INTO sp_memory_sources(memory_id,source_type,source_ref,source_version,visibility_key,cited) SELECT m.id,s.source_type,s.source_ref,s.source_version,s.visibility_key,s.cited FROM sp_memories m CROSS JOIN sp_memory_sources s ON s.memory_id=${m.id} WHERE ${fresh} UNION ALL SELECT m.id,'memory',${"m" + m.id},${String(m.version)},NULL,1 FROM sp_memories m WHERE ${fresh}`,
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
                  put(
                    "commit.fact",
                    sql`INSERT INTO sp_commits(target_type,target_id,version,scope_key,actor_ref,run,created_at) SELECT 'memory',m.id,m.version,m.scope_key,m.proposed_by,${"extract:m" + m.id + ":v" + m.version},${time} FROM sp_memories m WHERE ${fresh}`,
                  ),
                  ...indexStatements(
                    d,
                    terms,
                    fresh,
                    {
                      ...fields,
                      lifecycle: m.lifecycle,
                      authority: "observed",
                    },
                    kept,
                  ),
                  enqueue(fresh),
                ]
              : []),
            put(
              "fact.finish",
              sql`UPDATE sp_memories AS m SET sync_error=NULL WHERE ${fresh}`,
            ),
          ],
        });
      }
      if (!factWrites.length) {
        marked.push(...chunks.map((c) => c.m));
        continue;
      }
      for (let i = 0; i < factWrites.length; i += FACT_BATCH) {
        if (opts?.remaining && opts.remaining() < reserveCalls + 1) {
          out.deferred = true;
          break;
        }
        const slice = factWrites.slice(i, i + FACT_BATCH);
        const isLast = i + FACT_BATCH >= factWrites.length;
        const batchStmts: Statement[] = [];
        const insertOffsets: number[] = [];
        for (const fw of slice) {
          insertOffsets.push(batchStmts.length);
          batchStmts.push(fw.insertStmt, ...fw.rest);
        }
        if (isLast) {
          const markTime = now(d);
          for (const c of chunks) batchStmts.push(extractedStmt(c.m, markTime));
        }
        const results = await d.db.batch(batchStmts);
        for (const off of insertOffsets) {
          out.created += results[off].rows.length;
        }
      }
      if (out.deferred) break;
    }
    if (out.budget || out.deferred) break;
  }
  if (marked.length && !out.deferred) {
    if (opts?.remaining && opts.remaining() < reserveCalls + 1) {
      out.deferred = true;
    } else {
      const markTime = now(d);
      await d.db.batch(marked.map((m) => extractedStmt(m, markTime)));
    }
  }
  return out;
}
