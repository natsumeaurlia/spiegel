import type {
  AdmittedRow,
  AppendEvent,
  BriefConflictRow,
  BriefInput,
  BriefRecentRow,
  BriefResult,
  BriefRuleRow,
  BriefToolRow,
  CellActor,
  CellAsyncBatch,
  CellGenerator,
  CellRow,
  CellStatement,
  CellSyncRunner,
  ClaimKind,
  CoverOptions,
  DeadSpan,
  DecideInput,
  DecideResult,
  GcSuspendedInput,
  GcSuspendedResult,
  HeadRow,
  LiveSpan,
  ModeInput,
  OverRef,
  PinInput,
  PlaceCandidate,
  PlacedSpan,
  PlaceOptions,
  ProposeInput,
  ProposeResult,
  RecallInput,
  RetainInput,
  SplitClause,
  SuspendInput,
  SkillInput,
  UndoInput,
  UndoResult,
} from "./types.ts";

// I/O-free generator. Each yielded CellStatement[] is one atomic batch returning row arrays per statement.
export const INF = 9000000000000000;
const J = JSON.stringify;
const die = (code: string): never => {
  throw Error(code);
};
export const words = (s: string): string =>
  (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
const SAID = (claim: string) =>
  `SELECT max(e.said) FROM sg_evidence e WHERE e.claim = ${claim} AND e.stance = 1 AND e.attest > 0`;
const HEAD: CellStatement = [
  "SELECT seq, at FROM sg_commit ORDER BY seq DESC LIMIT 1",
  {},
];

const book = (
  head: HeadRow,
  who: CellActor,
  now: number,
  op: string,
  more: Record<string, string | number | null> = {},
): CellStatement => [
  "INSERT INTO sg_commit (seq, at, actor, rank, label, op, run, idem, fp, out, undoes, undoes_run, redo) VALUES (:seq, :at, :actor, :rank, :label, :op, :run, :idem, :fp, :out, :undoes, :undoes_run, :redo)",
  {
    seq: head.seq + 1,
    at: Math.max(now, head.at),
    actor: who.id,
    rank: who.rank,
    label: who.label,
    op,
    run: who.run ?? null,
    idem: null,
    fp: null,
    out: null,
    undoes: null,
    undoes_run: null,
    redo: 0,
    ...more,
  },
];

/** Kinds that bind a person (rule, pref, name). Ground adoption/withdrawal requires attested label 4. */
export const binds = (kind: string): boolean =>
  !["fact", "event"].includes(kind);

/** Computes open ground spans in a slot after placing candidate n, or null if authority/freshness refuses. */
export function place(
  live: readonly LiveSpan[],
  n: PlaceCandidate,
  { strict, floor, many, gone, dead }: PlaceOptions,
): PlacedSpan[] | null {
  const named = (o: LiveSpan) => !!n.over?.includes(o.claim);
  const reach = Math.max(n.vf, ...live.filter(named).map((o) => o.vt));
  const vt = Math.min(
    n.vt ?? INF,
    ...live
      .filter((o) => !many && !named(o) && o.vf > n.vf && o.vf >= reach)
      .map((o) => o.vf),
  );
  const hit = live.filter(
    (o) => n.vf < o.vt && (named(o) || (!many && o.vf < vt)),
  );
  if (n.label < 4 && [n, ...hit].some((o) => binds(o.kind))) return null;
  if (n.rank < Math.max(1, Math.min(floor, strict))) return null;
  if (n.said < gone || hit.some((o) => n.said < o.said)) return null;
  if (
    dead.some(
      (o) =>
        o.value === n.value &&
        o.vf < vt &&
        n.vf < o.vt &&
        o.said !== null &&
        n.said < o.said,
    )
  )
    return null;
  const left = hit.filter((o) => o.vf < n.vf).map((o) => ({ ...o, vt: n.vf }));
  return [
    ...live.filter((o) => !hit.includes(o)),
    ...left,
    {
      claim: n.claim,
      kind: n.kind,
      value: n.value,
      vf: n.vf,
      vt,
      rank: n.rank,
      said: n.said,
    },
  ];
}

const hid = (o: LiveSpan, t: number): boolean =>
  !!o.hid?.some(([a, b]) => a <= t && t < b);

/** Zero-approval cover placement. Closes nothing; returns effective end time or null if stale. */
export function cover(
  live: readonly LiveSpan[],
  n: PlaceCandidate,
  { many = 1, gone = 0, dead = [] }: CoverOptions,
): number | null {
  const on = live.filter((o) => o.seen !== 0);
  const named = (o: LiveSpan) => !!n.over?.includes(o.claim);
  const top = (t: number) =>
    on.reduce<LiveSpan | null>(
      (a, o) => (o.vf <= t && t < o.vt && !(a && a.claim > o.claim) ? o : a),
      null,
    );
  const reach = Math.max(n.vf, ...on.filter(named).map((o) => o.vt));
  const vt = Math.min(
    n.vt ?? INF,
    ...on
      .filter(
        (o) =>
          !many && !named(o) && o.vf > n.vf && o.vf >= reach && top(o.vf) === o,
      )
      .map((o) => o.vf),
  );
  const hit = on.filter((o) =>
    many
      ? named(o)
      : o.vf < vt &&
        n.vf < o.vt &&
        (!o.auto ||
          [n.vf, ...on.flatMap((x) => [x.vf, x.vt])].some(
            (t) => n.vf <= t && t < vt && top(t) === o,
          )),
  );
  if (n.rank < 1 || n.said < gone || hit.some((o) => n.said < o.said))
    return null;
  return dead.some(
    (o) =>
      o.value === n.value &&
      o.vf < vt &&
      n.vf < o.vt &&
      n.said < (o.said ?? o.at),
  )
    ? null
    : vt;
}

const may = (label: number): number => label - +(label >= 3);
const idOf = (o: OverRef): number => (typeof o === "number" ? o : o.id);

interface SlotRow {
  id: number;
  key: string;
  base: number | null;
  many: number;
  floor: number;
  gone: number;
  locked: number;
  live: string;
  dead: string;
}

interface SlotState {
  id: number;
  key: string;
  base?: number | null;
  many: number;
  floor: number;
  gone: number;
  locked?: number;
  was: LiveSpan[];
  live: (LiveSpan | PlacedSpan)[];
  dead: DeadSpan[];
}

interface FarRow {
  claim: number;
  slot: number | null;
  kind: string;
  vf: number;
  vt: number;
  tf: number;
  rank: number;
  auto: number | null;
  said: number;
  pinned: number;
  hid: number;
  done?: number;
  twin?: number;
}

export function* retain(
  who: CellActor,
  now: number,
  { scope, source, clauses, idem = null, fp = null, mark }: RetainInput,
): CellGenerator<number[]> {
  const keys = [
    ...new Set(clauses.map((c) => c.key).filter((k): k is string => !!k)),
  ];
  const over = clauses.flatMap((c) => c.over ?? []);
  const own = Math.min(who.rank, may(source?.label ?? who.label));
  const [[head], [seen], [gate], found, rules, far] = (yield [
    HEAD,
    [
      "SELECT fp, out FROM sg_commit WHERE actor = :actor AND idem = :idem",
      { actor: who.id, idem },
    ],
    [
      "SELECT g.strict, g.review_mode AS mode FROM sg_scope g JOIN sg_principal p ON p.id = :p AND p.open = 1 JOIN sg_grant r ON r.principal = p.id AND r.scope = g.id AND r.can & 2 WHERE g.id = :scope AND g.open = 1",
      { p: who.id, scope },
    ],
    [
      `SELECT l.id, l.key, l.base, l.many, l.floor, l.gone, l.locked,
        (SELECT json_group_array(json_object('claim', c.id, 'kind', c.kind, 'auto', s.auto_by, 'hid', json((SELECT json_group_array(json_array(x.vf, x.vt)) FROM sg_named x WHERE x.under = c.id)), 'seen', EXISTS (SELECT 1 FROM sg_true v WHERE v.id = c.id), 'value', c.value, 'vf', s.vf, 'vt', s.vt, 'rank', s.rank, 'said', (${SAID("c.id")})))
          FROM sg_claim c CROSS JOIN sg_span s ON s.claim = c.id AND s.tt = ${INF} AND s.state = 1 WHERE c.slot = l.id) AS live,
        (SELECT json_group_array(json_object('value', c.value, 'vf', s.vf, 'vt', s.vt, 'ground', s.auto_by IS NULL AND s.by IS NOT NULL, 'at', (SELECT at FROM sg_commit WHERE seq = s.tt), 'said', (${SAID("s.by")})))
          FROM sg_claim c CROSS JOIN sg_span s ON s.claim = c.id AND s.tt < ${INF} AND s.state = 1 WHERE c.slot = l.id) AS dead
      FROM json_each(:keys) j CROSS JOIN sg_slot l ON l.key = j.value`,
      { keys: J(keys) },
    ],
    [
      `SELECT b.id, b.floor, b.locked, EXISTS (SELECT 1 FROM sg_claim d WHERE d.slot = b.id AND d.kind NOT IN ('fact', 'event')) AS binds FROM sg_slot b WHERE b.scope = :scope
      AND b.id IN (SELECT value FROM json_each(:bases) UNION SELECT base FROM sg_slot WHERE key IN (SELECT value FROM json_each(:keys)))`,
      {
        scope,
        keys: J(keys),
        bases: J(clauses.map((c) => c.base).filter((x): x is number => !!x)),
      },
    ],
    [
      `SELECT v.id AS claim, v.slot, v.kind, v.vf, v.vt, v.tf, s.rank, s.auto_by AS auto, (${SAID("v.id")}) AS said, EXISTS (SELECT 1 FROM sg_pin p WHERE p.claim = v.id) AS pinned,
        EXISTS (SELECT 1 FROM sg_over x WHERE x.under = v.id AND x.vf <= :now AND :now < x.vt) AS hid
      FROM json_each(:over) j CROSS JOIN sg_true v ON v.id = j.value AND v.scope = :scope JOIN sg_span s ON s.claim = v.id AND s.tt = ${INF}`,
      { scope, now, over: J(over.map(idOf)) },
    ],
  ]) as [
    HeadRow[],
    { fp: string; out: string }[],
    { strict: number; mode: string }[],
    SlotRow[],
    { id: number; floor: number; locked: number; binds: number }[],
    FarRow[],
  ];
  if (seen)
    return seen.fp === fp
      ? (JSON.parse(seen.out) as number[])
      : die("409 same key, different request");
  if (!gate) die("403");
  const auto = gate.mode === "auto" && who.rank < 3;
  const named = new Map(far.map((o) => [o.claim, o]));
  for (const o of over) {
    if (typeof o !== "number" && o.tf !== undefined) {
      const hit = named.get(o.id);
      if (hit?.tf !== o.tf || hit.hid) die("409 changed since you read it");
    }
  }
  const seq = head.seq + 1;
  const slots = new Map<string, SlotState>(
    found.map((l) => {
      const was = JSON.parse(l.live) as LiveSpan[];
      return [
        l.key,
        {
          ...l,
          was,
          live: was,
          dead: JSON.parse(l.dead) as DeadSpan[],
        },
      ];
    }),
  );
  const add: CellStatement[] = [];
  const span: (Partial<LiveSpan> & {
    claim: number;
    vf: number;
    vt: number;
    rank: number;
    state: number;
    auto?: number | null;
  })[] = [];
  const out: number[] = [];
  const bolt: CellStatement[] = [];
  const home = new Set(found.map((l) => l.id));
  let n = 0;
  const id = () => seq * 4096 + n++;
  if (source) {
    add.push(
      [
        "INSERT INTO sg_source (id, ref, rev, scope, author, root, attest, label, kind, said_at, tf, fp, title) VALUES (:id, :ref, :rev, :scope, :author, :root, :attest, :label, :kind, :said, :id, :ref, :title)",
        {
          id: seq,
          root: seq,
          rev: 1,
          scope,
          author: who.id,
          attest: own,
          label: who.label,
          kind: "note",
          title: null,
          ...source,
          said: Math.min(source.said ?? now, Math.max(now, head.at)),
        },
      ],
      [
        "INSERT INTO sg_text (id, body, ev) VALUES (:id, :body, :ev)",
        { id: seq * 2 ** 20, body: source.body, ev: source.ev ?? "[]" },
      ],
    );
  }
  for (let c of clauses) {
    if (c.many && who.label < 4 && c.key && !slots.has(c.key))
      c = { ...c, key: null };
    let l = c.key ? (slots.get(c.key) ?? null) : null;
    if (c.key && !l) {
      l = {
        id: id(),
        key: c.key,
        many: c.many ?? 0,
        floor: 0,
        gone: 0,
        was: [],
        live: [],
        dead: [],
      };
      slots.set(c.key, l);
      add.push([
        "INSERT INTO sg_slot (id, key, scope, entity, pred, cond, base, many) VALUES (:id, :key, :scope, :entity, :pred, :cond, :base, :many)",
        {
          id: l.id,
          key: l.key,
          scope,
          entity: c.entity ?? null,
          pred: c.pred ?? null,
          cond: c.cond ?? null,
          base: c.base ?? null,
          many: l.many,
        },
      ]);
    }
    const overIds = [...new Set((c.over ?? []).map(idOf))];
    const from = {
      vf: now,
      vt: INF,
      rank: own,
      label: who.label,
      kind: "fact",
      ...c,
      over: overIds,
      said: Math.min(c.said ?? now, Math.max(now, head.at)),
    };
    const here = ((l?.live ?? []) as LiveSpan[]).filter(
      (o) => o.seen !== 0 && o.vf <= from.vf && from.vf < o.vt,
    );
    const top = here.reduce<LiveSpan | null>(
      (a, o) => (a && a.claim > o.claim ? a : o),
      null,
    );
    const like = (o: { value: string; kind: string }) =>
      o.value === c.value && (o.kind === "void") === (from.kind === "void");
    const same = here.find(
      (o) =>
        like(o) &&
        !hid(o, from.vf) &&
        (l?.many || o === top) &&
        (!o.auto || (auto && o.auto === who.id)),
    );
    const claim = same?.claim ?? id();
    const textId = c.text_id ?? seq * 2 ** 20;
    if (!same) {
      add.push(
        [
          "INSERT INTO sg_claim (id, scope, slot, kind, value, text) VALUES (:claim, :scope, :slot, :kind, :value, :text)",
          {
            kind: from.kind,
            value: c.value,
            claim,
            scope,
            slot: l?.id ?? null,
            text: c.text,
          },
        ],
        [
          "INSERT INTO sg_claim_fts (rowid, acl, head, body) VALUES (:claim, :acl, :head, :body)",
          {
            claim,
            acl: "s" + scope,
            head: words(c.head ?? ""),
            body: words(c.text),
          },
        ],
      );
    }
    add.push([
      "INSERT OR IGNORE INTO sg_evidence (claim, text, a, b, said, root, attest) VALUES (:claim, :text, :a, :b, :said, :root, :attest)",
      {
        claim,
        text: textId,
        a: c.a ?? 0,
        b: c.b ?? c.text.length,
        said: from.said,
        root: c.root ?? source?.root ?? seq,
        attest: c.attest ?? own,
      },
    ]);
    out.push(claim);
    if (c.locked !== undefined && l) {
      bolt.push([
        "UPDATE sg_slot SET locked = :locked WHERE id = :id",
        { id: l.id, locked: +c.locked },
      ]);
    }
    if (same) continue;
    const rule = rules.find((b) => b.id === (l?.base ?? c.base));
    if (c.base && !rule) die("400 no such rule in this scope");
    const aside: (
      FarRow | (LiveSpan & { twin: number; done?: number; pinned?: number })
    )[] =
      who.rank < 3 && !auto
        ? []
        : [
            ...from.over
              .map((o) => named.get(o))
              .filter(
                (o): o is FarRow =>
                  !!o &&
                  (l && o.slot === l.id
                    ? !!l.many && (auto || !!o.auto)
                    : !home.has(o.slot ?? -1) && !o.done),
              ),
            ...(l?.many
              ? (l.live as LiveSpan[])
                  .filter(
                    (o) =>
                      !!o.auto &&
                      like(o) &&
                      o.vf <= from.vf &&
                      from.vf < o.vt &&
                      o.said <= from.said &&
                      !from.over.includes(o.claim),
                  )
                  .map((o) => ({ ...o, twin: 1 }))
              : []),
          ];
    const pinned =
      who.rank < 3 &&
      (!!l?.locked || !!rule?.locked || aside.some((o) => !!o.pinned));
    const stale = aside.some((o) => from.said < o.said);
    const vt =
      auto && !pinned && !stale && !(who.label === 3 && binds(from.kind))
        ? cover((l?.live ?? []) as LiveSpan[], { ...from, claim }, l ?? {})
        : null;
    const next =
      auto ||
      pinned ||
      stale ||
      (rule &&
        (who.rank < Math.min(rule.floor, gate.strict) ||
          (who.label < 4 && !!rule.binds)))
        ? null
        : place(
            ((l?.live ?? []) as LiveSpan[]).filter((o) => !o.auto),
            { ...from, claim },
            {
              floor: l?.floor ?? 0,
              many: l?.many ?? 1,
              gone: l?.gone ?? 0,
              dead: (l?.dead ?? []).filter((o) => !!o.ground),
              strict: gate.strict,
            },
          );
    if (vt) {
      const own8 =
        l && !l.many
          ? (l.live as LiveSpan[]).filter((o) => o.auto === who.id)
          : [];
      const mine = own8
        .filter((o) => l?.was.includes(o))
        .sort((a, b) => +(a.vt > now) - +(b.vt > now) || a.claim - b.claim);
      const sheet: LiveSpan = {
        claim,
        kind: from.kind,
        value: from.value,
        vf: from.vf,
        vt,
        rank: own,
        said: from.said,
        auto: who.id,
      };
      for (const o of mine.slice(0, Math.max(0, own8.length - 7))) {
        add.push([
          `UPDATE sg_span SET tt = :seq WHERE claim = :claim AND tt = ${INF}`,
          { seq, claim: o.claim },
        ]);
        if (l) {
          l.was.splice(l.was.indexOf(o), 1);
          l.live = l.live.filter((x) => x !== o);
        }
      }
      if (l) l.live = [...l.live, sheet];
      else span.push({ ...sheet, state: 1 });
    } else if (next && l) {
      l.live = [...next, ...(l.live as LiveSpan[]).filter((o) => !!o.auto)];
    } else {
      span.push({
        claim,
        vf: from.vf,
        vt: from.vt,
        rank: own,
        state: +!!next,
      });
    }
    if (vt || next) {
      for (const o of aside) {
        add.push([
          "INSERT INTO sg_cover (claim, over) VALUES (:claim, :over)",
          { claim, over: o.claim },
        ]);
        if (vt || ("twin" in o && o.twin)) continue;
        o.done = 1;
        if (o.vt <= from.vf) continue;
        add.push([
          `UPDATE sg_span SET tt = :seq, by = :claim WHERE claim = :over AND tt = ${INF}`,
          { seq, claim, over: o.claim },
        ]);
        if (o.vf < from.vf) {
          span.push({
            claim: o.claim,
            vf: o.vf,
            vt: from.vf,
            rank: o.rank,
            auto: "auto" in o ? o.auto : null,
            state: 1,
          });
        }
      }
    }
    if (pinned) {
      const at = Math.floor(textId / 2 ** 20);
      add.push([
        "INSERT OR IGNORE INTO sg_cue (scope, topic, kind, source, root, a, b, label, claim, tf) SELECT :scope, :topic, 'conflict', id, root, :a, :b, min(label, :label), :claim, :seq FROM sg_source WHERE id = :at",
        {
          scope,
          topic: c.key ?? "claim:" + from.over[0],
          at,
          a: c.a ?? 0,
          b: c.b ?? c.text.length,
          label: who.label,
          claim,
          seq,
        },
      ]);
    }
  }
  for (const l of slots.values()) {
    const by =
      l.live.findLast((o) => !l.was.includes(o as LiveSpan))?.claim ?? null;
    for (const o of l.was) {
      if (!l.live.includes(o)) {
        add.push([
          `UPDATE sg_span SET tt = :seq, by = :by WHERE claim = :claim AND tt = ${INF}`,
          { seq, by, claim: o.claim },
        ]);
      }
    }
    for (const o of l.live) {
      if (!l.was.includes(o as LiveSpan)) {
        span.push({
          claim: o.claim,
          vf: o.vf,
          vt: o.vt,
          rank: o.rank,
          auto: "auto" in o ? (o.auto ?? null) : null,
          state: 1,
        });
      }
    }
  }
  if (source && (!clauses.length || span.some((s) => s.state))) {
    add.push([
      "INSERT INTO sg_text_fts (rowid, acl, body) VALUES (:id, :acl, :body)",
      { id: seq * 2 ** 24, acl: "s" + scope, body: words(source.body) },
    ]);
  }
  if (mark) {
    add.push([
      "UPDATE sg_source SET mark = :to WHERE id = :id",
      { id: mark.id, to: mark.to },
    ]);
  }
  yield [
    book(head, who, now, "retain", { idem, fp, out: idem ? J(out) : null }),
    ...add,
    ...span.map((s): CellStatement => [
      "INSERT INTO sg_span (claim, tf, vf, vt, state, rank, auto_by) VALUES (:claim, :seq, :vf, :vt, :state, :rank, :auto)",
      {
        claim: s.claim,
        vf: s.vf,
        vt: s.vt,
        state: s.state,
        rank: s.rank,
        auto: s.auto ?? null,
        seq,
      },
    ]),
    ...bolt,
  ];
  return out;
}

export function* append(
  source: number,
  scope: number,
  events: readonly AppendEvent[],
): CellGenerator<number> {
  const lo = source * 2 ** 20;
  const [[tail]] = (yield [
    [
      "SELECT id, last, body FROM sg_text WHERE id BETWEEN :lo AND :lo + 1048575 ORDER BY id DESC LIMIT 1",
      { lo },
    ],
  ]) as unknown as [{ id: number; last: number; body: string }[]];
  const fresh = events.filter((e) => e.n > (tail?.last ?? 0));
  if (!fresh.length) return 0;
  const body = fresh.map((e) => `${e.who}: ${e.text}\n`).join("");
  const last = fresh.at(-1)!.n;
  const ev = J(fresh.map((e) => [e.n, e.who, e.at]));
  const room = tail && tail.body.length + body.length <= 4000;
  const [[ok]] = (yield room
    ? [
        [
          "UPDATE sg_text SET body = body || :body, ev = json_insert(ev, '$[#]', json(:ev)), last = :last WHERE id = :id AND last = :was RETURNING id",
          { body, ev, last, id: tail.id, was: tail.last },
        ],
      ]
    : [
        [
          "INSERT INTO sg_text (id, body, ev, last) VALUES (:id, :body, json_array(json(:ev)), :last) RETURNING id",
          { id: (tail?.id ?? lo - 1) + 1, body, ev, last },
        ],
        ...(tail
          ? [
              [
                "INSERT INTO sg_text_fts (rowid, acl, body) VALUES (:id, :acl, :body)",
                {
                  id: tail.id * 16,
                  acl: "s" + scope,
                  body: words(tail.body),
                },
              ] as CellStatement,
            ]
          : []),
      ]) as unknown as [{ id: number }[]];
  return ok ? fresh.length : die("moved");
}

const NOW =
  "v.vf <= :t AND :t < v.vt AND v.kind <> 'void' AND NOT EXISTS (SELECT 1 FROM sg_over x WHERE x.under = v.id AND x.vf <= :t AND :t < x.vt)";
const FROM = "v.auto_applied, v.by, v.commit_id";
const BASE = "(SELECT base FROM sg_slot WHERE id = v.slot) AS base";
const MAY =
  "EXISTS (SELECT 1 FROM sg_grant g JOIN sg_principal p ON p.id = g.principal AND p.open = 1 WHERE g.principal = :p AND g.scope = v.scope AND g.can & 1)";
const TOP = (slot: string) =>
  `(SELECT d.id FROM sg_claim d CROSS JOIN sg_true u ON u.id = d.id AND u.vf <= :t AND :t < u.vt WHERE d.slot = ${slot} ORDER BY d.id DESC LIMIT 1)`;

/** Gate every candidate through ACL, time validity, void/cover checks, and 1-value slot winner selection. */
export const admit = (
  who: Pick<CellActor, "id">,
  t: number,
  ids: readonly number[],
): CellStatement => [
  `WITH h AS MATERIALIZED (SELECT j.key AS n, c.id, c.slot, x.many, x.base FROM json_each(:ids) j CROSS JOIN sg_claim c ON c.id = j.value LEFT JOIN sg_slot x ON x.id = c.slot)
  SELECT v.id, v.scope, v.slot, ${BASE}, v.text, v.vf, v.vt, v.rank, ${FROM}, min(j.n) AS n FROM (
    SELECT n, id FROM h WHERE many IS NOT 0 UNION ALL
    SELECT r.n, iif(l.many, d.id, ${TOP("l.id")}) FROM (
      SELECT min(n) AS n, slot FROM (SELECT n, slot FROM h WHERE many = 0 UNION ALL
        SELECT h.n + 0.5, x.id FROM h CROSS JOIN sg_slot x ON x.base = h.slot UNION ALL
        SELECT n - 0.5, base FROM h WHERE base IS NOT NULL) GROUP BY slot
    ) r CROSS JOIN sg_slot l ON l.id = r.slot LEFT JOIN sg_claim d ON d.slot = iif(l.many, l.id, NULL)
  ) j CROSS JOIN sg_true v ON v.id = j.id WHERE ${MAY} AND ${NOW} GROUP BY v.id ORDER BY n`,
  { ids: J(ids), p: who.id, t },
];

export function* recall(
  who: Pick<CellActor, "id">,
  t: number,
  { query, limit = 10, budget = 20000, first = 200 }: RecallInput,
): CellGenerator<AdmittedRow[]> {
  const [grants, terms] = (yield [
    [
      "SELECT scope FROM sg_grant WHERE principal = :p AND can & 1",
      { p: who.id },
    ],
    [
      "SELECT term, doc FROM sg_claim_vocab WHERE term IN (SELECT value FROM json_each(:words)) ORDER BY doc",
      { words: J([...new Set(words(query).split(" "))]) },
    ],
  ]) as [{ scope: number }[], { term: string; doc: number }[]];
  let sum = 0;
  const use = terms.filter((w, i) => (sum += w.doc) <= budget || i === 0);
  if (!grants.length || !use.length) return [];
  const q = `acl : (${grants.map((g) => "s" + g.scope).join(" OR ")}) AND {head body} : (${use.map((w) => `"${w.term}"`).join(" OR ")})`;
  for (let depth = first; ; depth *= 4) {
    const [hits] = (yield [
      [
        "SELECT rowid AS id FROM sg_claim_fts WHERE sg_claim_fts MATCH :q AND rank MATCH 'bm25(0, 2, 1)' ORDER BY rank LIMIT :depth",
        { q, depth },
      ],
    ]) as unknown as [{ id: number }[]];
    const [rows] = (yield [
      admit(
        who,
        t,
        hits.map((h) => h.id),
      ),
    ]) as unknown as [AdmittedRow[]];
    if (rows.length >= limit || hits.length < depth || depth >= first * 16)
      return rows.slice(0, limit);
  }
}

export function* brief(
  who: Pick<CellActor, "id">,
  t: number,
  { scope, limit = 50 }: BriefInput,
): CellGenerator<BriefResult> {
  const [rules, tools, recent, conflicts] = (yield [
    [
      `SELECT v.id, v.slot, ${BASE}, v.text, v.rank, ${FROM}, count(*) OVER () AS total FROM (
        SELECT iif(k.n < 0, -k.n, iif(l.many, d.id, ${TOP("l.id")})) AS id FROM (SELECT DISTINCT coalesce(slot, -id) AS n FROM sg_claim WHERE scope = :scope AND kind IN ('rule', 'pref')) k
        LEFT JOIN sg_slot l ON l.id = k.n LEFT JOIN sg_claim d ON d.slot = iif(l.many, l.id, NULL)
      ) j CROSS JOIN sg_true v ON v.id = j.id WHERE v.scope = :scope AND v.kind IN ('rule', 'pref') AND ${MAY} AND ${NOW} ORDER BY v.rank DESC, v.tf DESC, v.kind, v.id LIMIT :limit`,
      { scope, p: who.id, t, limit },
    ],
    [
      `SELECT max(v.id) AS id, v.kind, v.name, ${FROM} FROM sg_open_artifact v WHERE v.scope = :scope AND ${MAY} AND v.vf <= :t AND :t < v.vt
      AND NOT EXISTS (SELECT 1 FROM sg_dep d JOIN sg_over x ON x.under = d.claim AND x.vf <= :t AND :t < x.vt WHERE d.artifact = v.id) GROUP BY v.kind, v.name LIMIT 50`,
      { scope, p: who.id, t },
    ],
    [
      `SELECT v.id, v.kind, v.text, ${FROM}, coalesce((SELECT max(k.over) FROM sg_cover k CROSS JOIN sg_true u ON u.id = k.over WHERE k.claim = v.id),
        (SELECT d.id FROM sg_slot l CROSS JOIN sg_claim d ON d.slot = l.id AND d.id < v.id CROSS JOIN sg_true u ON u.id = d.id AND u.vf < v.vt AND v.vf < u.vt WHERE l.id = v.slot AND l.many = 0 ORDER BY d.id DESC LIMIT 1)) AS over
      FROM (SELECT seq FROM sg_commit ORDER BY seq DESC LIMIT 50) k CROSS JOIN sg_true v ON v.id BETWEEN k.seq * 4096 AND k.seq * 4096 + 4095
      WHERE v.scope = :scope AND v.auto_applied = 1 AND ${MAY} AND NOT EXISTS (SELECT 1 FROM sg_over y WHERE y.under = v.id) AND (v.kind NOT IN ('fact', 'event') OR over IS NOT NULL) ORDER BY v.id DESC LIMIT 5`,
      { scope, p: who.id },
    ],
    [
      `SELECT q.claim AS id, v.text, q.tf AS commit_id FROM sg_cue q JOIN sg_claim v ON v.id = q.claim JOIN sg_open_source o ON o.id = q.source WHERE q.scope = :scope AND q.kind = 'conflict' AND ${MAY} ORDER BY q.id DESC LIMIT 3`,
      { scope, p: who.id },
    ],
  ]) as unknown as [
    BriefRuleRow[],
    BriefToolRow[],
    BriefRecentRow[],
    BriefConflictRow[],
  ];
  return {
    rules,
    tools,
    recent,
    conflicts,
    omitted: (rules[0]?.total ?? 0) - rules.length,
  };
}

const CLOSER = (who: CellActor, source: number): CellStatement => [
  `SELECT (SELECT json_group_array(DISTINCT x.text >> 20) FROM sg_evidence e JOIN sg_evidence x ON x.claim = e.claim AND x.text >> 20 <> o.id
      WHERE e.text BETWEEN o.id << 20 AND (o.id << 20) + 1048575) AS left
    FROM sg_source o JOIN sg_principal p ON p.id = :p AND p.open = 1
    WHERE o.id = :source AND (o.author = :p OR EXISTS (SELECT 1 FROM sg_grant g WHERE g.principal = :p AND g.scope = o.scope AND g.can & 16))`,
  { p: who.id, source },
];

export function* revoke(
  who: CellActor,
  now: number,
  { source }: { source: number },
): CellGenerator<{ left: number[] }> {
  const [[head], [mine]] = (yield [HEAD, CLOSER(who, source)]) as [
    HeadRow[],
    { left: string }[],
  ];
  if (!mine) die("403");
  yield [
    book(head, who, now, "revoke", { out: J({ source }) }),
    [
      "UPDATE sg_source SET open = 0, ctl = :seq WHERE id = :source AND open = 1",
      { source, seq: head.seq + 1 },
    ],
  ];
  return { left: JSON.parse(mine.left) as number[] };
}

export function* forget(
  who: CellActor,
  now: number,
  { source }: { source: number },
): CellGenerator<{ left: number[] }> {
  const [[head], [mine]] = (yield [HEAD, CLOSER(who, source)]) as [
    HeadRow[],
    { left: string }[],
  ];
  if (!mine) die("403");
  const of = "id = :source OR (root = :source AND derived = 1)";
  const seq = head.seq + 1;
  yield [
    book(head, who, now, "forget"),
    [
      `INSERT INTO sg_tomb (scope, fp, tf) SELECT scope, fp, :seq FROM sg_source WHERE ${of} UNION SELECT scope, copy, :seq FROM sg_source WHERE (${of}) AND copy IS NOT NULL
      ON CONFLICT (scope, fp) DO UPDATE SET tf = excluded.tf WHERE (SELECT rank FROM sg_commit WHERE seq = excluded.tf) > (SELECT rank FROM sg_commit WHERE seq = sg_tomb.tf)`,
      { source, seq },
    ],
    [`DELETE FROM sg_source WHERE ${of}`, { source }],
  ];
  return { left: JSON.parse(mine.left) as number[] };
}

interface UndoSpanRow {
  claim: number;
  scope: number;
  slot: number | null;
  many: number;
  tf: number;
  tt: number;
  vf: number;
  vt: number;
  rank: number;
  by: number | null;
  auto: number | null;
  born: number;
  died: number;
  made: number;
  off: number;
}

interface UndoToolRow {
  id: number;
  scope: number;
  auto: number | null;
  state: number;
  made: number;
  died: number;
  off: number;
  live: number | null;
  last: number | null;
}

export function* undo(
  who: CellActor,
  now: number,
  { commit = null, run = null }: UndoInput,
): CellGenerator<UndoResult> {
  const [[head], [base], [tip]] = (yield [
    HEAD,
    [
      "SELECT b.seq, b.redo, b.undoes, b.undoes_run, coalesce(r.op, b.op) AS op, coalesce(r.out, b.out) AS out, EXISTS (SELECT 1 FROM sg_undone u WHERE u.seq = b.seq) AS off FROM sg_commit b LEFT JOIN sg_commit r ON r.seq = b.undoes WHERE b.seq = :commit",
      { commit },
    ],
    [
      "SELECT seq, redo FROM sg_commit WHERE seq = coalesce((SELECT max(k.seq) FROM sg_commit k WHERE k.undoes = (SELECT coalesce(undoes, iif(undoes_run IS NULL, seq, NULL)) FROM sg_commit WHERE seq = :commit)), (SELECT max(k.seq) FROM sg_commit k WHERE k.undoes_run = coalesce(:run, (SELECT undoes_run FROM sg_commit WHERE seq = :commit))))",
      { commit, run },
    ],
  ]) as [
    HeadRow[],
    {
      seq: number;
      redo: number;
      undoes: number | null;
      undoes_run: number | null;
      op: string;
      out: string | null;
      off: number;
    }[],
    { seq: number; redo: number }[],
  ];
  if (commit !== null && !base) die("404");
  if (
    base &&
    !["retain", "revoke", "skill", "undo", "redo", "gc"].includes(base.op)
  )
    die("409 cannot undo " + base.op);
  const step = !!base && (base.undoes ?? base.undoes_run) !== null;
  const redo = +(step && !base.redo);
  if (step ? base.seq !== tip?.seq : base ? base.off : tip && !tip.redo)
    die("409 already undone");
  const batch = base ? base.undoes_run : run;
  const root = base && batch === null ? (base.undoes ?? base.seq) : null;
  const at = tip?.seq ?? null;
  const b = {
    at,
    root,
    batch,
    from:
      base?.op === "revoke" && base.out
        ? (JSON.parse(base.out) as { source: number }).source
        : null,
    p: who.id,
  };
  const ROOT =
    root === null
      ? "(SELECT seq FROM sg_commit WHERE run = :batch)"
      : "(SELECT :root)";
  const MINE = at === null ? ROOT : "(SELECT :at)";
  const MADE = `(SELECT c.id FROM sg_commit k CROSS JOIN sg_claim c ON c.id BETWEEN k.seq * 4096 AND k.seq * 4096 + 4095 WHERE k.seq IN ${ROOT})`;
  const OFF = (x: string, claim: string) =>
    `EXISTS (SELECT 1 FROM sg_undone u JOIN sg_commit k ON k.seq = u.by AND NOT (k.undoes IS :root AND k.undoes_run IS :batch) WHERE u.seq = ${x} AND NOT EXISTS (SELECT 1 FROM json_each(u.out, '$.left') e WHERE e.value = ${claim}))`;
  const [grants, [others], rows, notes, tools] = (yield [
    [
      "SELECT r.scope, r.can, g.review_mode AS mode FROM sg_grant r JOIN sg_principal p ON p.id = r.principal AND p.open = 1 JOIN sg_scope g ON g.id = r.scope WHERE r.principal = :p",
      b,
    ],
    [
      `SELECT count(*) AS n FROM sg_commit WHERE seq IN ${MINE} AND actor <> :p`,
      b,
    ],
    [
      `SELECT c.id AS claim, c.scope, c.slot, coalesce(l.many, 1) AS many, s.tf, s.tt, s.vf, s.vt, s.rank, s.by, s.auto_by AS auto, s.tf IN ${MINE} AS born, s.tt IN ${MINE} AS died, c.id >> 12 IN ${ROOT} AS made, ${OFF("c.id >> 12", "c.id")} AS off
      FROM (WITH m(id) AS (SELECT id FROM ${MADE} UNION SELECT over FROM sg_cover WHERE claim IN ${MADE} UNION SELECT claim FROM sg_span WHERE tt IN ${MINE}) SELECT id FROM m UNION SELECT d.id FROM m CROSS JOIN sg_claim c ON c.id = m.id CROSS JOIN sg_claim d ON d.slot = c.slot) t
      CROSS JOIN sg_claim c ON c.id = t.id CROSS JOIN sg_span s ON s.claim = c.id AND s.state = 1 LEFT JOIN sg_slot l ON l.id = c.slot`,
      b,
    ],
    [
      `SELECT id, scope FROM sg_source WHERE id = :from OR (:from IS NULL AND id IN ${ROOT})`,
      b,
    ],
    [
      `SELECT a.id, a.scope, a.auto_by AS auto, a.state, a.tf IN ${ROOT} AS made, a.ended IN ${MINE} AS died, ${OFF("a.tf", "a.id")} AS off,
        (SELECT b.id FROM sg_artifact b WHERE b.scope = a.scope AND b.kind = a.kind AND b.name = a.name AND b.state = 1 AND b.auto_by IS NULL) AS live, (SELECT max(b.id) FROM sg_artifact b WHERE b.scope = a.scope AND b.kind = a.kind AND b.name = a.name AND b.state > 0 AND b.auto_by IS NULL AND NOT ${OFF("b.tf", "b.id")}) AS last
      FROM sg_artifact a WHERE a.id IN (SELECT a.id FROM sg_commit k CROSS JOIN sg_artifact a ON a.id BETWEEN k.seq * 4096 AND k.seq * 4096 + 4095 WHERE k.seq IN ${ROOT} UNION SELECT id FROM sg_artifact WHERE ended IN ${MINE})`,
      b,
    ],
  ]) as [
    { scope: number; can: number; mode: string }[],
    { n: number }[],
    UndoSpanRow[],
    { id: number; scope: number }[],
    UndoToolRow[],
  ];
  const touched = new Set([
    ...rows.filter((r) => r.born || r.died).map((r) => r.scope),
    ...notes.map((r) => r.scope),
    ...tools.map((r) => r.scope),
  ]);
  const mayScope = new Map(grants.map((g) => [g.scope, g]));
  if (!touched.size) die("409 nothing to undo");
  for (const s of touched) {
    const g = mayScope.get(s);
    if (
      !g ||
      !(
        (who.label === 4 && g.can & 16) ||
        (g.mode === "auto" && g.can & 2 && !others.n)
      )
    )
      die("403");
  }
  const seq = head.seq + 1;
  const kept = new Set<number>();
  const left = new Set<number>();
  const close: UndoSpanRow[] = [];
  const back: UndoSpanRow[] = [];
  const up = new Map<number, number>();
  const top = (x: number): number => (up.has(x) ? top(up.get(x)!) : x);
  const group = new Map<string, UndoSpanRow[]>();
  const key = new Map(
    rows.map((r) => [r.claim, r.many || r.slot === null ? -r.claim : r.slot]),
  );
  const mine = new Set(rows.filter((r) => r.made).map((r) => r.claim));
  for (const r of rows) {
    if (
      r.by !== null &&
      key.has(r.by) &&
      (r.many || mine.has(r.by)) &&
      top(key.get(r.claim)!) !== top(key.get(r.by)!)
    ) {
      up.set(top(key.get(r.claim)!), top(key.get(r.by)!));
    }
  }
  for (const r of rows) {
    const k = r.auto ? "a" + r.claim : String(top(key.get(r.claim)!));
    group.set(k, [...(group.get(k) ?? []), r]);
  }
  const shape = (rs: UndoSpanRow[], t: number) =>
    rs.filter((r) => r.tf <= t && t < r.tt);
  const sig = (r: UndoSpanRow) => [r.claim, r.vf, r.vt, r.rank].join();
  const less = (x: UndoSpanRow[], y: UndoSpanRow[]) =>
    x.filter((r) => !y.some((q) => sig(q) === sig(r)));
  const equal = (x: UndoSpanRow[], y: UndoSpanRow[]) =>
    !less(x, y).length && !less(y, x).length;
  for (const rs of group.values()) {
    const marks = [
      ...new Set(rs.flatMap((r) => [r.born ? r.tf : 0, r.died ? r.tt : 0])),
    ]
      .filter(Boolean)
      .sort((x, y) => x - y);
    const wipe = !redo && !!rs[0].auto && !!rs[0].made;
    const is = shape(rs, INF - 1);
    if (!marks.length && !wipe) continue;
    if (
      !wipe &&
      marks.some(
        (m, i) => !equal(shape(rs, m), shape(rs, (marks[i + 1] ?? INF) - 1)),
      )
    ) {
      for (const r of rs) {
        if (r.born || r.died) {
          left.add(r.claim);
          kept.add(r.slot ?? -r.claim);
        }
      }
      continue;
    }
    const was = wipe ? [] : shape(rs, marks[0] - 1);
    close.push(...less(is, was));
    back.push(...less(was, is).filter((r) => !r.off));
  }
  const made = new Set(tools.filter((a) => a.made).map((a) => a.id));
  const held = (a: UndoToolRow) =>
    !a.auto && (a.last === null || !made.has(a.last));
  const again = tools.filter(
    (a) => a.state === 2 && a.died && !a.off && !held(a) && !!a.made === !!redo,
  );
  const gone = redo
    ? again.filter((a) => !a.auto && a.live !== null).map((a) => a.live!)
    : tools
        .filter((a) => a.made && (a.state === 0 || (a.state === 1 && !held(a))))
        .map((a) => a.id);
  for (const a of tools) {
    if (held(a) && (a.died || a.state === 1)) left.add(a.id);
  }
  if (
    !close.length &&
    !back.length &&
    !gone.length &&
    !again.length &&
    left.size
  ) {
    return { commit: null, restored: 0, kept: [...kept], left: [...left] };
  }
  const shut = redo === +(base?.op === "revoke");
  yield [
    book(head, who, now, redo ? "redo" : "undo", {
      undoes: root,
      undoes_run: batch,
      redo,
      out: J({ left: [...left] }),
    }),
    ...close.map((r): CellStatement => [
      `UPDATE sg_span SET tt = :seq WHERE claim = :claim AND tt = ${INF}`,
      { seq, claim: r.claim },
    ]),
    ...back.map((r): CellStatement => [
      "INSERT INTO sg_span (claim, tf, vf, vt, state, rank, auto_by) VALUES (:claim, :seq, :vf, :vt, 1, :rank, :auto)",
      { claim: r.claim, seq, vf: r.vf, vt: r.vt, rank: r.rank, auto: r.auto },
    ]),
    ...(redo
      ? []
      : ([
          [
            `UPDATE sg_ask SET state = 3, by = :seq WHERE state = 0 AND claim IN ${MADE}`,
            { ...b, seq },
          ],
          [
            `UPDATE sg_span SET tt = :seq WHERE tt = ${INF} AND state = 0 AND claim IN ${MADE}`,
            { ...b, seq },
          ],
        ] as CellStatement[])),
    shut
      ? [
          "UPDATE sg_source SET open = 0, ctl = :seq WHERE open = 1 AND id IN (SELECT value FROM json_each(:notes)) AND NOT EXISTS (SELECT 1 FROM sg_evidence e WHERE e.text BETWEEN sg_source.id << 20 AND (sg_source.id << 20) + 1048575 AND e.claim IN (SELECT value FROM json_each(:left)))",
          { seq, notes: J(notes.map((n) => n.id)), left: J([...left]) },
        ]
      : [
          "UPDATE sg_source SET open = 1, ctl = :seq WHERE open = 0 AND ctl = :prev AND id IN (SELECT value FROM json_each(:notes))",
          { seq, prev: at ?? root, notes: J(notes.map((n) => n.id)) },
        ],
    ...gone.map((id): CellStatement => [
      "UPDATE sg_artifact SET state = 2 WHERE id = :id",
      { id },
    ]),
    ...again.map((a): CellStatement => [
      "UPDATE sg_artifact SET state = 1 WHERE id = :id",
      { id: a.id },
    ]),
    ...(redo
      ? []
      : ([
          ["UPDATE sg_run SET state = 2 WHERE id = :batch AND state = 0", b],
          [
            "UPDATE sg_run SET state = 3 WHERE id = :batch AND state IN (1, 2)",
            b,
          ],
        ] as CellStatement[])),
  ];
  return {
    commit: seq,
    restored: back.length + again.length,
    kept: [...kept],
    left: [...left],
  };
}

const GATE = (who: CellActor, scope: number, can: number): CellStatement => [
  "SELECT g.review_mode AS mode, g.strict FROM sg_scope g JOIN sg_principal p ON p.id = :p AND p.open = 1 JOIN sg_grant r ON r.principal = p.id AND r.scope = g.id AND r.can & :can WHERE g.id = :scope AND g.open = 1",
  { p: who.id, scope, can },
];

export function* pin(
  who: CellActor,
  now: number,
  { scope, key, locked = 1 }: PinInput,
): CellGenerator<number[]> {
  if (who.rank < 3) die("403");
  const [[head], [gate], [v]] = (yield [
    HEAD,
    GATE(who, scope, 16),
    [
      `SELECT v.id, v.tf, v.kind, v.value, v.text FROM sg_slot l JOIN sg_claim c ON c.slot = l.id JOIN sg_true v ON v.id = c.id WHERE l.key = :key AND l.scope = :scope AND ${NOW} LIMIT 1`,
      { key, scope, t: now },
    ],
  ]) as [
    HeadRow[],
    { mode: string; strict: number }[],
    { id: number; tf: number; kind: string; value: string; text: string }[],
  ];
  if (!gate) die("403");
  if (locked && !v) die("409 nothing to pin");
  if (locked) {
    return yield* retain(who, now, {
      scope,
      source: {
        ref: "pin:" + (head.seq + 1),
        kind: "decision",
        body: v.text,
      },
      clauses: [
        {
          key,
          kind: v.kind,
          value: v.value,
          text: v.text,
          over: [{ id: v.id, tf: v.tf }],
          locked: 1,
        },
      ],
    });
  }
  yield [
    book(head, who, now, "unpin"),
    [
      "UPDATE sg_slot SET locked = 0 WHERE key = :key AND scope = :scope",
      { key, scope },
    ],
  ];
  return [];
}

export function* suspend(
  who: CellActor,
  now: number,
  { principal, on = 1 }: SuspendInput,
): CellGenerator<void> {
  if (who.rank < 3 || who.id === principal) die("403");
  const [[head]] = (yield [HEAD]) as unknown as [HeadRow[]];
  yield [
    book(head, who, now, on ? "suspend" : "resume"),
    [
      "UPDATE sg_principal SET open = :v, authored = :v, ctl = :seq WHERE id = :principal",
      { v: +!on, seq: head.seq + 1, principal },
    ],
  ];
}

export function* mode(
  who: CellActor,
  now: number,
  { scope, to }: ModeInput,
): CellGenerator<void> {
  if (who.rank < 3) die("403");
  const [[head], [gate]] = (yield [HEAD, GATE(who, scope, 16)]) as [
    HeadRow[],
    { mode: string }[],
  ];
  if (!gate) die("403");
  const seq = head.seq + 1;
  yield [
    book(head, who, now, "mode"),
    ...(to === "auto"
      ? [
          [
            "UPDATE sg_ask SET state = 3, by = :seq WHERE scope = :scope AND state = 0",
            { seq, scope },
          ] as CellStatement,
        ]
      : []),
    [
      "UPDATE sg_scope SET review_mode = :to, ctl = :seq WHERE id = :scope",
      { to, seq, scope },
    ],
  ];
}

export function* skill(
  who: CellActor,
  now: number,
  { scope, kind = "skill", name, body, deps, meta = "{}" }: SkillInput,
): CellGenerator<number> {
  const [[head], [gate], seen, mine] = (yield [
    HEAD,
    GATE(who, scope, 2),
    [
      `SELECT v.id FROM json_each(:deps) j CROSS JOIN sg_true v ON v.id = j.value AND v.scope = :scope WHERE ${NOW}`,
      { deps: J(deps), scope, t: now },
    ],
    [
      "SELECT id FROM sg_artifact WHERE scope = :scope AND kind = :kind AND name = :name AND state = 1 AND auto_by = :p ORDER BY id",
      { scope, kind, name, p: who.id },
    ],
  ]) as [HeadRow[], { mode: string }[], { id: number }[], { id: number }[]];
  if (!gate) die("403");
  if (
    !deps.length ||
    new Set(seen.map((v) => v.id)).size !== new Set(deps).size
  )
    die("400 premises must be visible");
  const seq = head.seq + 1;
  const id = seq * 4096;
  const auto =
    gate.mode === "auto" && who.rank < 3 && who.rank > 0 && who.label !== 3;
  const live =
    auto ||
    (who.label === 4 && who.rank > 0) ||
    (["digest", "card"].includes(kind) &&
      who.rank > 0 &&
      gate.mode === "approve");
  yield [
    book(head, who, now, "skill"),
    ...(live && !auto
      ? [
          [
            "UPDATE sg_artifact SET state = 2 WHERE scope = :scope AND kind = :kind AND name = :name AND state = 1 AND auto_by IS NULL",
            { scope, kind, name },
          ] as CellStatement,
        ]
      : []),
    ...(auto
      ? mine
          .slice(0, Math.max(0, mine.length - 7))
          .map((a): CellStatement => [
            "UPDATE sg_artifact SET state = 2 WHERE id = :id",
            { id: a.id },
          ])
      : []),
    [
      "INSERT INTO sg_artifact (id, scope, kind, name, body, state, rank, tf, auto_by, meta) VALUES (:id, :scope, :kind, :name, :body, :state, :rank, :seq, :auto, :meta)",
      {
        id,
        scope,
        kind,
        name,
        body,
        state: +live,
        rank: who.rank,
        seq,
        auto: auto ? who.id : null,
        meta,
      },
    ],
    ...[...new Set(deps)].map((claim): CellStatement => [
      "INSERT INTO sg_dep (artifact, claim) VALUES (:id, :claim)",
      { id, claim },
    ]),
  ];
  return id;
}

/** Queues a proposed claim or withdrawal inside an `approve` scope. */
export function* propose(
  who: CellActor,
  now: number,
  { scope, claim = null, over = null, untilDays = 14 }: ProposeInput,
): CellGenerator<ProposeResult> {
  if (claim === null && over === null) die("400 missing target");
  const [[head], [gate], [claimRow], [overRow]] = (yield [
    HEAD,
    GATE(who, scope, 2),
    claim !== null
      ? ["SELECT id, scope FROM sg_claim WHERE id = :claim", { claim }]
      : ["SELECT NULL AS id WHERE 0", {}],
    over !== null
      ? [
          `SELECT c.id, c.scope, s.tf FROM sg_claim c CROSS JOIN sg_span s ON s.claim = c.id AND s.tt = ${INF} AND s.state = 1 WHERE c.id = :over LIMIT 1`,
          { over },
        ]
      : ["SELECT NULL AS id WHERE 0", {}],
  ]) as [
    HeadRow[],
    { mode: string; strict: number }[],
    { id: number; scope: number }[],
    { id: number; scope: number; tf: number }[],
  ];
  if (!gate) die("403");
  if (gate.mode !== "approve") die("400 scope is auto");
  if (claim !== null && (!claimRow || claimRow.scope !== scope)) die("404");
  if (over !== null && (!overRow || overRow.scope !== scope))
    die("409 target not open");
  const seq = head.seq + 1;
  const at = Math.max(now, head.at);
  const until = at + Math.max(1, untilDays) * 86_400_000;
  const [, [ask]] = (yield [
    book(head, who, now, "propose", { out: J({ claim, over }) }),
    [
      "INSERT INTO sg_ask (scope, claim, over, seen, tf, until, state) VALUES (:scope, :claim, :over, :seen, :seq, :until, 0) RETURNING id",
      {
        scope,
        claim,
        over,
        seen: overRow ? overRow.tf : null,
        seq,
        until,
      },
    ],
  ]) as [CellRow[], { id: number }[]];
  return { askId: ask.id, seq };
}

/**
 * Decides an open `sg_ask`. Approval creates a fresh claim (never relighting a bench claim),
 * updates `sg_ask` BEFORE closing any superseded span so `sg_ask_end` verifies unchanged `seen`,
 * and runs atomically inside one commit.
 */
export function* decide(
  who: CellActor,
  now: number,
  { ask, action, note = "" }: DecideInput,
): CellGenerator<DecideResult> {
  if (who.label < 4) die("403");
  const [[head], [askRow]] = (yield [
    HEAD,
    [
      "SELECT id, scope, claim, over, seen, tf, until, state FROM sg_ask WHERE id = :ask",
      { ask },
    ],
  ]) as [
    HeadRow[],
    {
      id: number;
      scope: number;
      claim: number | null;
      over: number | null;
      seen: number | null;
      tf: number;
      until: number;
      state: number;
    }[],
  ];
  if (!askRow) die("404");
  const [[gate]] = (yield [GATE(who, askRow.scope, 16)]) as unknown as [
    { mode: string; strict: number }[],
  ];
  if (!gate) die("403");
  if (askRow.state !== 0) die("409 already decided");
  if (action === "approve" && askRow.until <= now) die("409 expired");
  const seq = head.seq + 1;
  const at = Math.max(now, head.at);
  if (action === "reject" || action === "expire") {
    const st: 2 | 3 = action === "reject" ? 2 : 3;
    yield [
      book(head, who, now, "decide", { out: J({ ask, action }) }),
      [
        "UPDATE sg_ask SET state = :st, by = :seq WHERE id = :ask",
        { st, seq, ask },
      ],
    ];
    return { commit: seq, claimId: null, state: st };
  }
  if (askRow.claim === null) {
    yield [
      book(head, who, now, "decide", { out: J({ ask, action }) }),
      ["UPDATE sg_ask SET state = 1, by = :seq WHERE id = :ask", { seq, ask }],
      [
        `UPDATE sg_span SET tt = :seq WHERE claim = :over AND tt = ${INF} AND state = 1`,
        { seq, over: askRow.over },
      ],
    ];
    return { commit: seq, claimId: null, state: 1 };
  }
  const [[orig], [overRow]] = (yield [
    [
      "SELECT c.id, c.scope, c.slot, c.kind, c.value, c.text, (SELECT head FROM sg_claim_fts WHERE rowid = c.id) AS head FROM sg_claim c WHERE c.id = :claim",
      { claim: askRow.claim },
    ],
    askRow.over !== null
      ? [
          `SELECT c.id, s.tf, s.vf, s.vt, s.rank FROM sg_claim c CROSS JOIN sg_span s ON s.claim = c.id AND s.tt = ${INF} AND s.state = 1 WHERE c.id = :over LIMIT 1`,
          { over: askRow.over },
        ]
      : ["SELECT NULL AS id WHERE 0", {}],
  ]) as [
    {
      id: number;
      scope: number;
      slot: number | null;
      kind: string;
      value: string;
      text: string;
      head: string | null;
    }[],
    { id: number; tf: number; vf: number; vt: number; rank: number }[],
  ];
  if (!orig) die("404");
  if (askRow.over !== null && (!overRow || overRow.tf !== askRow.seen))
    die("409 changed since proposed");
  const freshId = seq * 4096;
  const textId = seq * 2 ** 20;
  const body = note || orig.text;
  const extraStmts: CellStatement[] = [];
  let spanToOpen: { claim: number; vf: number; vt: number; rank: number }[] = [
    { claim: freshId, vf: at, vt: INF, rank: who.rank },
  ];
  if (orig.slot !== null) {
    const [[slotRow]] = (yield [
      [
        `SELECT l.id, l.many, l.floor, l.gone,
          (SELECT json_group_array(json_object('claim', c.id, 'kind', c.kind, 'auto', s.auto_by, 'value', c.value, 'vf', s.vf, 'vt', s.vt, 'rank', s.rank, 'said', (${SAID("c.id")})))
            FROM sg_claim c CROSS JOIN sg_span s ON s.claim = c.id AND s.tt = ${INF} AND s.state = 1 AND s.auto_by IS NULL WHERE c.slot = l.id) AS live,
          (SELECT json_group_array(json_object('value', c.value, 'vf', s.vf, 'vt', s.vt, 'ground', s.auto_by IS NULL AND s.by IS NOT NULL, 'at', (SELECT at FROM sg_commit WHERE seq = s.tt), 'said', (${SAID("s.by")})))
            FROM sg_claim c CROSS JOIN sg_span s ON s.claim = c.id AND s.tt < ${INF} AND s.state = 1 WHERE c.slot = l.id) AS dead
        FROM sg_slot l WHERE l.id = :slot`,
        { slot: orig.slot },
      ],
    ]) as unknown as [
      {
        id: number;
        many: number;
        floor: number;
        gone: number;
        live: string;
        dead: string;
      }[],
    ];
    const was = JSON.parse(slotRow.live) as LiveSpan[];
    const dead = (JSON.parse(slotRow.dead) as DeadSpan[]).filter(
      (d) => !!d.ground,
    );
    const next = place(
      was,
      {
        claim: freshId,
        kind: orig.kind,
        value: orig.value,
        vf: at,
        vt: INF,
        rank: who.rank,
        label: who.label,
        said: at,
        over: askRow.over !== null ? [askRow.over] : [],
      },
      {
        strict: gate.strict,
        floor: slotRow.floor,
        many: slotRow.many,
        gone: slotRow.gone,
        dead,
      },
    );
    if (!next) throw Error("409 cannot adopt");
    for (const o of was) {
      if (!next.includes(o)) {
        extraStmts.push([
          `UPDATE sg_span SET tt = :seq, by = :freshId WHERE claim = :claim AND tt = ${INF} AND state = 1`,
          { seq, freshId, claim: o.claim },
        ]);
      }
    }
    spanToOpen = next
      .filter((o) => !was.includes(o as LiveSpan))
      .map((o) => ({ claim: o.claim, vf: o.vf, vt: o.vt, rank: o.rank }));
    if (askRow.over !== null && !was.some((w) => w.claim === askRow.over)) {
      extraStmts.push([
        `UPDATE sg_span SET tt = :seq, by = :freshId WHERE claim = :over AND tt = ${INF} AND state = 1`,
        { seq, freshId, over: askRow.over },
      ]);
    }
  } else if (askRow.over !== null) {
    extraStmts.push([
      `UPDATE sg_span SET tt = :seq, by = :freshId WHERE claim = :over AND tt = ${INF} AND state = 1`,
      { seq, freshId, over: askRow.over },
    ]);
  }
  yield [
    book(head, who, now, "decide", {
      out: J({ ask, action, claimId: freshId }),
    }),
    // Update sg_ask BEFORE closing any superseded span so sg_ask_end validates unchanged `seen`.
    ["UPDATE sg_ask SET state = 1, by = :seq WHERE id = :ask", { seq, ask }],
    [
      "INSERT INTO sg_source (id, ref, rev, scope, author, root, attest, label, kind, said_at, tf, fp, title) VALUES (:id, :ref, 1, :scope, :author, :id, :attest, 4, 'decision', :at, :id, :ref, NULL)",
      {
        id: seq,
        ref: "decide:" + ask,
        scope: askRow.scope,
        author: who.id,
        attest: who.rank,
        at,
      },
    ],
    [
      "INSERT INTO sg_text (id, body, ev) VALUES (:textId, :body, '[]')",
      { textId, body },
    ],
    [
      "INSERT INTO sg_claim (id, scope, slot, kind, value, text) VALUES (:freshId, :scope, :slot, :kind, :value, :text)",
      {
        freshId,
        scope: askRow.scope,
        slot: orig.slot,
        kind: orig.kind,
        value: orig.value,
        text: orig.text,
      },
    ],
    [
      "INSERT INTO sg_claim_fts (rowid, acl, head, body) VALUES (:freshId, :acl, :head, :body)",
      {
        freshId,
        acl: "s" + askRow.scope,
        head: orig.head ?? "",
        body: words(orig.text),
      },
    ],
    [
      "INSERT INTO sg_evidence (claim, text, a, b, said, root, attest) VALUES (:freshId, :textId, 0, :b, :at, :seq, :attest)",
      { freshId, textId, b: body.length, at, seq, attest: who.rank },
    ],
    ...extraStmts,
    ...spanToOpen.map((s): CellStatement => [
      "INSERT INTO sg_span (claim, tf, vf, vt, state, rank, auto_by) VALUES (:claim, :seq, :vf, :vt, 1, :rank, NULL)",
      { claim: s.claim, seq, vf: s.vf, vt: s.vt, rank: s.rank },
    ]),
    [
      `UPDATE sg_span SET tt = :seq WHERE claim = :orig AND tt = ${INF} AND state = 0`,
      { seq, orig: orig.id },
    ],
  ];
  return { commit: seq, claimId: freshId, state: 1 };
}

/**
 * Closes open covers written by principals suspended for at least `olderThanMs` (default 30 days)
 * inside one undoable `sg_run` (`kind: 'gc'`).
 */
export function* gcSuspended(
  who: CellActor,
  now: number,
  { scope, olderThanMs = 30 * 86_400_000 }: GcSuspendedInput,
): CellGenerator<GcSuspendedResult> {
  if (who.rank < 3 || who.label < 4) die("403");
  const cutoff = now - olderThanMs;
  const [[head], [gate], stale, [runMax]] = (yield [
    HEAD,
    GATE(who, scope, 16),
    [
      `SELECT s.claim FROM sg_span s
       CROSS JOIN sg_claim c ON c.id = s.claim AND c.scope = :scope
       CROSS JOIN sg_principal p ON p.id = s.auto_by AND p.open = 0
       CROSS JOIN sg_commit k ON k.seq = p.ctl
       WHERE s.auto_by IS NOT NULL AND s.state = 1 AND s.tt = ${INF} AND k.at <= :cutoff
       ORDER BY s.claim`,
      { scope, cutoff },
    ],
    ["SELECT coalesce(max(id), 0) + 1 AS next_id FROM sg_run", {}],
  ]) as [
    HeadRow[],
    { mode: string }[],
    { claim: number }[],
    { next_id: number }[],
  ];
  if (!gate) die("403");
  if (!stale.length) return { run: null, closed: 0 };
  const runId = runMax.next_id;
  const seq = head.seq + 1;
  yield [
    [
      "INSERT INTO sg_run (id, scope, kind, base, spec, lease, state) VALUES (:runId, :scope, 'gc', :base, :spec, :lease, 0)",
      {
        runId,
        scope,
        base: head.seq,
        spec: J({ olderThanMs, cutoff }),
        lease: INF,
      },
    ],
    book(head, { ...who, run: runId }, now, "gc", {
      out: J({ closed: stale.length }),
    }),
    ...stale.map((r): CellStatement => [
      `UPDATE sg_span SET tt = :seq WHERE claim = :claim AND tt = ${INF} AND auto_by IS NOT NULL`,
      { seq, claim: r.claim },
    ]),
    ["UPDATE sg_run SET state = 1 WHERE id = :runId", { runId }],
  ];
  return { run: runId, commit: seq, closed: stale.length };
}

const PREF_RE =
  /\b(?:prefer|prefers|preferred|favorite|always use|likes?)\b|好み|優先|を好む/i;
const FACT_RE = /^(?:fact|note|info|status)\s*[:：]|事実[:：]|状況[:：]/i;
const KEY_PREFIX_RE =
  /^(?:[-*•]\s*|\d+[.)、．]\s*)?([A-Za-z][A-Za-z0-9._-]{1,32}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}0-9]{1,20})\s*[:：]\s*(.+)$/u;
