// When a record was written, who speaks in it, and which day its relative dates meant. The text itself is never changed:
// "yesterday" stays as it was said, and the day it stood for comes beside it.
import type { DatedPhrase } from "./types";
const DAY = 86400000,
  MAX_PHRASES = 8;
const formats = new Map<string, Intl.DateTimeFormat>();
/** The calendar day at `t` in `zone`, as `YYYY-MM-DD`. */
export function dayIn(t: number, zone = "UTC") {
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    // The zone comes from the caller, so the names kept are bounded.
    if (formats.size < 32) formats.set(zone, f);
  }
  const p = Object.fromEntries(
    f.formatToParts(t).map((x) => [x.type, x.value]),
  );
  return `${p.year.padStart(4, "0")}-${p.month}-${p.day}`;
}
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
export const weekday = (d: string) =>
  ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][
    new Date(Date.parse(d)).getUTCDay()
  ];

const WORDS =
  "zero one two three four five six seven eight nine ten eleven twelve".split(
    " ",
  );
const WEEKDAYS =
  "sunday monday tuesday wednesday thursday friday saturday".split(" ");
const KANJI = "〇一二三四五六七八九";
function number(s: string) {
  const w = s.toLowerCase();
  if (w === "a" || w === "an") return 1;
  if (WORDS.includes(w)) return WORDS.indexOf(w);
  const ascii = s.normalize("NFKC");
  if (/^\d+$/.test(ascii)) return Number(ascii);
  const [a, b] = s.split("十"),
    n = (x: string) => KANJI.indexOf(x);
  return b === undefined ? n(a) : (a ? n(a) : 1) * 10 + (b ? n(b) : 0);
}
const N_EN = `\\d{1,3}|an?|${WORDS.slice(1).join("|")}`,
  N_JA =
    "[0-9０-９]{1,3}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九]";
// Only words that name one day, week, month or year. "Recently", "a few days ago", "about a week ago" and "on Friday" do
// not, and "the day before" or 「試験の3日前」 count from something else in the text.
const ENGLISH = new RegExp(
  "(?<![\\p{L}\\p{N}'’-])(?:" +
    [
      "(?<ereyesterday>(?:the )?day before yesterday)",
      "(?<overmorrow>(?:the )?day after tomorrow)",
      "(?<yesterday>yesterday|last night)",
      "(?<tomorrow>tomorrow)",
      `(?<![\\p{L}\\p{N}] (?:or|to) )(?<!\\b(?:about|around|over|under|almost|nearly|roughly|maybe|approximately|than|like|some|least|half) )(?<n>${N_EN}) (?<unit>day|week|month|year)s? ago`,
      `(?<!\\bthe )last (?<lastday>${WEEKDAYS.join("|")})`,
      "(?<!\\b(?:the|these|those) )(?<rel>last|this|next) (?<span>weekend|week|month|year)(?! (?:of|or)\\b)",
    ].join("|") +
    ")(?![\\p{L}\\p{N}-])",
  "giu",
);
const JAPANESE = new RegExp(
  [
    "(?<ereyesterday>一昨日|おととい)",
    "(?<overmorrow>明後日|あさって)",
    "(?<yesterday>昨日|昨夜|昨晩|きのう|ゆうべ)",
    "(?<tomorrow>明日(?![香菜])|あした)",
    "(?<jweek>先々週|再来週|先週|今週|来週)(?:の?(?<jday>[日月火水木金土])曜日?|(?<jend>末))?",
    "(?<jmonth>先々月|再来月|先月|今月|来月)(?:の?(?<jdate>[0-9０-９]{1,2})日(?!間))?",
    "(?<jyear>一昨年|再来年|おととし|去年|昨年|今年|来年)(?!度)(?:の?(?<jm>[0-9０-９]{1,2})月(?:(?<jd>[0-9０-９]{1,2})日(?!間))?)?",
    // A count that hangs on a noun counts from that noun.
    `(?<![のり数約計第0-9０-９一二三四五六七八九十.,])(?<jn>${N_JA})(?<junit>日|週間|[かヶケカ箇]月|年)前(?![後半])`,
  ].join("|"),
  "gu",
);
const RELATIVE =
  /yesterday|tomorrow|last |this |next |\bago\b|[昨先今来去前明]|きのう|おととい|おととし|あした|あさって|ゆうべ/i;

/**
 * Relative dates in `text` and the days they meant when it was written on `written` (`YYYY-MM-DD`). Vague words are left
 * alone: a wrong day is worse than none. Weeks begin on Monday unless `weekStart` is 0.
 */
