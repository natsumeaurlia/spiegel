import type {
  SpiegelDeps,
  Principal,
  UndoTarget,
  UndoResult,
  CommitListRequest,
  CommitView,
  SqlFragment,
} from "./types";
import { sql, raw, ids, stmt, read, check, bounded, and } from "./driver";
import { visible, asksFirst, can, keys } from "./policy";
import { now, audit } from "./store";
/** D1 writes each memory and its indexes, so a long run takes several calls. */
const PER_CALL = 200;
/** Lists look at this many entries at a time, so one quiet scope never reads the whole log. */
const WINDOW = 1000;
/** A brief looks at fewer, because every session starts with one. */
const RECENT = 100;
const put = (name: string, s: SqlFragment) => stmt(name, s, "write");
const person = (p: Principal) => can(p, "write:approved") && p.kind !== "agent";
/**
 * The skill version in use: the latest entry nobody took back. An unconfirmed one also needs an active writer and a
 * scope that does not ask first, so stopping its writer brings the version before it back.
 */
export const inUse = (d: SpiegelDeps, skill: string) =>
  sql`(SELECT c.version FROM sp_commits c CROSS JOIN sp_skill_versions x ON x.skill_id=c.target_id AND x.version=c.version WHERE c.target_type='skill' AND c.target_id=${raw(skill)}.id AND c.undone_at IS NULL AND x.state IN ('approved','superseded') AND ((x.approved_by IS NOT NULL AND x.approved_by IS NOT x.created_by) OR NOT (EXISTS(SELECT 1 FROM sp_principals w WHERE w.ref=coalesce(x.created_by,c.actor_ref) AND w.state='suspended') OR (x.approved_by IS NULL AND ${asksFirst(d, raw(skill + ".scope_key"))}))) ORDER BY c.id DESC LIMIT 1)`;
