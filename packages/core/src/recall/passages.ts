import { raw, sql, stmt } from "../driver";
import { detectInstructionInjection } from "../poisoning";
import { sourceTypeOf } from "../policy";
import { isTalk, readerTokens } from "../sessions";
import type { SqlDriver, RecalledMemory, SqlFragment } from "../types";

/** A chunk of the document, with what a reader pays for it. */
export interface Chunk {
  id: number;
  seq: number;
  text: string;
  cost: number;
}
/** Neighbouring chunks read as one text around the hit `id`. `joined` are hits of lower rank that it took in. */
export interface Passage {
  id: number;
  chunks: Chunk[];
  joined: number[];
}
/** What stands between two chunks. The store trims them, so the space that was there is not known. */
const JOINT = "\n\n";
/** No passage reaches further than this many chunks to either side of its hit. */
const REACH = 32;
/** Fewer tokens than nearly every chunk of a long text has. It bounds how many chunks are looked up. */
const SHORT_CHUNK = 100;

/**
 * Passages around the hits, which come best first. Whoever holds least grows next, by one whole chunk and evenly to both
 * sides, until nothing more fits. A passage that reaches another takes it in, and one of the hits in `spare` gets the free
 * place. A chunk that is missing ends the passage, so a text never runs over a gap unnoticed.
 *
 * `room` is what may be spent in all and `beside` what of it on neighbours. The first `hits` are paid for already.
 */
export function grow(
  document: Chunk[],
  hits: number[],
  spare: number[],
  most: number,
  room: number,
  beside = Infinity,
  /** Asked once a chunk is about to be joined in. One that is not clear ends the passage as if it were missing. */
  clear: (chunk: Chunk) => boolean = () => true,
): Passage[] {
  const at = new Map(document.map((x) => [x.seq, x])),
    byId = new Map(document.map((x) => [x.id, x])),
    queue = [...spare],
    open: (Passage & { shut: Set<number> })[] = [];
  const start = (id: number) => {
    const chunk = byId.get(id);
    if (chunk && !open.some((x) => x.chunks.includes(chunk)))
      open.push({ id, chunks: [chunk], joined: [], shut: new Set() });
    return chunk;
  };
  const seat = () => {
    while (open.length < most && queue.length) {
      const chunk = byId.get(queue.shift()!);
      if (
        !chunk ||
        chunk.cost > room ||
        open.some((x) => x.chunks.includes(chunk))
      )
        continue;
      start(chunk.id);
      room -= chunk.cost;
    }
  };
  const size = (list: Chunk[]) => list.reduce((n, x) => n + x.cost, 0);
  for (const id of hits) start(id);
  seat();
  for (;;) {
    const next = open
      .filter((x) => x.shut.size < 2)
      .sort((a, b) => size(a.chunks) - size(b.chunks))[0];
    if (!next) break;
    const mid = next.chunks.findIndex((x) => x.id === next.id),
      side =
        next.shut.has(1) ||
        (!next.shut.has(-1) &&
          size(next.chunks.slice(0, mid)) < size(next.chunks.slice(mid + 1)))
          ? -1
          : 1,
      edge = side < 0 ? next.chunks[0]! : next.chunks.at(-1)!,
      chunk = at.get(edge.seq + side),
      other = chunk && open.find((x) => x.chunks.includes(chunk));
    if (other) {
      const [first, last] =
          open.indexOf(next) < open.indexOf(other)
            ? [next, other]
            : [other, next],
        shut = [next, other].flatMap((x) =>
          [...x.shut].filter((s) => s !== (x === next ? side : -side)),
        );
      first.chunks = [...first.chunks, ...last.chunks].sort(
        (a, b) => a.seq - b.seq,
      );
      first.joined.push(last.id, ...last.joined);
      first.shut = new Set(shut);
      open.splice(open.indexOf(last), 1);
      seat();
    } else if (chunk && chunk.cost <= Math.min(room, beside) && clear(chunk)) {
      if (side < 0) next.chunks.unshift(chunk);
      else next.chunks.push(chunk);
      room -= chunk.cost;
      beside -= chunk.cost;
    } else next.shut.add(side);
  }
  return open.map(({ id, chunks, joined }) => ({ id, chunks, joined }));
}

/** The passage as the reply holds it: what stands before and after the hit, and which memory each part comes from. */
export function framed(
  passage: Passage,
  took: Map<number, RecalledMemory>,
): NonNullable<RecalledMemory["frame"]> {
  const mid = passage.chunks.findIndex((x) => x.id === passage.id),
    out: NonNullable<RecalledMemory["frame"]> = { ids: {}, chunks: [] };
  for (const [side, list] of [
    ["before", passage.chunks.slice(0, mid)],
    ["after", passage.chunks.slice(mid + 1)],
  ] as const) {
    if (!list.length) continue;
    let text = "";
    for (const x of list) {
      if (text) text += JOINT;
      const hit = took.get(x.id);
      out.chunks!.push({
        id: x.id,
        source_seq: x.seq,
        side,
        start: text.length,
        end: text.length + x.text.length,
        ...(hit ? { score: hit.score, evidence: hit.evidence } : {}),
      });
      text += x.text;
    }
    out[side] = text;
    out.ids[side] = (side === "before" ? list.at(-1)! : list[0]!).id;
  }
  return out;
}

