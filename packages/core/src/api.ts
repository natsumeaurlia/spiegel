import { readFields } from "./recall/fields";
import type {
  RecalledMemory,
  SpiegelDeps,
  Principal,
  Authority,
  MemoryExchange,
  MemoryKind,
  CellMode,
  RetainInput,
  RetainResult,
  GraphRequest,
  GraphView,
  AdminApi,
  PrincipalSummary,
  SkillsApi,
  SkillView,
  BriefRequest,
  BriefResult,
  RecallResult,
  ScopeModeView,
  Spiegel,
} from "./types";
import {
  and,
  raw,
  sql,
  stmt,
  ids,
  read,
  write,
  hash,
  check,
  day,
  ms,
  bounded,
} from "./driver";
import {
  now,
  store,
  scopeClause,
  clean,
  enqueue,
  protect,
  audit,
} from "./store";
import {
  visible,
  asksFirst,
  waits,
  columns,
  view,
  keys,
  can,
  boundary,
  briefLine,
  type BriefEntry,
  type Row,
  safeTerms,
  scrub,
  narrowed,
} from "./policy";
import { detectInstructionInjection, runnable } from "./poisoning";
import { jobs, reindex } from "./queue";
import { unique } from "./text";
import { review, decideEdge, decideProposal } from "./dreaming";
import { decisions } from "./decisions";
import { settings, isCellMode } from "./settings";
import { recall } from "./recall/pipeline";
import { reflect } from "./recall/reflect";
import { media } from "./media";
import { sessions, type SessionMessageInput } from "./session-store";
import { sessionMessage } from "./session-input";
import { evidenceOptions, sessionEvidence } from "./recall/session-evidence";
import {
  dated,
  leadOf,
  passageRoom,
  passages,
  widened,
} from "./recall/reading";
import { undo, commits, commitsStatement, commitView, inUse } from "./undo";
const person = (p: Principal) => can(p, "write:approved") && p.kind !== "agent";
async function cellModeOf(d: SpiegelDeps): Promise<CellMode> {
  if (!d.cell) return "off";
  const s = await settings(d);
  return s.config.runtime?.cellMode ?? "off";
}
const BRIEF_MEMORY_SEGMENTS = new Set([
  "rule",
  "denial",
  "decision",
  "preference",
  "append",
  "exception",
  "auto",
  "open",
  "recent",
  "topic",
]);
function filterBriefLines(text: string, dropIds: ReadonlySet<number>): string {
  if (!dropIds.size) return text;
  const lineRe = /^- \[m(\d+)(?:[\s\]])/;
  return text
    .split("\n")
    .filter((line) => {
      const m = lineRe.exec(line);
      return !(m && dropIds.has(Number(m[1])));
    })
    .join("\n");
}
export function skills(d: SpiegelDeps): SkillsApi {
  const db = d.db;
  async function listWithApprover(
    p: Principal,
    req: {
      scope?: string[];
      status?: SkillView["status"];
      current?: boolean;
    } = {},
    id?: number,
    version?: number,
  ): Promise<(SkillView & { _approvedBy: string | null })[]> {
    const manager = person(p) && !req.current;
    const scope = keys(p).filter((x) => !req.scope || req.scope.includes(x));
    const rows = await read<
      SkillView & { version_json: string; approved_by: string | null }
    >(
      db,
      stmt(
        "skills.list",
        sql`SELECT k.id,k.scope_key scope,k.name,k.title,k.status,k.current_version,v.approved_by,json_object('version',v.version,'description',v.description,'body',v.body,'origin',v.origin,'has_internal',json(iif(v.has_internal,'true','false')),'state',v.state,'sources',json((SELECT json_group_array(json_object('memory_id',x.memory_id,'memory_version',x.memory_version)) FROM sp_skill_sources x WHERE x.version_id=v.id))) version_json FROM sp_skills k CROSS JOIN sp_skill_versions v ON v.skill_id=k.id
 WHERE k.scope_key IN ${ids(scope)} AND ${id ? sql`k.id=${id}` : raw("1")} AND ${req.status ? sql`k.status=${req.status}` : raw("1")} AND ${manager ? (version ? sql`v.version=${version}` : raw("v.version=(SELECT max(version) FROM sp_skill_versions WHERE skill_id=k.id)")) : sql`k.status='active' AND v.version=${inUse(d, "k")}`}
 AND NOT EXISTS(SELECT 1 FROM sp_skill_sources a LEFT JOIN sp_memories m ON m.id=a.memory_id WHERE a.version_id=v.id AND (m.id IS NULL OR m.version<>a.memory_version OR m.lifecycle='superseded' OR m.valid_until<=${now(d)} OR m.valid_from>${now(d)} OR NOT (${visible(d, p)}))) ORDER BY k.id DESC LIMIT 100`,
        "visible",
      ),
    );
    return rows.map(({ version_json, approved_by, ...x }) => ({
      ...x,
      version: JSON.parse(version_json),
      _approvedBy: approved_by,
    }));
  }
  async function list(
    p: Principal,
    req: {
      scope?: string[];
      status?: SkillView["status"];
      current?: boolean;
    } = {},
    id?: number,
    version?: number,
  ): Promise<SkillView[]> {
    return (await listWithApprover(p, req, id, version)).map(
      ({ _approvedBy: _a, ...x }) => x,
    );
  }
  const hasOwnerVersion = async (scope: string, name: string) =>
    (
      await read<{ n: number }>(
        db,
        stmt(
          "skill.owner_check",
          sql`SELECT 1 n FROM sp_skills k CROSS JOIN sp_skill_versions v ON v.skill_id=k.id LEFT JOIN sp_principals op ON op.ref=v.approved_by WHERE k.scope_key=${scope} AND k.name=${name} AND v.state='approved' AND (v.approved_by='owner' OR op.kind='owner') LIMIT 1`,
        ),
      )
    ).length > 0;
  const get = async (p: Principal, id: number, v?: number) =>
    (await list(p, {}, id, v))[0] ?? null;
  return {
    list: (p, req) => list(p, req),
    get,
    async propose(p, i) {
      check(can(p, "write") && keys(p).includes(i.scope), "FORBIDDEN");
      const ownerLocked =
        person(p) &&
        p.kind !== "owner" &&
        (await hasOwnerVersion(i.scope, i.name));
      const auto = !(await waits(d, i.scope)) && !ownerLocked;
      check(auto || ownerLocked || person(p), "FORBIDDEN");
      const t = await safeTerms(d.privacy);
      const text = [i.name, i.title, i.description, i.body].join("\n");
      check(
        text.length <= 20000 && scrub(d.privacy, t, text).state === "clean",
        "PRIVACY_HOLD",
      );
      check(
        !detectInstructionInjection(text) && !runnable(text),
        "INJECTION_REVIEW",
      );
      const pins = [];
      for (const id of i.sources ?? []) {
        const m = await store(d).get(p, id);
        check(
          m && m.scope === i.scope && m.privacy_state !== "held",
          "FORBIDDEN",
        );
        pins.push([m.id, m.version]);
      }
      // The mode is read again in the same transaction, so a scope that has just begun to ask first gets nothing.
      const k = sql`scope_key=${i.scope} AND name=${i.name}${auto ? sql` AND NOT ${asksFirst(d, i.scope)}` : raw("")} AND NOT EXISTS(SELECT 1 FROM sp_principals s WHERE s.ref=${p.ref} AND s.state='suspended')`,
        newest = raw(
          "(SELECT max(n.version) FROM sp_skill_versions n WHERE n.skill_id=k.id)",
        );
      const [, v] = await db.batch([
        stmt(
          "skill.create",
          sql`INSERT OR IGNORE INTO sp_skills(scope_key,name,title,created_by) VALUES(${i.scope},${i.name},${i.title},${p.ref})`,
        ),
        stmt(
          "skill.append",
          sql`INSERT INTO sp_skill_versions(skill_id,version,description,body,origin,state,content_hash,created_by,approved_by) SELECT id,coalesce(${newest},0)+1,${i.description},${i.body},${person(p) ? "user" : "ai"},${auto ? "approved" : "proposed"},${await hash(text)},${p.ref},${auto && person(p) ? p.ref : null} FROM sp_skills k WHERE ${k} RETURNING skill_id,version`,
        ),
        ...(auto
          ? [
              stmt(
                "skill.supersede",
                sql`UPDATE sp_skill_versions AS v SET state='superseded' FROM sp_skills k WHERE ${k} AND v.skill_id=k.id AND v.state='approved' AND v.version<${newest}`,
              ),
              stmt(
                "skill.activate",
                sql`UPDATE sp_skills AS k SET current_version=${newest},status='active' WHERE ${k}`,
              ),
              stmt(
                "commit.skill",
                sql`INSERT INTO sp_commits(target_type,target_id,version,scope_key,actor_ref,created_at) SELECT 'skill',k.id,k.current_version,k.scope_key,${p.ref},${now(d)} FROM sp_skills k WHERE ${k}`,
              ),
            ]
          : []),
        stmt(
          "skill.pin",
          sql`INSERT INTO sp_skill_sources(version_id,memory_id,memory_version) SELECT (SELECT v.id FROM sp_skills k CROSS JOIN sp_skill_versions v ON v.skill_id=k.id WHERE ${k} ORDER BY v.version DESC LIMIT 1),value->>0,value->>1 FROM json_each(${JSON.stringify(pins)})`,
        ),
      ]);
      const a = v.rows[0] as { skill_id: number; version: number } | undefined;
      check(a, "CONFLICT");
      return (await get(p, a.skill_id, a.version))!;
    },
    async decide(p, id, version, action) {
      const k = await get(p, id, version);
      check(
        ["proposed", "approved"].includes(k?.version?.state ?? "") && person(p),
        "FORBIDDEN",
      );
      if (p.kind !== "owner" && k && (await hasOwnerVersion(k.scope, k.name)))
        check(false, "FORBIDDEN");
      const ss = [
        stmt(
          "skill.decide",
          sql`UPDATE sp_skill_versions SET state=${action === "approve" ? "approved" : "rejected"},approved_by=${p.ref} WHERE skill_id=${id} AND version=${version} AND (state='proposed' OR (state='approved' AND ${action === "approve" ? raw("1") : raw("approved_by IS NULL")}))`,
        ),
      ];
      if (action === "approve")
        ss.push(
          stmt(
            "skill.supersede",
            sql`UPDATE sp_skill_versions SET state='superseded' WHERE skill_id=${id} AND version<>${version} AND state='approved' AND EXISTS(SELECT 1 FROM sp_skill_versions WHERE skill_id=${id} AND version=${version} AND state='approved')`,
          ),
          stmt(
            "skill.activate",
            sql`UPDATE sp_skills SET current_version=${version},status='active' WHERE id=${id} AND EXISTS(SELECT 1 FROM sp_skill_versions WHERE skill_id=${id} AND version=${version} AND state='approved')`,
          ),
          stmt(
            "commit.skill",
            sql`INSERT INTO sp_commits(target_type,target_id,version,scope_key,actor_ref,created_at) SELECT 'skill',k.id,k.current_version,k.scope_key,${p.ref},${now(d)} FROM sp_skills k WHERE k.id=${id} AND k.current_version=${version}`,
          ),
        );
      else
        ss.push(
          stmt(
            "skill.fall_back",
            sql`UPDATE sp_skills AS k SET current_version=${inUse(d, "k")},status=iif(${inUse(d, "k")} IS NULL,'draft','active') WHERE k.id=${id} AND k.current_version=${version}`,
          ),
        );
      check((await db.batch(ss))[0].changes, "CONFLICT");
      return (await get(p, id, version))!;
    },
    async report(p, id, version, outcome, note = "") {
      check(typeof note === "string" && note.length <= 2000);
      check(
        ["success", "failure", "partial"].includes(outcome) &&
          (await get(p, id, version))?.version?.version === version,
        "FORBIDDEN",
      );
      const kept = note
        ? scrub(d.privacy, await safeTerms(d.privacy), note)
        : { state: "clean", text: "" };
      check(kept.state !== "held", "PRIVACY_HOLD");
      await write(
        db,
        stmt(
          "skill.feedback",
          sql`INSERT INTO sp_skill_feedback(skill_id,version,outcome,note) VALUES(${id},${version},${outcome},${kept.text})`,
        ),
      );
    },
  };
}
const LISTED = 60;
/** Kinds a person states and every session must follow, in the order they are read. */
const STATED = ["rule", "denial", "decision", "preference"] as const;
export async function brief(
  d: SpiegelDeps,
  p: Principal,
  r: BriefRequest,
): Promise<BriefResult> {
  const s = await settings(d),
    time = now(d),
    segments: BriefResult["segments"] = [];
  if (p.kind === "link")
    return {
      text: boundary + "\n",
      segments: [],
      cache: {
        stable_chars: 0,
        stable_hash: await hash(""),
        epoch: s.brief_epoch,
      },
      omitted: 0,
    };
  const max =
    Math.max(200, Math.min(r.tokens ?? s.config.brief.tokens, 8000)) * 3;
  const share = (k: string) =>
    Math.floor(
      max * ((s.config.brief.shares as Record<string, number>)[k] ?? 0),
    );
  const live = and(
    visible(d, p),
    r.scope?.length === 1
      ? sql`m.scope_key=${r.scope[0]}`
      : scopeClause(r.scope),
    clean,
    sql`(m.valid_from IS NULL OR m.valid_from<=${time})`,
    sql`(m.valid_until IS NULL OR m.valid_until>${time})`,
  );
  // Newest first, so a full list drops older entries rather than recent ones.
  const newest = (
    where: ReturnType<typeof sql>,
    more = raw(""),
    by = raw(""),
  ) =>
    stmt(
      "brief.kind",
      sql`SELECT ${columns}${more} FROM sp_memories m${by} WHERE +m.lifecycle='current' AND ${where} AND ${live} ORDER BY m.pinned DESC,m.approved_at DESC,m.id DESC LIMIT ${LISTED}`,
      "visible",
    );
  const settled = sql`coalesce(m.approved_at,0)<=${s.brief_epoch_at}`;
  // A person stands behind these: neither an agent's own approval nor a sentence a model wrote.
  // Older versions left human-approved rows as `candidate`, so exclude `observed` rather than requiring `stated`.
  const reviewed = raw(
    "(m.authority<>'observed' AND m.origin NOT IN ('ai','digest','dream'))",
  );
  const lists = (
    await d.db.batch([
      // The settled lists and the additions are read apart, so an addition never pushes a settled entry out.
      ...STATED.map((k) =>
        newest(sql`m.kind=${k} AND ${reviewed} AND ${settled}`),
      ),
      stmt(
        "brief.kind",
        sql`SELECT ${columns} FROM sp_memories m INDEXED BY idx_sp_memories_reviewed WHERE m.status='approved' AND m.lifecycle='current' AND m.kind IN ('rule','denial','decision','preference','exception') AND m.kind<>'exception' AND ${reviewed} AND m.approved_at>${s.brief_epoch_at} AND ${live} ORDER BY m.pinned DESC,m.approved_at DESC,m.id DESC LIMIT ${LISTED}`,
        "visible",
      ),
      newest(sql`m.kind='exception' AND ${reviewed}`),
      newest(raw("m.kind='card'")),
      stmt(
        "brief.open",
        sql`SELECT ${columns} FROM sp_memories m WHERE m.lifecycle='open_question' AND ${live} ORDER BY +m.updated_at DESC,m.id DESC LIMIT 20`,
        "visible",
      ),
      // What a session chunk said is found by recall; the list keeps notes someone chose to save.
      stmt(
        "brief.recent",
        sql`SELECT ${columns} FROM sp_memories m INDEXED BY idx_sp_memories_notes WHERE m.status='approved' AND m.lifecycle='current' AND (m.title<>'' OR m.source_ref IS NULL) AND m.kind IN ('observation','fact','handoff') AND ${live} ORDER BY m.updated_at DESC,m.id DESC LIMIT 10`,
        "visible",
      ),
      newest(
        raw(
          "m.kind IN ('rule','denial','decision','exception','preference') AND m.authority='observed'",
        ),
        raw(
          ",(SELECT max(c.id) FROM sp_commits c WHERE c.target_type='memory' AND c.target_id=m.id AND c.undone_at IS NULL) commit_id",
        ),
        raw(" INDEXED BY idx_sp_memories_learned"),
      ),
      commitsStatement(d, p, { scope: r.scope, changes: true }, 5, true),
    ])
  ).map((x) => x.rows);
  const [
    rule,
    denial,
    decision,
    preference,
    added,
    exception,
    card,
    open,
    recent,
  ] = lists.slice(0, 9).map((x) => (x as Row[]).map(view));
  const fetchedReviewed =
    rule.length +
    denial.length +
    decision.length +
    preference.length +
    added.length +
    exception.length;
  const totalReviewed = [
    rule,
    denial,
    decision,
    preference,
    added,
    exception,
  ].some((x) => x.length === LISTED)
    ? Number(
        (
          await read<{ n: number }>(
            d.db,
            stmt(
              "brief.total",
              sql`SELECT count(*) n FROM sp_memories m INDEXED BY idx_sp_memories_reviewed WHERE m.status='approved' AND m.lifecycle='current' AND m.kind IN ('rule','denial','decision','preference','exception') AND ${reviewed} AND ${live}`,
              "visible",
            ),
          )
        )[0]?.n ?? 0,
      )
    : fetchedReviewed;
  // The brackets say who wrote an entry nobody confirmed and which number takes it back.
  const learned = (lists[9] as (Row & { commit_id: number | null })[]).map(
      (x) => ({
        ...view(x),
        note: "auto:" + x.proposed_by + (x.commit_id ? " c" + x.commit_id : ""),
      }),
    ),
    changes = lists[10].map(commitView).map((x) => ({
      id: x.id,
      title: x.title || x.excerpt.slice(0, 80),
      body: "",
      note: [
        (x.type === "skill" ? "s" : "m") + x.target_id,
        "auto:" + x.actor,
        ...x.replaced.map((id) => "replaced m" + id),
        ...x.conflicts.map((id) => "disagrees with locked m" + id),
      ].join(" "),
    }));
  const skillRows =
    r.include?.skills === false
      ? []
      : (
          await skills(d).list(p, {
            status: "active",
            scope: r.scope,
            current: true,
          })
        ).map((x) => x);
  let activeSkills: { id: number; title: string; body: string }[] = [];
  if (r.include?.skills !== false && skillRows.length) {
    const approvers = new Map(
      (
        await read<{
          id: number;
          approved_by: string | null;
          approver_kind: string | null;
        }>(
          d.db,
          stmt(
            "brief.skill_approvers",
            sql`SELECT k.id,v.approved_by,op.kind approver_kind FROM sp_skills k CROSS JOIN sp_skill_versions v ON v.skill_id=k.id AND v.version=${inUse(d, "k")} LEFT JOIN sp_principals op ON op.ref=v.approved_by WHERE k.id IN ${ids(skillRows.map((x) => x.id))}`,
          ),
        )
      ).map((x) => [x.id, x]),
    );
    const rankSkill = (id: number) => {
      const a = approvers.get(id);
      const by = a?.approved_by ?? null;
      return by && (by === "owner" || a?.approver_kind === "owner")
        ? 0
        : by
          ? 1
          : 2;
    };
    activeSkills = [...skillRows]
      .sort((a, b) => rankSkill(a.id) - rankSkill(b.id) || b.id - a.id)
      .map((x) => ({ id: x.id, title: x.title, body: x.version!.description }));
  }
  const indexEntries = [
    ...rule,
    ...denial,
    ...decision,
    ...preference,
    ...exception,
  ]
    .filter((x) => x.canonical_name)
    .map((x) => ({ ...x, body: x.canonical_name! }));
  const hasReviewed =
    rule.length +
      denial.length +
      decision.length +
      preference.length +
      added.length +
      exception.length >
    0;
  let text = hasReviewed
      ? "A person approved the rules, denials and decisions below. Follow them unless the user says otherwise.\n"
      : "",
    spare = Object.entries({
      denial,
      decision,
      preference,
      exception,
      open,
      index: indexEntries,
      recent: r.include?.recent === false ? [] : recent,
      card: r.include?.cards === false ? [] : card,
      topic: r.topic ? [1] : [],
      skills: activeSkills,
      changes,
    }).reduce((a, [k, v]) => a + (v.length ? 0 : share(k)), 0),
    omitted = 0;
  const settledBudget =
    share("rule") + share("denial") + share("decision") + share("preference");
  let settledUsed = 0;
  /** Fills one list from its own share plus what earlier lists left over, and notes overflow without a count. */
  function append(name: string, m: BriefEntry[], stable = false, mark = "m") {
    const begin = text.length,
      own = name === "append",
      room = Math.min(
        own
          ? share(name) + Math.max(0, settledBudget - settledUsed)
          : share(name) + spare,
        max - text.length,
      ),
      picked: BriefEntry[] = [];
    let used = 0;
    for (const x of m) {
      const n = briefLine(x, mark).length;
      if (used + n > room) continue;
      used += n;
      picked.push(x);
    }
    // Entries come out in ID order, so appending an entry leaves prior rows untouched.
    for (const x of picked.sort((a, b) => a.id - b.id))
      text += briefLine(x, mark);
    // A fixed line, so the text stays the same while entries nobody sees come and go.
    if (picked.length < m.length)
      text += `- more ${name}: use ${name === "skills" ? "list_skills" : "recall"}\n`;
    if ((STATED as readonly string[]).includes(name)) settledUsed += used;
    if (!own) spare = Math.max(0, room - used);
    if (picked.length)
      segments.push({
        name,
        stable,
        chars: text.length - begin,
        ids: picked.map((x) => x.id),
      });
    return m.length - picked.length;
  }
  omitted += append("rule", rule, true);
  omitted += append("denial", denial, true);
  omitted += append("decision", decision, true);
  omitted += append("preference", preference, true);
  omitted += append("append", added, true);
  omitted += append("exception", exception, true);
  omitted += Math.max(
    0,
    totalReviewed -
      (rule.length +
        denial.length +
        decision.length +
        preference.length +
        added.length +
        exception.length),
  );
  const cache = {
    stable_chars: text.length,
    stable_hash: await hash(text),
    epoch: s.brief_epoch,
  };
  if (omitted)
    text += `(${omitted} more are not shown. Search before you act on something they may cover.)\n`;
  // Obeyed, but apart from what a person approved and outside the cached part, so learning never moves that part.
  if (learned.length) {
    text +=
      "Learned automatically and in force. Follow these too; where one disagrees with an entry above or with the user, that wins.\n";
    append("auto", learned);
  }
  text += boundary + "\n";
  append("open", open);
  append("index", indexEntries);
  if (r.include?.recent !== false) append("recent", recent);
  if (r.include?.cards !== false) append("card", card);
  if (r.topic)
    append(
      "topic",
      (
        await recall(
          {
            ...d,
            embedder: undefined,
            vectors: undefined,
            reranker: undefined,
            agentMemory: undefined,
          },
          p,
          {
            query: r.topic,
            scope: r.scope,
            referenceTime: r.referenceTime,
            timeZone: r.timeZone,
            standing: false,
            history: false,
            timeline: false,
          },
        )
      ).memories,
    );
  if (r.include?.skills !== false)
    omitted += append("skills", activeSkills, false, "s");
  if (changes.length) {
    text += "Latest automatic changes. Undo one by its c number.\n";
    append("changes", changes, false, "c");
  }
  return { text, segments, cache, omitted };
}
export async function graph(
  d: SpiegelDeps,
  p: Principal,
  r: GraphRequest,
): Promise<GraphView> {
  const max = bounded(r.limit, 200, 400),
    nodes: GraphView["nodes"] = [],
    edges: GraphView["edges"] = [];
  const records = (
    await store(d).list(p, { scope: r.scope, limit: Math.min(max, 200) })
  ).items.filter((x) => x.privacy_state !== "held");
  const use = ids(records.map((x) => x.id)),
    mem = (n: number) => "m" + n;
  const [mentions, links, stats] = await d.db.batch([
    stmt(
      "graph.mentions",
      sql`SELECT e.id,e.display,e.scope_key,t.memory_id FROM sp_entity_mentions t CROSS JOIN sp_entities e ON e.id=t.entity_id CROSS JOIN sp_memories m ON m.id=t.memory_id WHERE t.memory_id IN ${use} AND ${visible(d, p)} ORDER BY e.df DESC LIMIT 2000`,
      "visible",
    ),
    stmt(
      "graph.links",
      sql`SELECT src_id,dst_id,relation,state FROM sp_edges e CROSS JOIN sp_memories m ON m.id=e.src_id CROSS JOIN sp_memories n ON n.id=e.dst_id WHERE src_id IN ${use} AND dst_id IN ${use} AND (e.src_version IS NULL OR m.version=e.src_version) AND (e.dst_version IS NULL OR n.version=e.dst_version) AND (e.state='accepted' OR (e.state='proposed' AND ${+(!!r.include?.proposed && can(p, "write:approved"))})) AND ${visible(d, p)} AND ${visible(d, p, "n")} LIMIT 1000`,
      "visible",
    ),
    stmt(
      "graph.uses",
      sql`SELECT target_id id,sum(count) n FROM sp_usage WHERE target_type='memory' AND event='used' AND target_id IN ${use} GROUP BY target_id LIMIT 400`,
    ),
  ]);
  const usage = new Map(
    (stats.rows as { id: number; n: number }[]).map((x) => [x.id, x.n]),
  );
  const added = new Set<string>();
  function add(x: GraphView["nodes"][number]) {
    if (!added.has(x.id)) {
      nodes.push(x);
      added.add(x.id);
    }
  }
  function edge(
    a: string,
    b: string,
    relation: string,
    state: "accepted" | "proposed" = "accepted",
  ) {
    if (!r.relations || r.relations.includes(relation))
      edges.push({ source: a, target: b, relation, state, weight: 1 });
  }
  const sources = new Map<string, string>();
  for (const m of records) {
    add({
      id: mem(m.id),
      type: "memory",
      label: m.title || m.canonical_name || m.body.slice(0, 72),
      kind: m.kind,
      status: m.status,
      lifecycle: m.lifecycle,
      scope: m.scope,
      uses: usage.get(m.id) ?? 0,
      occurred_start: m.occurred_start,
      mentioned_at: m.mentioned_at,
    });
  }
  for (const m of records) {
    const id = "c:" + m.scope;
    add({ id, type: "scope", label: m.scope, uses: 0 });
    edge(mem(m.id), id, "scope");
    if (r.include?.sources !== false)
      for (const s of m.sources) {
        const key = s.type + ":" + s.ref;
        const src = sources.get(key) ?? "s" + sources.size;
        sources.set(key, src);
        add({ id: src, type: "source", label: key, uses: 0 });
        edge(mem(m.id), src, "evidenced_by");
      }
    const next = records.find(
      (x) =>
        m.source_ref &&
        m.source_ref === x.source_ref &&
        x.source_seq === (m.source_seq ?? 0) + 1,
    );
    if (next) edge(mem(m.id), mem(next.id), "temporal_next");
  }
  if (r.include?.entities !== false)
    for (const x of mentions.rows as {
      id: number;
      display: string;
      memory_id: number;
      scope_key: string;
    }[]) {
      add({
        id: "e" + x.id,
        type: "entity",
        label: x.display,
        scope: x.scope_key,
        uses: 0,
      });
      edge(mem(x.memory_id), "e" + x.id, "mention");
    }
  for (const x of links.rows as {
    src_id: number;
    dst_id: number;
    relation: string;
    state: "accepted" | "proposed";
  }[])
    edge(mem(x.src_id), mem(x.dst_id), x.relation, x.state);
  if (r.include?.skills !== false)
    for (const k of await skills(d).list(p, {
      scope: r.scope,
      status: "active",
    })) {
      add({
        id: "k" + k.id,
        type: "skill",
        label: k.title,
        scope: k.scope,
        uses: 0,
      });
      for (const x of k.version?.sources ?? [])
        edge("k" + k.id, mem(x.memory_id), "derived_from");
    }
  const center = r.center ? mem(r.center) : null;
  const shown = nodes
    .filter(
      (x) =>
        !center ||
        x.id === center ||
        edges.some(
          (e) =>
            (e.source === center && e.target === x.id) ||
            (e.target === center && e.source === x.id),
        ),
    )
    .slice(0, max);
  const set = new Set(shown.map((x) => x.id));
  return {
    nodes: shown,
    edges: edges.filter((x) => set.has(x.source) && set.has(x.target)),
    truncated: nodes.length > max || records.length >= 200,
    scopes: keys(p).map((key) => ({ key, label: key })),
  };
}
export function validPrincipalRef(
  ref: unknown,
  allowEmpty = false,
): ref is string {
  if (typeof ref !== "string" || ref.length > 128) return false;
  if (!allowEmpty && ref.length === 0) return false;
  return [...ref].every((ch) => {
    const c = ch.charCodeAt(0);
    return c >= 0x20 && !(c >= 0x7f && c <= 0x9f);
  });
}
function encodePrincipalCursor(ref: string): string {
  if (/^[\x21-\x7e]+$/.test(ref) && !ref.startsWith("b64:")) return ref;
  const bytes = new TextEncoder().encode(ref);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return (
    "b64:" +
    btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  );
}
function decodePrincipalCursor(cursor: string): string {
  if (!cursor.startsWith("b64:")) {
    check(validPrincipalRef(cursor, true));
    return cursor;
  }
  const body = cursor.slice(4);
  check(
    body.length > 0 &&
      body.length <= 512 &&
      /^[A-Za-z0-9_-]+$/.test(body) &&
      body.length % 4 !== 1,
  );
  let decoded: string;
  try {
    const pad = body.length % 4 ? "=".repeat(4 - (body.length % 4)) : "";
    const bin = atob(body.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    check(false);
  }
  check(validPrincipalRef(decoded, true));
  return decoded;
}
function admin(d: SpiegelDeps): AdminApi {
  const db = d.db,
    requireAdmin = (p: Principal) => check(can(p, "admin"), "FORBIDDEN"),
    requireOwnerAdmin = (p: Principal) =>
      check(p.kind === "owner" && can(p, "admin"), "FORBIDDEN");
  async function state() {
    return JSON.parse(
      (
        await read<{ health_json: string }>(
          db,
          stmt(
            "admin.state",
            raw(
              "SELECT health_json FROM sp_consolidation_state WHERE id=1 LIMIT 1",
            ),
          ),
        )
      )[0].health_json,
    );
  }
  async function scopeModes(p: Principal) {
    requireAdmin(p);
    return read<ScopeModeView>(
      db,
      stmt(
        "scope.modes",
        sql`SELECT j.value scope,coalesce(q.review_mode,'auto') review_mode,q.set_by,q.set_at FROM json_each(${JSON.stringify(keys(p))}) j LEFT JOIN sp_scope_modes q ON q.scope_key=j.value ORDER BY 1`,
      ),
    );
  }
  return {
    async settings(p) {
      requireAdmin(p);
      return settings(d);
    },
    scopeModes,
    async setScopeMode(p, { scope, review_mode, expected }) {
      requireOwnerAdmin(p);
      const modes = ["auto", "approve"];
      check(modes.includes(review_mode) && modes.includes(expected));
      check(keys(p).includes(scope), "FORBIDDEN");
      const time = now(d);
      const [set] = await db.batch([
        stmt(
          "scope.mode_set",
          sql`INSERT INTO sp_scope_modes(scope_key,review_mode,set_by,set_at) SELECT ${scope},${review_mode},${p.ref},${time} WHERE coalesce((SELECT review_mode FROM sp_scope_modes WHERE scope_key=${scope}),'auto')=${expected} ON CONFLICT(scope_key) DO UPDATE SET review_mode=excluded.review_mode,set_by=excluded.set_by,set_at=excluded.set_at`,
          "write",
        ),
        audit(p.ref, "scope.mode", scope + ":" + expected + "->" + review_mode),
      ]);
      check(set.changes, "CONFLICT");
      return { scope, review_mode, set_by: p.ref, set_at: time };
    },
    async updateSettings(p, patch) {
      requireAdmin(p);
      const prev = await settings(d);
      const fields = [
        "enabled",
        "ai_enabled",
        "blob_enabled",
        "vector_enabled",
        "agent_memory_enabled",
        "daily_calls",
        "daily_tokens",
        "search_daily_calls",
        "search_daily_tokens",
        "rerank_mode",
      ] as const;
      const changes = [],
        values = [],
        auditItems: string[] = [];
      for (const k of fields) {
        if (patch[k] === undefined) continue;
        const v = patch[k];
        check(
          k === "rerank_mode"
            ? ["off", "on", "auto"].includes(String(v))
            : k.endsWith("enabled")
              ? typeof v === "boolean"
              : Number.isSafeInteger(v) && Number(v) >= 0,
        );
        changes.push(k + "=?");
        values.push(typeof v === "boolean" ? +v : v!);
        auditItems.push(`${k}:${String(prev[k])}->${String(v)}`);
      }
      let nextLegacyReads: boolean | undefined = patch.legacy_reads;
      if (nextLegacyReads !== undefined)
        check(typeof nextLegacyReads === "boolean");
      let nextCellMode: CellMode | undefined = patch.cell_mode;
      if (nextCellMode !== undefined) check(isCellMode(nextCellMode));
      if (patch.config !== undefined) {
        check(
          !!patch.config &&
            typeof patch.config === "object" &&
            !Array.isArray(patch.config) &&
            Object.keys(patch.config).every((k) => k === "runtime"),
        );
        const rt = patch.config.runtime;
        if (rt !== undefined) {
          check(
            !!rt &&
              typeof rt === "object" &&
              !Array.isArray(rt) &&
              Object.keys(rt).every(
                (k) => k === "legacyReads" || k === "cellMode",
              ),
          );
          if (rt.legacyReads !== undefined) {
            check(typeof rt.legacyReads === "boolean");
            check(
              nextLegacyReads === undefined ||
                nextLegacyReads === rt.legacyReads,
            );
            nextLegacyReads = rt.legacyReads;
          }
          if (rt.cellMode !== undefined) {
            check(isCellMode(rt.cellMode));
            check(nextCellMode === undefined || nextCellMode === rt.cellMode);
            nextCellMode = rt.cellMode;
          }
        }
      }
      if (patch.auto_approve_agent_writes !== undefined) {
        check(typeof patch.auto_approve_agent_writes === "boolean");
        auditItems.push(
          `auto_approve_agent_writes:${String(prev.auto_approve_agent_writes)}->${String(patch.auto_approve_agent_writes)}`,
        );
      }
      if (nextLegacyReads !== undefined)
        auditItems.push(
          `legacy_reads:${String(!!prev.config.runtime?.legacyReads)}->${String(nextLegacyReads)}`,
        );
      if (nextCellMode !== undefined)
        auditItems.push(
          `cell_mode:${prev.config.runtime?.cellMode ?? "off"}->${nextCellMode}`,
        );
      const consent =
        patch.consent_at !== undefined ? !!patch.consent_at : !!prev.consent_at;
      const rotate =
        !!prev.consent_at !== consent ||
        fields.some(
          (k) =>
            k.endsWith("enabled") &&
            patch[k] !== undefined &&
            patch[k] !== prev[k],
        );
      if (rotate) {
        changes.push(
          "consent_generation=consent_generation+1",
          "consent_at=?",
          "consent_by=?",
        );
        values.push(consent ? now(d) : null, consent ? p.ref : null);
        auditItems.push(
          `consent:${String(!!prev.consent_at)}->${String(consent)}`,
        );
      }
      const expectedAutoApprove =
        patch.expected_auto_approve_agent_writes !== undefined
          ? (check(
              typeof patch.expected_auto_approve_agent_writes === "boolean",
            ),
            sql` AND coalesce(json_extract(config_json,'$.autoApproveAgentWrites'),${+(d.config?.autoApproveAgentWrites ?? true)})=${+patch.expected_auto_approve_agent_writes}`)
          : raw("");
      check(
        changes.length ||
          patch.auto_approve_agent_writes !== undefined ||
          nextLegacyReads !== undefined ||
          nextCellMode !== undefined,
      );
      const rev = crypto.randomUUID();
      const jsonArgs: string[] = [];
      const jsonVals: string[] = [];
      if (patch.auto_approve_agent_writes !== undefined) {
        jsonArgs.push("'$.autoApproveAgentWrites',json(?)");
        jsonVals.push(JSON.stringify(patch.auto_approve_agent_writes));
      }
      if (nextLegacyReads !== undefined || nextCellMode !== undefined) {
        const rtArgs: string[] = [];
        if (nextLegacyReads !== undefined) {
          rtArgs.push("'$.legacyReads',json(?)");
          jsonVals.push(JSON.stringify(nextLegacyReads));
        }
        if (nextCellMode !== undefined) {
          rtArgs.push("'$.cellMode',json(?)");
          jsonVals.push(JSON.stringify(nextCellMode));
        }
        jsonArgs.push(
          `'$.runtime',json_set(iif(json_type(config_json,'$.runtime')='object',json_extract(config_json,'$.runtime'),json('{}')),${rtArgs.join(",")})`,
        );
      }
      jsonArgs.push("'$._rev',?");
      jsonVals.push(rev);
      changes.push(`config_json=json_set(config_json,${jsonArgs.join(",")})`);
      values.push(...jsonVals);
      const auditTarget = auditItems.join(",").slice(0, 500);
      const applied = sql`EXISTS(SELECT 1 FROM sp_settings WHERE id=1 AND json_extract(config_json,'$._rev')=${rev})`;
      const list = [
        stmt(
          "admin.settings",
          sql`UPDATE sp_settings SET ${raw(changes.join(","), ...values)} WHERE id=1 AND consent_generation=${prev.consent_generation}${expectedAutoApprove}`,
        ),
        stmt(
          "audit.settings.update",
          sql`INSERT INTO sp_audit_log(actor_ref,action,target) SELECT ${p.ref},'settings.update',${auditTarget} WHERE ${applied}`,
          "write",
        ),
      ];
      if (!!prev.consent_at !== consent) {
        const action = consent ? "consent.grant" : "consent.withdraw";
        list.push(
          stmt(
            "audit." + action,
            sql`INSERT INTO sp_audit_log(actor_ref,action,target) SELECT ${p.ref},${action},'' WHERE ${applied}`,
            "write",
          ),
        );
      }
      if (rotate) {
        list.push(
          stmt(
            "copies.revoke",
            sql`UPDATE sp_memories SET vector_id=NULL,blob_key=NULL,external_memory_id=NULL,sync_state='local_only',scope_generation=scope_generation+1 WHERE status='approved' AND ${applied}`,
            "write",
          ),
        );
        if (consent) list.push(enqueue(applied));
      }
      list.push(
        stmt(
          "admin.settings.clear_rev",
          sql`UPDATE sp_settings SET config_json=json_remove(config_json,'$._rev') WHERE id=1 AND json_extract(config_json,'$._rev')=${rev}`,
          "write",
        ),
      );
      const [updated] = await db.batch(list);
      check(updated.changes, "CONFLICT");
      if (d.cell && nextCellMode !== undefined && nextCellMode !== "off") {
        await d.cell.ensureSeeded(now(d));
      }
      return settings(d);
    },
    async overview(p) {
      requireAdmin(p);
      const counts = await read<{ status: string; n: number }>(
        db,
        stmt(
          "admin.overview",
          sql`SELECT status,count(*) n FROM sp_memories m WHERE ${visible(d, p, "m", "manage")} GROUP BY status LIMIT 10`,
          "review",
        ),
      );
      const h = await state();
      return {
        counts: Object.fromEntries(counts.map((x) => [x.status, x.n])),
        bindings: {
          DB: "ok",
          VECTORIZE: d.vectors ? "ok" : "missing",
          AI: d.embedder ? "ok" : "missing",
          R2: d.blobs ? "ok" : "missing",
          AGENT_MEMORY: d.agentMemory ? "ok" : "missing",
        },
        last_cron: { queue: h.queue ?? null, nightly: h.nightly ?? null },
      };
    },
    async health(p) {
      requireAdmin(p);
      const time = now(d),
        since = day(time - 6 * 86400000),
        h = await state();
      const [a, b, c] = await db.batch([
        stmt(
          "health.search",
          sql`SELECT sum(search_total) total,sum(search_fallback) fallback,sum(search_empty) empty,sum(search_error) errors FROM sp_budget WHERE day>=${since}`,
        ),
        stmt(
          "health.usage",
          sql`SELECT sum(iif(event='used',count,0)) used,sum(iif(event='retrieved',count,0)) retrieved FROM sp_usage WHERE target_type='memory' AND day>=${since} AND event IN ('used','retrieved')`,
        ),
        stmt(
          "health.queue",
          sql`SELECT (SELECT count(*) FROM sp_external_deletes WHERE state='exhausted') exhausted,(SELECT min(run_after) FROM sp_queue WHERE state='pending') job,(SELECT min(run_after) FROM sp_external_deletes WHERE state='pending') removal`,
        ),
      ]);
      const x = a.rows[0] as Record<string, number>,
        y = b.rows[0] as Record<string, number>,
        z = c.rows[0] as Record<string, number>;
      const ratio = (n: number, total: number) => (total ? n / total : null);
      return {
        fallback_rate: ratio(x.fallback, x.total),
        empty_result_rate: ratio(x.empty, x.total),
        retrieval_error_rate: ratio(x.errors, x.total),
        usefulness_rate: ratio(Math.min(y.used, y.retrieved), y.retrieved),
        staleness_rate: ratio(h.stale, h.approved),
        conflict_rate: ratio(h.conflicted, h.approved),
        write_queue_lag_seconds: Math.max(
          0,
          (time - Math.min(z.job ?? time, z.removal ?? time)) / 1000,
        ),
        used_count: y.used ?? 0,
        retrieved_count: y.retrieved ?? 0,
        exhausted_external_deletes: z.exhausted,
        night_cycle_days: h.night_cycle_days ?? null,
        counted_at: h.counted_at ?? null,
      };
    },
    async stats(p, days) {
      requireAdmin(p);
      const since = day(now(d) - (bounded(days, 7, 365) - 1) * 86400000);
      const usage = await read<{ day: string; event: string; n: number }>(
        db,
        stmt(
          "stats.days",
          sql`SELECT day,event,sum(count) n FROM sp_usage WHERE day>=${since} GROUP BY day,event UNION ALL SELECT day,'search',search_total FROM sp_budget WHERE day>=${since} ORDER BY day DESC LIMIT 4000`,
        ),
      );
      const grouped: Record<string, Record<string, number>> = {};
      for (const x of usage) (grouped[x.day] ??= {})[x.event] = x.n;
      return {
        days: Object.entries(grouped).map(([day, counts]) => ({ day, counts })),
        legs: await read<{ leg: string; found: number; kept: number }>(
          db,
          stmt(
            "stats.legs",
            sql`SELECT leg,sum(found) found,sum(kept) kept FROM sp_leg_stats WHERE day>=${since} GROUP BY leg LIMIT 32`,
          ),
        ),
        top: await read<{ id: number; title: string; used: number }>(
          db,
          stmt(
            "stats.top",
            sql`SELECT m.id,m.title,sum(u.count) used FROM sp_usage u CROSS JOIN sp_memories m ON m.id=u.target_id WHERE u.event='used' AND u.target_type='memory' AND u.day>=${since} AND ${visible(d, p)} GROUP BY m.id ORDER BY used DESC LIMIT 10`,
            "visible",
          ),
        ),
      };
    },
    async processNow(p, opts) {
      requireAdmin(p);
      return jobs(d).queue(opts);
    },
    async backfill(p, what, opts = {}) {
      requireAdmin(p);
      const limit = bounded(opts.limit, 15, 100),
        s = await settings(d);
      const rows = await read<Row>(
        db,
        stmt(
          "admin.backfill",
          sql`SELECT ${columns} FROM sp_memories m WHERE ${visible(d, p)} AND ${clean} AND m.id>${Number(opts.cursor ?? 0)} ORDER BY m.id LIMIT ${limit}`,
          "visible",
        ),
      );
      for (const m of rows)
        if (what === "copies") await write(db, enqueue(sql`m.id=${m.id}`));
        else await reindex(d, m, s);
      return {
        done: rows.length,
        next_cursor: rows.length === limit ? String(rows.at(-1)!.id) : null,
      };
    },
    async principals(p, req = {}) {
      requireOwnerAdmin(p);
      check(!(req.cursor !== undefined && req.after !== undefined));
      let cursor = "";
      if (req.after !== undefined) {
        check(validPrincipalRef(req.after, true));
        cursor = req.after;
      } else if (req.cursor !== undefined) {
        cursor = decodePrincipalCursor(req.cursor);
      }
      const pageLimit = bounded(req.limit, 200, 500);
      const refRows = await read<{ ref: string }>(
        db,
        stmt(
          "principal.refs",
          sql`SELECT ref FROM (SELECT ref FROM sp_principals WHERE id>0 AND ref>${cursor} UNION SELECT proposed_by ref FROM sp_memories WHERE authority='observed' AND status='approved' AND proposed_by>${cursor}) ORDER BY ref LIMIT ${pageLimit + 1}`,
        ),
      );
      const truncated = refRows.length > pageLimit;
      const pageRefs = refRows.slice(0, pageLimit).map((r) => r.ref);
      const next_cursor = truncated
        ? encodePrincipalCursor(pageRefs.at(-1)!)
        : null;
      if (!pageRefs.length)
        return { items: [], next_cursor: null, truncated: false };
      const [listed, unconfirmed, proposed, tokens] = await db.batch([
        stmt(
          "principal.page_rows",
          sql`SELECT id,ref,kind,label,state FROM sp_principals WHERE ref IN ${ids(pageRefs)}`,
        ),
        stmt(
          "principal.page_unconfirmed",
          sql`SELECT proposed_by ref,count(*) n,max(created_at) last_at FROM sp_memories WHERE authority='observed' AND status='approved' AND proposed_by IN ${ids(pageRefs)} GROUP BY proposed_by`,
        ),
        stmt(
          "principal.page_proposed",
          sql`SELECT proposed_by ref,count(*) n FROM sp_memories WHERE status='proposed' AND proposed_by IN ${ids(pageRefs)} GROUP BY proposed_by`,
        ),
        stmt(
          "principal.tokens",
          sql`SELECT principal_id,label,last_used_day FROM sp_tokens WHERE label<>'dashboard' AND principal_id IN (SELECT id FROM sp_principals WHERE ref IN ${ids(pageRefs)}) ORDER BY id DESC`,
        ),
      ]);
      const tokenLabel = new Map<number, string>();
      const tokenDay = new Map<number, string>();
      for (const t of tokens.rows as {
        principal_id: number;
        label: string;
        last_used_day: string | null;
      }[]) {
        if (t.label && !tokenLabel.has(t.principal_id))
          tokenLabel.set(t.principal_id, t.label);
        if (
          t.last_used_day &&
          (!tokenDay.has(t.principal_id) ||
            t.last_used_day > tokenDay.get(t.principal_id)!)
        )
          tokenDay.set(t.principal_id, t.last_used_day);
      }
      const regMap = new Map<
        string,
        {
          id: number;
          ref: string;
          kind: Principal["kind"];
          label: string;
          state: "active" | "suspended";
        }
      >();
      for (const r of listed.rows as {
        id: number;
        ref: string;
        kind: Principal["kind"];
        label: string;
        state: "active" | "suspended";
      }[])
        regMap.set(r.ref, r);
      const obsMap = new Map<string, { n: number; last_at: number | null }>();
      for (const r of unconfirmed.rows as {
        ref: string;
        n: number;
        last_at: number | null;
      }[])
        obsMap.set(r.ref, { n: r.n, last_at: r.last_at });
      const propMap = new Map<string, number>();
      for (const r of proposed.rows as { ref: string; n: number }[])
        propMap.set(r.ref, r.n);
      const items: PrincipalSummary[] = pageRefs.map((ref) => {
        const reg = regMap.get(ref);
        const obs = obsMap.get(ref);
        if (reg)
          return {
            ref,
            kind: reg.kind,
            label: reg.label || tokenLabel.get(reg.id) || "",
            state: reg.state,
            last_used_day:
              tokenDay.get(reg.id) || (obs?.last_at ? day(obs.last_at) : null),
            unconfirmed_count: obs?.n ?? 0,
            proposed_count: propMap.get(ref) ?? 0,
          };
        return {
          ref,
          kind: "agent",
          label: "",
          state: "active",
          last_used_day: obs?.last_at ? day(obs.last_at) : null,
          unconfirmed_count: obs?.n ?? 0,
          proposed_count: propMap.get(ref) ?? 0,
        };
      });
      return { items, next_cursor, truncated };
    },
    async principalState(p, ref, action) {
      requireOwnerAdmin(p);
      check(
        validPrincipalRef(ref) && (action === "suspend" || action === "resume"),
      );
      check(ref !== p.ref && ref !== "owner" && ref !== "system", "FORBIDDEN");
      const existing = (
        await read<{
          id: number;
          ref: string;
          kind: Principal["kind"];
          state: "active" | "suspended";
        }>(
          db,
          stmt(
            "principal.find",
            sql`SELECT id,ref,kind,state FROM sp_principals WHERE ref=${ref} LIMIT 1`,
          ),
        )
      )[0];
      if (existing) check(existing.kind !== "owner", "FORBIDDEN");
      else {
        const hasActivity = await read<{ x: number }>(
          db,
          stmt(
            "principal.has_observed",
            sql`SELECT 1 x FROM sp_memories WHERE proposed_by=${ref} AND status IN ('approved','proposed') UNION ALL SELECT 1 x FROM sp_session_authors WHERE ref=${ref} LIMIT 1`,
          ),
        );
        check(hasActivity.length > 0, "NOT_FOUND");
        await write(
          db,
          stmt(
            "principal.create_agent",
            sql`INSERT OR IGNORE INTO sp_principals(ref,kind) VALUES(${ref},'agent')`,
            "write",
          ),
        );
      }
      await protect(d).principal(ref, action);
      await write(db, audit(p.ref, "principal." + action, ref));
      if (d.cell && (await cellModeOf(d)) !== "off") {
        const t = now(d);
        await d.cell.ensureSeeded(t);
        await d.cell.onPrincipalState(ref, action, t);
      }
      return {
        ref,
        kind: existing?.kind ?? "agent",
        state: action === "suspend" ? "suspended" : "active",
      };
    },
    async revokeWrites(p, req) {
      requireOwnerAdmin(p);
      const by = req.proposed_by;
      check(validPrincipalRef(by));
      const status = req.status ?? "approved";
      check(status === "approved" || status === "proposed");
      const targetAuth = status === "proposed" ? "candidate" : "observed";
      const keptCond =
        status === "proposed"
          ? raw("authority='stated'")
          : raw("authority<>'observed'");
      const sinceMs = ms(req.since) ?? 0;
      const untilMs = ms(req.until) ?? 8_640_000_000_000_000;
      check(sinceMs <= untilMs);
      const dryRun = req.dry_run !== false;
      const reads = [
        stmt(
          "writes.count",
          sql`SELECT count(*) n FROM sp_memories WHERE authority=${targetAuth} AND proposed_by=${by} AND status=${status} AND created_at>=${sinceMs} AND created_at<${untilMs}`,
        ),
        stmt(
          "writes.kept_confirmed",
          sql`SELECT count(*) n FROM sp_memories WHERE status=${status} AND ${keptCond} AND proposed_by=${by} AND created_at>=${sinceMs} AND created_at<${untilMs}`,
        ),
      ];
      if (!dryRun)
        reads.push(
          stmt(
            "writes.targets",
            sql`SELECT id FROM sp_memories WHERE authority=${targetAuth} AND proposed_by=${by} AND status=${status} AND created_at>=${sinceMs} AND created_at<${untilMs} ORDER BY id LIMIT 200`,
          ),
        );
      const [countRes, keptRes, targetsRes] = await db.batch(reads);
      const matched = (countRes.rows[0] as { n: number }).n;
      const kept_confirmed = (keptRes.rows[0] as { n: number }).n;
      if (dryRun) {
        const closedRes = await read<{ n: number }>(
          db,
          stmt(
            "writes.closed_preview",
            sql`SELECT count(*) n FROM sp_memories WHERE superseded_by IS NOT NULL AND lifecycle='superseded' AND superseded_by IN (SELECT x.id FROM sp_memories x WHERE x.authority=${targetAuth} AND x.proposed_by=${by} AND x.status=${status} AND x.created_at>=${sinceMs} AND x.created_at<${untilMs})`,
          ),
        );
        return {
          dry_run: true,
          matched,
          revoked: 0,
          remaining: matched,
          kept_confirmed,
          closed_by_these: closedRes[0]?.n ?? 0,
        };
      }
      check(
        typeof req.expected === "number" &&
          Number.isSafeInteger(req.expected) &&
          req.expected >= 0,
      );
      check(matched === req.expected, "CONFLICT");
      if (matched === 0) {
        await write(db, audit(p.ref, "writes.revoke", by + ":0"));
        return {
          dry_run: false,
          matched: 0,
          revoked: 0,
          remaining: 0,
          kept_confirmed,
          closed_by_these: 0,
        };
      }
      const targetIds = ((targetsRes?.rows ?? []) as { id: number }[]).map(
        (r) => r.id,
      );
      check(targetIds.length > 0, "CONFLICT");
      const time = now(d);
      const marker = crypto.randomUUID();
      const exactGuard = sql`(SELECT count(*) FROM sp_memories c WHERE c.authority=${targetAuth} AND c.proposed_by=${by} AND c.status=${status} AND c.created_at>=${sinceMs} AND c.created_at<${untilMs})=${req.expected} AND (SELECT count(*) FROM sp_memories t WHERE t.id IN ${ids(targetIds)} AND t.authority=${targetAuth} AND t.proposed_by=${by} AND t.status=${status} AND t.created_at>=${sinceMs} AND t.created_at<${untilMs})=${targetIds.length}`;
      const didRevoke = sql`(SELECT count(*) FROM sp_memories m WHERE m.id IN ${ids(targetIds)} AND m.status='revoked' AND m.sync_error=${marker})=${targetIds.length}`;
      const [closedRes, revokedRes] = await db.batch([
        stmt(
          "writes.closed_by_these",
          sql`SELECT count(*) n FROM sp_memories WHERE superseded_by IS NOT NULL AND lifecycle='superseded' AND superseded_by IN ${ids(targetIds)}`,
        ),
        stmt(
          "writes.revoke",
          sql`UPDATE sp_memories AS m SET status='revoked',approved_by=NULL,approved_at=NULL,sync_error=${marker},updated_at=${time},vector_id=NULL,blob_key=NULL,external_memory_id=NULL,sync_state='local_only',scope_generation=scope_generation+1 WHERE m.id IN ${ids(targetIds)} AND ${exactGuard} RETURNING id`,
          "write",
        ),
        stmt(
          "writes.fact_reset",
          sql`UPDATE sp_memory_state SET extracted_version=0 WHERE memory_id IN ${ids(targetIds)} AND ${didRevoke}`,
          "write",
        ),
        stmt(
          "writes.fact_prune",
          sql`DELETE FROM sp_memories WHERE origin='ai' AND status='proposed' AND id IN (SELECT digest_id FROM sp_digest_members WHERE memory_id IN ${ids(targetIds)}) AND ${didRevoke}`,
          "write",
        ),
        stmt(
          "audit.writes.revoke",
          sql`INSERT INTO sp_audit_log(actor_ref,action,target) SELECT ${p.ref},'writes.revoke',${by + ":" + targetIds.length} WHERE ${didRevoke}`,
          "write",
        ),
        stmt(
          "writes.finish",
          sql`UPDATE sp_memories SET sync_error=NULL WHERE id IN ${ids(targetIds)} AND sync_error=${marker}`,
          "write",
        ),
      ]);
      const revokedIds = (revokedRes.rows as { id: number }[]).map((r) => r.id);
      check(revokedIds.length === targetIds.length, "CONFLICT");
      if (d.cell && revokedIds.length && (await cellModeOf(d)) !== "off") {
        const t = now(d);
        await d.cell.ensureSeeded(t);
        await d.cell.onRevokeWrites(p, revokedIds, t);
      }
      return {
        dry_run: false,
        matched,
        revoked: revokedIds.length,
        remaining: Math.max(0, matched - revokedIds.length),
        kept_confirmed,
        closed_by_these: (closedRes.rows[0] as { n: number })?.n ?? 0,
      };
    },
    async importMemory(
      p: Principal,
      i: RetainInput,
      meta?: {
        authority?: Authority;
        proposedBy?: string | null;
        exchange?: MemoryExchange;
      },
    ): Promise<RetainResult> {
      requireOwnerAdmin(p);
      if (meta?.proposedBy !== undefined && meta?.proposedBy !== null)
        check(validPrincipalRef(meta.proposedBy, true));
      // The numbers of a conversation elsewhere must not run into those of one that goes on here.
      const exchange = meta?.exchange && {
        ...meta.exchange,
        thread: "import:" + meta.exchange.thread,
      };
      if (meta?.authority === "observed")
        return store(d).retain(p, i, {
          forceAuthority: "observed",
          author: meta.proposedBy?.trim() || p.ref,
          exchange,
        });
      if (meta?.authority === "candidate")
        return store(d).retain(
          p,
          { ...i, status: "proposed" },
          { author: meta.proposedBy?.trim() || p.ref, exchange },
        );
      return store(d).retain(p, i, { exchange });
    },
  };
}
/** A host that shares one token among its users passes the user's keys, so source visibility follows that user. */
/** What stands beside a hit, without the texts whose memory may not be shown. */
function kept<T extends { ids: Partial<Record<string, number>> }>(
  part: T,
  keep: (id: number) => boolean,
): T | undefined {
  const out = Object.fromEntries(
      Object.entries(part).filter(
        ([k]) => k === "ids" || keep(part.ids[k] ?? 0),
      ),
    ) as T,
    ids = Object.fromEntries(
      Object.entries(part.ids).filter(([, id]) => keep(id!)),
    );
  return Object.keys(ids).length ? { ...out, ids } : undefined;
}
/** A text joined from several memories goes as a whole when one of them may not be shown. */
function keptFrame(
  frame: NonNullable<RecalledMemory["frame"]>,
  keep: (id: number) => boolean,
) {
  if (!frame.chunks) return kept(frame, keep);
  const lost = new Set(
      frame.chunks.filter((x) => !keep(x.id)).map((x) => x.side),
    ),
    out = kept(
      frame,
      (id) => id > 0 && !lost.has(id === frame.ids.before ? "before" : "after"),
    );
  return (
    out && { ...out, chunks: frame.chunks.filter((x) => !lost.has(x.side)) }
  );
}
/** Raw scores weigh a word by how often it occurs in every scope. Only the owner reads them all, so others get places. */
function placed<
  T extends Pick<RecallResult, "memories" | "context"> & Partial<RecallResult>,
>(p: Principal, r: T): T {
  if (p.kind === "owner") return r;
  delete r.explain;
  for (const list of [r.memories, r.context, r.open_questions])
    list?.forEach((m, i) => (m.score = 1 / (i + 1)));
  return r;
}
/** A misspelt field must not vanish: `sourceRef` for `source` would store a record nobody can forget by its source. */
const only = (i: unknown, fields: string) =>
  check(
    !!i &&
      typeof i === "object" &&
      !Array.isArray(i) &&
      Object.keys(i as object).every((k) => fields.split(" ").includes(k)),
  );
// `internal` comes from export lines. The scope name decides it.
const retained =
  "scope body title contextHeader extractFacts media kind canonicalName aliases tags lifecycle occurred mentionedAt valid supersedes source chunk labels status confirmPrivacy idempotencyKey internal";
export function createSpiegel(d: SpiegelDeps): Spiegel {
  const s = store(d),
    turns = sessions(d),
    baseSkills = skills(d),
    baseAdmin = admin(d),
    baseProtect = protect(d);
  const mirrorWrite = async (fn: (t: number) => Promise<void>) => {
    if (!d.cell || (await cellModeOf(d)) === "off") return;
    const t = now(d);
    await d.cell.ensureSeeded(t);
    await fn(t);
  };
  return {
    async retain(p, i) {
      only(i, retained);
      const res = await s.retain(p, i);
      if (res.memories.length)
        await mirrorWrite((t) => d.cell!.onRetain(p, i, res, t));
      return res;
    },
    async revise(p, id, patch) {
      const res = await s.revise(p, id, patch);
      await mirrorWrite((t) => d.cell!.onRevise(p, res, t));
      return res;
    },
    async decide(p, id, action, opts) {
      const res = await s.decide(p, id, action, opts);
      await mirrorWrite((t) => d.cell!.onDecide(p, id, action, res, t));
      return res;
    },
    get: s.get,
    readFields: (p, req) => readFields(d, p, req),
    list: (p, r) => s.list(narrowed(p, r?.audience), r),
    async inventory(p, scope) {
      check(can(p, "read") && keys(p).includes(scope), "FORBIDDEN");
      const time = now(d);
      // One read snapshot. Both ends of every counted edge must be visible
      // in this scope and still match the versions the edge was based on.
      // Inline the same predicate in all arms. A materialized self-join
      // can scan every edge and exceeds the nesting limit on some SQLite builds.
      const included = (alias: "m" | "n") => {
        const m = raw(alias);
        return sql`${m}.scope_key=${scope} AND ${m}.lifecycle='current'
          AND (${m}.valid_from IS NULL OR ${m}.valid_from<=${time})
          AND (${m}.valid_until IS NULL OR ${m}.valid_until>${time})
          AND ${visible(d, p, alias, "visible", time)}`;
      };
      const rows = await read<{
        part: "summary" | "kind" | "relation";
        name: string;
        n: number;
        last: number | null;
      }>(
        d.db,
        stmt(
          "scope.inventory",
          sql`SELECT 'summary' part,'' name,count(DISTINCT source_ref) n,max(updated_at) last FROM sp_memories m WHERE ${included("m")}
          UNION ALL SELECT 'kind',kind,count(*),NULL FROM sp_memories m WHERE ${included("m")} GROUP BY kind
          UNION ALL SELECT 'relation',e.relation,count(*),NULL FROM sp_memories m
          CROSS JOIN sp_edges e ON e.src_id=m.id AND (e.src_version IS NULL OR m.version=e.src_version)
          CROSS JOIN sp_memories n ON n.id=e.dst_id AND (e.dst_version IS NULL OR n.version=e.dst_version)
          WHERE e.state='accepted' AND ${included("m")} AND ${included("n")} GROUP BY e.relation`,
          "visible",
        ),
      );
      const summary = rows.find((r) => r.part === "summary")!;
      return {
        kinds: rows
          .filter((r) => r.part === "kind")
          .map((r) => ({
            kind: r.name as MemoryKind,
            count: r.n,
          })),
        relations: rows
          .filter((r) => r.part === "relation")
          .map((r) => ({
            relation: r.name,
            count: r.n,
          })),
        documents: summary.n,
        lastWrite: summary.last,
      };
    },
    async forget(p, target) {
      only(target, "id sourceRef");
      const res = await s.forget(p, target);
      if (res.removed > 0)
        await mirrorWrite((t) => d.cell!.onForget(p, target, t));
      return res;
    },
    async undo(p, target) {
      const res = await undo(d, p, target);
      await mirrorWrite((t) => d.cell!.onUndo(p, target, res, t));
      return res;
    },
    commits: (p, r) => commits(d, p, r),
    revisions: s.revisions,
    tags: s.tags,
    async recall(p, r) {
      try {
        const pn = narrowed(p, r.audience),
          evidence = evidenceOptions(r.sessions),
          room = passageRoom(r.contextTokens);
        const found = await recall(d, pn, room === null ? r : widened(r, room)),
          lead = room === null ? null : leadOf(found);
        if (!r.explain) delete found.explain;
        const res = placed(p, found);
        const mode = await cellModeOf(d);
        let seen: Set<number> | undefined;
        if (
          d.cell &&
          (mode === "shadow_read" || mode === "read" || mode === "write")
        ) {
          const t = now(d);
          const asOf = r.asOf != null ? ms(r.asOf) : null;
          const evalTime = asOf ?? t;
          await d.cell.ensureSeeded(t);
          const cellVisible = await d.cell.visibleMemoryIds(
            pn,
            r.scope,
            evalTime,
            {
              includeHistorical: r.include?.historical,
              includeSuperseded: r.include?.superseded,
              asOf,
            },
          );
          if (mode !== "shadow_read") seen = cellVisible;
          const rows = [
              ...res.memories,
              ...(res.context ?? []),
              ...res.open_questions,
            ],
            allIds = unique([
              ...rows.map((m) => m.id),
              // What is shown beside a hit answers to the same gate as the hit.
              ...rows.flatMap((m) => [
                ...Object.values(m.frame?.ids ?? {}),
                ...(m.frame?.chunks ?? []).map((x) => x.id),
                ...Object.values(m.exchange?.ids ?? {}),
                ...m.supporting.map((x) => x.id),
              ]),
              ...(res.standing ?? []).map((x) => x.id),
              ...(res.timeline ?? []).flatMap((x) =>
                x.reply_id ? [x.id, x.reply_id] : [x.id],
              ),
              ...(res.history ?? []).flatMap((x) =>
                x.statements.map((s) => s.id),
              ),
            ]);
          const mapped = d.cell.mappedMemoryIds
            ? await d.cell.mappedMemoryIds(allIds)
            : new Set(allIds);
          const comparable = res.memories.filter(
            (m) =>
              mapped.has(m.id) &&
              m.privacy_state !== "held" &&
              m.origin !== "digest" &&
              m.origin !== "dream",
          );
          const v3Only = comparable
            .map((m) => m.id)
            .filter((id) => !cellVisible.has(id));
          if (mode === "shadow_read") {
            await d.cell.recordShadowCompare({
              surface: "recall",
              at: t,
              v3Only,
              cellOnly: [],
              diffCount: v3Only.length,
            });
          } else if (
            v3Only.length ||
            allIds.some((id) => mapped.has(id) && !cellVisible.has(id))
          ) {
            const keep = (id: number) => !mapped.has(id) || cellVisible.has(id);
            res.memories = res.memories.filter((m) => keep(m.id));
            if (res.context)
              res.context = res.context.filter((m) => keep(m.id));
            res.open_questions = res.open_questions.filter((m) => keep(m.id));
            if (res.standing)
              res.standing = res.standing.filter((x) => keep(x.id));
            if (res.timeline)
              res.timeline = res.timeline
                .filter((x) => keep(x.id))
                .map(({ reply, reply_id, reply_version, ...x }) =>
                  reply_id && keep(reply_id)
                    ? { ...x, reply, reply_id, reply_version }
                    : x,
                );
            // A history with a statement missing would say something else.
            if (res.history)
              res.history = res.history.filter((x) =>
                x.statements.every((s) => keep(s.id)),
              );
            for (const m of rows) {
              m.supporting = m.supporting.filter((x) => keep(x.id));
              if (m.frame) m.frame = keptFrame(m.frame, keep);
              if (m.exchange) m.exchange = kept(m.exchange, keep);
              if (!m.frame) delete m.frame;
              if (!m.exchange) delete m.exchange;
            }
            if (!res.memories.length) {
              res.grounded = false;
              res.match_confidence = "none";
              res.abstained = res.abstained ?? "no_candidates";
            }
          }
        }
        dated(d, r, res);
        if (room !== null)
          await passages(
            d,
            pn,
            r,
            res,
            room,
            lead,
            seen &&
              (async (list) => {
                const mapped = d.cell!.mappedMemoryIds
                  ? await d.cell!.mappedMemoryIds(list)
                  : new Set(list);
                return (id) => !mapped.has(id) || seen!.has(id);
              }),
          );
        if (evidence)
          res.session_evidence = await sessionEvidence(
            d,
            turns.search,
            pn,
            r,
            res,
            evidence,
          );
        return res;
      } catch (error) {
        if (
          error instanceof Error &&
          !["INVALID_INPUT", "FORBIDDEN"].includes(error.message)
        ) {
          try {
            await write(
              d.db,
              stmt(
                "usage.error",
                sql`INSERT INTO sp_budget(day,search_total,search_error) VALUES(${day(now(d))},1,1) ON CONFLICT(day) DO UPDATE SET search_total=search_total+1,search_error=search_error+1`,
              ),
            );
          } catch {
            /* Preserve the retrieval failure if the database is unavailable. */
          }
        }
        throw error;
      }
    },
    async brief(p, r) {
      const pn = narrowed(p, r.audience);
      const res = await brief(d, pn, r);
      const mode = await cellModeOf(d);
      if (
        d.cell &&
        (mode === "shadow_read" || mode === "read" || mode === "write")
      ) {
        const t = now(d);
        await d.cell.ensureSeeded(t);
        const cellVisible = await d.cell.visibleMemoryIds(pn, r.scope, t);
        const memIds = [
          ...new Set(
            res.segments
              .filter((seg) => BRIEF_MEMORY_SEGMENTS.has(seg.name))
              .flatMap((seg) => seg.ids),
          ),
        ];
        const mapped = d.cell.mappedMemoryIds
          ? await d.cell.mappedMemoryIds(memIds)
          : new Set(memIds);
        const v3Only = memIds.filter(
          (id) => mapped.has(id) && !cellVisible.has(id),
        );
        if (mode === "shadow_read") {
          await d.cell.recordShadowCompare({
            surface: "brief",
            at: t,
            v3Only,
            cellOnly: [],
            diffCount: v3Only.length,
          });
        } else if (v3Only.length) {
          const drop = new Set(v3Only);
          res.text = filterBriefLines(res.text, drop);
          res.segments = res.segments
            .map((seg) =>
              BRIEF_MEMORY_SEGMENTS.has(seg.name) || seg.name === "index"
                ? { ...seg, ids: seg.ids.filter((id) => !drop.has(id)) }
                : seg,
            )
            .filter((seg) => seg.ids.length > 0);
        }
      }
      return res;
    },
    reflect: async (p, r) =>
      placed(p, await reflect(d, narrowed(p, r.audience), r)),
    media: media(d),
    sessions: {
      ...turns,
      append: (p, r) =>
        turns.append(p, {
          ...r,
          messages: Array.isArray(r?.messages)
            ? (r.messages.map(sessionMessage) as SessionMessageInput[])
            : r?.messages,
        }),
      list: (p, r) => turns.list(narrowed(p, r?.audience), r),
      search: (p, r) => turns.search(narrowed(p, r?.audience), r),
      thoughts: (p, id, o) => turns.thoughts(narrowed(p, o?.audience), id, o),
      think: (p, id, o) => turns.think(narrowed(p, o?.audience), id, o),
    },
    graph: (p, r) => graph(d, narrowed(p, r?.audience), r),
    review: (p, r) => review(d, p, r),
    decideEdge: (p, id, a, o) => decideEdge(d, p, id, a, o),
    decideProposal: (p, id, a) => decideProposal(d, p, id, a),
    admin: {
      ...baseAdmin,
      async setScopeMode(p, req) {
        const res = await baseAdmin.setScopeMode(p, req);
        await mirrorWrite((t) =>
          d.cell!.onScopeMode(p, req.scope, req.review_mode, t),
        );
        return res;
      },
    },
    protect: {
      ...baseProtect,
      async principal(ref, action) {
        await baseProtect.principal(ref, action);
        await mirrorWrite((t) => d.cell!.onPrincipalState(ref, action, t));
      },
    },
    jobs: jobs(d),
    skills: {
      ...baseSkills,
      async propose(p, i) {
        const res = await baseSkills.propose(p, i);
        await mirrorWrite((t) => d.cell!.onSkill(p, res, t));
        return res;
      },
      async decide(p, id, version, action) {
        const res = await baseSkills.decide(p, id, version, action);
        await mirrorWrite((t) => d.cell!.onSkill(p, res, t));
        return res;
      },
    },
    decisions: decisions(d),
    async reportUse(p, i) {
      check(
        ["viewed", "used"].includes(i.event) &&
          Array.isArray(i.ids) &&
          i.ids.length <= 100,
      );
      await write(
        d.db,
        stmt(
          "usage.report",
          sql`INSERT INTO sp_usage(target_type,target_id,day,event,count) SELECT 'memory',m.id,${day(now(d))},${i.event},1 FROM sp_memories m WHERE ${and(visible(d, p), sql`m.id IN ${ids(i.ids)}`)} ON CONFLICT DO UPDATE SET count=count+1`,
          "visible",
        ),
      );
    },
  };
}