/** Still what the job left: no person has confirmed, edited or replaced it, and nobody has taken it back. */
const OPEN = raw(
  "(c.undone_at IS NULL AND iif(c.target_type='skill',EXISTS(SELECT 1 FROM sp_skill_versions x WHERE x.skill_id=c.target_id AND x.version=c.version AND x.approved_by IS NULL AND x.state IN ('approved','superseded')),EXISTS(SELECT 1 FROM sp_memories x WHERE x.id=c.target_id AND x.version=c.version AND x.status='approved' AND x.authority='observed' AND x.superseded_by IS NULL)))",
);
type Entry = {
  id: number;
  type: "memory" | "skill";
  target_id: number;
  version: number;
  open: number;
  undone: number;
};
export async function undo(
  d: SpiegelDeps,
  p: Principal,
  target: UndoTarget,
): Promise<UndoResult> {
  const [[kind, value] = [], more] = Object.entries(target ?? {});
  check(
    !more &&
      (kind === "run"
        ? typeof value === "string" && !!value && value.length <= 200
        : ["commit", "memory", "skill"].includes(kind ?? "") &&
          Number.isSafeInteger(value)),
  );
  check(can(p, "write"), "FORBIDDEN");
  const time = now(d),
    many = kind === "run",
    active = sql`NOT EXISTS(SELECT 1 FROM sp_principals s WHERE s.ref=${p.ref} AND s.state='suspended')`;
  const found = await read<Entry>(
    d.db,
    stmt(
      "undo.find",
      sql`SELECT c.id,c.target_type type,c.target_id,c.version,${OPEN} open,c.undone_at IS NOT NULL undone FROM sp_commits c WHERE ${many ? sql`c.run=${value}` : kind === "commit" ? sql`c.id=${value}` : sql`c.target_type=${kind!} AND c.target_id=${value}`} AND c.scope_key IN ${ids(keys(p))} AND ${person(p) ? raw("1") : sql`c.actor_ref=${p.ref}`} AND ${active} ORDER BY open DESC,undone,c.id DESC LIMIT ${many ? PER_CALL + 1 : 1}`,
    ),
  );
  check(found.length, "NOT_FOUND");
  // A run lists what is still open first, so repeating the call always moves on.
  const list = found.slice(0, PER_CALL).filter((x) => !many || !x.undone),
    open = list.filter((x) => x.open);
  const pairs = (type: Entry["type"]) =>
    JSON.stringify(
      open.filter((x) => x.type === type).map((x) => [x.target_id, x.version]),
    );
  const memories = pairs("memory"),
    skills = pairs("skill"),
    marker = crypto.randomUUID();
  const taken = sql`SELECT u.id FROM json_each(${memories}) j CROSS JOIN sp_memories u ON u.id=j.value->>0 WHERE u.sync_error=${marker}`,
    touched = sql`(SELECT value->>0 FROM json_each(${skills}))`;
  const [, , , , marks, , , back] = await d.db.batch([
    // Only what is still as the job left it: a person who confirmed, edited or replaced it since has decided.
    put(
      "undo.memories",
      sql`UPDATE sp_memories AS m SET status='revoked',approved_by=NULL,approved_at=NULL,sync_error=${marker},updated_at=${time},vector_id=NULL,blob_key=NULL,external_memory_id=NULL,sync_state='local_only',scope_generation=scope_generation+1 FROM json_each(${memories}) j WHERE m.id=j.value->>0 AND m.version=j.value->>1 AND m.status='approved' AND m.authority='observed' AND m.superseded_by IS NULL AND ${person(p) ? d.scope.manageable(p, "m") : sql`m.scope_key IN ${ids(keys(p))}`} AND ${active}`,
    ),
    put(
      "undo.fact_reset",
      sql`UPDATE sp_memory_state SET extracted_version=0 WHERE memory_id IN (${taken})`,
    ),
    put(
      "undo.fact_prune",
      sql`DELETE FROM sp_memories WHERE origin='ai' AND status='proposed' AND id IN (SELECT g.digest_id FROM sp_digest_members g WHERE g.memory_id IN (${taken}))`,
    ),
    put(
      "undo.skills",
      sql`UPDATE sp_skill_versions AS v SET state='rejected' FROM json_each(${skills}) j WHERE v.skill_id=j.value->>0 AND v.version=j.value->>1 AND v.approved_by IS NULL AND v.state IN ('approved','superseded') AND ${active}`,
    ),
    put(
      "undo.mark",
      sql`UPDATE sp_commits AS c SET undone_at=${time},undone_by=${p.ref} WHERE c.id IN ${ids(open.map((x) => x.id))} AND iif(c.target_type='memory',c.target_id IN (${taken}),EXISTS(SELECT 1 FROM sp_skill_versions v WHERE v.skill_id=c.target_id AND v.version=c.version AND v.state='rejected')) RETURNING id`,
    ),
    put(
      "undo.skill_current",
      sql`UPDATE sp_skills AS k SET current_version=${inUse(d, "k")},status=iif(${inUse(d, "k")} IS NULL,'draft','active') WHERE k.id IN ${touched}`,
    ),
    put(
      "undo.skill_state",
      sql`UPDATE sp_skill_versions AS v SET state='approved' WHERE v.skill_id IN ${touched} AND v.state='superseded' AND v.version=(SELECT k.current_version FROM sp_skills k WHERE k.id=v.skill_id)`,
    ),
    stmt(
      "undo.restored",
      sql`SELECT DISTINCT m.id FROM (${taken}) u CROSS JOIN sp_covers mine CROSS JOIN sp_covers c CROSS JOIN sp_memories m WHERE mine.memory_id=u.id AND c.chain=mine.chain AND c.memory_id<u.id AND m.id=c.memory_id AND ${visible(d, p)}`,
      "visible",
    ),
    audit(p.ref, "undo", kind + ":" + value),
    put(
      "undo.finish",
      sql`UPDATE sp_memories SET sync_error=NULL WHERE id IN (${taken})`,
    ),
  ]);
  const done = new Set((marks.rows as { id: number }[]).map((x) => x.id)),
    rest = list.filter((x) => !done.has(x.id));
  const left = rest.length
    ? await read<UndoResult["left"][number]>(
        d.db,
        stmt(
          "undo.left",
          sql`SELECT c.id "commit",c.target_id id,CASE WHEN c.undone_at IS NOT NULL THEN 'undone' WHEN c.target_type='skill' THEN 'confirmed' WHEN m.id IS NULL OR m.status<>'approved' THEN 'gone' WHEN m.superseded_by IS NOT NULL THEN 'replaced' ELSE 'confirmed' END reason FROM sp_commits c LEFT JOIN sp_memories m ON c.target_type='memory' AND m.id=c.target_id WHERE c.id IN ${ids(rest.map((x) => x.id))}`,
        ),
      )
    : [];
  return {
    undone: open
      .filter((x) => done.has(x.id))
      .map((x) => ({ commit: x.id, type: x.type, id: x.target_id })),
    restored: (back.rows as { id: number }[]).map((x) => x.id),
    left,
    more: !!found[PER_CALL]?.open && done.size > 0,
  };
}
type Listed = Omit<CommitView, "open" | "replaced" | "conflicts"> & {
  open: number;
  replaced: string;
  conflicts: string;
};
/**
 * The newest entries first. `changes` keeps those that replaced something, met a lock or direct an agent, and
 * `live` those that apply to this reader right now.
 */
