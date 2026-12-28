import { claimOf } from "../values";
import type { RecalledMemory } from "../types";

/** A client can provide independent lookups even without question marks.
 * Only a list with no prose outside its items qualifies. A shared heading
 * may carry context which a separate search would lose. */
function listedRequests(query: string) {
  const lines = query.split(/\r?\n/u).filter((line) => line.trim());
  if (lines.length < 2 || lines.length > 6) return [];
  const parts: string[] = [];
  for (const line of lines) {
    const item = /^\s*(?:[-*•]\s+|・\s*|[1-6１-６][.．)）]\s+)(\S.*)$/u.exec(
      line,
    );
    if (!item) return [];
    const text = item[1].trim().replace(/[?？]+$/u, "");
    if (text.length < 3 || text.length > 512 || /[?？]/u.test(text)) return [];
    if (!parts.includes(text)) parts.push(text);
  }
  return parts.length > 1 ? parts : [];
}

/** A list of questions can recover independently even when their combined
 * vocabulary is too diffuse for a single retrieval. Split only explicit asks.
 * A comma, a date range and an ordinary "and" do not introduce a new question. */
export function questions(query: string): string[] {
  const list = listedRequests(query);
  if (list.length) return list;
  const parts = query
    .trim()
    .split(
      /[?？]+\s*|\s+(?:and|also)\s+(?=(?:where|what|who|when|how|why|which)\b)|[;；\n]\s*/iu,
    )
    .map((x) => x.trim())
    .filter(Boolean);
  if (
    parts.length < 2 ||
    parts.length > 6 ||
    parts.some((x) => x.length < 3 || x.length > 256)
  )
    return [];
  if (
    parts.some(
      (s) =>
        !/(?:何|いつ|ど(?:れ|こ|んな|ちら|の|う)|誰|だれ|いくら|いくつ|なのか|ですか|は$|\b(?:where|who|when|what|how|why|which|is|are|does|did|can|do)\b)/iu.test(
          s,
        ),
    )
  )
    return [];
  return [...new Set(parts)];
}
const days = "(?:mon|tues|wednes|thurs|fri|satur|sun)days?";
const weekday = new RegExp(
  "[月火水木金土日]曜|星期[一二三四五六日天]|\\b" + days + "\\b",
  "iu",
);
const clock =
  /(?:[0-9〇零一二三四五六七八九十]+(?:時(?!間)|:\d\d)|正午|深夜|午後|午前|\d ?(?:am|pm|a\.m\.|p\.m\.)|noon|midnight)/iu;
const amount =
  /(?:[0-9〇零一二三四五六七八九十百千万億]+[\s,.0-9万億千]*(?:円|ドル|ユーロ|元)|[$£€¥]\s*\d|\b(?:usd|eur|jpy|yen|dollars?|free|no charge)\b|無料|無償|費用なし)/iu;
const people =
  /(?:[0-9〇零一二三四五六七八九十百千万]+[人名]|ひとり|ふたり|一名|誰もいな|[0-9]+\s+(?:people|persons?|members?|attendees?|employees?|participants?|workers?|of us)\b|(?:\b(?:one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|none|no one)\b))/iu;
const percent =
  /(?:\d\s*%|パーセント|[一二三四五六七八九十\d]割|\bpercent\b)/iu;
const open =
  /(?:未定|不明|未確定|決まっていない|まだ決めていない|\b(?:tbd|undecided|unknown|not set|not yet decided)\b)/iu;
// Dates, participant lists and ratios are useful indirect evidence. Leave
// those to the normal pipeline instead of ruling them out by surface form.
const calendarDate =
  /(?:\d{4}[-/.年]\s*\d{1,2}[-/.月]\s*\d{1,2}|\d{1,2}月\d{1,2}日|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b)/iu;
const roster =
  /(?:参加者|出席者|メンバー|担当者|参加したの|出席したの|attendees|members|participants|present)(?:は|[:\s]).{1,160}(?:、|,|と|\band\b)/iu;
