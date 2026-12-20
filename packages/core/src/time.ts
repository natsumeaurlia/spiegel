import type { TimeIntent } from "./types";
const day = 86400000;
const months =
  "january february march april may june july august september october november december janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro".split(
    " ",
  );
const nums =
  "zero one two three four five six seven eight nine ten eleven twelve".split(
    " ",
  );
const number = (w: string) =>
  Number(w) ||
  (
    { "a couple of": 2, "a few": 3, twenty: 20, thirty: 30 } as Record<
      string,
      number
    >
  )[w] ||
  Math.max(1, nums.indexOf(w));
const calendar = Date.UTC;
function local(t: number, zone: string) {
  if (zone === "UTC") return t;
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  });
  const a = Object.fromEntries(
    f.formatToParts(t).map((x) => [x.type, Number(x.value)]),
  );
  return calendar(a.year, a.month - 1, a.day, a.hour, a.minute, a.second);
}
export function parseTimeIntent(
  query: string,
  referenceTime: number,
  opts: { timeZone?: string; weekStart?: 0 | 1 } | string = {},
): TimeIntent {
  if (typeof opts === "string") opts = { timeZone: opts };
  const zone = opts.timeZone ?? "UTC",
    r = new Date(local(referenceTime, zone)),
    y = r.getUTCFullYear(),
    m = r.getUTCMonth(),
    d = r.getUTCDate(),
    today = calendar(y, m, d);
  const toUtc = (t: number) => {
    let u = t;
    for (let i = 0; i < 2; i++) u += t - local(u, zone);
    return u;
  };
  const q = query
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /(令和|平成|昭和)(元|\d+)年/g,
      (_, era, n) =>
        String(
          (era === "令和" ? 2018 : era === "平成" ? 1988 : 1925) +
            (Number(n) || 1),
        ) + "年",
    )
    .replace(/[一二三四五六七八九十]+(?=日|週間|か月|年)/g, (x) => {
      const [a, b] = x.split("十");
      const n = (s: string) => "〇一二三四五六七八九".indexOf(s);
      return String(b === undefined ? n(a) : (n(a) || 1) * 10 + n(b));
    });
  const release = q.match(/\bv\d+\.\d+(?:\.\d+)?\b/);
  const result: TimeIntent = {
    cleanedQuery: query,
    window: null,
    hard: false,
    asOf: null,
    axis: /mention|said|wrote|言及|発言/.test(q) ? "mentioned" : "occurred",
    history:
      /\bhistory\b|used to|previously|履歴|経緯|以前は|過去の|historical/.test(
        q,
      ),
    order: /\b(first|earliest|primeiro)\b|最初|最早/.test(q)
      ? "asc"
      : /latest|most recent|mais recente|最新|直近/.test(q)
        ? "desc"
        : null,
    granularity: null,
    release: release
      ? {
          tag: release[0],
          edge: /since|以降/.test(q)
            ? "since"
            : /until|まで/.test(q)
              ? "until"
              : "at",
        }
      : null,
    matched: [],
  };
  const ranges: {
    a: number;
    b: number;
    hard: boolean;
    g: TimeIntent["granularity"];
    start: number;
    end: number;
  }[] = [];
  const add = (
    re: RegExp,
    parse: (
      h: RegExpExecArray,
    ) => [number, number, TimeIntent["granularity"], boolean?] | null,
  ) => {
    for (const h of q.matchAll(re)) {
      const start = h.index,
        end = start + h[0].length;
      if (ranges.some((x) => x.start < end && x.end > start)) continue;
      const v = parse(h);
      if (v)
        ranges.push({ a: v[0], b: v[1], hard: !!v[3], g: v[2], start, end });
    }
  };
  add(/\b(\d{4}-\d\d-\d\dt\d\d:\d\d(?::\d\d)?(?:z|[+-]\d\d:\d\d))\b/g, (h) => [
    Date.parse(h[1]),
    Date.parse(h[1]) + 1,
    "instant",
    true,
  ]);
  add(/\bq([1-4])\s+(\d{4})\b/g, (h) => [
    calendar(+h[2], +h[1] * 3 - 3, 1),
    calendar(+h[2], +h[1] * 3, 1),
    "quarter",
    true,
  ]);
  add(
    /(?<![\dv])((?:19|20)\d\d)(?:年|[-/])(\d{1,2})(?:月|[-/])?(\d{1,2})?日?(?!\d)/g,
    (h) => {
      const a = calendar(+h[1], +h[2] - 1, +(h[3] || 1));
      return [
        a,
        h[3] ? a + day : calendar(+h[1], +h[2], 1),
        h[3] ? "day" : "month",
        true,
      ];
    },
  );
  add(
    new RegExp(
      "(?:\\b(\\d{1,2}) (?:de )?)?\\b(" +
        months.join("|") +
        ")(?: (\\d{1,2})(?:st|nd|th|rd)?\\b)?(?:,? (?:de )?(\\d{4}))?\\b",
      "g",
    ),
    (h) => {
      if (
        h[2] === "may" &&
        !h[1] &&
        !h[3] &&
        !h[4] &&
        !/in |since |until /.test(q.slice(0, h.index))
      )
        return null;
      const month = months.indexOf(h[2]) % 12,
        year = +h[4] || y - Number(month > m),
        date = +(h[1] || h[3]),
        a = calendar(year, month, date || 1);
      return [
        a,
        date ? a + day : calendar(year, month + 1, 1),
        date ? "day" : "month",
        !!h[4],
      ];
    },
  );
  add(/(\d{1,2})月(?:(\d{1,2})日)?/g, (h) => {
    const year = y - Number(+h[1] > m + 1),
      a = calendar(year, +h[1] - 1, +h[2] || 1);
    return [
      a,
      h[2] ? a + day : calendar(year, +h[1], 1),
      h[2] ? "day" : "month",
    ];
  });
  add(/(?<![\dv])((?:19|20)\d{2})年?(?!\d)/g, (h) => [
    calendar(+h[1], 0, 1),
    calendar(+h[1] + 1, 0, 1),
    "year",
    true,
  ]);
  add(
    /(?:the )?day before yesterday|yesterday|today|tomorrow|last night|this morning|一昨日|おととい|昨日|本日|今日|明日|今天|昨天|前天|anteontem|ontem|hoje/g,
    (h) => {
      const a =
        today +
        day *
          (/before|一昨日|おととい|前天|anteontem/.test(h[0])
            ? -2
            : /yesterday|night|昨日|昨天|ontem/.test(h[0])
              ? -1
              : /tomorrow|明日/.test(h[0])
                ? 1
                : 0);
      return [a, a + day, "day"];
    },
  );
  add(
    /last (sunday|monday|tuesday|wednesday|thursday|friday|saturday)|先週の([日月火水木金土])曜(?:日)?/g,
    (h) => {
      const dow = h[1]
          ? "sunday monday tuesday wednesday thursday friday saturday"
              .split(" ")
              .indexOf(h[1])
          : "日月火水木金土".indexOf(h[2]),
        a = today - day * ((r.getUTCDay() - dow + 7) % 7 || 7);
      return [a, a + day, "day"];
    },
  );
  add(
    /(a couple of|a few|an?|\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|半)\s*(days?|weeks?|months?|years?|日|週間|か月|ヶ月|年|天|周|个月|semanas?)\s*(?:ago|前|atrás)|há (\d+) dias/g,
    (h) => {
      const n = number(h[1] ?? h[3]),
        unit = h[2] ?? "days",
        offset = /week|週|周|semana/.test(unit)
          ? 3
          : /month|月/.test(unit) || h[1] === "半"
            ? 15
            : /year|年/.test(unit)
              ? 183
              : 0,
        month = m - (h[1] === "半" ? 6 : n * (offset === 183 ? 12 : 1));
      const a =
        offset < 15
          ? today - n * day * (offset ? 7 : 1)
          : calendar(
              y,
              month,
              Math.min(d, new Date(calendar(y, month + 1, 0)).getUTCDate()),
            );
      return [
        a - day * offset,
        a + day * (offset + 1),
        offset === 3
          ? "week"
          : offset === 15
            ? "month"
            : offset === 183
              ? "year"
              : "day",
      ];
    },
  );
  add(
    /(?:last|past|直近|ここ|過去|últimos)\s*(\d+)\s*(days?|weeks?|日|dias)|recently|最近/g,
    (h) => [
      today +
        day -
        day * (h[1] ? +h[1] * (h[2].startsWith("week") ? 7 : 1) : 14),
      today + day,
      "day",
    ],
  );
  add(
    /(?:earlier )?(?:last|this|next) (?:weekend|week|month|quarter|year)|weekend|[今来先]週|先々週|[今来先]月|先々月|今年|去年|昨年|一昨年|来年|上周|上个月|semana passada|mês passado|ano passado/g,
    (h) => {
      const s = h[0],
        delta = /先々|一昨/.test(s)
          ? -2
          : /last|先|去|昨|上|passad/.test(s)
            ? -1
            : /来|next/.test(s)
              ? 1
              : 0;
      if (/week|週|周|semana/.test(s)) {
        const base = opts.weekStart ?? 1,
          a = today + day * (7 * delta - ((r.getUTCDay() - base + 7) % 7));
        return s.includes("weekend")
          ? [a + (6 - base) * day, a + (8 - base) * day, "week"]
          : [a, a + 7 * day, "week"];
      }
      const size = /quarter/.test(s) ? 3 : /year|年|ano/.test(s) ? 12 : 1,
        k = Math.floor(m / size) * size + size * delta;
      return [
        calendar(y, k, 1),
        s.startsWith("earlier") ? today + day : calendar(y, k + size, 1),
        size === 3 ? "quarter" : size === 12 ? "year" : "month",
      ];
    },
  );
  ranges.sort((a, b) => a.start - b.start);
  for (const h of ranges)
    result.matched.push({
      text: q.slice(h.start, h.end),
      start: h.start,
      end: h.end,
      rule: h.g ?? "time",
    });
  const h = ranges[0];
  if (!h) return result;
  const pre = q.slice(0, h.start),
    post = q.slice(h.end),
    next = ranges[1];
  const convert = (t: number) => (h.g === "instant" ? t : toUtc(t));
  let from: number | null = convert(h.a),
    to: number | null = convert(h.b);
  result.hard = h.hard;
  result.granularity = h.g;
  if (/as of\s*$|截至$/.test(pre) || /^(時点|現在で)/.test(post)) {
    result.asOf = from;
    result.axis = "valid";
    result.hard = true;
    result.history = true;
  } else if (
    next &&
    (/between |from |entre /.test(pre) || post.startsWith("から"))
  ) {
    to = convert(next.b);
    result.hard = true;
  } else if (
    /(?:since|from|after|desde)\s*$/.test(pre) ||
    /^(以降|以後|から|より後|以后)/.test(post)
  ) {
    if (/after\s*$/.test(pre) || post.startsWith("より後")) from = to;
    to = null;
    result.hard = true;
  } else if (
    /(?:before|until|by|até)\s*$/.test(pre) ||
    /^(以前|まで|より前)/.test(post)
  ) {
    if (/before\s*$/.test(pre) || post.startsWith("より前")) to = from;
    from = null;
    result.hard = true;
  }
  if (result.asOf === null) result.window = { from, to };
  let cleaned = q;
  for (const x of ranges.reverse())
    cleaned = cleaned.slice(0, x.start) + " " + cleaned.slice(x.end);
  result.cleanedQuery = cleaned.trim();
  return result;
}
