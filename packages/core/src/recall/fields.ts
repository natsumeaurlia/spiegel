import type {
  FieldReading,
  FieldRequest,
  FieldResult,
  FieldStatement,
  Principal,
  SpiegelDeps,
} from "../types";
import { bounded, check, ms } from "../driver";
import { can, keys, safeTerms, scrub } from "../policy";
import { detectInstructionInjection } from "../poisoning";
import { readerTokens } from "../sessions";
import { now } from "../store";
import {
  claimOf,
  fieldTerms,
  sameValue,
  valueSlot,
  type ValueClaim,
} from "../values";
import { ledgerStatement, lookupWords, speaker, type Said } from "./history";

// The question controls how much evidence to show. It never chooses which
// statement wins a dispute. Callers can request either view explicitly.
export function wantsChanges(question: string) {
  return /経緯|推移|変遷|履歴|時系列|初め|最初|当初|変わ|変更|増減|増え|減っ|上が|下が|延び|遅れ|延期|前倒し|戻っ|再発|繰り返|何回|何度|理由|なぜ|どうして|見通し|判断|信頼|妥当|提案|すべき|方がいい|どうする|次の手|おすすめ|比較|以前|過去|前回|変更前|\b(?:histor(?:y|ical)|timeline|original(?:ly)?|previous(?:ly)?|before|why|since|change[ds]?|trend|ris[ei]\w*|fell|increas\w*|decreas\w*|delay\w*|slipp\w*|revert\w*|again|how (?:often|many times)|recommend\w*|should|propose|safe to|compare|decision)\b/iu.test(
    question.normalize("NFKC"),
  );
}

type Statement = Said & { claim: ValueClaim };
type Step = { first: Statement; last: Statement };
const READ = 64;

function quantity(value: string) {
  const match =
    /^([$€¥£]?)(\d{1,12}(?:\.\d{1,4})?)(万|億)?(円|ドル|人|件|台|個|%|kg|km|時間|日間)?$/iu.exec(
      value.normalize("NFKC").replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, ""),
    );
  if (!match || (match[1] && match[4])) return;
  const n = Number(match[2]) * (match[3] === "億" ? 1e8 : match[3] ? 1e4 : 1);
  if (n > Number.MAX_SAFE_INTEGER) return;
  return { n, unit: match[1] || match[4] || "" };
}

function equal(a: string, b: string, type: string) {
  if (type === "date") return sameValue(a, b);
  return a.normalize("NFKC").trim() === b.normalize("NFKC").trim();
}

function movement(steps: Step[]) {
  if (steps.length < 2) return {};
  const newest = steps.at(-1)!.last.claim.value,
    prior = steps.at(-2)!.last.claim.value;
  const a = quantity(prior),
    b = quantity(newest);
  const direction =
    a && b && b.unit && a.unit === b.unit && a.n !== b.n
      ? b.n > a.n
        ? ("increased" as const)
        : ("decreased" as const)
      : undefined;
  const returned = steps
    .slice(0, -2)
    .some((x) => equal(x.first.claim.value, newest, x.first.claim.type));
  return {
    ...(direction ? { direction } : {}),
    ...(returned ? { returned: true as const } : {}),
  };
}

