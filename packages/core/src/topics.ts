/**
 * What a person brought up and when, for questions about an order or a whole: "summarize what we did on the parser".
 * Search returns the passages nearest to such a question, which leaves out most of the way. Each request leaves one
 * entry, the place of its own opening sentence, so the timeline is made of the person's words and points to them.
 */
import { ownSentences, standingTerms } from "./standing";

/** Raised when the rules find other entries than before, so stored memories are read again. */
export const TOPIC_RULES = 1;
const LABEL_CHARS = 140,
  READ_CHARS = 1200,
  WORDS = 8;

export interface TopicFind {
  /** The words shown, as they stand in the text. */
  text: string;
  /** The words it is looked up by. */
  terms: string[];
}
const GREETING =
  /^(?:hi|hey|hello|thanks?|thank you|ok(?:ay)?|great|cool|good (?:morning|evening|afternoon)|sorry|yes|no|sure|こんにちは|おはよう|ありがとう|お疲れ|はい|了解|你好|谢谢|謝謝|好的)(?=[\s,.!、。！，]|$)[^\p{L}\p{N}]*/iu;
/** Cut at the end of a word, or between two characters where words have no gaps. */
function clip(s: string) {
  if (s.length <= LABEL_CHARS) return s;
  const cut = s.slice(0, LABEL_CHARS).replace(/[\uD800-\uDBFF]$/, ""),
    gap = cut.lastIndexOf(" ");
  return gap > LABEL_CHARS / 2 ? cut.slice(0, gap) : cut;
}
/** What one request is about, or null for a thank you, a nod or pasted material. */
export function topicOf(text: string): TopicFind | null {
  let label = "";
  const terms = new Set<string>();
  for (const { start, end } of ownSentences(text)) {
    if (start > READ_CHARS) break;
    const s = text.slice(start, end),
      said = s.replace(GREETING, ""),
      own = standingTerms(said);
    if (!label && own.size >= 2) label = clip(said);
    if (label) for (const w of own) terms.add(w);
  }
  return label
    ? {
        text: label,
        terms: [...terms].sort((a, b) => b.length - a.length).slice(0, WORDS),
      }
    : null;
}

const ORDER =
    /\b(?:in (?:what|which) order|order (?:in which|of|that|they|I|we)\b|in (?:(?:chronological|the right|the correct|the same) )?order(?! to\b)|sequence (?:of|in)|chronolog\w+|timeline|over time|(?:walk|take) me through|history of|how (?:did|has|have) .{1,80} (?:evolved?|progress(?:ed)?|develop(?:ed)?|unfold(?:ed)?|changed?))\b|順番|順序|時系列|経緯|推移|変遷|の流れ|顺序|先后|先後|时间线|時間線|历程|歷程|演变|演變/iu,
  WHOLE =
    /\b(?:summar(?:y|ies|i[sz]\w*)|overview|recap\w*|sum up|run-?down|everything (?:we|I)(?:['’]ve| have)? (?:discuss|talk|cover|do|did|done|work)\w*|what (?:have|did) (?:we|I) (?:discuss|cover|work|talk|do|done)\w*)\b|まとめ|要約|概要|振り返|総括|全体像|これまでの|总结|總結|概括|回顾|回顧|梳理|概述/iu;
/** A whole is told with what came of each request; for an order the requests are enough. */
export const asksWhole = (query: string) => WHOLE.test(query);
export const asksTimeline = (query: string) =>
  ORDER.test(query) || asksWhole(query);
/** Words of such a question that say what is wanted and not about what. */
const WANTED = standingTerms(
  "summary summaries summarize summarise overview recap order ordered sequence chronological chronologically timeline time history walk take through list give tell show describe explain complete comprehensive detailed full brief short whole entire different various main key all everything conversation conversations chat session sessions discussion discussed discuss talked talk covered cover mentioned mention brought bring raised raise asked aspect aspects topic topics thing things item items step steps stage stages phase phases progress progressed evolve evolved develop developed unfold project work worked across throughout along course how what when which only five ten three four six seven eight 1 2 3 4 5 6 7 8 9 10 順番 順序 時系列 経緯 推移 変遷 流 要約 概要 振 返 総括 全体像 全体 会話 話題 話 内容 項目 顺序 先后 时间线 总结 概括 回顾 梳理 概述 讨论 对话 内容 项目",
);
/** What the question wants the timeline of. Nothing left means all of it. */
export const timelineWords = (query: string) =>
  new Set(
    [
      ...standingTerms(
        // Chinese and Japanese cues would run into the words beside them.
        [ORDER, WHOLE, /一下|的/u].reduce(
          (q, r) =>
            q.replace(new RegExp(r, "giu"), (m) =>
              /[a-z]/i.test(m) ? m : " ",
            ),
          query,
        ),
      ),
    ].filter((x) => !WANTED.has(x)),
  );

export interface TopicNote {
  text: string;
  said_at: number;
}
export interface TopicStep<T> {
  note: T;
  /** The last time it came up again, and how often. */
  until?: number;
  again: number;
}
const shared = (a: Set<string>, b: Set<string>) => {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
};
/** Requests in the order they were made, one step for each topic, at its first mention. `notes` is oldest first. */
export function topicSteps<T extends TopicNote>(notes: T[]): TopicStep<T>[] {
  const steps: (TopicStep<T> & { terms: Set<string> })[] = [];
  for (const note of notes) {
    const terms = standingTerms(note.text),
      same = steps.find((s) => {
        const n = shared(terms, s.terms);
        return n >= 2 && n / Math.min(terms.size, s.terms.size) >= 0.6;
      });
    if (same) {
      same.again++;
      same.until = note.said_at;
    } else steps.push({ note, again: 0, terms });
  }
  return steps.map(({ note, until, again }) => ({
    note,
    again,
    ...(until === undefined ? {} : { until }),
  }));
}
/**
 * As many steps as fit, from the whole length of the way: it is cut into as many stretches, and from each comes the step
 * that says most about the question, or else the one that came up most often.
 */
export function spreadSteps<T extends TopicNote>(
  steps: TopicStep<T>[],
  asked: Set<string>,
  cost: (s: TopicStep<T>) => number,
  budget: number,
): TopicStep<T>[] {
  const total = steps.reduce((a, s) => a + cost(s), 0);
  if (total <= budget) return steps;
  const n = Math.floor(budget / (total / steps.length)),
    worth = (s: TopicStep<T>) =>
      shared(standingTerms(s.note.text), asked) * 100 + s.again;
  let left = budget;
  return Array.from({ length: n }, (_, i) =>
    steps
      .slice(
        Math.floor((i * steps.length) / n),
        Math.floor(((i + 1) * steps.length) / n),
      )
      .reduce((a, b) => (worth(b) > worth(a) ? b : a)),
  ).filter((s) => {
    const c = cost(s);
    if (c > left) return false;
    left -= c;
    return true;
  });
}
