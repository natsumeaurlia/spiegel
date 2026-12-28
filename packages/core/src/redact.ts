/**
 * Removes personal data, customer identifiers and secrets from text before it is shared, processed by a model,
 * embedded, stored outside D1 or written to a log. The server and the CLI both run it, so a terminal sends nothing the
 * server would have removed. Rules find what has a shape; names come from the dictionaries the caller passes. Anything
 * the rules cannot settle, or an error while checking, holds the text back until reviewed.
 */

import { WIKI_LIMIT } from "./wiki";
export type PrivacyState = "clean" | "redacted" | "held";

export interface PrivacyTerms {
  /** Names, handles and addresses of space members. */
  members?: readonly string[];
  /** Words an administrator never wants shared, such as customer names. */
  private?: readonly string[];
  /** A store only its owner reads: names, contacts, addresses and dates stay, and nothing is held. See `PERSONAL_RULES`. */
  personal?: boolean;
}

export interface PrivacyResult {
  text: string;
  state: PrivacyState;
  /** Counts by category. Values are discarded. */
  found: Record<string, number>;
  /** Why the text is held: `sensitive_category`, `unremoved_number` or `check_failed`. */
  reasons: string[];
}

/** Longer text is cut before checking, so one request cannot make the check slow. */
export const PRIVACY_MAX_INPUT = 20_000;
/** The few rules of a personal memory read a whole message of a session; anything longer is held, never cut. */
const PERSONAL_MAX_INPUT = 200_000;

type Rule = [
  kind: string,
  pattern: RegExp,
  replace: (match: string, ...groups: string[]) => string,
];

const SECRET = "[秘密値]";
// Between digit groups: a hyphen, dot, slash, middle dot or parenthesis with up to three spaces around it, or up to three spaces.
const GAP = String.raw`(?:[ \t]{0,3}[-./\u30fb\u00b7()][ \t]{0,3}|\s{1,3})`;
// Left after a date whose time of day was removed, so a number next to it can count as a time stamp. Removed before the text is returned.
const TIMED = "\ue000";

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

function phone(match: string): string {
  const digits = match.replace(/\D/g, "");
  const ok = match.startsWith("+")
    ? digits.length >= 9 && digits.length <= 13
    : digits.length >= 10 && digits.length <= 11;
  return ok ? "[電話番号]" : match;
}

function url(match: string): string {
  try {
    const parsed = new URL(match);
    if (/^[\d.]+$/.test(parsed.hostname) || parsed.hostname.includes(":"))
      return "[URL]";
    // A long number in the path (an upload or record ID), also split by slashes, drops the path and keeps scheme and host.
    const path =
      parsed.pathname === "/" ||
      /\d{7,}/.test(parsed.pathname) ||
      separatedNumber(parsed.pathname)
        ? ""
        : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return "[URL]";
  }
}

const HONORIFIC_STOP =
  /(?:客|皆|各位|担当者?|先方|利用者|ユーザー|会員|顧客|取引先|関係者|家族|子|神|奥)$/;

