/**
 * Values a person stated and changed over time: "the launch is on March 15", later "we moved the launch to April 2".
 * Found in their own words by rule, without a model. An entry is a place in a stored text; the subject and the value are
 * read from that place again when it is delivered, so nothing here can differ from what was said.
 */
import { ownSentences, standingTerms } from "./standing";

/** Raised when the rules find other entries than before, so stored memories are read again. */
export const VALUE_RULES = 2;
const MAX_SENTENCE = 240,
  MAX_PER_TEXT = 6;

export interface ValueFind {
  /** UTF-16 offsets of the sentence in the text that was read. */
  start: number;
  end: number;
}
export interface ValueClaim {
  /**
   * `value`: a subject and what it is. `never` and `did`: what the speaker says of their own doings, which can
   * contradict each other without any value.
   */
  is: "value" | "never" | "did";
  subject: Set<string>;
  /** Exact identity for resolving changes. Terms alone can drop qualifiers, e.g. "my" or a one-letter name. */
  slot?: string;
  /** Only values of one type can take each other's place: a date never replaces a price. */
  type: string;
  value: string;
  /** The value before, when the sentence names it. */
  from?: string;
  /** The sentence itself says that something changed. */
  changed: boolean;
  /** "my budget": two people's are two things. */
  own: boolean;
}

const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)day";
const CLOCK = "\\d{1,2}(?::\\d{2})?(?: ?[ap]\\.?m\\.?\\b|:\\d{2}\\b)";
const TYPES: [string, string][] = [
  [
    "schedule",
    "(?:毎週|隔週)?[月火水木金土日]曜(?:日)?(?:の|\\s*)?(?:午前|午後)?\\d{1,2}(?:時(?:半|\\d{1,2}分)?|:\\d{2})|\\b" +
      WEEKDAY +
      "(?:s)? at " +
      CLOCK,
  ],
  ["weekday", "(?:毎週|隔週)[月火水木金土日]曜日?"],
  [
    "date",
    `${MONTH}\\.? \\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?\\b|\\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTH}\\b(?:,? \\d{4})?|${MONTH} \\d{4}\\b|\\d{4}-\\d{2}-\\d{2}|(?:\\d{4}年)?\\d{1,2}月\\d{1,2}[日号號]|\\d{4}年\\d{1,2}月|\\d{1,2}月(?:末|上旬|中旬|下旬)|\\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b|[月火水木金土日]曜日?|(?:星期|周|週)[一二三四五六日天]`,
  ],
  [
    "time",
    "\\d{1,2}(?::\\d{2})? ?(?:am|pm|a\\.m\\.|p\\.m\\.)(?![a-z])|\\b\\d{1,2}:\\d{2}\\b|(?:午前|午後|上午|下午)?\\d{1,2}(?:時(?!間)|点(?!数))(?:半|\\d{1,2}分)?",
  ],
  [
    "money",
    "[$€£¥]\\s?\\d[\\d,.]*(?: ?(?:k|m|bn|thousand|million|billion)\\b)?|\\d[\\d,.]* ?(?:dollars|euros|pounds|yen|usd|eur|jpy)\\b|\\d[\\d,.]*[万億千]*(?:円|元|ドル|ユーロ|美元)",
  ],
  ["percent", "\\d+(?:\\.\\d+)? ?(?:%|％|percent\\b|パーセント)"],
  ["version", "\\bv?\\d+\\.\\d+(?:\\.\\d+)+\\b|\\bv\\d+(?:\\.\\d+)?\\b"],
  [
    "count",
    "\\d[\\d,.]*(?: ?(?!(?:and|or|but|to|in|on|at|for|of|so|is|are|as|if|the|a|with|because|when|while|per)\\b)(?:[a-zµ]{1,14}\\b)|[万千]*(?:人|名|件|個|个|個月|台|週間|日間|日|天|周|ヶ月|か月|カ月|个月|回|次|本|枚|冊|時間|小时|小時|分|分钟|分鐘|秒|歳|岁|歲))?",
  ],
];
const ANY = `(?:${TYPES.map((x) => x[1]).join("|")})`;
const APPROX =
  "(?:(?:about|around|roughly|approximately|exactly|only|just|nearly|almost|over|under|at|on|to|the|約|およそ|大約|大约)\\s*)*";

