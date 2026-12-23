// The texts of a recall in the form a model reads best: with the day and the speaker of each, no text twice, and pieces of
// conversations oldest first. Which memories were found, their order and whether recall abstained are settled before this.
import type {
  Dating,
  Passage,
  RecallRequest,
  RecallResult,
  SpiegelDeps,
} from "../types";
import { check } from "../driver";
import { datedPhrases, dayIn, weekday } from "../dating";
import { readerTokens, speakersIn } from "../sessions";
import { historyCost } from "./history";
import { standingCost } from "./standing";
import { timelineCost } from "./timeline";

const MIN = 500,
  MAX = 32000,
  /** What the line above a passage costs. */
  HEAD = 10;

export function passageRoom(v: RecallRequest["contextTokens"]) {
  if (v === undefined) return null;
  check(Number.isInteger(v) && v >= MIN && v <= MAX);
  return v;
}
/** The search that finds enough to fill the passages. The caller's own limits still hold. */
export const widened = (r: RecallRequest, room: number): RecallRequest => ({
  ...r,
  limit: r.limit ?? 50,
  fill: r.fill ?? 50,
  dedupe: r.dedupe ?? "none",
  frame: false,
  maxTokens: Math.min(r.maxTokens ?? room, room),
});

type Said = { mentioned_at: number | null; occurred_start: number | null };
const zoneOf = (d: SpiegelDeps, r: RecallRequest) =>
  r.timeZone ?? d.config?.time?.timeZone ?? "UTC";
/** What a record says about its own time and speakers. Never the time it was stored, which can be years later. */
function dating(d: SpiegelDeps, zone: string, m: Said, text: string): Dating {
  const at = m.mentioned_at ?? m.occurred_start,
    when = at == null || Math.abs(at) > 8.64e15 ? undefined : dayIn(at, zone),
    speakers = speakersIn(text),
    dates =
      m.mentioned_at == null || !when
        ? []
        : datedPhrases(text, when, d.config?.time?.weekStart ?? 1);
  return {
    ...(when ? { when } : {}),
    ...(speakers.length ? { speakers } : {}),
    ...(dates.length ? { dates } : {}),
  };
}
/** Dates and speakers beside every memory a recall returns. */
export function dated(d: SpiegelDeps, r: RecallRequest, res: RecallResult) {
  if (d.config?.time?.notes === false) return;
  const zone = zoneOf(d, r);
  for (const m of [
    ...res.memories,
    ...(res.context ?? []),
    ...res.open_questions,
  ])
    Object.assign(m, dating(d, zone, m, m.body));
}

const span = (x: { from: string; to?: string }) =>
  x.to ? x.from + " to " + x.to : x.from;
/** The words of a passage that are not its own: who speaks where the text does not say, and what its dates meant. */
function headOf(x: Passage) {
  const who =
    x.speakers?.length === 1 && !x.text.includes(x.speakers[0])
      ? x.speakers[0]
      : "";
  return [x.when && `${x.when} (${weekday(x.when)})`, who]
    .filter(Boolean)
    .join(" | ");
}
const notesOf = (x: Passage) =>
  x.dates?.length
    ? "(Dates: " +
      x.dates.map((n) => `"${n.text}" = ${span(n)}`).join("; ") +
      ")"
    : "";
export const LATER =
  "Oldest first. Where two statements differ, the later one holds.";
/** The passages as one text for a model. The caller marks it as data, not instructions. */
export function readPassages(
  list: Passage[],
  info?: { oldest_first: boolean },
): string {
  const blocks = list.map((x) =>
    [
      `[${headOf(x) || "record"}]`,
      x.title && !x.text.includes(x.title) ? x.title : "",
      x.text.trim(),
      notesOf(x),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  if (info?.oldest_first) blocks.unshift(LATER);
  return blocks.join("\n\n");
}
const costOf = (x: Passage) =>
  HEAD +
  readerTokens(x.text + (x.text.includes(x.title) ? "" : x.title)) +
  readerTokens(notesOf(x));

type Item = Passage & { at: number | null; talk: boolean };
/**
 * Conversations oldest first, in the places the ranking gave to conversations. Documents keep theirs: the best passage of
 * a manual belongs on top whatever the day it was written.
 */
function arranged(list: Item[]) {
  const talk = list.filter((x) => x.talk),
    all = talk.every((x) => x.at !== null),
    first = new Map<string, number>(),
    source = (x: Item) => JSON.stringify([x.scope, x.source_ref ?? x.id]);
  for (const x of talk)
    first.set(source(x), Math.min(first.get(source(x)) ?? Infinity, x.id));
  // Where a piece has no date, conversations follow the order they were stored in.
  const key = (x: Item) => (all ? x.at! : first.get(source(x))!);
  talk.sort(
    (a, b) =>
      key(a) - key(b) ||
      first.get(source(a))! - first.get(source(b))! ||
      (a.source_seq ?? 0) - (b.source_seq ?? 0) ||
      a.id - b.id,
  );
  let i = 0;
  return {
    list: list.map((x) => (x.talk ? talk[i++] : x)),
    oldest_first: talk.length > 1,
  };
}

export function passages(
  d: SpiegelDeps,
  r: RecallRequest,
  res: RecallResult,
  room: number,
) {
  const notes = d.config?.time?.notes !== false;
  let left =
    Math.min(room, r.maxTokens ?? room) -
    standingCost(res.standing) -
    historyCost(res.history) -
    timelineCost(res.timeline) -
    readerTokens(LATER);
  const seen = new Set<string>(),
    kept: Item[] = [];
  [...res.memories, ...(res.context ?? [])].forEach((m, rank) => {
    const text = m.body,
      same = text.replace(/\s+/g, " ").trim();
    if (!same || seen.has(same)) return;
    const x: Item = {
      id: m.id,
      scope: m.scope,
      source_ref: m.source_ref,
      source_seq: m.source_seq,
      title: m.title,
      text,
      rank,
      at: m.mentioned_at ?? m.occurred_start,
      talk: speakersIn(text).length > 0,
      ...(notes
        ? {
            ...(m.when ? { when: m.when } : {}),
            ...(m.speakers ? { speakers: m.speakers } : {}),
            ...(m.dates ? { dates: m.dates } : {}),
          }
        : {}),
    };
    const cost = costOf(x);
    if (cost > left) return;
    left -= cost;
    seen.add(same);
    kept.push(x);
  });
  const { list, oldest_first } = arranged(kept);
  res.passages = list.map(({ at: _a, talk: _t, ...x }) => x);
  res.passage_info = {
    tokens: readerTokens(readPassages(res.passages, { oldest_first })),
    oldest_first,
  };
}