export function datedPhrases(
  text: string,
  written: string,
  weekStart: 0 | 1 = 1,
): DatedPhrase[] {
  if (!RELATIVE.test(text)) return [];
  const t = Date.parse(written),
    at = new Date(t),
    [y, m] = [at.getUTCFullYear(), at.getUTCMonth()];
  if (!Number.isFinite(t)) return [];
  const day = (n: number) => [t + n * DAY, t + n * DAY],
    monday = t - ((at.getUTCDay() - weekStart + 7) % 7) * DAY,
    week = (n: number) => [monday + 7 * n * DAY, monday + (7 * n + 6) * DAY],
    month = (n: number) => [Date.UTC(y, m + n, 1), Date.UTC(y, m + n + 1, 0)],
    year = (n: number) => [Date.UTC(y + n, 0, 1), Date.UTC(y + n, 11, 31)],
    // A weekend belongs to the week that begins on Monday, whatever the caller's calendar shows.
    saturday = t - (((at.getUTCDay() + 6) % 7) - 5) * DAY,
    weekend = (n: number) => [
      saturday + 7 * n * DAY,
      saturday + (7 * n + 1) * DAY,
    ],
    exact = (yy: number, mm: number, dd: number) => {
      const d = new Date(Date.UTC(yy, mm, dd));
      return d.getUTCMonth() === mm && d.getUTCDate() === dd
        ? [d.getTime(), d.getTime()]
        : null;
    },
    ago = (n: number, unit: string) =>
      unit === "day"
        ? day(-n)
        : unit === "week"
          ? week(-n)
          : unit === "month"
            ? month(-n)
            : year(-n);
  const meant = (g: Record<string, string | undefined>): number[] | null => {
    if (g.ereyesterday) return day(-2);
    if (g.overmorrow) return day(2);
    if (g.yesterday) return day(-1);
    if (g.tomorrow) return day(1);
    if (g.n) return ago(number(g.n), g.unit!.toLowerCase());
    if (g.lastday) {
      const back =
        (at.getUTCDay() - WEEKDAYS.indexOf(g.lastday.toLowerCase()) + 7) % 7;
      // Said on a Friday, "last Tuesday" is this week's to some and last week's to others.
      const then = t - (back || 7) * DAY;
      return then < monday ? [then, then] : null;
    }
    if (g.span) {
      const n = { last: -1, this: 0, next: 1 }[g.rel!.toLowerCase()]!,
        span = g.span.toLowerCase();
      // On a Saturday or a Sunday "last weekend" may be the one that is ending.
      if (span === "weekend")
        return n && [0, 6].includes(at.getUTCDay()) ? null : weekend(n);
      return span === "week" ? week(n) : span === "month" ? month(n) : year(n);
    }
    if (g.jweek) {
      const n =
        ["先々週", "先週", "今週", "来週", "再来週"].indexOf(g.jweek) - 2;
      if (g.jend) return weekend(n);
      if (!g.jday) return week(n);
      const a =
        week(n)[0] +
        (("日月火水木金土".indexOf(g.jday) - weekStart + 7) % 7) * DAY;
      return [a, a];
    }
    if (g.jmonth) {
      const n =
        ["先々月", "先月", "今月", "来月", "再来月"].indexOf(g.jmonth) - 2;
      if (!g.jdate) return month(n);
      const first = new Date(month(n)[0]);
      return exact(
        first.getUTCFullYear(),
        first.getUTCMonth(),
        number(g.jdate),
      );
    }
    if (g.jyear) {
      const n = /一昨年|おととし/.test(g.jyear)
        ? -2
        : /去年|昨年/.test(g.jyear)
          ? -1
          : g.jyear === "今年"
            ? 0
            : g.jyear === "来年"
              ? 1
              : 2;
      if (!g.jm) return year(n);
      const mm = number(g.jm) - 1;
      if (mm < 0 || mm > 11) return null;
      return g.jd
        ? exact(y + n, mm, number(g.jd))
        : [Date.UTC(y + n, mm, 1), Date.UTC(y + n, mm + 1, 0)];
    }
    if (g.jn)
      return ago(
        number(g.jn),
        g.junit === "日"
          ? "day"
          : g.junit === "週間"
            ? "week"
            : g.junit === "年"
              ? "year"
              : "month",
      );
    return null;
  };
  const found = new Map<string, DatedPhrase & { at: number }>();
  for (const re of [ENGLISH, JAPANESE])
    for (const h of text.matchAll(re)) {
      if (found.size >= MAX_PHRASES) break;
      const key = h[0].toLowerCase();
      if (found.has(key)) continue;
      const r = meant(h.groups!);
      if (!r || !(Math.abs(r[0]) <= 8.64e15) || !(Math.abs(r[1]) <= 8.64e15))
        continue;
      const [from, to] = r.map(iso);
      found.set(key, {
        text: h[0],
        from,
        ...(to === from ? {} : { to }),
        at: h.index,
      });
    }
  return [...found.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ at: _, ...x }) => x);
}