const ratio = /(?:\d+\s*(?:人|名|件|個)?(?:中|のうち|\/|out of|of)\s*\d+)/iu;
const forms = [
  [/何曜|(?:what|which) (?:day of the week|weekday)/iu, weekday],
  [/何時(?!間)|\bwhat time\b/iu, clock],
  [
    /何円|(?:予算|料金|金額|値段|費用|価格|代金|売上).{0,24}いくら|\bhow much (?:money|did .{1,80} cost|does .{1,80} cost)\b/iu,
    amount,
  ],
  [
    /何(?:人(?!前|分|か)|名(?:です|で|か|$))|\bhow many (?:people|persons?|members?|attendees?|employees?)\b/iu,
    people,
  ],
  [/何(?:%|パーセント|割)|\bwhat percent/iu, percent],
] as const;
export type Support = "direct" | "unsupported" | "unknown";
const fold = (x: string) => x.normalize("NFKC").toLowerCase().trim();
/** A matching subject alone cannot answer a question about its value. A
 * recognized assertion can also rescue a precise name that is common in a
 * small bank. Do not infer an answer from a number in the question itself. */
export function valueSupport(
  query: string,
): ((text: string) => Support) | undefined {
  const q = fold(query).replace(/[?？]+$/u, "");
  if (
    !q ||
    q.length > 200 ||
    /[?？\n;；]|(?:それぞれ|合計|何回|いくつ|何名か|比較|数え|内訳|以前|前は|履歴|回数|list |sum of|compare |difference|how many times)/iu.test(
      q,
    )
  )
    return;
  const form = forms.find(([ask]) => ask.test(q))?.[1];
  if (!form) return;
  const topic = q.split(
    /(?:は|って|を)(?=(?:毎週|今週|全部で|総額|いま|現在)?(?:何|いくら))/u,
  );
  const subject = topic.length === 2 && topic[0].length >= 2 ? topic[0] : "";
  return (text) => {
    const body = fold(text);
    if (!form.test(body)) {
      if (
        open.test(body) ||
        (form === weekday && calendarDate.test(body)) ||
        (form === people && roster.test(body)) ||
        (form === percent && ratio.test(body))
      )
        return "unknown";
      return "unsupported";
    }
    if (!subject || body.length > 1200) return "unknown";
    const sentences = body.replace(/^user: /, "").split(/(?<=[。！？])|\n/u);
    for (const sentence of sentences) {
      if (!sentence.startsWith(subject) || !form.test(sentence)) continue;
      const claim = claimOf(sentence);
      if (
        claim?.is === "value" &&
        claim.slot === subject &&
        form.test(claim.value)
      )
        return "direct";
    }
    return "unknown";
  };
}
export interface EvidencePart {
  question: string;
  /** Only surviving, admitted sources; context and profile cards never prove a part. */
  ids: number[];
}
export function evidenceFor(
  parts: string[],
  groups: Map<string, RecalledMemory[]>,
  memories: RecalledMemory[],
): EvidencePart[] {
  const current = new Map(memories.map((m) => [m.id, m.version]));
  return parts.map((question) => ({
    question,
    ids: (groups.get(question) ?? [])
      .filter((m) => current.get(m.id) === m.version)
      .map((m) => m.id),
  }));
}

/** A full topic at the beginning of a direct statement is informative even
 * if every record in a new bank uses that same heading. Keep the boundary:
 * a prefix of a longer, different subject cannot establish a match. */
export function topicStatement(query: string) {
  const topic = fold(query)
    .replace(/[?？]+$/u, "")
    .replace(
      /(?:は|って)(?:どこ|どちら|誰|だれ|どなた)(?:ですか|だっけ)?$/u,
      "",
    );
  if (
    topic.length > 100 ||
    !/^[\p{L}\p{N}ー・_\s-]+$/u.test(topic) ||
    /[\r\n]|(?:どこ|どの|どれ|いくつ|いくら|だれ|何|誰|ですか|ください)/u.test(
      topic,
    ) ||
    (topic.match(/[\p{Script=Han}ァ-ヶ]/gu)?.length ?? 0) < 4
  )
    return;
  return (text: string) => {
    const head = fold(text.slice(0, 512)).replace(/^user:\s*/u, "");
    const sentence = head.split(/[。!?\n]/u, 1)[0];
    if (!sentence.startsWith(topic) || head[sentence.length] === "?")
      return false;
    const rest = sentence.slice(topic.length).trim();
    if (!/^(?:は|[:=])\s*[\p{L}\p{N}「『"]/u.test(rest) || open.test(rest))
      return false;
    return !/(?:でしょうか|てください|てほしい|教えて|ませんか|かも(?:しれ|知れ)|だろう|だっけ|ですか|ますか|たとえば|例えば|仮に|もしも)/u.test(
      rest,
    );
  };
}