const EN_SUBJECT =
  "(?:(?:the|our|my|its|their|this|that)\\s+)?((?:[\\w'’&/+.-]+\\s+){0,6}?[\\w'’&/+.-]+)";
const EN_MOVE =
  "mov|chang|push|shift|rais|increas|lower|reduc|cut|updat|extend|bump|reschedul|postpon|delay|improv|upgrad|downgrad|adjust|revis|switch|renam|trim|expand|grow|grew|drop|decreas|slip|brought|bring|set|went|go|rose|fell|correct";
/** "we moved the launch (from March 15) to April 2" */
const enMoved = new RegExp(
  `\\b(?:I|we|they|he|she)(?:['’]ve| have|['’]d| had)?(?: just| now| since| recently| also| already)* ((?:${EN_MOVE})[a-z]*) ${EN_SUBJECT}(?: (?:back|up|down|forward|out|again))?(?: from ${APPROX}(${ANY}))? (?:to|till|until|at|by) ${APPROX}(${ANY})`,
  "iu",
);
/** "the launch (has been) moved (from March 15) to April 2" */
const enMoves = new RegExp(
  `(?:^|[,;:—–]\\s*|\\b(?:and|but|so|that|since|because)\\s+)${EN_SUBJECT}(?:\\s+(?:has|have|had|was|were|got|is|are|been|being|just|now|recently|since|also))*\\s+((?:${EN_MOVE})[a-z]*)(?: (?:back|up|down|forward|out|again))?(?: from ${APPROX}(${ANY}))? (?:to|till|until|at) ${APPROX}(${ANY})`,
  "iu",
);
/** "the budget is (now) $500" */
const enIs = new RegExp(
  `(?:^|[,;:—–]\\s*|\\b(?:and|but|so|that|since|because)\\s+)${EN_SUBJECT}(?:\\s+(?:is|are|was|were|will be|has been|stands at|sits at|comes to|equals|remains|has|have|takes|costs|lasts|starts|ends|begins|happens)|['’]s(?= )|\\s*[:=])((?:\\s+(?:now|currently|still|actually|set|scheduled|planned|due|fixed|capped|expected|going to be|for|in|by|up|down|to))*)\\s+${APPROX}(${ANY})`,
  "iu",
);
/** "we switched from MySQL to Postgres (for the reports)": both values stand in the sentence. */
const enSwapped =
  /\b(?:switch|migrat|mov|chang|convert|transition|went|go|port)(?:ed|ing|d|e|es)?\b(?:\s+(?:the|our|my)\s+((?:[\w'’-]+\s+){0,3}?[\w'’-]+))?(?:\s+(?:over|away))?\s+from\s+((?:[\w.+#/-]+\s?){1,4}?)\s+(?:over )?to\s+((?:[\w.+#/-]+\s?){1,3}?)(?=\s+(?:for|because|since|so|as|after|before|and|but|in|on|to|last|this|when|due)\b|[,.;!)]|$)/iu;
/** "the primary database is now Postgres", "we use Postgres instead of MySQL (for reports)" */
const enNow = new RegExp(
  `(?:^|[,;]\\s*|\\b(?:and|but|so)\\s+)${EN_SUBJECT}\\s+(?:is|are) now\\s+((?:called |named |using |on )?(?:[\\w.+#/-]+\\s?){1,3}?)(?=\\s+(?:for|because|since|so|as|after|instead|rather|and|but|in|on|not)\\b|[,.;!)]|$)`,
  "iu",
);
const enChange =
  /\b(?:now|no longer|instead|changed?|moved?|updated?|new|actually|correction|as of|since then|used to|originally|previously|anymore|these days|extended?|postponed|rescheduled|pushed|revised)\b/i;

const JA_SUBJECT = "([^、。はがをもに\\s][^、。はがを\\s]{0,24})";
// Assignments are one-valued only when the sentence actually names the field.
const jaAssignment =
  /^([^。、\n]{1,32}?(?:担当者?|責任者|窓口|連絡先|保存先|連絡手段|使用言語|開催場所|会場|拠点|支払方法|支払い方法|データベース|既定値|デフォルト))([はをが])(?:現在|今)?([^。、\s]{1,36}?)(?:です|だ|で確定|に(変更しました|変更した|交代しました|交代した|決まりました|移行しました|移行した|切り替えました|切り替えた))$/u;
const jaMoved = new RegExp(
  `${JA_SUBJECT}(?:を|は|が)[、\\s]*(?:(?:[^、。]{0,12}の)?(${ANY})から[、\\s]*)?${APPROX}(${ANY})(?:まで)?(?:に|へ|と)(?:変更|変え|変わ|移|延期|前倒|更新|引き上げ|引き下げ|上げ|下げ|増や|増え|減ら|減っ|延ば|延び|早め|遅ら|修正|訂正|なっ|なり|決ま|決め|し(?:た|ま|て))`,
  "u",
);
const jaIs = new RegExp(
  `${JA_SUBJECT}(?:は|が|：|:)[、\\s]*(?:今|現在|いま|今は)?[、\\s]*${APPROX}(${ANY})(?:まで)?(?:です|だ|でした|だった|の予定|に予定|で(?:確定|決定)|に(?:行う|行います|開催|実施|開始|設定)|から(?:開催|開始)|$)`,
  "u",
);
const jaSwapped = new RegExp(
  `(?:${JA_SUBJECT}(?:を|は|が)[、\\s]*)?([\\p{L}\\p{N}.+#-]{2,24})から([\\p{L}\\p{N}.+#-]{2,24}?)(?:に|へ)(?:変更|変え|移行|乗り換え|切り替え|移し|移っ|替え)`,
  "u",
);
const jaChange =
  /変更|変え|変わ|移行|延期|前倒|更新|訂正|修正|やっぱ|今は|現在は|になっ|になり|に(?:増|減)|引き上げ|引き下げ|切り替え|乗り換え|早め|遅ら|新しい/;

const ZH_SUBJECT =
  "(?:我们的?|我們的?|我的?|这个|這個)?([^，。、\\s是为為从從把将將]{1,16}?)";
const zhMoved = new RegExp(
  `(?:把|将|將)?${ZH_SUBJECT}(?:已经|已經|现在|現在|又)?(?:从|從)?(${ANY})?(?:改|推迟|推遲|提前|延|调|調|增加|减少|減少|升|降|涨|漲|变|變)[^，。]{0,3}?(?:到|成|为|為|至)了?${APPROX}(${ANY})`,
  "u",
);
const zhIs = new RegExp(
  `${ZH_SUBJECT}(?:现在|現在|目前)?(?:是|为|為|定在|有|：|:)${APPROX}(${ANY})`,
  "u",
);
const zhChange =
  /改|推迟|推遲|提前|调整|調整|增加|减少|減少|变成|變成|现在是|現在是|换成|換成/;

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  HAN = /\p{Script=Han}/u;
/** Not a statement: a question, a supposition, a wish, or somebody else's words. */
const NOT_SAID =
  /[?？]\s*$|^(?:.{0,16}[,;] )?(?:if|suppose|supposing|imagine|assum(?:e|ing)|let['’]s say|say (?:the|we|it)|what if|for example|for instance|e\.g\.|unless|should (?:the|we|i|it)|when(?:ever)? (?:the|we|i|it))\b|\b(?:might|(?<!\d )may(?! \d)|could|would|should|maybe|perhaps|probably|ideally|hope(?:fully)?|wish|want to|considering|thinking (?:of|about)|not sure|I think)\b|もし|仮に|例えば|たとえば|としたら|とすれば|かもしれ|だろう|でしょう|たい(?:です|。|$)|つもり|よう$|かな|ですか|ますか|如果|假如|假设|假設|例如|比如|可能|也许|也許|大概|想要|吗[。？]?$|嗎[。？]?$/i;

/** Words that name the kind of value and not what has it. They count only when nothing else is left. */
const GENERIC = standingTerms(
  "date day time number amount total value count figure current new final latest original old updated estimate estimated actual 日付 日程 日時 時刻 金額 数 人数 件数 合計 日期 时间 時間 数量",
);
function subjectOf(text: string) {
  const all = standingTerms(text),
    own = new Set([...all].filter((x) => !GENERIC.has(x)));
  return own.size ? own : all;
}
const typeRegs = TYPES.map(
  ([name, r]) => [name, new RegExp(`^(?:${r})$`, "iu")] as const,
);
const unitOf = (v: string) =>
  (/[a-zµ]+$|[^\d,.\s万千]+$/iu.exec(v)?.[0].toLowerCase() ?? "").replace(
    /(?<=..)s$/,
    "",
  );
function typeOf(v: string) {
  const t = typeRegs.find(([, r]) => r.test(v))?.[0] ?? "text";
  return t === "count" ? "count:" + unitOf(v) : t;
}
const normal = (v: string) =>
  v
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(\d)(?:st|nd|rd|th)\b/g, "$1")
    .replace(/(?<=\d),(?=\d{3})/g, "")
    .replace(/\b(jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?/g, "$1")
    .replace(/^(\d{1,2}) (?:of )?([a-z]{3})\b/, "$2 $1")
    .replace(/[\s,]+/g, " ")
    .trim();
/** Use exactly the same subject identity on both sides of a field read. */
export const valueSlot = (s: string) =>
  s
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/^(?:our|the|my)\s+/, "")
    .replace(/\s+(?:date|time)$/, "");
export const fieldTerms = (s: string) => [...subjectOf(s)];

/** "March 15" and "March 15, 2024" are one value: the shorter one leaves something open and contradicts nothing. */
export const sameValue = (a: string, b: string) => {
  const x = normal(a),
    y = normal(b);
  return x === y || x.startsWith(y + " ") || y.startsWith(x + " ");
};

const enNever =
    /^(?:[\w'’ ]{0,24}[,;] |(?:but|and|so|actually|honestly|well|also|to be clear|for the record),? )?I(?:['’]ve| have|['’]d| had)? never (?!mind|been able|knew|thought|really|said)([^.?!;]{4,120})|^(?:[\w'’ ]{0,24}[,;] |(?:but|and|so|actually|honestly|well|also),? )?I (?:have not|haven['’]t|did not|didn['’]t) (?:ever |yet |actually |even )*([^.?!;]{4,120})/i,
  enDid =
    /^(?:[\w'’ ]{0,24}[,;] |(?:but|and|so|actually|honestly|well|also|then),? )?(?:I|we)(?:['’]ve| have)?(?: already| just| recently| successfully| finally| also| now)* ((?!need|want|like|lik|tri|ask|wonder|hop|decid|notic|happen|learn|heard|realiz|realis|look|plan)(?:[a-z]{2,}ed|built|wrote|written|made|ran|run|set up|got|did|done|went|gone|took|taken|met|read|bought|chose|chosen|began|begun|found|gave|given|sent|taught|spoke|spoken|flew|flown|drove|driven|led|won|sold|held|kept|put|paid|cut|sang|swam|ate|eaten|drank|slept|left)\b[^.?!;]{4,120})/i,
  jaNever =
    /([^、。]{2,50}?)(?:た|だ)こと(?:は|が|も)?(?:一度も|全く|まったく)?(?:ない|無い|ありません|なかった)|(?:一度も|まだ|全く|まったく)([^。]{2,50}?)(?:て|で)(?:い)?(?:ない|ません)/u,
  jaDid =
    /^(?:[^、。]{0,16}、)?([^。]{3,60}?)(?:(?:た|だ)ことが(?:ある|あり)|(?:し|き|り|い|ち|び|み|え|け|せ|て|ね|べ|め|れ)ました|(?:し|っ|い|き|え|け|せ|て|べ|め|れ)た|んだ)(?:よ|ね|ので|から|けど|んです|の)?$/u,
  zhNever =
    /我(?:从来|從來|从|從|还|還)?(?:没有?|沒有?)((?=[^，。]*[过過](?![敏程去来來期度]))[^，。]{2,40})/u,
  zhDid =
    /^(?:[^，。]{0,10}，)?我(?:已经|已經|刚|剛|昨天|上周|上週)?((?=[^，。没沒不]*(?:了|[过過](?![敏程去来來期度])))[^，。没沒不]{2,40})/u;

// Normalize the quantity after the topic marker only for matching. Leave names,
// identifiers and stored quotes untouched. Malformed unit order stays unknown.
function amountDigits(raw: string): string {
  const n = raw
    .normalize("NFKC")
    .replace(/[〇零一二三四五六七八九]/gu, (c) =>
      String("〇一二三四五六七八九".indexOf(c === "零" ? "〇" : c)),
    );
  if (/^\d+$/.test(n)) return n;
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
  let value = 0,
    previous = 10000,
    digit = "";
  for (const c of n) {
    const unit = units[c];
    if (!unit) {
      if (digit || c === "0") return raw;
      digit = c;
    } else {
      if (unit >= previous) return raw;
      previous = unit;
      value += Number(digit || "1") * unit;
      digit = "";
    }
  }
  return String(value + Number(digit));
}
function japaneseQuantities(s: string) {
  const boundary = s.search(/[はがを：:]/u);
  if (boundary < 0) return s;
  return (
    s.slice(0, boundary + 1) +
    s
      .slice(boundary + 1)
      .replace(
        /(?<![0-9０-９〇零一二三四五六七八九十百千])[0-9０-９〇零一二三四五六七八九十百千]{1,8}(?=(?:[万億]?(?:円|ドル|人|名|個|件|台)|時|分|秒|月|年|日|回|週間|パーセント|[%％]))/gu,
        amountDigits,
      )
  );
}

/** What one sentence states, or null. */
export function claimOf(sentence: string): ValueClaim | null {
  const s = sentence.trim().replace(/[.!。！]+$/u, "");
  if (
    NOT_SAID.test(sentence) ||
    /(?:検討中|変更案|の案|候補|提案|仮決め|見送り|見送っ|却下|撤回|取り消|変更しな|変更しま(?:せん|せんでした)|変更せず|やめた|ではな|じゃな|に変えな|変更する予定|と言われ|と聞いた)|\b(?:reverted|rejected|cancelled|canceled|proposal|hypothetically|rumou?red|tentative|if|unless|wasn't|isn't|not (?:yet )?(?:moved|changed|set))\b/iu.test(
      s,
    )
  )
    return null;
  const kana = KANA.test(s),
    zh = !kana && HAN.test(s) && !/[a-z]{3,} [a-z]{2,} /i.test(s);
  const value = (
    subject: string | undefined,
    to: string,
    from: string | undefined,
    changed: boolean,
  ): ValueClaim | null => {
    const terms = subjectOf(subject ?? "");
    // "it is 500", "there are 3 apples": what has the value is not in the sentence.
    if (
      !terms.size ||
      terms.size > 24 ||
      /\b(?:these|those|this|that)$/i.test((subject ?? "").trim()) ||
      /^(?:it|there|this|that|these|those|which|what|he|she|they|we|i|you|here|one)\b/i.test(
        (subject ?? "").trim(),
      )
    )
      return null;
    return {
      is: "value",
      subject: terms,
      slot: valueSlot(subject ?? ""),
      type: typeOf(to.trim()),
      value: to.trim(),
      ...(from?.trim() ? { from: from.trim() } : {}),
      changed: changed || !!from,
      own: /\bmy\b|(?:私|僕|俺|自分)の|我的/i.test(s),
    };
  };
  let m: RegExpExecArray | null;
  if (kana) {
    if ((m = jaAssignment.exec(s)) && !m[3].includes("から"))
      return value(m[1], m[3], undefined, !!m[4]);
    const numeric = japaneseQuantities(s);
    if ((m = jaMoved.exec(numeric)))
      return value(m[1], m[3], m[2], jaChange.test(numeric.slice(m.index)));
    if ((m = jaIs.exec(numeric)))
      return value(m[1], m[2], undefined, jaChange.test(s));
    if ((m = jaSwapped.exec(s)))
      return value(m[1] || m[2] + " " + m[3], m[3], m[2], true);
    if ((m = jaNever.exec(s))) return doing("never", m[1] ?? m[2]);
    if ((m = jaDid.exec(s))) return doing("did", m[1]);
    return null;
  }
  if (zh) {
    if ((m = zhMoved.exec(s))) return value(m[1], m[3], m[2], true);
    if ((m = zhIs.exec(s)))
      return value(m[1], m[2], undefined, zhChange.test(s));
    if ((m = zhNever.exec(s))) return doing("never", m[1]);
    if ((m = zhDid.exec(s))) return doing("did", m[1]);
    return null;
  }
  if ((m = enMoved.exec(s))) return value(m[2], m[4], m[3], true);
  if ((m = enMoves.exec(s))) return value(m[1], m[4], m[3], true);
  if ((m = enIs.exec(s))) return value(m[1], m[3], undefined, enChange.test(s));
  if ((m = enSwapped.exec(s)))
    return value(m[1] || m[2] + " " + m[3], m[3], m[2], true);
  if ((m = enNow.exec(s))) return value(m[1], m[2], undefined, true);
  if ((m = enNever.exec(s))) return doing("never", m[1] ?? m[2]);
  if ((m = enDid.exec(s))) return doing("did", m[1]);
  return null;
}
function doing(is: "never" | "did", what: string): ValueClaim | null {
  const subject = standingTerms(what);
  // One word in common says too little to set two sentences against each other.
  return subject.size < 2
    ? null
    : { is, subject, type: "doing", value: is, changed: false, own: true };
}

/** Sentences of one text a person wrote that state a value or what they did or never did. */
export function findValues(text: string): ValueFind[] {
  const out: (ValueFind & { did: boolean })[] = [];
  for (const { s, start, end } of ownSentences(text)) {
    if (s.length > MAX_SENTENCE || s.includes("\u0001")) continue;
    const c = claimOf(text.slice(start, end));
    if (c) out.push({ start, end, did: c.is === "did" });
  }
  // Plain doings are the most common and say the least, so they give way first.
  return [...out.filter((x) => !x.did), ...out.filter((x) => x.did)]
    .slice(0, MAX_PER_TEXT)
    .sort((a, b) => a.start - b.start)
    .map(({ start, end }) => ({ start, end }));
}

export interface ValueNote {
  text: string;
  said_at: number;
  /** Whose words: only one person's doings are set against each other. */
  who: string;
}
export interface ValueHistory<T> {
  /** `changed`: the later sentence says or allows that things moved on. `conflict`: both claim to hold. */
  state: "changed" | "conflict";
  notes: T[];
  /** Includes repeated assertions. A duplicate of an older value is still obsolete. */
  evidence?: T[];
}
const shared = (a: Set<string>, b: Set<string>) => {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
};
/** Notes about one subject, oldest first, where more than one value was stated. A value that never changed is no history. */
export function valueHistories<T extends ValueNote>(
  notes: T[],
): ValueHistory<T>[] {
  const read = notes
    .flatMap((note) => {
      const c = claimOf(note.text);
      return c ? [{ note, c }] : [];
    })
    .sort((a, b) => a.note.said_at - b.note.said_at);
  const out: ValueHistory<T>[] = [],
    groups = new Map<string, typeof read>();
  for (const x of read)
    if (x.c.is === "value") {
      const key = JSON.stringify([
        x.c.type,
        x.c.own ? x.note.who : "",
        [...x.c.subject].sort((a, b) => (a < b ? -1 : 1)),
      ]);
      groups.set(key, [...(groups.get(key) ?? []), x]);
    }
  for (const g of groups.values()) {
    // Saying the same again adds nothing.
    const steps = g.filter(
      (x, i) => !i || !sameValue(x.c.value, g[i - 1].c.value),
    );
    if (steps.length < 2 && !steps[0].c.from) continue;
    out.push({
      state: steps.every(
        (x, i) =>
          !i ||
          (x.c.changed &&
            (!x.c.from || sameValue(x.c.from, steps[i - 1].c.value))),
      )
        ? "changed"
        : "conflict",
      notes: steps.map((x) => x.note),
      evidence: g.map((x) => x.note),
    });
  }
  const did = read.filter((x) => x.c.is === "did");
  for (const never of read.filter((x) => x.c.is === "never")) {
    const against = did
      .filter((x) => {
        const n = shared(x.c.subject, never.c.subject);
        return (
          x.note.who === never.note.who &&
          n >= 2 &&
          n / Math.min(x.c.subject.size, never.c.subject.size) >= 0.6
        );
      })
      .slice(-2);
    if (!against.length) continue;
    out.push({
      // What was never done in March can have been done in April, but not the other way round.
      state: against.some((x) => x.note.said_at <= never.note.said_at)
        ? "conflict"
        : "changed",
      notes: [...against, never]
        .map((x) => x.note)
        .sort((a, b) => a.said_at - b.said_at),
    });
  }
  return out;
}
/** The words a sentence is looked up by. */
export function valueTerms(sentence: string) {
  const c = claimOf(sentence);
  return c
    ? [...c.subject].sort((a, b) => b.length - a.length).slice(0, 5)
    : [];
}
