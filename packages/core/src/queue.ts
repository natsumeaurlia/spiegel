import type {
  SpiegelDeps,
  JobsApi,
  Settings,
  Statement,
  SqlDriver,
  SqlValue,
  PrivacyPolicy,
  PrivacyTerms,
} from "./types";
import { sql, stmt, raw, read, write, day, bounded, check } from "./driver";
import {
  columns,
  type Row,
  safeTerms,
  scrub,
  view,
  sourceTypeOf,
} from "./policy";
import {
  now,
  indexStatements,
  mergeSaid,
  withReportedValues,
  storeStanding,
  storeTopics,
  storeValues,
} from "./store";
import { TOPIC_RULES } from "./topics";
import { VALUE_RULES } from "./values";
import { STANDING_RULES, personText } from "./standing";
import { placeOpenStanding } from "./standing-model";
import {
  settingsStatement,
  unpack,
  reserve,
  reserveStatements,
  timed,
  defaults,
  type SettingsRow,
} from "./settings";
import { extractLabels } from "./text";
import { detectInstructionInjection } from "./poisoning";
import { safeSpan } from "./recall/ranking";
import { settleAccepting, nightly } from "./dreaming";
import {
  extractAtomicFactsBatch,
  rowContextHeader,
  shouldExtractFacts,
} from "./extract";
import { flushDueSessions, sweepExpiredSessionTurns } from "./session-store";
type Target = "vector" | "blob" | "agent_memory";
type Pending = {
  id: number;
  attempts: number;
  generation: number;
  target_id: string;
  task: string;
};
type Removal = {
  id: number;
  target: Target;
  ref: string;
  part: string;
  attempts: number;
};
const retry = (time: number, n: number) => time + 60000 * (5 << Math.min(n, 8));
async function remove(d: SpiegelDeps, r: Removal) {
  if (r.target === "vector") {
    check(d.vectors);
    await d.vectors.delete([r.ref]);
  } else if (r.target === "blob") {
    check(d.blobs);
    await d.blobs.delete(r.ref);
  } else {
    check(d.agentMemory);
    // Triggers stage a scope key; a coarse policy maps it to its shared partition.
    await d.agentMemory.delete([r.ref], d.scope.partitionOf(r.part));
  }
  await d.db.batch([
    stmt("delete.done", sql`DELETE FROM sp_external_deletes WHERE id=${r.id}`),
    stmt("blob.done", sql`DELETE FROM sp_blob_intents WHERE blob_key=${r.ref}`),
  ]);
}
/**
 * Memory `p` is fully extracted, has no image to keep a multimodal vector for, and an approved fact of this version
 * already holds a vector of its own.
 */
const covered = sql`EXISTS(SELECT 1 FROM sp_memory_state x WHERE x.memory_id=p.id AND x.extracted_version=p.version) AND NOT EXISTS(SELECT 1 FROM sp_media_assets a WHERE a.memory_id=p.id) AND EXISTS(SELECT 1 FROM sp_edges e CROSS JOIN sp_memories f ON f.id=e.src_id WHERE e.dst_id=p.id AND e.dst_version=p.version AND e.relation='derived_from' AND f.status='approved' AND f.vector_id IS NOT NULL)`;
const validAiParents = (memoryId: number, time: number) =>
  sql`(EXISTS(SELECT 1 FROM sp_digest_members dm WHERE dm.digest_id=${memoryId}) AND NOT EXISTS(SELECT 1 FROM sp_digest_members dm LEFT JOIN sp_memories pm ON pm.id=dm.memory_id WHERE dm.digest_id=${memoryId} AND ((pm.id IS NULL OR pm.status<>'approved' OR pm.privacy_state NOT IN ('clean','redacted') OR pm.lifecycle<>'current') OR (pm.version<>dm.memory_version OR pm.expires_at<=${time} OR pm.valid_until<=${time} OR EXISTS(SELECT 1 FROM sp_principals sp WHERE sp.ref IN (pm.owner_ref,iif(pm.authority='observed',pm.proposed_by,NULL)) AND sp.state='suspended')))))`;
/** Whether the vector of a chunk could say more with the opening of its document for a title. */
const lacksTitle = (m: Row, s: Settings) =>
  !!s.config.vector?.openingWords &&
  !m.title?.trim() &&
  !!m.source_ref &&
  !m.source_ref.startsWith("session:") &&
  (m.source_seq ?? 0) > 0;
/**
 * How the document of an untitled chunk begins, as its own writer put it. Only an opening that may leave the store by
 * itself, and that every reader of the chunk's scope can see as well, is used.
 */