const STOP_WORDS = new Set([
  "always",
  "never",
  "must",
  "should",
  "do",
  "dont",
  "don",
  "not",
  "keep",
  "use",
  "set",
  "run",
  "the",
  "a",
  "an",
  "for",
  "to",
  "on",
  "in",
  "with",
  "when",
  "if",
  "and",
  "or",
  "is",
  "are",
  "be",
  "no",
]);

function inferClauseKind(text: string): ClaimKind {
  if (FACT_RE.test(text)) return "fact";
  if (PREF_RE.test(text)) return "pref";
  return "rule";
}

function inferTopicKey(text: string): string | null {
  const prefixed = KEY_PREFIX_RE.exec(text);
  if (prefixed) {
    return prefixed[1].toLowerCase().replace(/[^a-z0-9._\p{L}-]+/gu, "_");
  }
  const jpSubject =
    /^([\p{Script=Han}\p{Script=Katakana}A-Za-z0-9_-]{2,20})(?:は|について)/u.exec(
      text,
    );
  if (jpSubject) return jpSubject[1].toLowerCase();
  const toks = words(text)
    .split(" ")
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  if (!toks.length) return null;
  return toks.slice(0, 2).join(".");
}

/**
 * Splits compound directive text into individual clauses.
 * Disabled by default (`enabled: false`): returns a single rule clause verbatim.
 */