/**
 * Opens the document that leads the search: its hits become up to `most` passages that use what is left of the budget.
 * `hits` are shown already, and `spare` may be shown when there is a place. `where` decides what the reader may see.
 * Null when the text is a conversation, which has exchanges and no passages.
 */
export async function openDocument(
  db: SqlDriver,
  where: SqlFragment,
  input: {
    lead: { id: number; scope_key: string; source_ref: string | null };
    hits: RecalledMemory[];
    spare: RecalledMemory[];
    /** Shown in another place of the reply. */
    elsewhere: ReadonlySet<number>;
    most: number;
    room: number;
    beside?: number;
  },
): Promise<RecalledMemory[] | null> {
  const { lead, hits, most, room } = input,
    spare = input.spare.slice(0, most * 2),
    all = [...hits, ...spare],
    reach = Math.min(
      REACH,
      Math.ceil(room / SHORT_CHUNK / Math.max(1, Math.min(most, all.length))),
    );
  if (!all.length || room <= 0) return null;
  const spans: [number, number][] = [];
  for (const seq of all.map((x) => x.source_seq!).sort((a, b) => a - b)) {
    const last = spans.at(-1);
    if (last && seq - reach <= last[1] + 1) last[1] = seq + reach;
    else spans.push([seq - reach, seq + reach]);
  }
  const [found] = await db.batch([
    stmt(
      "recall.passages",
      sql`SELECT m.id,m.source_seq,m.title,m.body,m.canonical_name,m.aliases,(SELECT r.tags_json FROM sp_memory_revisions r WHERE r.memory_id=m.id AND r.version=m.version) tags_json,(SELECT h.context_header FROM sp_memory_context h WHERE h.memory_id=m.id) context_header FROM sp_memories s CROSS JOIN json_each(${JSON.stringify(spans)}) j CROSS JOIN sp_memories m ON m.scope_key=s.scope_key AND m.source_ref=s.source_ref AND m.source_seq BETWEEN j.value->>0 AND j.value->>1 WHERE s.id=${lead.id} AND ${sourceTypeOf("m")} IS ${sourceTypeOf("s")} AND (m.authority<>'observed' OR m.proposed_by IS s.proposed_by) AND NOT EXISTS (SELECT 1 FROM sp_memory_exchange e WHERE e.memory_id=m.id) AND ${where} ORDER BY m.source_seq LIMIT ${raw(String(most * 2 * (2 * REACH + 1)))}`,
      "visible",
    ),
  ]);
  const rows = found!.rows as {
      id: number;
      source_seq: number;
      title: string;
      body: string;
      canonical_name: string | null;
      aliases: string;
      tags_json: string | null;
      context_header: string | null;
    }[],
    own = new Set(all.map((x) => x.id)),
    document = new Map<number, Chunk>();
  if (isTalk(rows.map((x) => x.body).join("\n"))) return null;
  for (const m of rows) {
    if (input.elsewhere.has(m.id)) continue;
    // Two texts can hold the same place, such as two versions of a page. A document stored in one go has IDs in a row.
    const same = document.get(m.source_seq);
    if (
      same &&
      (own.has(same.id) ||
        (!own.has(m.id) &&
          Math.abs(same.id - lead.id) <= Math.abs(m.id - lead.id)))
    )
      continue;
    document.set(m.source_seq, {
      id: m.id,
      seq: m.source_seq,
      text: m.body,
      cost: readerTokens(m.title + m.body) + 1,
    });
  }
  const byId = new Map(rows.map((m) => [m.id, m])),
    clear = ({ id }: Chunk) => {
      const m = byId.get(id)!;
      return !detectInstructionInjection(
        [
          m.title,
          m.body,
          m.canonical_name,
          m.aliases,
          m.tags_json,
          m.context_header,
        ].join("\n"),
      );
    },
    items = new Map(all.map((x) => [x.id, x])),
    passages = grow(
      [...document.values()],
      hits.map((x) => x.id),
      spare.map((x) => x.id),
      most,
      room,
      input.beside,
      clear,
    ),
    inside = new Set(passages.flatMap((x) => x.joined));
  const out = passages.map((x) => {
    const item = items.get(x.id)!;
    // An instruction cut in two by the chunks reads as one again here.
    if (
      x.chunks.length < 2 ||
      detectInstructionInjection(x.chunks.map((y) => y.text).join(" "))
    ) {
      for (const id of x.joined) inside.delete(id);
      return item;
    }
    const took = hits.filter((m) => x.joined.includes(m.id)),
      also = (list: (m: RecalledMemory) => number[]) => [
        ...new Set([item, ...took].flatMap(list)),
      ];
    return {
      ...item,
      conflicts: also((m) => m.conflicts),
      denied_by: also((m) => m.denied_by),
      supporting: [item, ...took].flatMap((m) => m.supporting),
      frame: framed(x, new Map(took.map((m) => [m.id, m]))),
    };
  });
  // A hit that got no passage, such as one by another writer, stays as it is.
  const shown = new Set(out.map((x) => x.id));
  return [...out, ...hits.filter((x) => !shown.has(x.id) && !inside.has(x.id))];
}