async function openingOf(d: SpiegelDeps, m: Row, s: Settings) {
  const [first] = await read<Row>(
    d.db,
    stmt(
      "vector.opening",
      sql`SELECT ${columns} FROM sp_memories m WHERE m.scope_key=${m.scope_key} AND m.source_ref=${m.source_ref} AND m.source_seq=0 AND m.status='approved' AND NOT EXISTS(SELECT 1 FROM sp_memory_sources a WHERE a.memory_id=m.id AND a.visibility_key IS NOT NULL AND NOT EXISTS(SELECT 1 FROM sp_memory_sources b WHERE b.memory_id=${m.id} AND b.visibility_key=a.visibility_key)) AND m.is_internal<=${m.is_internal} AND m.proposed_by IS ${m.proposed_by} AND m.authority=${m.authority} AND m.origin NOT IN ('ai','digest','dream') AND (m.expires_at IS NULL OR m.expires_at>${now(d)}) ORDER BY m.id LIMIT 1`,
    ),
  );
  if (!first || view(first).injection_warning) return "";
  const most = s.config.vector!.openingWords!,
    text = (await d.privacy.outbound(first, s))?.body ?? "",
    [word = "", ...more] = text.trim().split(/\s+/).slice(0, most);
  // Japanese and Chinese have no spaces, so the characters are limited too.
  let title = word.slice(...safeSpan(word, 0, 8 * most));
  for (const x of more) {
    if (title.length + 1 + x.length > 8 * most) break;
    title += " " + x;
  }
  return title;
}
export async function syncCopies(d: SpiegelDeps, m: Row, s: Settings) {
  const target = await d.privacy.outbound(m, s);
  const startTime = now(d);
  if (
    !target ||
    !s.enabled ||
    !s.consent_at ||
    m.status !== "approved" ||
    m.owner_suspended ||
    (m.expires_at != null && m.expires_at <= startTime) ||
    !["clean", "redacted"].includes(m.privacy_state) ||
    ["digest", "dream"].includes(m.origin)
  )
    return;
  if (m.origin === "ai") {
    const ok = await read<{ ok: number }>(
      d.db,
      stmt(
        "copy.parents",
        sql`SELECT 1 ok FROM sp_memories m WHERE m.id=${m.id} AND m.version=${m.version} AND m.scope_generation=${m.scope_generation} AND m.status='approved' AND m.privacy_state IN ('clean','redacted') AND (m.expires_at IS NULL OR m.expires_at>${startTime}) AND ${validAiParents(m.id, startTime)} LIMIT 1`,
      ),
    );
    if (!ok.length) return;
  }
  const id = `sp-m${m.id}-v${m.version}-g${m.scope_generation}`,
    part = d.scope.partitionOf(m.scope_key);
  const body = [target.title, target.body].filter(Boolean).join("\n");
  const copyLive = (kind: Target, checkTime: number) => {
    const aiGuard =
      m.origin === "ai"
        ? sql` AND ${validAiParents(m.id, checkTime)}`
        : raw("");
    return sql`id=${m.id} AND version=${m.version} AND scope_generation=${m.scope_generation} AND status='approved' AND privacy_state IN ('clean','redacted') AND (expires_at IS NULL OR expires_at>${checkTime}) AND NOT EXISTS(SELECT 1 FROM sp_principals WHERE ref IN (sp_memories.owner_ref,iif(sp_memories.authority='observed',sp_memories.proposed_by,NULL)) AND state='suspended') AND EXISTS(SELECT 1 FROM sp_settings WHERE enabled=1 AND consent_generation=${s.consent_generation} AND consent_at IS NOT NULL AND ${raw(kind + "_enabled")}=1)${aiGuard}`;
  };
  async function send(
    kind: Target,
    field: "vector_id" | "blob_key" | "external_memory_id",
    ref: string,
    operation: () => Promise<boolean | void>,
    reserveTokens?: number,
  ) {
    if (m[field] === ref) return;
    if (reserveTokens !== undefined) {
      const preTime = now(d);
      const live = copyLive(kind, preTime);
      const res = await d.db.batch([
        stmt(
          "copy.guard",
          sql`SELECT 1 ok FROM sp_memories WHERE ${live} LIMIT 1`,
        ),
        ...reserveStatements(
          s,
          preTime,
          false,
          reserveTokens,
          1,
          sql`EXISTS(SELECT 1 FROM sp_memories WHERE ${live})`,
        ),
      ]);
      if (!res[0].rows.length) return;
      check(res[2].changes === 1, "BUDGET");
    }
    const intent = sql`target=${kind} AND ref=${ref}`;
    const stageTime = now(d);
    const runAfter = stageTime + 300000;
    const live = copyLive(kind, stageTime);
    const staging = [
      stmt(
        "copy.guard",
        sql`SELECT 1 ok FROM sp_memories WHERE ${live} LIMIT 1`,
      ),
      stmt(
        "delete.stage",
        sql`INSERT OR IGNORE INTO sp_external_deletes(target,ref,part,run_after) SELECT ${kind},${ref},${part},${runAfter} WHERE EXISTS(SELECT 1 FROM sp_memories WHERE ${live}) RETURNING id`,
      ),
    ];
    if (kind === "blob")
      staging.push(
        stmt(
          "blob.stage",
          sql`INSERT OR IGNORE INTO sp_blob_intents(blob_key,memory_id,memory_version) SELECT ${ref},${m.id},${m.version} WHERE EXISTS(SELECT 1 FROM sp_memories WHERE ${live}) RETURNING blob_key`,
        ),
      );
    const staged = await d.db.batch(staging);
    if (!staged[0].rows.length) return;
    const stagedDeleteId = (staged[1].rows[0] as { id: number } | undefined)
      ?.id;
    const stagedBlobKey = (
      staged[2]?.rows[0] as { blob_key: string } | undefined
    )?.blob_key;
    try {
      const proceed = await operation();
      if (proceed === false) {
        const unstage: ReturnType<typeof stmt>[] = [];
        if (stagedDeleteId !== undefined)
          unstage.push(
            stmt(
              "copy.unstage",
              sql`DELETE FROM sp_external_deletes WHERE id=${stagedDeleteId} AND state='pending' AND attempts=0 AND run_after=${runAfter}`,
            ),
          );
        if (stagedBlobKey !== undefined)
          unstage.push(
            stmt(
              "blob.unstage",
              sql`DELETE FROM sp_blob_intents WHERE blob_key=${stagedBlobKey} AND state='intended'`,
            ),
          );
        if (unstage.length) await d.db.batch(unstage);
        return;
      }
      const col = raw(field);
      const commitTime = now(d);
      const res = await d.db.batch([
        stmt(
          "copy.commit",
          sql`UPDATE sp_memories SET ${col}=${ref},sync_state='synced' WHERE ${copyLive(kind, commitTime)}`,
        ),
        stmt(
          "copy.release",
          sql`DELETE FROM sp_external_deletes WHERE ${intent} AND EXISTS(SELECT 1 FROM sp_memories WHERE id=${m.id} AND ${col}=${ref})`,
        ),
        ...(kind === "blob"
          ? [
              stmt(
                "blob.written",
                sql`UPDATE sp_blob_intents SET state='written' WHERE blob_key=${ref} AND EXISTS(SELECT 1 FROM sp_memories WHERE id=${m.id} AND blob_key=${ref})`,
              ),
            ]
          : []),
      ]);
      if (!res[0].changes) throw Error("STALE_COPY");
    } catch (error) {
      await write(
        d.db,
        stmt(
          "copy.cancel",
          sql`UPDATE sp_external_deletes SET run_after=0 WHERE ${intent}`,
        ),
      );
      throw error;
    }
  }
  if (d.blobs && s.blob_enabled)
    await send("blob", "blob_key", encodeURIComponent(part) + "/" + id, () =>
      timed(
        d.blobs!.put(encodeURIComponent(part) + "/" + id, body, {
          version: String(m.version),
        }),
        8000,
      ),
    );
  const v = s.config.vector,
    drop =
      v?.purgeInactive && ["superseded", "historical"].includes(m.lifecycle)
        ? raw("1")
        : v?.skipExtractedParent
          ? covered
          : null;
  // A dropped vector is deleted by the trigger on `vector_id`; the row and its full-text entry stay.
  const vectorless =
    !!drop &&
    (
      await read(
        d.db,
        stmt(
          "vector.skip",
          sql`UPDATE sp_memories AS p SET vector_id=NULL WHERE p.id=${m.id} AND p.version=${m.version} AND ${drop} RETURNING id`,
        ),
      )
    ).length > 0;
  if (
    !vectorless &&
    d.embedder &&
    d.vectors &&
    s.ai_enabled &&
    s.vector_enabled
  ) {
    let sent: Float32Array | undefined;
    if (m.vector_id !== id) {
      const h = m.context_header
        ? scrub(d.privacy, await safeTerms(d.privacy), m.context_header)
        : null;
      const embedText =
        h && h.state !== "held" && h.text.trim()
          ? h.text.trim() + "\n" + target.body
          : target.body;
      const title =
        target.title || (lacksTitle(m, s) ? await openingOf(d, m, s) : "");
      await send(
        "vector",
        "vector_id",
        id,
        async () => {
          const [values] = await timed(
            d.embedder!.embed([embedText], "document", {
              titles: [title],
            }),
            8000,
          );
          const alive = await read<{ ok: number }>(
            d.db,
            stmt(
              "copy.guard",
              sql`SELECT 1 ok FROM sp_memories WHERE ${copyLive("vector", now(d))} LIMIT 1`,
            ),
          );
          if (!alive.length) return false;
          await timed(
            d.vectors!.upsert([{ id, values, partition: part }]),
            6000,
          );
          sent = values;
        },
        body.length + title.length - target.title.length,
      );
    }
    if (sent && s.config.knn?.enabled !== false)
      await link(d, m, id, part, sent, s).catch(() => {});
    if (sent && m.origin === "ai" && v?.skipExtractedParent)
      await write(
        d.db,
        stmt(
          "vector.parent",
          sql`UPDATE sp_memories AS p SET vector_id=NULL WHERE p.id IN (SELECT g.dst_id FROM sp_edges g WHERE g.src_id=${m.id} AND g.relation='derived_from') AND p.vector_id IS NOT NULL AND ${covered}`,
        ),
      );
  }
  if (d.agentMemory && s.agent_memory_enabled && m.external_memory_id !== id) {
    await send(
      "agent_memory",
      "external_memory_id",
      id,
      async () => {
        await timed(d.agentMemory!.put(id, body, part), 8000);
      },
      body.length,
    );
  }
}
/**
 * Links a fresh vector to its close neighbours in the same scope. Edges run from the lower id and pin both versions,
 * so an edit drops the old pair and the next sync writes it again.
 */