const EMAIL: Rule = [
  "email",
  /[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  () => "[メール]",
];
const PHONE: Rule = [
  "phone",
  new RegExp(
    String.raw`(?<![\w-])(?:\+\d{1,3}${GAP}?\d{1,4}|\(?0\d{1,4}\)?)${GAP}?\d{1,4}${GAP}?\d{3,4}(?![\w-])`,
    "g",
  ),
  phone,
];

const HOME_KEEP =
  /^(?:shared|public|default|runner|runneradmin|ubuntu|ec2-user|node|vscode|codespace|app|root|user|username|name|you|me)$/i;
const HOME_NAME = String.raw`([^\s/\\"'\x60:;,<>|()\[\]{}*?$%]{1,64})`;
const HOME_PATTERNS: readonly RegExp[] = [
  new RegExp(
    String.raw`(?<![\w.\/-])((?:file:\/\/|\/System\/Volumes\/Data|\/private|\/host_mnt|\/mnt\/[a-z])?\/(?:Users|home)\/)` +
      HOME_NAME,
    "g",
  ),
  new RegExp(
    String.raw`(\b[A-Za-z]:(?:\\{1,4}|\/)Users(?:\\{1,4}|\/))` + HOME_NAME,
    "gi",
  ),
  /(%2F(?:Users|home)%2F)([^%\s"'/]{1,64})/gi,
];
/** Account names in home paths across Unix, macOS, WSL, Windows, URIs and URL-encoded strings. */
function homeRules(homes: Set<string>): Rule[] {
  const replace: Rule[2] = (match, before, name) => {
    if (HOME_KEEP.test(name) || name.startsWith("[")) return match;
    homes.add(name);
    return before + "[ユーザー]";
  };
  return HOME_PATTERNS.map((pattern) => ["home_user", pattern, replace]);
}
function folderName(
  text: string,
  homes: Set<string>,
  found: Record<string, number>,
) {
  const known = [...homes]
    .map((x) => x.replace(/[^A-Za-z0-9]/g, "-"))
    .filter((x) => x.length > 2)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  return text.replace(
    new RegExp(
      String.raw`((?<!\w)-(?:Users|home)-)(` +
        [...known, "[A-Za-z0-9_.]{1,64}"].join("|") +
        ")",
      "g",
    ),
    (m, before: string, name: string) => {
      if (HOME_KEEP.test(name)) return m;
      found.home_user = (found.home_user ?? 0) + 1;
      return before + "[ユーザー]";
    },
  );
}
const secretLabel: Rule[2] = (_m, label: string) => `${label}${SECRET}`;
const BASIC_B64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const hasControl = (s: string) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
};
function basicAuth(match: string, label: string, token: string): string {
  if (BASIC_B64.test(token)) {
    try {
      const bin = atob(token);
      if (btoa(bin) === token) {
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const text = UTF8_FATAL.decode(bytes);
        if (text.length >= 2 && text.includes(":")) {
          if (/^[\x21-\x7e]+$/.test(text)) return `${label}${SECRET}`;
          if (
            /^[\x20-\x7e]+$/.test(text) &&
            (token.length >= 8 ||
              token.includes("=") ||
              /(?:[0-9+/]|.[A-Z])/.test(token))
          )
            return `${label}${SECRET}`;
          if (
            token.length >= 8 &&
            !hasControl(text) &&
            /[A-Z0-9+/=]/.test(token)
          )
            return `${label}${SECRET}`;
        }
      }
    } catch {
      /* Non-UTF8 payload falls through to opaque-token heuristic. */
    }
  }
  if (
    token.length >= 8 &&
    (!token.includes("=") || token.length % 4 === 0) &&
    /(?:[0-9+/=]|.[A-Z])/.test(token)
  )
    return `${label}${SECRET}`;
  return match;
}
const RULES: readonly Rule[] = [
  [
    "secret",
    /(["'][\w-]{0,40}(?:api[_-]?key|secret|token|password|passwd|pwd|access[_-]?key)["']\s{0,3}:\s{0,3}["'])([^"'\n]{6,})(?=["'])/gi,
    secretLabel,
  ],
  [
    "secret",
    /(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*(?:(?:Bearer|Basic|Digest|Token|ApiKey)[ \t]+)?)((?=\S)[^\r\n]+)/gi,
    secretLabel,
  ],
  [
    "secret",
    /\b([Bb][Ee][Aa][Rr][Ee][Rr][ \t]+)(?:[A-Za-z0-9._~+/=-]{16,}|(?=[A-Za-z0-9._~+/=-]*[\d_~+/=-]|[A-Za-z0-9._~+/=-]*\.[A-Za-z0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,})/g,
    secretLabel,
  ],
  [
    "secret",
    /\b([Bb][Aa][Ss][Ii][Cc][ \t]+)([A-Za-z0-9+/]{4,}={0,2})(?![A-Za-z0-9+/=-])/g,
    basicAuth,
  ],
  [
    "secret",
    /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{0,64}:)([^\s@/]{3,128})(?=@)/gi,
    secretLabel,
  ],
  [
    "secret",
    /(\bcurl\b[^\n]{0,200}?\s(?:-u|--user)[ =]?["']?[^\s:"']{1,64}:)([^\s"']{3,})/g,
    secretLabel,
  ],
  ["secret", /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)((?=\S)[^\r\n]+)/gi, secretLabel],
  [
    "secret",
    /\b(?:gl(?:pat|dt|rt|cbt)-|whsec_|npm_|hf_|dop_v1_|shpat_|xapp-|[sr]k_(?:live|test)_|SG\.)[\w.-]{16,}/g,
    () => SECRET,
  ],
  [
    "secret",
    /((?:パスワード|パスコード|暗証番号|合言葉)\s{0,3}(?:は|が)\s{0,3})([!-~]{4,})/g,
    secretLabel,
  ],
  [
    "secret",
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    () => SECRET,
  ],
  ["secret", /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, () => SECRET],
  [
    "secret",
    /\b(?:(?:sk|rk)-[\w-]{16,}|gh[pousr]_[A-Za-z0-9](?:(?:\r?\n)?[A-Za-z0-9]){19,}|github_pat_[A-Za-z0-9_](?:(?:\r?\n)?[A-Za-z0-9_]){19,}|xox[abprs]-[\w-]{10,}|A(?:KIA|SIA)[0-9A-Z](?:(?:\r?\n)?[0-9A-Z]){15}|AIza[\w-]{30,}|tlm_[a-f0-9]{32,}|pk_[A-Za-z0-9]{24,})/g,
    () => SECRET,
  ],
  [
    "secret",
    /(\b(?:password|passwd|passcode|api[_ ]?key|access[_ ]?key|client[_ ]?secret|secret|token)\s+is\s+)(?!(?:not|now|still|kept|stored|set|empty|null|none|hidden|required|missing|unknown|optional|expired|invalid|changed|reset|rotated|encrypted|hashed|protected|managed|configured|provided|passed|loaded|read|out|here|there|this|that|the|a|an|in|on|at|from|by|to|for|with|only)\b)([!-~]{4,})/gi,
    secretLabel,
  ],
  [
    "secret",
    /(?<![A-Za-z0-9])(?=[A-Z2-7]*[2-7])(?=[A-Z2-7]*[G-Z])[A-Z2-7]{16,32}(?![A-Za-z0-9])/g,
    () => SECRET,
  ],
  [
    "secret",
    /((?:api[_ -]?key|secret|token|password|passwd|pwd|access[_ -]?key|client[_ -]?secret|パスワード|パスコード|暗証番号|トークン|シークレット|APIキー|API キー)\s*[:=：]\s*)(\S+)/gi,
    (_m, label: string) => `${label}${SECRET}`,
  ],
  // `DB_PASS=…`, `STRIPE_KEY=…` and a token/secret written as a Japanese sentence.
  [
    "secret",
    /(\b[A-Z][A-Z0-9]*_(?:PASS|PW|CREDENTIALS?|KEY(?=\s*[=:]\s*[!-~]*\d))\s*[=:]\s*|(?:トークン|シークレット|APIキー)は\s*(?=[!-~]*\d)(?=[!-~]*[A-Za-z])(?!https?:))([!-~]{8,})/g,
    secretLabel,
  ],
  ["url", /\bhttps?:\/\/[^\s<>()"'「」、。]+/g, url],
  EMAIL,
  [
    "customer_id",
    /((?:顧客|会員|契約|請求|注文|受注|発注|取引先|お客様|患者|社員|従業員|伝票|案件)(?:番号|ID|Id|id|コード|No\.?|NO\.?|#)\s*[:：=]?\s*)([A-Za-z0-9][\w-]{2,})/g,
    (_m, label: string) => `${label}[顧客ID]`,
  ],
  [
    "birth_date",
    /((?:生年月日|誕生日)\s*[:：]?\s*)(\S+)/g,
    (_m, label: string) => `${label}[非公開]`,
  ],
  [
    "address",
    /(?:北海道|東京都|(?:京都|大阪)府|[^\s、。,，「」]{2,3}県)[^\s、。,，「」]{1,12}?[市区町村郡][^\s、。,，「」]{0,20}?\d+(?:[-－ー丁目番地号の]+\d*)*/g,
    () => "[住所]",
  ],
  [
    "postal_code",
    /〒\s?\d{3}-?\d{4}|(?<![\d-])\d{3}-\d{4}(?![\d-])/g,
    () => "[郵便番号]",
  ],
  ["ip", /(?<![\d.vV])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, () => "[IP]"],
  [
    "card",
    new RegExp(
      String.raw`(?<!\d|\+|[0-9a-f]{4}-)(?:\d${GAP}?){11,18}\d(?!\d)`,
      "gi",
    ),
    (m) => {
      const digits = m.replace(/\D/g, "");
      if (calendarRun(m) || DATED.test(m)) return m;
      // A twelve digit individual number is written as one run or as three groups of four with the same separator.
      const gaps = m.match(/\D+/g) ?? [];
      if (digits.length === 12)
        return !gaps.length ||
          (gaps[0] === gaps[1] && /^\d{4}\D+\d{4}\D+\d{4}$/.test(m))
          ? "[個人番号]"
          : m;
      return digits.length >= 13 && luhn(digits) ? "[カード番号]" : m;
    },
  ],
  PHONE,
  [
    "datetime",
    /(\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T]\d{1,2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
    (_m, day: string) => day + TIMED,
  ],
  [
    "person",
    /([一-龥々ァ-ヶーA-Za-z]{1,8})(様(?![式子相々])|さま|さん|氏(?!名)|殿|くん|ちゃん)/g,
    (m, name: string, honorific: string) =>
      HONORIFIC_STOP.test(name) ||
      (honorific === "様" && /[仕同多模異有王]$/.test(name)) ||
      (honorific === "殿" &&
        /(?:沈|宮|神|御|貴|正|本|拝|仏|宝|霊|社|聖|王|大)$/.test(name))
        ? m
        : `[人名]${honorific}`,
  ],
  [
    "secret",
    /(?<![\w/])(?=[A-Za-z0-9+/_-]{31,})(?=[^\s]*\d)(?=[^\s]*[A-Za-z])[A-Za-z0-9+/_-]{31,}={0,2}/g,
    (m) => (/^[0-9a-f]{40}$/.test(m) ? m : SECRET),
  ],
];

/**
 * Names that logs and code are full of: words, numbers, time stamps and hashes, joined by `-`, `_`, `+` or `/`. A key mixes
 * capitals, small letters and digits without a break. A hash cannot be told from a hexadecimal key, so such a key is found
 * by its label only.
 */
const readable = (m: string) =>
  m
    .replace(/=+$/, "")
    .split(/[-_+/]/)
    .every((x) =>
      /^(?:[A-Za-z]*|[a-f\d]*|[A-F\d]*|[a-z\d]{1,24}|[A-Za-z]{1,16}\d{1,4}|\d{1,8}T?\d{0,6}Z?)$/.test(
        x,
      ),
    );
/**
 * What stands where a secret would: `false`, `<token>`, `${TOKEN}`, `...`, the path of its file, or code that reads it. The
 * whole value must be one: a password may well start with `false` or `$`.
 */
const PLACEHOLDER = new RegExp(
  String.raw`^[\\"'${"`"}]*(?:` +
    [
      "true|false|null|none|nil|undefined|present|absent|prefixed",
      String.raw`<[a-z _-]*>|<(?:your|my)|\.{3}`,
      String.raw`\$\([a-z]+|\$\{\{|\$\{\w+\}|\$\w+`,
      String.raw`(?:(?:~|\.{1,2})\/|\/[a-z.-]+\/)[a-z._/-]+`,
      String.raw`(?=.*(?:::|\(\)|<&|<str|\.[a-z_]+\())&?[a-z_]+(?:(?:::|\.)[a-z_]+|\(\)|<&?[a-z]+>|\([\\"'a-z_]*)*`,
    ].join("|") +
    String.raw`)[\\"'${"`"},;:.)}\]>]*$`,
  "i",
);
/** A file or a function named after a token: the characters of a real one are random and hold digits or capitals. */
const NAMED = /^(?:hf|npm)_[a-z_.-]+$/;
/**
 * What even its owner's own memory leaves out: credentials and payment card numbers. They are of no use when recalled and
 * do the most harm when a database, a prompt or a log leaks.
 */
const PERSONAL_RULES: readonly Rule[] = [
  ...RULES.filter((r, i) => r[0] === "secret" && i < RULES.length - 1).map(
    ([kind, pattern, replace]): Rule => [
      kind,
      pattern,
      (m, ...groups) =>
        NAMED.test(m) ||
        (groups[0] &&
          m.startsWith(groups[0]) &&
          PLACEHOLDER.test(m.slice(groups[0].length)))
          ? m
          : replace(m, ...groups),
    ],
  ),
  [
    "card",
    /(?<![\w.-])(?:\d[ -]?){13,15}\d(?![\w-])/g,
    (m) => {
      const digits = m.replace(/\D/g, "");
      return /^(?:[45]\d{15}|2[2-7]\d{14}|6\d{15}|35\d{14}|3[47]\d{13}|3[0689]\d{12})$/.test(
        digits,
      ) && luhn(digits)
        ? "[カード番号]"
        : m;
    },
  ],
  [
    "secret",
    /(?<![A-Za-z0-9+_-])(?=[A-Za-z0-9+_-]*\d)[A-Za-z0-9+_-]{31,}={0,2}/g,
    (m) => (readable(m) ? m : SECRET),
  ],
  // Forty characters of base64 with a slash: the secret half of an AWS key.
  [
    "secret",
    /(?<![\w+/.-])(?=[A-Za-z0-9+]*\/)(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{40}(?![\w+/=.-])/g,
    (m) => (readable(m) ? m : SECRET),
  ],
];

/** Words of special care and identity documents: text naming them is held for a person, even with nothing removed. */
const SENSITIVE =
  /マイナンバー|個人番号|病歴|病名|診断書|障害者手帳|前科|犯罪歴|信条|宗教|人種|性的指向|妊娠|給与明細|年収|口座番号|暗証番号|パスポート番号|免許証番号|保険証番号|クレジットカード番号|本籍|健康診断/;

export const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function dictionary(
  terms: readonly string[] | undefined,
  minLength = 2,
): RegExp | null {
  const words = [
    ...new Set(
      (terms ?? [])
        .map((t) => t.normalize("NFKC").trim())
        .filter((t) => t.length >= minLength),
    ),
  ].sort((a, b) => b.length - a.length);
  // A handle such as `dev` is matched as a whole word, so `development` keeps its letters.
  const pattern = (w: string) =>
    /^[\w.@+-]+$/.test(w)
      ? `(?<![\\w])${escapeRegExp(w)}(?![\\w])`
      : escapeRegExp(w);
  return words.length ? new RegExp(words.map(pattern).join("|"), "gi") : null;
}

const compiled = new WeakMap<PrivacyTerms, [string, RegExp | null, string][]>();

/** One compiled pattern per dictionary object, so a space of many members does not rebuild it for each text. */
function dictionaries(terms: PrivacyTerms): [string, RegExp | null, string][] {
  const known = compiled.get(terms);
  if (known) return known;
  // Admin-configured private terms allow 1-character words (e.g. a single-kanji surname or code), while member handles need 2+.
  const lists: [string, RegExp | null, string][] = [
    ["private_term", dictionary(terms.private, 1), "[非公開語]"],
    ["member", dictionary(terms.members, 2), "[メンバー]"],
  ];
  compiled.set(terms, lists);
  return lists;
}

/** The words of member names too: a family name alone identifies a person in a small team. */
export function memberTerms(
  people: readonly {
    name?: string | null;
    handle?: string | null;
    email?: string | null;
  }[],
): string[] {
  return people
    .flatMap((p) => [
      p.name ?? "",
      ...(p.name ?? "").split(/[\s　]+/),
      p.handle ?? "",
      p.email ?? "",
    ])
    .filter((t) => t.length >= 2);
}

const ACCOUNT_WORD =
  /(?:\b(?:account|customer|client|member|user|order|invoice|card|ssn|tel|phone|id|no|number|ref|passport|policy|patient|employee)s?|口座|顧客|会員|社員|番号|電話|携帯|契約|保険|免許)(?![a-z])/i;
// Signed and unsigned limits of 24 to 64 bit integers, which code and logs print as is.
const LIMITS = new Set(
  Array.from({ length: 41 }, (_, i) => 2n ** BigInt(i + 24)).flatMap((v) => [
    String(v),
    String(v - 1n),
  ]),
);
function calendarDay(d: string) {
  const y = +d.slice(0, 4),
    m = +d.slice(4, 6),
    day = +d.slice(6);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return y >= 1900 && y <= 2099 && m >= 1 && m <= 12 && day >= 1 && day <= last;
}
const DAY = String.raw`(?:\d{4}(?:-\d{1,2}-\d{1,2}|\.\d{1,2}\.\d{1,2}|/\d{1,2}/\d{1,2})|(?:19|20)\d\d)`;
const CALENDAR = new RegExp(String.raw`^${DAY}(?:${GAP}${DAY})*$`);
/** Dates and years written one after another, such as `2019 2020 2021` or `2024-01-31 2024-02-28`. */
const calendarRun = (m: string) => CALENDAR.test(m);
/** A date at the start of a dotted, slashed or hyphenated run, such as the build stamp `2026.12.01.1234`. */
const DATED =
  /^(?:19|20)\d\d([-./])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12]\d|3[01])(?!\d)/;
// Keys that name a time on their own take a value after a space too (`ts 1734567890123`, `created_at 1712345678`).
const STAMP_NAME = /^(?:ts|exp|iat|nbf|timestamp)$|_(?:at|on|ms|time)$/i;
// Ordinary words take one only after `:` or `=` (`time: 1712345678`), so `any time 2125551234` is not a time stamp.
const STAMP_WORD = /^(?:time|created|updated|modified)$/i;
function stampKey(before: string) {
  const m = /([A-Za-z_]+)["']?(\s*[:=]\s*["']?|\s+)$/.exec(before);
  if (!m) return false;
  return (
    STAMP_NAME.test(m[1]) ||
    /[a-z](?:At|On|Ms|Time)$/.test(m[1]) ||
    (STAMP_WORD.test(m[1]) && /[:=]/.test(m[2]))
  );
}
const TIMED_BEFORE = new RegExp(
  String.raw`\d{4}[-/]\d{1,2}[-/]\d{1,2}${TIMED}[ \t\[\]()|,;]{0,3}$`,
);
const TIMED_AFTER = new RegExp(
  String.raw`^[ \t\[\]()|,;]{0,3}\d{4}[-/]\d{1,2}[-/]\d{1,2}${TIMED}`,
);
/** A date or Unix time counts as technical only beside a time key, a date with a time of day or the level of a log line. */
function stamped(text: string, a: number, b: number) {
  if (stampKey(text.slice(Math.max(0, a - 24), a))) return true;
  const line = text.lastIndexOf("\n", a - 1) + 1;
  if (
    /^\s*\[?$/.test(text.slice(line, a)) &&
    /^\]?\s+(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b/.test(
      text.slice(b, b + 12),
    )
  )
    return true;
  return (
    TIMED_BEFORE.test(text.slice(Math.max(0, a - 20), a)) ||
    TIMED_AFTER.test(text.slice(b, b + 20))
  );
}
/**
 * A long number that is a time stamp, a 16 digit or longer hexadecimal value, a UUID, a well-known integer limit or
 * part of an identifier that carries both a date and a random part, is not a personal or business number. A bare
 * number, a short prefix (`C1234567`, `ID-1234567`), a number with an account-like word on either side and a number
 * shaped like a domestic phone number still hold the text.
 */
function technical(text: string, at: number, digits: string) {
  let a = at,
    b = at + digits.length;
  while (a > 0 && /[\w.-]/.test(text[a - 1])) a--;
  while (b < text.length && /[\w.-]/.test(text[b])) b++;
  const token = text.slice(a, b);
  if (ACCOUNT_WORD.test(text.slice(Math.max(0, a - 32), b + 32))) return false;
  if (/^[A-Za-z]{1,3}[-_#:]?\d{7,}$/.test(token)) return false;
  if (/^0\d{9,10}$/.test(digits)) return false;
  if (LIMITS.has(digits)) return true;
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      token,
    )
  )
    return true;
  const n = digits.length;
  if (
    ((n === 8 && calendarDay(digits)) ||
      (n === 10 && digits >= "1000000000" && digits <= "2199999999") ||
      (n === 13 && digits >= "1000000000000" && digits <= "2199999999999")) &&
    stamped(text, a, b)
  )
    return true;
  let h = at,
    k = at + n;
  while (h > 0 && /[0-9a-f]/i.test(text[h - 1])) h--;
  while (k < text.length && /[0-9a-f]/i.test(text[k])) k++;
  if (
    (k - h >= 16 && /[a-f]/i.test(text.slice(h, k))) ||
    (k - h >= 8 && /0x$/i.test(text.slice(Math.max(0, h - 2), h)))
  )
    return true;
  const parts = token.split(/[-_.]/);
  return (
    parts.some((x) => /^\d{8}$/.test(x) && calendarDay(x)) &&
    parts.some((x) => /^(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{6,}$/i.test(x))
  );
}
const SEPARATED = new RegExp(
  String.raw`(?<![\d-])\d{1,6}(?:${GAP}\d{2,6})+(?![\d-])`,
  "g",
);
/** Delimited digit runs (1..6 then 2..6) totaling >=10 digits, ignoring a leading DATED prefix. */
function separatedNumber(text: string) {
  for (const m of text.matchAll(SEPARATED)) {
    // A single leading digit counts once, and the date checks start after it.
    const lead = /^\d\D+/.exec(m[0])?.[0] ?? "";
    const rest = m[0].slice(lead.length);
    if (
      !calendarRun(rest) &&
      (lead ? 1 : 0) + rest.replace(DATED, "").replace(/\D/g, "").length >= 10
    )
      return true;
  }
  return false;
}
// Zero-width characters, soft hyphens, the byte order mark and variation selectors.
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
// Dashes, minus signs and the long vowel mark between digits, as typed for a hyphen in a phone number.
const DASH =
  /(?<=\d[ \t]{0,3})[\u2010-\u2015\u2212\u30fc\uff70](?=[ \t]{0,3}\d)/g;
/** The copy the rules run on, so full-width forms, dashes and invisible marks do not break up digits or addresses. */
export const fold = (text: string) =>
  text
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replaceAll(TIMED, "")
    .replace(DASH, "-");

/** Runs the rules in order on `text` and counts each replacement by kind in `found`. */
function run(
  text: string,
  rules: readonly Rule[],
  found: Record<string, number>,
) {
  for (const [kind, pattern, replace] of rules)
    text = text.replace(pattern, (match: string, ...groups: unknown[]) => {
      const strings = groups.filter((g): g is string => typeof g === "string");
      const next = replace(match, ...strings);
      if (next !== match) found[kind] = (found[kind] ?? 0) + 1;
      return next;
    });
  return text;
}
const termRules = (terms: PrivacyTerms): Rule[] =>
  dictionaries(terms).flatMap(([kind, pattern, label]): Rule[] =>
    pattern ? [[kind, pattern, () => label]] : [],
  );

/**
 * `out` with each line no rule touched as it was typed, invisible characters aside, so one removed address does not turn
 * a page of "（）、：" into ASCII. A removal that spans lines breaks the match between the copies, and then the folded text
 * stands.
 */
function asWritten(input: string, folded: string, out: string) {
  const typed = input.split("\n"),
    before = folded.replaceAll(TIMED, "").split("\n"),
    after = out.split("\n");
  return typed.length === after.length && before.length === after.length
    ? after
        .map((line, i) =>
          line === before[i] ? typed[i].replace(INVISIBLE, "") : line,
        )
        .join("\n")
    : out;
}

function apply(
  text: string,
  terms: PrivacyTerms | undefined,
  limit = PRIVACY_MAX_INPUT,
): PrivacyResult {
  const found: Record<string, number> = {};
  if (terms?.personal && text.length > PERSONAL_MAX_INPUT)
    throw Error("PRIVACY_HOLD");
  const input =
    !terms?.personal && text.length > limit ? text.slice(0, limit) : text;
  const homes = new Set<string>();
  const folded = fold(input);
  if (terms?.personal) {
    const out = run(
      folded,
      [...PERSONAL_RULES, ...termRules({ private: terms.private })],
      found,
    );
    return Object.keys(found).length
      ? {
          text: asWritten(input, folded, out),
          state: "redacted",
          found,
          reasons: [],
        }
      : { text: input, state: "clean", found, reasons: [] };
  }
  let out = folderName(
    run(
      folded,
      [...homeRules(homes), ...RULES, ...(terms ? termRules(terms) : [])],
      found,
    ),
    homes,
    found,
  );
  const reasons: string[] = [];
  if (SENSITIVE.test(out)) reasons.push("sensitive_category");
  // None of the redaction labels contain digits, so scanning `out` directly catches `[12345678]` in linear time.
  for (const m of out.matchAll(/\d{7,}/g))
    if (!technical(out, m.index, m[0])) {
      reasons.push("unremoved_number");
      break;
    }
  if (!reasons.includes("unremoved_number") && separatedNumber(out))
    reasons.push("unremoved_number");
  out = out.replaceAll(TIMED, "");
  const state: PrivacyState = reasons.length
    ? "held"
    : Object.keys(found).length
      ? "redacted"
      : "clean";
  // Clean text is returned as written. Where something was removed, so is every line the rules left alone.
  return {
    text:
      state === "clean"
        ? input
        : state === "redacted"
          ? asWritten(input, folded, out)
          : out,
    state,
    found,
    reasons,
  };
}

const failed = (err: unknown): PrivacyResult => ({
  text: "",
  state: "held",
  found: {},
  reasons: ["check_failed", err instanceof Error ? err.name : "error"],
});

/** Text safe to share and send, or `held` for ambiguous matches and rule errors. */
export function redactText(text: string, terms?: PrivacyTerms): PrivacyResult {
  try {
    return apply(text, terms);
  } catch (err) {
    return failed(err);
  }
}

/** Check the entire page in one pass. A credential can span two lines or an arbitrary split point. */
export function redactMarkdown(
  text: string,
  terms?: PrivacyTerms,
): PrivacyResult {
  try {
    if (text.length > WIKI_LIMIT) throw Error("TOO_LARGE");
    return apply(text, terms, WIKI_LIMIT);
  } catch (err) {
    return failed(err);
  }
}

// Phone rules for source references allow identifier delimiters (`-`, `_`, `:`, `/`) around numbers.
const REF_PHONE: Rule = [
  "phone",
  new RegExp(
    String.raw`(?<![A-Za-z0-9])(?:\+\d{1,3}${GAP}?\d{1,4}|\(?0\d{1,4}\)?)${GAP}?\d{1,4}${GAP}?\d{3,4}(?![A-Za-z0-9])`,
    "g",
  ),
  phone,
];

// Digits in three delimited groups ending in four, ten or eleven in all, such as `212.555.1234`.
const PHONE_GROUPS: Rule = [
  "phone",
  new RegExp(
    String.raw`(?<![A-Za-z0-9])\(?\d{2,4}\)?${GAP}\d{2,4}${GAP}\d{4}(?![A-Za-z0-9])`,
    "g",
  ),
  (m) => {
    const n = m.replace(/\D/g, "").length;
    return n >= 10 && n <= 11 ? "[電話番号]" : m;
  },
];

const URL_QUERY_FRAGMENT: Rule = [
  "url_query",
  /(\bhttps?:\/\/[^\s<>()"'「」、。?#]+)[?#][^\s<>()"'「」、。]*/g,
  (_m, base: string) => base,
];
const REF_SECRET_RULES: readonly Rule[] = RULES.filter(
  (r, i) => r[0] === "secret" && i < RULES.length - 1,
);

/**
 * Checks a source reference. It is an identifier, so only what reaches a person counts: e-mail addresses, phone
 * numbers, URL query/fragment strings, known secrets and dictionary words. Record numbers, UUIDs, hashes and URL paths pass as written.
 */
export function redactSourceRef(
  ref: string,
  terms?: {
    names?: readonly string[];
    privateTerms?: readonly string[];
    personal?: boolean;
  },
): PrivacyResult {
  try {
    const found: Record<string, number> = {};
    const homes = new Set<string>();
    if (terms?.personal) {
      const text = run(
        fold(ref),
        [...REF_SECRET_RULES, ...termRules({ private: terms.privateTerms })],
        found,
      );
      return Object.keys(found).length
        ? { text, state: "redacted", found, reasons: [] }
        : { text: ref, state: "clean", found, reasons: [] };
    }
    const out = folderName(
      run(
        fold(ref),
        [
          ...homeRules(homes),
          URL_QUERY_FRAGMENT,
          ...REF_SECRET_RULES,
          EMAIL,
          REF_PHONE,
          PHONE_GROUPS,
          ...termRules({ members: terms?.names, private: terms?.privateTerms }),
        ],
        found,
      ),
      homes,
      found,
    );
    const state = Object.keys(found).length ? "redacted" : "clean";
    return { text: state === "clean" ? ref : out, state, found, reasons: [] };
  } catch (err) {
    return failed(err);
  }
}