export function splitClauses(
  text: string,
  opts: { enabled?: boolean } = {},
): SplitClause[] {
  const trimmed = text.trim();
  if (!opts.enabled) {
    return [{ key: null, value: words(trimmed), text: trimmed, kind: "rule" }];
  }
  const parts = trimmed
    .split(/(?:\r?\n+|;\s*|；\s*|。)/)
    .map((s) => s.replace(/^(?:[-*•]\s+|\d+[.)、．]\s+)/, "").trim())
    .filter((s) => s.length > 0);
  if (!parts.length) return [];
  return parts.map((part) => {
    const prefixed = KEY_PREFIX_RE.exec(part);
    const body = prefixed ? prefixed[2].trim() : part;
    return {
      key: inferTopicKey(part),
      value: words(body),
      text: body,
      kind: inferClauseKind(part),
    };
  });
}

export const receipt = (commit: number): CellStatement => [
  `SELECT c.id, c.kind, c.id >> 12 AS commit_id, s.state AS applied, s.auto_by IS NOT NULL AS auto_applied, EXISTS (SELECT 1 FROM sg_cue q WHERE q.claim = c.id AND q.kind = 'conflict') AS pinned,
    (SELECT json_group_array(id) FROM (SELECT over AS id FROM sg_cover WHERE claim = c.id UNION SELECT o.claim FROM sg_claim y JOIN sg_span o ON o.claim = y.id AND o.by = c.id WHERE y.slot = c.slot
      UNION SELECT max(u.id) FROM sg_claim y JOIN sg_true u ON u.id = y.id AND u.vf < s.vt AND s.vf < u.vt JOIN sg_slot l ON l.id = y.slot AND l.many = 0 WHERE y.slot = c.slot AND y.id < c.id AND s.auto_by IS NOT NULL) WHERE id IS NOT NULL) AS previous
  FROM sg_claim c JOIN sg_span s ON s.claim = c.id AND s.tt = ${INF} WHERE c.id BETWEEN :commit * 4096 AND :commit * 4096 + 4095`,
  { commit },
];

export function inCell<T>(run: CellSyncRunner, gen: CellGenerator<T>): T {
  let r = gen.next();
  while (!r.done) r = gen.next(run(r.value));
  return r.value;
}

export async function onD1<T>(
  batch: CellAsyncBatch,
  make: () => CellGenerator<T>,
): Promise<T> {
  for (let left = 2; ; left--) {
    const gen = make();
    try {
      let r = gen.next();
      while (!r.done) r = gen.next(await batch(r.value));
      return r.value;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!left || !/sg_commit\.seq|commit refused|moved|sg_text\.id/.test(msg))
        throw e;
    }
  }
}