async function link(
  d: SpiegelDeps,
  m: Row,
  id: string,
  partition: string,
  values: Float32Array,
  s: Settings,
) {
  const k = bounded(s.config.knn?.topK, 6, 12),
    min = s.config.knn?.minScore ?? 0.78;
  const hits = (
    await timed(
      d.vectors!.query(values, { partition, topK: k + 1, exact: true }),
      6000,
    )
  )
    .filter((x) => x.score >= min && x.id !== id)
    .slice(0, k);
  await d.db.batch([
    stmt(
      "knn.stale",
      sql`DELETE FROM sp_edges WHERE origin='semantic_knn' AND relation='related' AND ((src_id=${m.id} AND src_version<>${m.version}) OR (dst_id=${m.id} AND dst_version<>${m.version}))`,
    ),
    stmt(
      "knn.link",
      sql`INSERT OR IGNORE INTO sp_edges(src_id,dst_id,src_version,dst_version,relation,origin,state,confidence,note) SELECT min(n.id,o.id),max(n.id,o.id),iif(n.id<o.id,n.version,o.version),iif(n.id<o.id,o.version,n.version),'related','semantic_knn','accepted',j.value->>'score','knn' FROM json_each(${JSON.stringify(hits)}) j CROSS JOIN sp_memories o ON o.vector_id=j.value->>'id' CROSS JOIN sp_memories n ON n.id=${m.id} WHERE n.version=${m.version} AND n.status='approved' AND n.privacy_state IN ('clean','redacted') AND o.id<>n.id AND o.scope_key=n.scope_key AND o.is_internal=n.is_internal AND o.status='approved' AND o.privacy_state IN ('clean','redacted') AND o.origin NOT IN ('digest','dream')`,
    ),
  ]);
}
export async function lease<T>(
  d: SpiegelDeps,
  key: string,
  duration: number,
  work: () => Promise<T>,
  busy: T,
) {
  const owner = crypto.randomUUID(),
    time = now(d);
  const lock = await write(
    d.db,
    stmt(
      "job.acquire",
      sql`INSERT INTO sp_queue_locks(name,holder,expires_at) VALUES(${key},${owner},${time + duration}) ON CONFLICT(name) DO UPDATE SET holder=excluded.holder,expires_at=excluded.expires_at WHERE expires_at<=${time}`,
    ),
  );
  if (!lock.changes) return busy;
  try {
    return await work();
  } finally {
    await write(
      d.db,
      stmt(
        "job.release",
        sql`DELETE FROM sp_queue_locks WHERE name=${key} AND holder=${owner}`,
      ),
    );
  }
}
export async function reindex(d: SpiegelDeps, m: Row, s: Settings) {
  const where = sql`m.id=${m.id} AND m.version=${m.version} AND m.scope_generation=${m.scope_generation}`;
  const labels = JSON.parse(
    (
      await read<{ labels_json: string }>(
        d.db,
        stmt(
          "scope.labels",
          sql`SELECT labels_json FROM sp_scopes WHERE scope_key=${m.scope_key} AND ingest_level=2 LIMIT 1`,
        ),
      )
    )[0]?.labels_json ?? "[]",
  );
  const content =
    labels.length && d.generator ? await d.privacy.outbound(m, s) : null;
  let llm: string[] = [];
  if (
    content &&
    d.generator &&
    (await reserve(d.db, s, now(d), false, content.body.length))
  )
    llm = await extractLabels(d.generator, content.body, labels);
  const t = await safeTerms(d.privacy);
  check(t, "PRIVACY_HOLD");
  await d.db.batch(
    indexStatements(d, t, where, m, JSON.parse(m.tags_json), labels, llm),
  );
}
export function jobs(d: SpiegelDeps): JobsApi {
  const db = d.db;
  async function expireWith(deps: SpiegelDeps, opts: { limit?: number } = {}) {
    const r = await write(
      deps.db,
      stmt(
        "expire",
        sql`DELETE FROM sp_memories WHERE id IN (SELECT id FROM sp_memories WHERE expires_at<=${now(deps)} ORDER BY expires_at LIMIT ${bounded(opts.limit, 15, 100)})`,
      ),
    );
    return { expired: r.changes };
  }
  const expire = (opts: { limit?: number } = {}) => expireWith(d, opts);
  return {
    expire,
    nightly(opts) {
      return lease(d, "nightly", 120000, () => nightly(d, opts), {
        proposals: 0,
        cards: 0,
        digests: 0,
        edges: 0,
        profiles: 0,
        timelines: 0,
      });
    },
    async queue(opts = {}) {
      if (opts.d1Budget !== undefined) {
        check(Number.isInteger(opts.d1Budget) && opts.d1Budget > 0);
        if (opts.d1Budget < 12) return { done: 0, failed: 0 };
      }
      let used = 0;
      const countedDb: SqlDriver = {
        all<T>(s: string, v?: readonly SqlValue[]) {
          used++;
          return db.all<T>(s, v);
        },
        run(s, v) {
          used++;
          return db.run(s, v);
        },
        batch(ss) {
          if (ss.length) used++;
          return db.batch(ss);
        },
      };
      let termsCache: Promise<PrivacyTerms> | undefined;
      const countedPrivacy: PrivacyPolicy = {
        terms() {
          if (!termsCache) {
            used++;
            termsCache = d.privacy.terms().catch((error) => {
              termsCache = undefined;
              throw error;
            });
          }
          return termsCache;
        },
        redact: (text, terms) => d.privacy.redact(text, terms),
        outbound(m, s) {
          return d.privacy.outbound.call(countedPrivacy, m, s);
        },
      };
      const qd: SpiegelDeps = { ...d, db: countedDb, privacy: countedPrivacy };
      return lease(
        qd,
        "queue",
        60000,
        async () => {
          const time = now(qd),
            [found, due] = await qd.db.batch([
              settingsStatement(),
              stmt(
                "night.due",
                sql`SELECT 1 n FROM sp_consolidation_state WHERE id=1 AND last_night_day IS NOT ${day(time)} AND coalesce(health_json->>'$.nightly',(SELECT min(created_at) FROM sp_scopes WHERE approved_count>=2))<${time - 86400000}`,
              ),
            ]),
            s = unpack(found.rows[0] as SettingsRow, qd),
            rt = { ...defaults.runtime!, ...s.config.runtime },
            // One nightly scope takes about 22 D1 calls, which a busy Free queue never leaves over.
            // Once a day has passed without it, every other run skips the queue, so both keep moving.
            night =
              !!rt.nightlyInCron &&
              due.rows.length > 0 &&
              Math.floor(time / 300000) % 2 === 0,
            configuredD1 = rt.d1Budget ?? (rt.preset === "free" ? 44 : 400),
            maxD1 = Math.max(
              12,
              opts.d1Budget !== undefined
                ? Math.min(configuredD1, opts.d1Budget)
                : configuredD1,
            ),
            remaining = () => maxD1 - used,
            end = time + Math.min(opts.budgetMs ?? 20000, 20000),
            limit = bounded(opts.limit, rt.queueLimit, 100);
          /** Worst-case D1 calls for one sync/ingest item (staging, reserve, commit, cancel, kNN, vector.skip/parent, reindex). */
          const syncCost = (m: Row, task: string) => {
            const v = s.config.vector;
            const prefix =
              (task === "ingest" ? (qd.generator ? 3 : 2) : 0) +
              (termsCache ? 0 : 1) +
              (m.origin === "ai" ? 1 : 0);
            const blobOn = !!(qd.blobs && s.blob_enabled);
            const dropOn = !!(
              v?.skipExtractedParent ||
              (v?.purgeInactive &&
                ["superseded", "historical"].includes(m.lifecycle))
            );
            const vecOn = !!(
              qd.embedder &&
              qd.vectors &&
              s.ai_enabled &&
              s.vector_enabled
            );
            const amOn = !!(qd.agentMemory && s.agent_memory_enabled);
            const blobHappy = blobOn ? 2 : 0;
            const dropCost = dropOn ? 1 : 0;
            const titleCost = vecOn && lacksTitle(m, s) ? 1 : 0;
            const vecHappy = vecOn
              ? 4 +
                titleCost +
                (s.config.knn?.enabled !== false ? 1 : 0) +
                (m.origin === "ai" && v?.skipExtractedParent ? 1 : 0)
              : 0;
            const blobAbort = blobOn ? 3 : 0;
            const vecAbort = blobHappy + dropCost + (vecOn ? 5 + titleCost : 0);
            const fullPath = blobHappy + dropCost + vecHappy + (amOn ? 4 : 0);
            return prefix + Math.max(blobAbort, vecAbort, fullPath);
          };
          let done = 0,
            failed = 0;
          if (opts.retryExhausted)
            await write(
              qd.db,
              stmt(
                "delete.revive",
                raw(
                  "UPDATE sp_external_deletes SET state='pending',attempts=0,run_after=0 WHERE state='exhausted'",
                ),
              ),
            );
          for (const task of [
            () => expireWith(qd, { limit }),
            () =>
              remaining() > 5 ? settleAccepting(qd, 20) : Promise.resolve(),
            () => sweep(qd, s.config, time, rt.sweepLimit),
            () => purge(qd, s, limit),
            () =>
              !night && remaining() > 8
                ? flushDueSessions(qd, {
                    limit: rt.preset === "free" ? 1 : 20,
                    maxChunks: rt.preset === "free" ? 2 : 16,
                    d1Budget: remaining() - 8,
                  })
                : Promise.resolve(),
            () => sweepExpiredSessionTurns(qd, { limit: rt.sweepLimit }),
          ]) {
            if (remaining() <= 4) break;
            try {
              await task();
            } catch {
              failed++;
            }
          }
          const deletes =
            !night && remaining() > 4
              ? await read<Removal>(
                  qd.db,
                  stmt(
                    "delete.due",
                    sql`SELECT * FROM sp_external_deletes WHERE state='pending' AND run_after<=${time} ORDER BY run_after,id LIMIT ${limit}`,
                  ),
                )
              : [];
          for (const r of deletes) {
            if (now(qd) >= end || remaining() <= 4) break;
            try {
              await remove(qd, r);
              done++;
            } catch {
              failed++;
              await write(
                qd.db,
                stmt(
                  "delete.retry",
                  sql`UPDATE sp_external_deletes SET attempts=attempts+1,state=iif(attempts>=9,'exhausted','pending'),run_after=${retry(time, r.attempts)} WHERE id=${r.id}`,
                ),
              );
            }
          }
          const pending =
            !night && remaining() > 8
              ? await read<Pending>(
                  qd.db,
                  stmt(
                    "queue.due",
                    sql`SELECT * FROM sp_queue WHERE state='pending' AND run_after<=${time} ORDER BY run_after,id LIMIT ${Math.max(0, limit - deletes.length)}`,
                  ),
                )
              : [];
          const targets = new Map(
            (pending.length
              ? await read<Row & { source_keys: string | null }>(
                  qd.db,
                  stmt(
                    "queue.target",
                    sql`SELECT ${columns},(SELECT json_group_array(DISTINCT s.visibility_key ORDER BY s.visibility_key) FROM sp_memory_sources s WHERE s.memory_id=m.id AND s.visibility_key IS NOT NULL) source_keys FROM json_each(${JSON.stringify(pending.map((x) => Number(x.target_id)))}) j CROSS JOIN sp_memories m ON m.id=j.value WHERE m.status='approved' AND m.privacy_state IN ('clean','redacted') LIMIT 100`,
                  ),
                )
              : []
            ).map((m) => [String(m.id), m]),
          );
          const target = (x: Pending) => {
            const m = targets.get(x.target_id);
            if (
              !m ||
              m.scope_generation !== x.generation ||
              m.owner_suspended ||
              (m.expires_at != null && m.expires_at <= time)
            )
              return undefined;
            if (
              x.task === "extract_facts" &&
              (m.lifecycle !== "current" ||
                (m.valid_until != null && m.valid_until <= time))
            )
              return undefined;
            return m;
          };
          // Up to four chunks (two on Free) of one source and audience go to the model in one call, so a misnumbered fact keeps its readers.
          const maxPack = rt.preset === "free" ? 2 : 4;
          const groups = new Map<Pending, Pending[]>(),
            joined = new Set<Pending>(),
            open = new Map<string, Pending[]>();
          for (const x of pending) {
            const m = target(x);
            if (x.task !== "extract_facts") continue;
            const key =
                m?.source_ref &&
                JSON.stringify([
                  m.scope_key,
                  m.is_internal,
                  m.owner_ref ?? null,
                  m.authority === "observed" ? m.proposed_by : null,
                  m.source_ref,
                  m.source_keys,
                ]),
              group = key ? open.get(key) : undefined;
            if (
              group &&
              group.length < maxPack &&
              group.reduce((a, y) => a + target(y)!.body.length, 0) +
                m!.body.length <=
                6000
            ) {
              group.push(x);
              joined.add(x);
            } else {
              groups.set(x, [x]);
              if (key) open.set(key, groups.get(x)!);
            }
          }
          let calls = 0,
            deferred = false;
          for (const x of pending) {
            if (now(qd) >= end || remaining() <= 8) break;
            if (joined.has(x)) continue;
            const batch = groups.get(x) ?? [x],
              items = batch.flatMap((y) => target(y) ?? []);
            if (x.task === "extract_facts") {
              const needsModel = items.some((m) =>
                shouldExtractFacts(m.body, m.title, rowContextHeader(m)),
              );
              if (needsModel && calls >= rt.extractLimit) continue;
              if (remaining() < 14) break;
              if (needsModel) calls++;
            } else if (x.task === "standing") {
              if (calls >= rt.extractLimit) continue;
              if (remaining() < 12) break;
              calls++;
            } else if (
              items[0] &&
              remaining() < syncCost(items[0], x.task) + 4
            ) {
              break;
            }
            const guard = (y: Pending) =>
              sql`id=${y.id} AND generation=${y.generation}`;
            try {
              if (x.task === "extract_facts") {
                const r = await extractAtomicFactsBatch(qd, items, s, {
                  remaining,
                  minRemaining: 7,
                });
                if (r.deferred) {
                  deferred = true;
                  break;
                }
                // A spent day budget waits for the next UTC day without using up an attempt.
                if (r.budget) {
                  await qd.db.batch(
                    batch.map((y) =>
                      stmt(
                        "queue.defer",
                        sql`UPDATE sp_queue SET run_after=${midnight(time)} WHERE ${guard(y)}`,
                      ),
                    ),
                  );
                  continue;
                }
                // An unavailable model is retried later instead of dropping the extraction.
                check(!r.degraded, "DEGRADED");
              } else if (x.task === "standing") {
                if (items[0])
                  check(await placeOpenStanding(qd, items[0], s), "BUDGET");
              } else if (items[0]) {
                if (x.task === "ingest") await reindex(qd, items[0], s);
                await syncCopies(qd, items[0], s);
              }
              await qd.db.batch(
                batch.map((y) =>
                  stmt(
                    "queue.done",
                    sql`DELETE FROM sp_queue WHERE ${guard(y)}`,
                  ),
                ),
              );
              done += batch.length;
            } catch (error) {
              if (error instanceof Error && error.message === "BUDGET") {
                await qd.db.batch(
                  batch.map((y) =>
                    stmt(
                      "queue.defer",
                      sql`UPDATE sp_queue SET run_after=${midnight(time)} WHERE ${guard(y)}`,
                    ),
                  ),
                );
                continue;
              }
              failed += batch.length;
              await qd.db.batch(
                batch.map((y) =>
                  stmt(
                    "queue.retry",
                    sql`UPDATE sp_queue SET attempts=attempts+1,run_after=${retry(time, y.attempts)},state=iif(attempts>=9,'failed','pending') WHERE ${guard(y)}`,
                  ),
                ),
              );
            }
          }
          // The Free plan has no time for a separate consolidation run, so an idle queue tick runs it within the remaining budget.
          if (
            rt.nightlyInCron &&
            done === 0 &&
            !deferred &&
            end - now(qd) > 2000 &&
            remaining() >= 12
          )
            try {
              await lease(
                qd,
                "nightly",
                120000,
                () =>
                  nightly(
                    qd,
                    {
                      scopes: rt.nightlyScopes,
                      budgetMs: Math.max(2000, end - now(qd)),
                    },
                    () => remaining() <= 8,
                  ),
                null,
              );
            } catch {
              failed++;
            }
          const log: Statement[] = [
            stmt(
              "queue.last",
              sql`UPDATE sp_consolidation_state SET health_json=json_set(health_json,'$.queue',${time}) WHERE id=1`,
            ),
            stmt(
              "budget.expire",
              sql`DELETE FROM sp_auth_failures WHERE window_start<${time - 86400000}`,
            ),
          ];
          await qd.db.batch(log);
          return { done, failed };
        },
        { done: 0, failed: 0 },
      );
    },
  };
}
const midnight = (time: number) => {
  const t = new Date(time);
  return (
    Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1) + 60000
  );
};
/** Superseded and historical memories give up their vectors; their rows and full-text entries stay. */
async function purge(d: SpiegelDeps, s: Settings, limit: number) {
  if (s.config.vector?.purgeInactive)
    await write(
      d.db,
      stmt(
        "vector.purge",
        sql`UPDATE sp_memories SET vector_id=NULL WHERE id IN (SELECT m.id FROM sp_memories m WHERE m.vector_id IS NOT NULL AND m.lifecycle IN ('superseded','historical') LIMIT ${limit})`,
      ),
    );
}
export const today = (d: SpiegelDeps) => day(now(d));
const STANDING_WINDOW = 40;
/** Turning a ledger on or raising the version of its rules starts the walk again. */
const saidCursor = (c: Settings["config"]) =>
  "$.standing_cursor_" +
  STANDING_RULES +
  (c.values?.enabled ? "_values_" + VALUE_RULES : "") +
  (c.topics?.enabled ? "_topics_" + TOPIC_RULES : "");
