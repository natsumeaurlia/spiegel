import type {
  SpiegelDeps,
  Principal,
  ReviewRequest,
  ReviewQueue,
  ReviewItem,
  ReviewSuccessor,
  ProposalView,
  SqlFragment,
  JobsApi,
} from "./types";
import {
  sql,
  raw,
  stmt,
  read,
  write,
  check,
  hash,
  day,
  ids,
  bounded,
} from "./driver";
import {
  view,
  columns,
  visible,
  keys,
  can,
  internal,
  type Row,
  boundary,
  quote,
  briefLine,
  briefAppendBudget,
  waits,
} from "./policy";
import { store, now, scopeClause, clean, closeSuperseded } from "./store";
import { settings, reserve } from "./settings";
import { queryTerms } from "./text";
import { cardStatus, consolidateProfiles, shownCards } from "./profiles";
const stale = (d: SpiegelDeps, p: Principal) =>
  sql`NOT EXISTS(SELECT 1 FROM sp_proposal_sources a LEFT JOIN sp_memories m ON m.id=a.memory_id WHERE a.proposal_id=q.id AND (m.id IS NULL OR m.version<>a.memory_version OR m.scope_key<>q.scope_key OR m.valid_until<=${now(d)} OR m.valid_from>${now(d)} OR NOT (${visible(d, p)}))) AND EXISTS(SELECT 1 FROM sp_proposal_sources b WHERE b.proposal_id=q.id)`;
