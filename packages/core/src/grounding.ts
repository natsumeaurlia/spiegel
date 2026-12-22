import { plain } from "./poisoning";
/** Width, case, spacing and zero-width marks do not count when two texts are compared. */
export const flat = (text: string) =>
  plain(text).toLowerCase().replace(/\s+/g, " ").trim();
/** Words that turn a statement around. A model may neither drop nor add one. */
const TURNS = [
  /\b(?:not|never|no|none|nobody|nothing|without|cannot|avoid|forbid(?:den|s)?|prohibit(?:ed|s)?|reject(?:ed|s)?|refus(?:e[ds]?|al)|(?:decid|vot|advis|recommend|argu)\w* against|instead of|rather than|\w+n't)\b|ない|無い|なく|なかっ|なし|無し|ません|禁止|不可|厳禁|禁じ|せず|不要|不能|不得|やめ|見送|却下|反対|没有|别/,
  /\b(?:except|unless|excluding|other than|apart from)\b|以外|を除|除いて|ただし|例外|除非|除了/,
  /\b(?:only|solely|exclusively)\b|のみ|だけ|に限|限り|しか|仅|只/,
];
/** Paths, file names, flags and snake_case names. */
const NAMED =
  /(?:~|\.{1,2})?\/[\w.@-]+(?:\/[\w.@-]+)*|[\w@-]+(?:\/[\w.@-]+)*\.[a-z][a-z0-9]{0,4}\b|--[a-z][\w-]+|\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g;
const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b";
/** The source talks about a day in words, so a date in the statement is a reading of it. */
const DATED = new RegExp(
  "\\b(?:yesterday|today|tomorrow|tonight|last|next|ago|this (?:week|month|year|morning))\\b|\\b" +
    MONTH +
    "|\\d{1,2}[/月]\\d{1,2}|昨日|今日|明日|一昨日|明後日|先週|今週|来週|先月|今月|来月|昨年|去年|今年|来年|前|昨天|今天|明天|后天|上周|这周|下周|明年",
);
const DATE = new RegExp(
  "\\b\\d{4}-\\d\\d(?:-\\d\\d)?\\b|(?:\\d{4}年)?\\d{1,2}月(?:\\d{1,2}日)?|\\b(?:\\d{1,2}(?:st|nd|rd|th)? (?:of )?)?" +
    MONTH +
    "\\.?(?: \\d{1,2}(?:st|nd|rd|th)?\\b)?(?:,? \\d{4}\\b)?",
  "g",
);
/** Leading zeros and thousands commas do not count, so 03/05 reads as 3 and 5. Versions and times stay whole. */
function marks(text: string) {
  const t = flat(text).replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
  return [
    ...(t.match(NAMED) ?? []),
    ...(t.replace(NAMED, " ").match(/\d+(?:[.:]\d+)*/g) ?? []).map((x) =>
      x.replace(/^0+(?=\d)/, ""),
    ),
  ];
}
/** A number or a name the source does not have. `dates` holds what the model moved into date fields. */
export function invented(source: string, claim: string, dates = "") {
  const dated = DATED.test(flat(source)),
    known = new Set(marks(dated ? source + "\n" + dates : source));
  return marks(dated ? flat(claim).replace(DATE, " ") : claim).some(
    (x) => !known.has(x),
  );
}
/**
 * Why a statement a model wrote does not follow from its source, or null when it does. The passage must stand in the
 * source word for word, and every number, name, negation, exception and "only" must survive in both directions.
 */
export function ungrounded(
  source: string,
  passage: string,
  claim: string,
  dates = "",
): "passage" | "turned" | "invented" | "dropped" | null {
  const said = flat(passage),
    text = flat(claim),
    kept = new Set(marks(claim + "\n" + dates));
  return said.length < 4 || !flat(source).includes(said)
    ? "passage"
    : TURNS.some((x) => x.test(said) !== x.test(text))
      ? "turned"
      : invented(source, claim, dates)
        ? "invented"
        : marks(passage).some((x) => !kept.has(x))
          ? "dropped"
          : null;
}
const TURN =
  /^(?=(?:user|assistant|system|tool|developer|ユーザー|アシスタント|用户|助手)\s*[:：])/gimu;
/** Whether the words stand in a turn the person typed. Text without turns names no speaker. */
export const saidByUser = (transcript: string, passage: string) =>
  transcript
    .split(TURN)
    .some(
      (x) =>
        /^(?:user|ユーザー|用户)\s*[:：]/i.test(x) &&
        flat(x).includes(flat(passage)),
    );