/**
 * Walks digests and task proposals a window at a time, so each run reads a bounded number of rows. A digest whose
 * members changed is removed; a proposal is removed once none of its source memories remain.
 */
async function sweep(
  d: SpiegelDeps,
  config: Settings["config"],
  time: number,
  limit: number,
) {
  const cursor = saidCursor(config);
  const [at] = await read<{
    digest: number | null;
    proposal: number | null;
    stats: number | null;
    standing: number | null;
  }>(
    d.db,
    stmt(
      "sweep.cursor",
      sql`SELECT health_json->>'$.digest_cursor' digest,health_json->>'$.proposal_cursor' proposal,health_json->>'$.stats_cursor' stats,health_json->>${cursor} standing FROM sp_consolidation_state WHERE id=1`,
    ),
  );
  const statsLo = at?.stats ?? 0;
  // Memories stored before standing wishes were read are read once, newest first. At zero there are none left.
  const unread =
    at?.standing !== 0 &&
    (config.standing?.enabled !== false ||
      !!config.values?.enabled ||
      !!config.topics?.enabled);
  const [nextStats, older] = await d.db.batch([
    stmt(
      "stats.backfill.next",
      sql`SELECT max(id) hi FROM (SELECT id FROM sp_memories WHERE id>${statsLo} ORDER BY id LIMIT 500)`,
    ),
    ...(unread
      ? [
          stmt(
            "standing.backfill.next",
            sql`SELECT m.id,m.version,m.body,m.kind,m.origin,m.authority,m.source_ref,${sourceTypeOf("m")} source_type,m.privacy_state,x.thread,x.part,x.piece FROM sp_memories m LEFT JOIN sp_memory_exchange x ON x.memory_id=m.id WHERE m.id<${at?.standing ?? Number.MAX_SAFE_INTEGER} ORDER BY m.id DESC LIMIT ${STANDING_WINDOW}`,
          ),
        ]
      : []),
  ]);
  const statsHi = (nextStats.rows[0] as { hi: number | null })?.hi ?? 0;
  const olderRows = (older?.rows ?? []) as (Row & {
    source_type: string | null;
    thread: string | null;
    part: string | null;
    piece: number | null;
  })[];
  const found = olderRows.flatMap((m) => {
    if (m.privacy_state === "held" || detectInstructionInjection(m.body))
      return [];
    const said = withReportedValues(
      mergeSaid(personText(m), m.kind),
      m,
      m.source_type,
    );
    const same = sql`m.id=${m.id} AND m.version=${m.version} AND m.privacy_state<>'held'`;
    return [
      // A saved turn was read whole, which this chunk of it cannot be.
      ...storeStanding(
        sql`${same} AND NOT EXISTS(SELECT 1 FROM sp_standing t WHERE t.memory_id=m.id)`,
        m.body,
        said,
      ),
      ...storeValues(d, same, m.body, said),
      ...storeTopics(d, same, m.body, said),
    ];
  });
  const digests = sql`SELECT DISTINCT g.digest_id id FROM sp_digest_members g WHERE g.digest_id>${at?.digest ?? 0} ORDER BY g.digest_id LIMIT ${limit}`,
    proposals = sql`SELECT q.id,q.state FROM sp_proposals q WHERE q.id>${at?.proposal ?? 0} ORDER BY q.id LIMIT ${limit}`;
  await d.db.batch([
    stmt(
      "sweep.next",
      sql`UPDATE sp_consolidation_state SET health_json=json_set(health_json,'$.digest_cursor',(SELECT iif(count(*)=${limit},max(id),0) FROM (${digests})),'$.proposal_cursor',(SELECT iif(count(*)=${limit},max(id),0) FROM (${proposals})),'$.stats_cursor',${statsHi}) WHERE id=1`,
    ),
    ...(unread
      ? [
          ...found,
          stmt(
            "standing.backfill.done",
            sql`UPDATE sp_consolidation_state SET health_json=json_set(health_json,${cursor},${olderRows.length === STANDING_WINDOW ? olderRows.at(-1)!.id : 0}) WHERE id=1`,
          ),
        ]
      : []),
    ...(statsHi > statsLo
      ? [
          stmt(
            "stats.backfill",
            sql`INSERT INTO sp_memory_stats(memory_id,scope_key,source_key,tokens) SELECT m.id,m.scope_key,coalesce(m.source_ref,'#'||m.id),iif(f.ident_tokens='',0,length(f.ident_tokens)-length(replace(f.ident_tokens,' ',''))+1)+iif(f.body_tokens='',0,length(f.body_tokens)-length(replace(f.body_tokens,' ',''))+1) FROM sp_memories m CROSS JOIN sp_memory_fts f ON f.rowid=m.id WHERE m.id>${statsLo} AND m.id<=${statsHi} AND +m.status='approved' AND m.privacy_state IN ('clean','redacted') AND NOT EXISTS (SELECT 1 FROM sp_memory_stats s WHERE s.memory_id=m.id)`,
          ),
        ]
      : []),
    stmt(
      "digest.stale",
      sql`DELETE FROM sp_memories WHERE id IN (SELECT w.id FROM (${digests}) w WHERE EXISTS(SELECT 1 FROM sp_digest_members b LEFT JOIN sp_memories m ON m.id=b.memory_id WHERE b.digest_id=w.id AND (m.id IS NULL OR m.status<>'approved' OR m.version<>b.memory_version OR m.expires_at<=${time} OR m.valid_until<=${time})))`,
    ),
    stmt(
      "proposal.orphaned",
      sql`DELETE FROM sp_proposals WHERE id IN (SELECT w.id FROM (${proposals}) w WHERE w.state<>'accepting' AND NOT EXISTS(SELECT 1 FROM sp_proposal_sources a CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE a.proposal_id=w.id))`,
    ),
  ]);
}