export async function proposals(
  d: SpiegelDeps,
  p: Principal,
  where: SqlFragment,
  scope?: string[],
) {
  if (!can(p, "write:approved") || p.kind === "agent") return [];
  const rows = await read<ProposalView & { pins: string }>(
    d.db,
    stmt(
      "review.proposals",
      sql`SELECT q.id,q.scope_key scope,q.is_internal,q.kind,q.title,q.body,q.state,q.result_ref,q.created_at,(SELECT json_group_array(json_object('memory_id',a.memory_id,'memory_version',a.memory_version,'cited',json(iif(a.cited,'true','false')))) FROM sp_proposal_sources a WHERE a.proposal_id=q.id) pins FROM sp_proposals q WHERE q.scope_key IN ${ids(keys(p).filter((x) => !scope || scope.includes(x)))} AND ${where} AND ${stale(d, p)} ORDER BY q.id DESC LIMIT 100`,
      "review",
    ),
  );
  return rows.map(({ pins, ...x }) => ({
    ...x,
    is_internal: !!x.is_internal,
    stands: true,
    sources: JSON.parse(pins),
  }));
}
export async function decideProposal(
  d: SpiegelDeps,
  p: Principal,
  id: number,
  action: "accept" | "dismiss",
) {
  check(["accept", "dismiss"].includes(action));
  const q = (await proposals(d, p, sql`q.id=${id}`))[0];
  check(q, "FORBIDDEN");
  const result = await write(
    d.db,
    stmt(
      "proposal.claim",
      sql`UPDATE sp_proposals AS q SET state=${action === "accept" ? "accepting" : "dismissed"},accepting_at=${now(d)},accepting_by=${p.ref},decided_by=${p.ref},decided_at=${now(d)} WHERE q.id=${id} AND (state='proposed' OR (state='failed_accept' AND ${action}='dismiss')) AND ${stale(d, p)}`,
      "review",
    ),
  );
  check(result.changes, "CONFLICT");
  if (action === "accept") {
    const key = "proposal:" + id;
    const created = d.proposals
      ? await d.proposals.create(q, key)
      : { ref: key };
    await write(
      d.db,
      stmt(
        "proposal.finish",
        sql`UPDATE sp_proposals SET state='accepted',result_ref=${created.ref},decided_at=${now(d)} WHERE id=${id} AND state='accepting'`,
      ),
    );
  }
  return (await proposals(d, p, sql`q.id=${id}`))[0];
}
export async function settleAccepting(d: SpiegelDeps, limit = 20) {
  const rows = await read<{ id: number }>(
    d.db,
    stmt(
      "proposal.unsettled",
      sql`SELECT id FROM sp_proposals WHERE state='accepting' AND accepting_at<=${now(d) - 600000} ORDER BY id LIMIT ${bounded(limit, 20, 20)}`,
    ),
  );
  if (!rows.length) return;
  const settled = await Promise.allSettled(
    rows.map(async ({ id }) => ({
      id,
      result: await d.proposals?.find("proposal:" + id),
    })),
  );
  const ok: { id: number; result: { ref: string } | null | undefined }[] = [];
  let firstError: unknown;
  let hasError = false;
  for (const s of settled) {
    if (s.status === "fulfilled") ok.push(s.value);
    else if (!hasError) {
      hasError = true;
      firstError = s.reason;
    }
  }
  if (ok.length) {
    const time = now(d);
    await d.db.batch(
      ok.map(({ id, result }) =>
        stmt(
          "proposal.settle",
          sql`UPDATE sp_proposals SET state=${result ? "accepted" : "failed_accept"},result_ref=${result?.ref ?? null},decided_at=${time} WHERE state='accepting' AND id=${id}`,
        ),
      ),
    );
  }
  if (hasError) throw firstError;
}
export async function review(
  d: SpiegelDeps,
  p: Principal,
  req: ReviewRequest,
): Promise<ReviewQueue> {
  const limit = bounded(req.limit, 50, 200);
  const list = await store(d).list(p, {
    status: "proposed",
    scope: req.scope,
    limit,
    cursor: req.cursor,
  });
  const items: ReviewItem[] = list.items
    // An automatic summary that lost a member waits for the next night, not for a person.
    .filter(
      (x) =>
        x.authority !== "observed" ||
        !["digest", "dream", "ai"].includes(x.origin),
    )
    .map((memory) => {
      const reasons = [
        ...(memory.privacy_state === "held" ? (["privacy_hold"] as const) : []),
        ...(memory.injection_warning ? (["injection"] as const) : []),
      ];
      return {
        type: "memory",
        memory,
        reasons: reasons.length ? reasons : ["proposed"],
      };
    });
  if (can(p, "write:approved") && p.kind !== "agent") {
    if (list.items.length) {
      const versionById = new Map(list.items.map((m) => [m.id, m.version]));
      const cands = await read<
        Omit<ReviewSuccessor, "pinned"> & {
          src_id: number;
          src_version: number | null;
          pinned: number;
        }
      >(
        d.db,
        stmt(
          "review.successors",
          sql`SELECT e.src_id,e.src_version,b.id,b.version,b.title,b.kind,b.authority,b.pinned,substr(b.body,1,200) excerpt FROM sp_edges e CROSS JOIN sp_memories b ON b.id=e.dst_id WHERE e.src_id IN ${ids(list.items.map((m) => m.id))} AND e.relation='supersedes' AND e.state='proposed' AND (e.dst_version IS NULL OR e.dst_version=b.version) AND b.lifecycle<>'superseded' AND ${visible(d, p, "b")} ORDER BY e.src_id,b.id LIMIT 300`,
          "visible",
        ),
      );
      const bySource = new Map<number, ReviewSuccessor[]>();
      for (const { src_id, src_version, pinned, ...rest } of cands) {
        if (src_version !== null && src_version !== versionById.get(src_id))
          continue;
        const arr = bySource.get(src_id) ?? [];
        arr.push({ ...rest, pinned: !!pinned });
        bySource.set(src_id, arr);
      }
      for (const it of items) {
        if (it.type !== "memory") continue;
        const found = bySource.get(it.memory.id);
        if (found?.length) it.supersedes = found;
      }
      const replaced = await read<{
        src: number;
        id: number;
        title: string;
        body: string;
        changed: number;
      }>(
        d.db,
        stmt(
          "review.replaces",
          sql`SELECT e.src_id src,n.id,n.title,n.body,(n.version<>e.dst_version OR n.superseded_by IS NOT NULL) changed FROM sp_edges e CROSS JOIN sp_memories n ON n.id=e.dst_id WHERE e.src_id IN ${ids(list.items.map((x) => x.id))} AND e.state='proposed' AND e.relation='supersedes' AND ${visible(d, p, "n")} LIMIT 400`,
          "visible",
        ),
      );
      for (const it of items) {
        if (it.type !== "memory") continue;
        const rep = replaced
          .filter((x) => x.src === it.memory.id)
          .map(({ id, title, body, changed }) => ({
            id,
            title,
            body,
            changed: !!changed,
          }));
        if (rep.length) it.replaces = rep;
      }
    }
    const edges = await read<{
      id: number;
      relation: string;
      note: string | null;
      confidence: number | null;
      src_id: number;
      dst_id: number;
    }>(
      d.db,
      stmt(
        "review.edges",
        sql`SELECT e.id,e.src_id,e.dst_id,e.relation,e.note,e.confidence FROM sp_edges e CROSS JOIN sp_memories m ON m.id=e.src_id CROSS JOIN sp_memories n ON n.id=e.dst_id WHERE e.state='proposed' AND m.version=e.src_version AND n.version=e.dst_version AND ${visible(d, p)} AND ${visible(d, p, "n")} AND ${scopeClause(req.scope)} LIMIT ${limit}`,
        "review",
      ),
    );
    if (edges.length) {
      const a = await read<Row>(
        d.db,
        stmt(
          "review.ends",
          sql`SELECT ${columns} FROM sp_memories m WHERE m.id IN ${ids(edges.flatMap((e) => [e.src_id, e.dst_id]))} AND ${visible(d, p)} LIMIT 400`,
          "visible",
        ),
      );
      const map = new Map(a.map((x) => [x.id, view(x)]));
      for (const { src_id, dst_id, ...e } of edges) {
        const from = map.get(src_id),
          to = map.get(dst_id);
        if (from && to) items.push({ type: "edge", ...e, from, to });
      }
    }
    for (const proposal of await proposals(
      d,
      p,
      raw("q.state IN ('proposed','failed_accept')"),
      req.scope,
    ))
      items.push({ type: "proposal", proposal });
  }
  const counts: Record<string, number> = {};
  for (const x of items) counts[x.type] = (counts[x.type] ?? 0) + 1;
  return {
    items: items
      .filter((x) => !req.types || req.types.includes(x.type))
      .slice(0, limit),
    counts,
    next_cursor: list.next_cursor,
  };
}
export async function decideEdge(
  d: SpiegelDeps,
  p: Principal,
  id: number,
  action: "accept" | "reject",
  opts: { replace?: "from" | "to" } = {},
) {
  check(
    can(p, "write:approved") &&
      p.kind !== "agent" &&
      ["accept", "reject"].includes(action),
    "FORBIDDEN",
  );
  const { replace } = opts;
  check(
    replace === undefined ||
      (action === "accept" && ["from", "to"].includes(replace)),
  );
  const time = now(d);
  const old = raw(replace === "from" ? "e.src" : "e.dst"),
    kept = raw(replace === "from" ? "e.dst" : "e.src");
  const close = replace
    ? [
        stmt(
          "review.replace",
          sql`UPDATE sp_memories AS b SET lifecycle='superseded',valid_until=min(coalesce(b.valid_until,${time}),${time}),superseded_by=m.id,updated_at=${time},scope_generation=b.scope_generation+1 FROM sp_edges e JOIN sp_memories m ON m.id=${kept}_id WHERE e.id=${id} AND e.state='proposed' AND b.id=${old}_id AND b.version=${old}_version AND m.version=${kept}_version AND m.scope_key=b.scope_key AND m.status='approved' AND m.superseded_by IS NULL AND b.status='approved' AND b.superseded_by IS NULL AND ${visible(d, p, "m")} AND ${visible(d, p, "b", "manage")}`,
          "review",
        ),
      ]
    : [];
  const batchRes = await d.db.batch([
    ...close,
    stmt(
      "review.edge",
      sql`UPDATE sp_edges AS e SET state=${action === "accept" ? "accepted" : "rejected"},decided_by=${p.ref},decided_at=${time} WHERE id=${id} AND state='proposed' AND EXISTS(SELECT 1 FROM sp_memories m WHERE m.id=e.src_id AND m.version=e.src_version AND ${visible(d, p)}) AND EXISTS(SELECT 1 FROM sp_memories m WHERE m.id=e.dst_id AND m.version=e.dst_version AND ${visible(d, p)} AND (e.relation<>'supersedes' OR (${d.scope.manageable(p, "m")})))${replace ? sql` AND EXISTS(SELECT 1 FROM sp_memories b WHERE b.id=${old}_id AND b.superseded_by=${kept}_id)` : raw("")}`,
      "review",
    ),
    ...(action === "accept" && !replace
      ? [
          closeSuperseded(
            raw("1"),
            time,
            sql`e.id=${id} AND e.decided_by=${p.ref} AND e.decided_at=${time}`,
          ),
        ]
      : []),
  ]);
  const closed = replace ? batchRes[0] : null;
  const result = batchRes[replace ? 1 : 0];
  check(result.changes && (!replace || closed!.changes), "CONFLICT");
}
export const nightly = (async (
  d: SpiegelDeps,
  opts: { scopes?: number; budgetMs?: number } = {},
  stop?: () => boolean,
) => {
  const time = now(d),
    end = opts.budgetMs != null ? time + Math.max(0, opts.budgetMs) : Infinity,
    outOfTime = () => now(d) >= end || !!stop?.(),
    today = day(time),
    db = d.db,
    s = await settings(d),
    result = {
      edges: 0,
      cards: 0,
      digests: 0,
      proposals: 0,
      profiles: 0,
      timelines: 0,
    };
  if (!s.enabled || outOfTime()) return result;
  const state = (
    await read<{ night_cursor: string; last_night_day: string }>(
      db,
      stmt(
        "night.cursor",
        raw(
          "SELECT night_cursor,last_night_day FROM sp_consolidation_state WHERE id=1 LIMIT 1",
        ),
      ),
    )
  )[0];
  if (state.last_night_day === today) return result;
  const limit = bounded(
    opts.scopes,
    s.config.runtime?.preset === "free"
      ? s.config.runtime.nightlyScopes
      : s.config.night.scopes,
    100,
  );
  const fetched = await read<{ scope_key: string }>(
    db,
    stmt(
      "night.scopes",
      sql`SELECT scope_key FROM sp_scopes WHERE scope_key>${state.night_cursor} AND approved_count>=2 ORDER BY scope_key LIMIT ${limit + 1}`,
    ),
  );
  const hasMore = fetched.length > limit;
  const scopes = fetched.slice(0, limit);
  let calls = 0,
    lastScope = state.night_cursor,
    finishedAllScopes = true;
  for (const { scope_key: key } of scopes) {
    if (outOfTime()) {
      finishedAllScopes = false;
      break;
    }
    const p: Principal = { ref: "system", kind: "owner", scopeKeys: [key] };
    // Profiles may pin up to 40 members; the pairs, digest, card and task keep the 20 most recent. Extracted facts
    // repeat their parent, which stays a member.
    const recent = await read<Row>(
        db,
        stmt(
          "night.members",
          sql`SELECT ${columns} FROM sp_memories m WHERE m.scope_key=${key} AND m.origin NOT IN ('digest','dream','ai') AND ${visible(d, p)} AND ${clean} AND (m.valid_until IS NULL OR m.valid_until>${time}) AND (m.valid_from IS NULL OR m.valid_from<=${time}) AND m.lifecycle IN ('current','open_question') ORDER BY m.updated_at DESC LIMIT 40`,
        ),
      ),
      members = recent.slice(0, 20);
    if (members.length < 2) continue;
    // Where nobody asks first, cards apply at once, and links or tasks that only a person could accept are not made.
    const auto = !(await waits(d, key)),
      night = {
        auto,
        run: "night:" + today,
        cards: auto ? await shownCards(d, p, key) : [],
      };
    const tokens = members.map(
      (m) => new Set(queryTerms(m.title + " " + m.body).body),
    );
    const negative =
      /禁止|不可|しない|無効|廃止|\b(no|never|not|disabled?|deny|avoid|stop)\b/i;
    const previous = await read<{ memory_id: number; target_id: number }>(
      db,
      stmt(
        "night.read",
        sql`SELECT r.memory_id,r.target_id FROM sp_pair_reads r CROSS JOIN sp_memories m ON m.id=r.memory_id CROSS JOIN sp_memories t ON t.id=r.target_id WHERE r.memory_id IN ${ids(members.map((x) => x.id))} AND r.memory_version=m.version AND r.target_version=t.version LIMIT 400`,
      ),
    );
    const seen = new Set(previous.map((x) => x.memory_id + ":" + x.target_id));
    const judge = d.decider ?? d.generator;
    const pairs: [
      number,
      number,
      number,
      number,
      string,
      string,
      number | null,
      string | null,
    ][] = [];
    for (let i = 0; !auto && i < members.length; i++)
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i],
          b = members[j];
        if (
          a.is_internal !== b.is_internal ||
          seen.has(a.id + ":" + b.id) ||
          ![...tokens[i]].some((x) => tokens[j].has(x))
        )
          continue;
        let relation =
          negative.test(a.body) !== negative.test(b.body)
            ? "contradicts"
            : a.body === b.body
              ? "duplicates"
              : "extends";
        // Shared words alone are no link. A pair the model has not read yet waits for a later night;
        // where there is no model, equal texts and opposite wording are still worth a look.
        let outcome =
          relation === "duplicates" ||
          (relation === "contradicts" && !(judge && s.ai_enabled))
            ? "ok"
            : "unavailable";
        let confidence: number | null = null;
        let note: string | null = null;
        if (judge && s.ai_enabled && calls < 4 && !outOfTime()) {
          const both = await Promise.all(
            [a, b].map((x) => d.privacy.outbound(x, s)),
          );
          if (!both[0] || !both[1]) outcome = "unsendable";
          else if (
            await reserve(db, s, time, false, a.body.length + b.body.length)
          ) {
            calls++;
            try {
              const answer = await judge.json<{
                relation: string;
                confidence?: number;
                evidence?: string;
              }>(
                boundary +
                  "\nLabel how these two quoted items link. Pick 'none' if unrelated. Provide confidence in [0,1] and a brief proof note.",
                quote(both[0].body) + "\n" + quote(both[1].body),
                {
                  schema: {
                    type: "object",
                    properties: {
                      relation: {
                        type: "string",
                        enum: [
                          "extends",
                          "contradicts",
                          "duplicates",
                          "updates",
                          "none",
                        ],
                      },
                      confidence: { type: "number" },
                      evidence: { type: "string" },
                    },
                    required: ["relation", "confidence", "evidence"],
                    additionalProperties: false,
                  },
                  maxTokens: 128,
                  temperature: 0,
                },
              );
              if (
                [
                  "extends",
                  "contradicts",
                  "duplicates",
                  "updates",
                  "none",
                ].includes(answer?.relation)
              ) {
                relation = answer.relation;
                outcome = "ok";
                if (
                  typeof answer.confidence === "number" &&
                  Number.isFinite(answer.confidence)
                )
                  confidence = Math.min(1, Math.max(0, answer.confidence));
                if (typeof answer.evidence === "string")
                  note = answer.evidence.trim().slice(0, 200) || null;
              } else outcome = "unusable";
            } catch {
              calls = 4;
              outcome = "unavailable";
            }
          }
        }
        pairs.push([
          a.id,
          b.id,
          a.version,
          b.version,
          relation,
          outcome,
          confidence,
          note,
        ]);
      }
    if (pairs.length) {
      const rows = JSON.stringify(pairs);
      const [made] = await db.batch([
        stmt(
          "night.edges",
          sql`INSERT OR IGNORE INTO sp_edges(src_id,dst_id,src_version,dst_version,relation,origin,state,confidence,note) SELECT value->>0,value->>1,value->>2,value->>3,value->>4,'consolidation','proposed',CASE WHEN value->>6 IS NULL THEN NULL ELSE CAST(value->>6 AS REAL) END,value->>7 FROM json_each(${rows}) WHERE value->>4<>'none' AND value->>5='ok'`,
        ),
        stmt(
          "night.pairs",
          sql`INSERT OR REPLACE INTO sp_pair_reads(memory_id,target_id,memory_version,target_version,outcome) SELECT value->>0,value->>1,value->>2,value->>3,value->>5 FROM json_each(${rows}) WHERE value->>5<>'unavailable'`,
        ),
      ]);
      result.edges += made.changes;
    }
    let scopeDone = true;
    for (const isInternal of [0, 1] as const) {
      const group = recent
        .filter((x) => (x.is_internal ? 1 : 0) === isInternal)
        .slice(0, 20);
      if (group.length < 2) continue;
      const pins = JSON.stringify(group.map((x) => [x.id, x.version])),
        fingerprint = await hash(key + ":" + isInternal + ":" + pins);
      const body = group
        .map(
          (x) => `[m${x.id} v${x.version}] ${x.title} ${x.body.slice(0, 180)}`,
        )
        .join("\n");
      for (const kind of ["digest", "card"] as const) {
        if (outOfTime()) {
          scopeDone = false;
          break;
        }
        // The digest repeats the card; it exists so that a person can pick one of the two.
        if (kind === "digest" && (auto || group.length < 4)) continue;
        const fp =
          (kind === "digest" ? "digest:" : "dream:card:") + fingerprint;
        if (
          (
            await read(
              db,
              stmt(
                "night.dismissed",
                sql`SELECT 1 FROM sp_dismissed WHERE fingerprint=${fp} LIMIT 1`,
              ),
            )
          ).length
        )
          continue;
        const saved = await store(d).retain(
          p,
          {
            scope: key,
            kind,
            title: kind === "card" ? "Project Card" : "Digest",
            body,
            ...cardStatus(night, "Project Card", isInternal),
          },
          {
            origin: kind === "card" ? "dream" : "digest",
            fingerprint: fp,
            members: group,
            requireAutoApprove: auto,
            run: night.run,
            ...(isInternal ? { forceInternal: true } : {}),
          },
        );
        result[kind === "card" ? "cards" : "digests"] += saved.created;
      }
      if (!scopeDone || outOfTime()) {
        scopeDone = false;
        break;
      }
      if (auto) continue;
      const title =
        "Review " +
        (group.find((x) => x.lifecycle === "open_question")?.title ||
          group[0].title ||
          group[0].body.slice(0, 72));
      const propInternal = isInternal || +internal(key);
      const [task] = await db.batch([
        stmt(
          "night.propose",
          sql`INSERT OR IGNORE INTO sp_proposals(scope_key,is_internal,kind,title,body,fingerprint) SELECT ${key},${propInternal},'task',${title},${body},${fingerprint} WHERE (SELECT count(*) FROM json_each(${pins}) j CROSS JOIN sp_memories m ON m.id=j.value->>0 AND m.version=j.value->>1 WHERE m.status='approved' AND m.scope_key=${key} AND m.is_internal=${isInternal})=${group.length}`,
        ),
        stmt(
          "night.pins",
          sql`INSERT OR IGNORE INTO sp_proposal_sources(proposal_id,memory_id,memory_version,cited) SELECT q.id,j.value->>0,j.value->>1,1 FROM sp_proposals q CROSS JOIN json_each(${pins}) j WHERE q.fingerprint=${fingerprint}`,
        ),
      ]);
      result.proposals += task.changes;
    }
    if (!scopeDone || outOfTime()) {
      finishedAllScopes = false;
      break;
    }
    try {
      const made = await consolidateProfiles(d, p, key, recent, s, night);
      result.profiles += made.profiles;
      result.timelines += made.timelines;
    } catch {
      /* A member that changed mid-run makes retain refuse the card; the edges and task of this scope still count. */
    }
    if (outOfTime()) {
      finishedAllScopes = false;
      break;
    }
    lastScope = key;
  }
  let counts: {
    stale: number;
    conflicted: number;
    approved: number;
    night_cycle_days: number;
  } | null = null;
  let appendOverflow = false;
  let appendEpochAt = s.brief_epoch_at;
  if (!outOfTime()) {
    const [countRes, appendRes] = await db.batch([
      stmt(
        "health.count",
        sql`SELECT (SELECT (count(*)+${limit}-1)/${limit} FROM sp_scopes WHERE approved_count>=2) night_cycle_days,count(*) approved,coalesce(sum(EXISTS(SELECT 1 FROM sp_memory_sources a CROSS JOIN sp_memory_sources b ON b.source_type=a.source_type AND b.source_ref=a.source_ref WHERE a.memory_id=m.id AND b.created_at>a.created_at AND b.source_version IS NOT a.source_version)),0) stale,coalesce(sum(EXISTS(SELECT 1 FROM sp_edges e WHERE (e.src_id=m.id OR e.dst_id=m.id) AND e.state='accepted' AND e.relation='contradicts')),0) conflicted FROM sp_memories m WHERE status='approved'`,
      ),
      stmt(
        "night.append_check",
        sql`SELECT m.id,m.title,m.body,(SELECT brief_epoch_at FROM sp_settings WHERE id=1) epoch_at FROM sp_memories m WHERE m.status='approved' AND m.lifecycle='current' AND m.authority<>'observed' AND m.kind IN ('rule','decision','denial','preference') AND m.approved_at>(SELECT brief_epoch_at FROM sp_settings WHERE id=1) LIMIT 20`,
      ),
    ]);
    counts = countRes.rows[0] as {
      stale: number;
      conflicted: number;
      approved: number;
      night_cycle_days: number;
    };
    const appendRows = appendRes.rows as {
      id: number;
      title: string;
      body: string;
      epoch_at: number;
    }[];
    if (appendRows.length) {
      appendEpochAt = appendRows[0].epoch_at;
      appendOverflow =
        appendRows.reduce((sum, r) => sum + briefLine(r, "m").length, 0) >
        briefAppendBudget(s);
    }
  }
  if (finishedAllScopes || lastScope !== state.night_cursor) {
    const report = JSON.stringify({
      ...(counts ? { ...counts, counted_at: time } : {}),
      nightly: time,
      ...result,
    });
    const nextDay = finishedAllScopes ? today : state.last_night_day;
    const nextCursor = finishedAllScopes
      ? hasMore
        ? scopes.at(-1)!.scope_key
        : ""
      : lastScope;
    await db.batch([
      stmt(
        "night.done",
        sql`UPDATE sp_consolidation_state SET health_json=json_patch(health_json,${report}),last_night_day=${nextDay},last_dream_day=${nextDay},night_cursor=${nextCursor} WHERE id=1`,
      ),
      stmt(
        "brief.epoch",
        // The second half settles the additions before they outgrow their own share, which would push the first of them out.
        sql`UPDATE sp_settings SET brief_epoch=brief_epoch+1,brief_epoch_at=${time} WHERE id=1 AND ((SELECT count(*) FROM sp_memories WHERE status='approved' AND authority<>'observed' AND kind IN ('rule','decision','denial','preference') AND (approved_at>brief_epoch_at OR (lifecycle='superseded' AND updated_at>brief_epoch_at)))>=20 OR (${+appendOverflow}=1 AND brief_epoch_at=${appendEpochAt}))`,
      ),
    ]);
  }
  return result;
}) satisfies (
  d: SpiegelDeps,
  opts?: Parameters<JobsApi["nightly"]>[0],
  stop?: () => boolean,
) => ReturnType<JobsApi["nightly"]>;