function project(
  p: Principal,
  field: string,
  records: Statement[],
  history: boolean,
  incomplete: boolean,
): FieldReading {
  const steps: Step[] = [];
  let conflict = false;
  let trusted = false,
    pinned = false;
  for (const item of records) {
    const previous = steps.at(-1);
    if (previous) {
      const last = previous.last;
      if (
        last.claim.type !== item.claim.type ||
        ((last.claim.own || item.claim.own) && last.by !== item.by)
      )
        conflict = true;
      if (equal(last.claim.value, item.claim.value, item.claim.type)) {
        previous.last = item;
        trusted ||= item.authority === "stated";
        pinned ||= !!item.pinned;
        continue;
      }
      // A bare later assertion is insufficient. Prefer an explicit transition
      // only if its predecessor is consistent and authority is preserved.
      if (
        !item.claim.changed ||
        pinned ||
        (trusted && item.authority !== "stated") ||
        (last.session && !item.session && item.authority !== "stated") ||
        last.said_at >= item.said_at ||
        (item.claim.from &&
          !equal(last.claim.value, item.claim.from, item.claim.type))
      )
        conflict = true;
    }
    trusted = item.authority === "stated";
    pinned = !!item.pinned;
    steps.push({ first: item, last: item });
  }
  if (!steps.length)
    return {
      field,
      versions: 0,
      state: "unknown",
      statements: [],
      ...(incomplete ? { truncated: true } : {}),
    };
  const last = steps.at(-1)!.last;
  const visible = history || conflict ? steps : steps.slice(-1);
  const statements: FieldStatement[] = visible.map(({ first, last }, i) => ({
    id: last.id,
    version: last.version,
    text: last.text,
    value: last.claim.value,
    said_at: last.said_at,
    ...speaker(p, last),
    reported_from: first.said_at,
    ...(!conflict && visible[i + 1]
      ? { reported_until: visible[i + 1]!.first.said_at }
      : {}),
  }));
  return {
    field,
    state: conflict ? "conflict" : steps.length > 1 ? "changed" : "current",
    versions: steps.length,
    statements,
    ...(!conflict && !incomplete ? { current_id: last.id } : {}),
    ...(!conflict && !incomplete && history ? movement(steps) : {}),
    ...(incomplete ? { truncated: true } : {}),
  };
}

/** A field is a label on the read side. Store positions in original evidence,
 * never a second, independently readable copy of a fact. */
export async function readFields(
  d: SpiegelDeps,
  p: Principal,
  req: FieldRequest,
): Promise<FieldResult> {
  check(can(p, "read") && keys(p).includes(req.scope), "FORBIDDEN");
  check(
    Array.isArray(req.fields) &&
      req.fields.length > 0 &&
      req.fields.length <= 8 &&
      req.fields.every(
        (s) =>
          typeof s === "string" &&
          !!s.trim() &&
          s.length <= 100 &&
          !/[\r\n\0]/u.test(s),
      ) &&
      new Set(req.fields.map(valueSlot)).size === req.fields.length &&
      (!req.filter ||
        Object.keys(req.filter).every((k) => k === "where" || k === "kinds")) &&
      (req.question === undefined ||
        (typeof req.question === "string" && req.question.length <= 1024)) &&
      (req.view === undefined ||
        ["current", "history", "auto"].includes(req.view)),
  );
  const time = now(d);
  const at = ms(req.asOf) ?? time;
  check(at <= time);
  const max = bounded(req.maxTokens, 2000, 8192);
  const history =
    !req.view || req.view === "auto"
      ? wantsChanges(req.question ?? "")
      : req.view === "history";
  const words = req.fields.map((field) => lookupWords(fieldTerms(field)));
  const terms = await safeTerms(d.privacy);
  const results = await d.db.batch(
    words.map((w) =>
      ledgerStatement(
        d,
        p,
        [req.scope],
        time,
        at,
        "values",
        w,
        READ,
        req.filter,
      ),
    ),
  );
  let left = max;
  const fields = req.fields.map((field, i): FieldReading => {
    const rows = results[i]!.rows as Said[];
    const slot = valueSlot(field);
    const all: Statement[] = [];
    for (const row of rows) {
      const claim = claimOf(row.text);
      if (!claim || claim.is !== "value" || claim.slot !== slot) continue;
      const safe = scrub(d.privacy, terms, row.text);
      if (safe.state !== "clean" || detectInstructionInjection(row.text))
        return {
          field,
          state: "omitted",
          versions: 0,
          statements: [],
          truncated: true,
        };
      all.push({ ...row, claim });
    }
    const item = project(p, field, all, history, rows.length >= READ);
    const cost = item.statements.length
      ? readerTokens(JSON.stringify(item.statements))
      : 0;
    if (cost > left)
      return {
        field,
        state: "omitted",
        versions: item.versions,
        statements: [],
        truncated: true,
      };
    left -= cost;
    return item;
  });
  return {
    scope: req.scope,
    as_of: at,
    view: history ? "history" : "current",
    fields,
    evidence_tokens: max - left,
    truncated: fields.some((x) => !!x.truncated),
  };
}