export function commitsStatement(
  d: SpiegelDeps,
  p: Principal,
  req: CommitListRequest,
  limit: number,
  live = false,
) {
  const hid = raw(
      "FROM sp_covers e WHERE e.memory_id=m.id AND e.replaced IS NOT NULL",
    ),
    met = raw(
      "FROM sp_edges e WHERE e.src_id=m.id AND e.state='accepted' AND e.relation='contradicts' AND e.origin='agent'",
    );
  const top =
    req.cursor === undefined
      ? raw("(SELECT coalesce(max(id),0)+1 FROM sp_commits)")
      : sql`${Number(req.cursor)}`;
  const seen = live
    ? visible(d, p)
    : person(p)
      ? d.scope.manageable(p, "m")
      : visible(d, p, "m", "visible", now(d), null);
  return stmt(
    "commits.list",
    sql`SELECT c.id,c.target_type type,c.target_id,c.version,c.scope_key scope,c.actor_ref actor,c.run,c.created_at,c.undone_at,c.undone_by,coalesce(m.title,k.title) title,coalesce(substr(m.body,1,200),v.description) excerpt,m.kind,${OPEN} open,(SELECT json_group_array(DISTINCT e.replaced) ${hid}) replaced,(SELECT json_group_array(e.dst_id) ${met}) conflicts FROM sp_commits c LEFT JOIN sp_memories m ON c.target_type='memory' AND m.id=c.target_id LEFT JOIN sp_skills k ON c.target_type='skill' AND k.id=c.target_id LEFT JOIN sp_skill_versions v ON v.skill_id=k.id AND v.version=c.version WHERE ${and(
      sql`c.id<${top} AND c.id>=${top}-${live ? RECENT : WINDOW}`,
      sql`c.scope_key IN ${ids(keys(p).filter((x) => !req.scope || req.scope.includes(x)))}`,
      req.run === undefined ? raw("1") : sql`c.run=${req.run}`,
      sql`((k.id IS NOT NULL AND ${live ? sql`c.version=${inUse(d, "k")}` : raw("1")}) OR (m.id IS NOT NULL AND ${seen}))`,
      live ? OPEN : raw("1"),
      req.changes
        ? sql`(c.target_type='skill' OR m.kind IN ('rule','denial','decision','exception','preference') OR EXISTS(SELECT 1 ${hid}) OR EXISTS(SELECT 1 ${met}))`
        : raw("1"),
    )} ORDER BY c.id DESC LIMIT ${limit}`,
    "visible",
  );
}
export const commitView = (row: unknown): CommitView => {
  const x = row as Listed;
  return {
    ...x,
    open: !!x.open,
    replaced: JSON.parse(x.replaced),
    conflicts: JSON.parse(x.conflicts),
  };
};
export async function commits(
  d: SpiegelDeps,
  p: Principal,
  req: CommitListRequest = {},
) {
  const limit = bounded(req.limit, 20, 100);
  const cursor =
    req.cursor ??
    String(
      (
        await read<{ top: number }>(
          d.db,
          stmt(
            "commits.top",
            raw("SELECT coalesce(max(id),0)+1 top FROM sp_commits"),
          ),
        )
      )[0].top,
    );
  check(/^\d{1,15}$/.test(cursor));
  const items = (
    await read(d.db, commitsStatement(d, p, { ...req, cursor }, limit))
  ).map(commitView);
  const next =
    items.length === limit ? items.at(-1)!.id : Number(cursor) - WINDOW;
  return { items, next_cursor: next > 1 ? String(next) : null };
}
