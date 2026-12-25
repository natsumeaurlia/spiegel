import type { ExtractionLabel, Generator, Lifecycle } from "./types";
import { quote, boundary } from "./policy";
const en = new Set(
  "a about an and any are as at be been by can could did do does each ever for from had has have how i if in into is it its just many me much my no not of on or our should so some than that the their them then there these they this to was we were what when where which who whom why will with would you your".split(
    " ",
  ),
);
const pt = new Set(
  "a ao aos as ate com como da das de do dos e ela elas ele eles em entre era essa esse esta estas este estes eu foi ha isso ja lhe mais mas me meu minha muito na nas nao no nos o os ou para pela pelo por qual quando que quem se sem ser seu sua sao tem um uma uns umas voce onde porque".split(
    " ",
  ),
);
const special: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  ø: "o",
  ł: "l",
  đ: "d",
};
export function fold(text: string) {
  // Most tool output is plain ASCII, which the steps below only turn to lower case.
  if (/^[\x00-\x7f]*$/.test(text)) return text.toLowerCase();
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\p{Script=Latin}+/gu, (s) =>
      s
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[ßæøłđ]/g, (c) => special[c]),
    )
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 96));
}
export const normTag = (s: string) =>
  fold(s)
    .replace(/[_.\s/-]+/g, " ")
    .trim();
export const unique = <T>(a: T[]) => [...new Set(a)];
export function language(text: string) {
  if (/[ぁ-ヿ]/.test(text)) return "ja";
  if (/\p{Script=Han}/u.test(text)) return "zh";
  let vote = 0;
  for (const t of fold(text).match(/[a-z]+/g) ?? [])
    vote += Number(en.has(t)) - Number(pt.has(t));
  return vote >= 2 ? "en" : vote <= -2 ? "pt" : "und";
}
/** Characters of Japanese (Shift JIS) that neither Chinese script has (GB 2312, Big5): its own short forms and coinages. */
const japaneseHan =
  /[込働峠畑枠匂栃榊円気図対続駅広沢県発変団圧営塩桜価絵検験権効剤済歳実処総蔵帯択単鉄徳読悩脳売拝払仏戻訳薬両労録涙壊拡覚楽観帰亀拠挙勲経継渓顕砕雑桟従渋獣縦粛焼奨剰畳譲醸髄斉摂専戦銭繊痩聴庁逓転闘弐廃抜穂黙様謡覧竜猟塁霊齢歴]/;
/** Common characters of Chinese questions that Japanese does not write. */
const chineseHan =
  /[哪这为时发们么对项过该种你动现說进经开间尔关每确达查亚还卡说场应內员长认类样许两罗处实份约车结让联马步问统务带纪產运选获响兰您电组变计另战妳吗嗎怎麼們谁啥]/g;
/**
 * Whether a question is Japanese; `null` when its characters do not tell. The sentence decides and not a word in it: a
 * question in another language may name 渋谷 or quote ありがとう.
 */
export function isJapanese(query: string) {
  const q = query.normalize("NFKC"),
    // Scripts and not blocks: Chinese and English borrow the middle dot (・) for foreign names.
    cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
    bare = q.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g, " "),
    frame = /\p{L}/u.test(bare) ? bare : q,
    count = (re: RegExp) => frame.match(re)?.length ?? 0,
    latin = frame.toLowerCase().match(/\p{Script=Latin}+/gu) ?? [];
  if (!cjk.test(q)) return false;
  // Runs of hiragana carry the grammar of Japanese. Against them stand the function words of English and Portuguese,
  // words with an accent, Korean words, and characters only Chinese writes, which weigh more than a の between them.
  const own = count(/\p{Script=Hiragana}+/gu),
    other =
      latin.filter((w) => en.has(w) || pt.has(w) || /[^a-z]/.test(w)).length +
      count(/\p{Script=Hangul}+/gu) +
      2 * count(chineseHan);
  if (other > own) return false;
  if (own) return true;
  if (latin.length) return null;
  return /\p{Script=Katakana}/u.test(q) || japaneseHan.test(q) ? true : null;
}
/** Whether most of these index terms, one string for each memory, come from Japanese text. */
export const mostlyJapanese = (terms: string[]) =>
  // The index folds katakana into hiragana.
  terms.filter((x) => /[ぁ-ん]/.test(x)).length * 2 > terms.length;
/** Tells whether index terms hold a word of the question that is not written in Latin letters. */
export const holdsHan = ({
  body,
  starts,
}: {
  body: string[];
  starts: string[];
}) => {
  const own = new Set(body.filter((x) => /[^a-z0-9]/.test(x)));
  return (terms: string) =>
    terms
      .split(" ")
      .some((x) => own.has(x) || starts.some((s) => x.startsWith(s)));
};
export function stem(w: string, lang = "en") {
  if (w.length < 5) return w;
  const r =
    lang === "en"
      ? w.replace(/(?:ies|es|ed|ing|s)$/, "")
      : lang === "pt"
        ? w
            .replace(/c[oa]es$/, "cao")
            .replace(/ns$/, "m")
            .replace(/([ea])is$/, "$1l")
            .replace(/(?<=[bcdfghjklmnpqrstvwxyz])es$|s$/, "")
        : w;
  return r.length >= 3 ? r : w;
}
export function bodyTokens(text: string, lang = language(text)) {
  const result: string[] = [];
  for (const run of fold(text.slice(0, 16000)).match(
    /[a-z0-9]+|[\p{Script=Han}ぁ-んー가-힣]+/gu,
  ) ?? []) {
    if (/^[a-z0-9]/.test(run)) {
      result.push(run);
      const s = stem(run, lang);
      if (s !== run) result.push(s);
    } else if (run.length === 1) result.push(run);
    else
      for (let i = 1; i < run.length; i++) result.push(run.slice(i - 1, i + 1));
  }
  return result;
}
const REDACTION_LABEL =
  /\[(?:番号|秘密値|個人番号|人名|ユーザー|鍵|確認待ち|メール|電話番号|URL|顧客ID|非公開|住所|郵便番号|IP|カード番号|非公開語|メンバー)\]/;
export const hasRedactionLabel = (s: string) => REDACTION_LABEL.test(s);
export function identifiers(text: string) {
  const src = text.replace(new RegExp(REDACTION_LABEL.source, "g"), " ");
  const names: string[] = [];
  for (const m of src.matchAll(
    /[`"「“『]([^`"」”』\n]{1,32})[`"」”』]|[\p{Script=Latin}\d]+(?:[-_./][\p{Script=Latin}\d]+)+|[A-Za-z\d]+|[ァ-ヶー]{3,}/gu,
  )) {
    const x = m[1] ?? m[0];
    if (
      m[1] ||
      /[-_./ァ-ヶ]|[a-z][A-Z]|[a-zA-Z]\d|\d[a-zA-Z]|^[A-Z]{2,10}$/.test(x) ||
      (/[一-龥ぁ-ヿ]/.test(
        src.slice(Math.max(0, m.index - 1), m.index + x.length + 1),
      ) &&
        /[a-z]/i.test(x))
    )
      names.push(x);
  }
  for (const m of src.matchAll(
    /(?<=[\w,]\s)[A-Z][a-zA-Z]{2,}(?: [A-Z][a-zA-Z]{2,}){0,2}\b/g,
  ))
    names.push(m[0]);
  return unique(
    names.filter(
      (x) =>
        x.length <= 112 && !en.has(x.toLowerCase()) && !hasRedactionLabel(x),
    ),
  ).slice(0, 40);
}
export function identTokens(values: string[]) {
  return values.flatMap((name) => {
    const parts =
      fold(name.replace(/([a-z])([A-Z])/g, "$1 $2")).match(/[\p{L}\p{N}]+/gu) ??
      [];
    return unique([
      parts.join(""),
      ...parts.filter((w) => w.length >= 2),
    ]).filter(Boolean);
  });
}
const words = (() => {
  try {
    return new Intl.Segmenter("ja", { granularity: "word" });
  } catch {
    return null;
  }
})();
// Words that carry grammar rather than content. Chinese ones come after the Japanese ones.
const functional = new Set(
  "の に は を が と で も へ や か な ね よ ば て た だ し れ から まで より など だけ しか ほど くらい ぐらい です ます でし でした まし ました ませ ません だった である ない なかっ なかった なく てる ている い いる いた いま ある あっ あった あり する した して しない され さ れる られ られる せる させ この その あの どの これ それ あれ どれ ここ そこ あそこ どこ こと もの とき ため よう そう いつ なに なぜ なん どう どうして どちら どんな だれ みたい ください くれ くだ って とか けど のに ので たい たら なら でも では には とは という なっ なる なり なん いっ いう 何 何だ 誰 的 了 是 在 我 你 他 她 它 们 有 和 吗 嗎 呢 吧 也 都 就 还 還 把 被 给 給 那 这 這 那个 这个 那個 這個 怎么 怎麼 什么 什麼 哪里 哪裡 哪个 哪個 为什么 為什麼 如何 多少 几 幾 与 與 或".split(
    " ",
  ),
);
/**
 * Bigrams of a question's own words, not of the seams between them. The index holds every pair of neighbouring
 * characters, but a pair such as "の設" is rare, says nothing, and takes a slot from a word the reader asked about.
 */
function wordBigrams(text: string) {
  const out: string[] = [],
    single: string[] = [];
  for (const [run] of text
    .normalize("NFKC")
    .matchAll(/[\p{Script=Han}ぁ-んァ-ヶー]+/gu)) {
    if (run.length === 1) {
      if (!functional.has(run) && !/^[ぁ-んー]$/.test(run)) out.push(fold(run));
      continue;
    }
    const parts = words
      ? // A loanword the dictionary cuts in two ("リラン" + "カー") is still one word.
        [...words.segment(run)].reduce<string[]>((a, { segment: w }) => {
          if (a.length && /^[ァ-ヶー]+$/.test(a.at(-1)! + w))
            a[a.length - 1] += w;
          else a.push(w);
          return a;
        }, [])
      : (run.match(/[ァ-ヶー]+|\p{Script=Han}+[ぁ-ん]?|[ぁ-ん]+/gu) ?? []);
    parts.forEach((w, i) => {
      if (functional.has(w) || /^[ぁ-んー]?[っー]?$/.test(w)) return;
      const f = fold(w);
      if (w.length > 1) {
        if (!/^[ぁ-ん]っ$/.test(w)) out.push(...bodyTokens(f));
        return;
      }
      // The index has no single characters inside a run, so a lone one is found with the content next to it, and a
      // Japanese noun such as "絵" also by the pairs it starts.
      if (/\p{Script=Han}/u.test(w)) single.push(f);
      for (const [a, b] of [
        [parts[i - 1], w],
        [w, parts[i + 1]],
      ])
        if (a && b && !functional.has(a === w ? b : a))
          // Cut as the index cuts it: some characters, such as the "ヶ" of "一ヶ月", end a run there.
          out.push(...bodyTokens(fold(a).slice(-1) + fold(b).slice(0, 1)));
    });
  }
  return { pairs: out, single };
}
export function queryTerms(q: string) {
  const lang = language(q),
    words =
      fold(q)
        .match(/[a-z0-9]+/g)
        ?.slice(0, 12) ?? [];
  const stop = (x: string) =>
    en.has(x) ||
    (lang === "pt" && pt.has(x)) ||
    /^[ぁ-ん的了是在我你有和吗呢]+$/.test(x);
  // Particles between two noun phrases should not create two unmatched boundary bigrams.
  const lexical =
    lang === "ja"
      ? q.replace(/(?<=[一-龥])[をのはがでへとに](?=[一-龥])/g, " ")
      : q;
  const dense = lang === "ja" || lang === "zh";
  const latin = dense
    ? bodyTokens(
        q.normalize("NFKC").replace(/[\p{Script=Han}ぁ-んァ-ヶー]+/gu, " "),
        lang,
      )
    : [];
  const { pairs: own, single } = dense
    ? wordBigrams(q)
    : { pairs: [], single: [] };
  const all = unique(dense ? [...latin, ...own] : bodyTokens(lexical, lang)),
    clean = dense
      ? unique([...latin.filter((x) => !stop(x)), ...own])
      : all.filter((x) => !stop(x));
  const names = unique(
    [
      ...identifiers(q),
      ...(q.match(/[ァ-ヶー]{2,}|[\p{Script=Han}]{2,8}/gu) ?? []),
      ...[1, 2, 3].flatMap((n) =>
        words
          .slice(n - 1)
          .map((_, i) => words.slice(i, i + n))
          .filter((v) => v.some((x) => !stop(x)))
          .map((v) => v.join(" ")),
      ),
    ].map(normTag),
  ).slice(0, 33);
  return {
    body: (clean.length ? clean : all).slice(0, dense ? 48 : 32),
    /** Words too short for the index, to be found by the terms that start with them. */
    starts: lang === "ja" || own.length < 3 ? unique(single) : [],
    ident: unique(identTokens(identifiers(q))).filter((x) => !stop(x)),
    names,
  };
}
/** The question without the words in `names`. A word that is only partly a name stays. */
export function withoutNames(
  q: string,
  terms: Set<string>,
  names: Set<string>,
) {
  const lang = language(q);
  return q
    .normalize("NFKC")
    .replace(
      /[\p{Script=Latin}\p{N}]+|[\p{Script=Han}ぁ-んァ-ヶー가-힣]+/gu,
      (run) => {
        if (/^[\p{Script=Latin}\p{N}]/u.test(run)) {
          const known = bodyTokens(run, lang).filter((x) => terms.has(x));
          return known.length && known.every((x) => names.has(x)) ? "" : run;
        }
        const f = fold(run);
        if (f.length < 2) return names.has(f) ? "" : run;
        // By code unit, as the pairs of the index are cut.
        const role = f.split("").map(() => 0);
        for (let i = 1; i < f.length; i++) {
          const pair = f.slice(i - 1, i + 1);
          for (const at of names.has(pair) || terms.has(pair) ? [i - 1, i] : [])
            role[at] = names.has(pair) ? role[at] || 1 : 2;
        }
        let at = 0;
        return [...run]
          .filter((ch) =>
            role.slice(at, (at += ch.length)).some((x) => x !== 1),
          )
          .join("");
      },
    )
    .replace(/\s+/g, " ")
    .trim();
}
// The state changes only when the text says it of itself, because a recall leaves historical records out. "The adapter is
// deprecated" and 「旧システムは廃止した」 are facts of today about something else, and have to be found. A heading or a
// list item with such a word sorts what stands below or beside it, as in a changelog, and one at the start of a wrapped
// line belongs to the sentence before it.
const historical = new RegExp(
  [
    /\bhistorical record(?: only\b|\s*[:：])/,
    /\b(?:status|state)\s*[:=][\s*_]*(?:historical|superseded|deprecated|obsolete)\b/,
    /(?<![^\n]\n)^[ \t>]*(?:[*_]{1,3}|[[(])?(?:(?:replaced|superseded|obsoleted) by\b|(?:deprecated|obsolete|superseded|廃止|失効|旧版)(?:済み?)?[\s*_\])!.。]*$)/,
    /\bthis (?:document|page|note|record|decision|guide|proposal|plan|memo|article|adr|rfc|runbook|spec|entry) (?:is|was|has been)(?: now)? (?:deprecated|obsolete|out of date|(?:replaced|superseded|obsoleted) by|no longer (?:active|used|valid|current|in use|maintained))\b/,
    /(?:状態|ステータス)\s*[:：=]\s*(?:廃止|失効|旧版|置き換え済)/,
    /(?:この|本)(?:文書|ドキュメント|ページ|記録|メモ|記事|資料|決定|案|計画|手順書?|ガイド)は[^。\n]{0,30}(?:廃止(?:され(?:た|ました|ている|ています)|済み?(?:です)?)|置き換え(?:られ(?:た|ました|ている|ています)|済み?(?:です)?)|失効(?:した|しました|している|しています)|無効です|古い内容です)\s*(?:[。.\n]|$)/,
    /(?:此|本|该)(?:文档|页面|记录|决定|方案)已(?:弃用|废弃|被取代|被替换)/,
    /\best[ea] (?:documento|página|nota|registro|decisão) (?:foi (?:substitu[ií]d[oa]|descontinuad[oa])|está obsolet[oa])/,
  ]
    .map((x) => x.source)
    .join("|"),
  "im",
);
const undecided =
  /\bopen\s+questions?\b|\bundecided\b|\bunresolved\b|\bnot (?:yet )?decided\b|\bTBD\b|\bdebating\b|\b(?:status|state)\s*[:=]\s*open\b|未決|未定(?!義)|検討中|待定|未决定|em aberto|n[aã]o decidid[oa]/i;
export function lifecycleOf(text: string): Lifecycle {
  if (historical.test(text)) return "historical";
  if (undecided.test(text)) return "open_question";
  return "current";
}
const fields =
  /^[ \t>*-]*(canonical(?:[ _]name)?|title|aliases|alias|also known as|aka|a\.k\.a\.)[ \t]*[:：][ \t]*(.+)$/gim;
const inlineAlias =
  /\((?:also known as|also called|a\.k\.a\.|aka|alias(?:es)?|formerly known as|formerly|previously called|previously|short for|abbrev\.?|also)\s*[:：]?\s+([^()\n]{1,80})\)|,\s*(?:also known as|a\.k\.a\.|also called|also referred to as|formerly known as|previously called)\s+([^,.;()\n]{1,60})|\b(?:renamed from|formerly called|previously named)\s+([^,.;()\n]{1,60}?)\s+(?:to|as)\b/gi;
const subjectBreak =
  /^(.*?)(?:\s*[,;:\u2014：]\s*|\s+-\s+|\s+(?:is|are|was|were|be|been|has|have|had|uses|handles|runs|means|requires|supports|should|must|shall|can|could|will|would|may|might|needs|stores|keeps|prefers|depends|replaces|provides|exposes|returns|sends|writes|reads|tracks|enforces|avoids|defaults|maps|routes|parses|renders|validates|persists|caches|logs|emits|targets|follows|wraps|allows|prevents|blocks|triggers|schedules|processes|manages|controls|loads|saves|builds|deploys|serves|hosts|proxies|forwards|accepts|rejects|checks|fetches|computes|generates|creates|deletes|updates|drops|retries|fails|works|lives|sits|starts|stops|expires|rotates|scales|splits|merges|applies|belongs|relies|points|refers|matches|connects|listens|binds|mounts|exports|imports|inherits|extends|implements|overrides)\b)/i;
const leadingFiller =
  /^(?:(?:the|a|an|our|this|that|these|those|my|your|their|its|all|every|each|we|they|team|always|never|prefer|avoid|use|using|for|in|on|with|when|by|from|switch|switched|migrated|moved|replaced|to)\s+)+/i;
const stopTail = new Set(
  "and or for in on of to with by from as at if is are was were be been has have had do does did".split(
    " ",
  ),
);
/** Extract opening clause label phrases prior to a predicate. */
export function subjectNames(text: string): string[] {
  const first = (
    text
      .split("\n")
      .map((l) => l.trim().replace(/^[-*>#\s]+/, ""))
      .find(Boolean) ?? ""
  )
    .slice(0, 240)
    .replace(/\s+/g, " ");
  if (!first) return [];
  const head = first.replace(leadingFiller, "");
  let clause = (
    head.match(subjectBreak)?.[1] ?? head.split(/[.;!?]/)[0]
  ).trim();
  if (/[\u3040-\u9fff]/.test(head)) {
    const cjk = head
      .split(/[。！？、，]|(?:とは|について|における|[はが])/)[0]
      .trim();
    if (cjk.length >= 2 && cjk.length < clause.length) clause = cjk;
  }
  const stripped = clause
    .replace(/\([^()]{1,80}\)/g, " ")
    .replace(/\[[^\]]{1,24}\]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^["'`「『]+|["'`」』,.;:]+$/g, "")
    .replace(leadingFiller, "")
    .trim();
  const out: string[] = [];
  const ok = (s: string) => {
    const words = s.split(/\s+/).filter(Boolean);
    return (
      s.length >= 2 &&
      s.length <= 64 &&
      !/[[\]]/.test(s) &&
      words.length >= 1 &&
      words.length <= 5 &&
      words.some((w) => w.length >= 2 && !en.has(w.toLowerCase())) &&
      !stopTail.has(words[0].toLowerCase()) &&
      !stopTail.has(words.at(-1)!.toLowerCase())
    );
  };
  if (ok(stripped)) {
    out.push(stripped);
    const ws = stripped.split(/\s+/);
    for (const n of [2, 3])
      for (let i = 0; i + n <= ws.length; i++) {
        const sub = ws.slice(i, i + n).join(" ");
        if (ok(sub)) out.push(sub);
      }
  }
  for (const m of clause.matchAll(/\(([^()\n]{2,40})\)/g)) {
    const inner = m[1]
      .replace(/^(?:also|aka|a\.k\.a\.|alias)\s*[:：]?\s*/i, "")
      .trim();
    if (ok(inner)) out.push(inner);
  }
  for (const id of identifiers(
    first.slice(0, 120).replace(/\[[^\]]{1,24}\]/g, " "),
  ))
    if (ok(id)) out.push(id);
  return unique(out).slice(0, 12);
}
/** Names the text gives itself: field lines near the top, a Markdown heading, and parenthesised aliases. */
export function namesOf(text: string) {
  const head = text.split("\n").slice(0, 12).join("\n");
  const aliases: string[] = [];
  let canonical = "",
    title = "";
  const split = (s: string) =>
    s
      .split(/[,;|、，]+/)
      .map((x) => x.trim().replace(/^["'`「]|["'`」.]$/g, ""));
  for (const m of head.matchAll(fields)) {
    const key = m[1].toLowerCase();
    if (key.startsWith("canonical")) canonical ||= split(m[2])[0];
    else if (key === "title") title ||= m[2].trim();
    else aliases.push(...split(m[2]));
  }
  for (const m of text.slice(0, 4000).matchAll(inlineAlias))
    aliases.push(...split(m[1] ?? m[2] ?? m[3]));
  canonical ||= title || (head.match(/^#{1,6}[ \t]+(.+?)[ \t#]*$/m)?.[1] ?? "");
  const ok = (x: string) =>
    x.length > 1 &&
    x.length <= 80 &&
    x.split(/\s+/).length <= 6 &&
    !hasRedactionLabel(x);
  return {
    canonical: ok(canonical) ? canonical : "",
    aliases: unique(aliases.filter(ok)).slice(0, 8),
  };
}
export function extractRules(text: string, labels: ExtractionLabel[]) {
  const out: string[] = [];
  for (const l of labels) {
    if (
      !l.tag ||
      ["name", "state"].includes(l.key) ||
      (!l.type.endsWith("value") && !l.type.endsWith("values"))
    )
      continue;
    const v = l.values ?? [],
      matches = v.filter((x) =>
        [x.value, ...(x.description?.match(/[\p{L}]{5,}/gu) ?? [])].some((w) =>
          normTag(text).includes(normTag(w)),
        ),
      );
    if (!l.optional && !matches.length && v[0]) matches.push(v[0]);
    for (const x of matches.slice(0, l.type === "value" ? 1 : 8))
      out.push(l.key + ":" + x.value);
  }
  return out;
}
export async function extractLabels(
  model: Generator,
  text: string,
  labels: ExtractionLabel[],
) {
  const properties = Object.fromEntries(
    labels.map((l) => [
      l.key,
      {
        type: "array",
        maxItems: l.type === "value" || l.type === "text" ? 1 : 8,
        items: {
          type: "string",
          ...(l.values?.length ? { enum: l.values.map((x) => x.value) } : {}),
        },
        description: l.description,
      },
    ]),
  );
  const result = await model.json<Record<string, unknown>>(
    boundary,
    quote(text),
    {
      schema: {
        type: "object",
        properties,
        required: labels.map((l) => l.key),
        additionalProperties: false,
      },
      maxTokens: 512,
      temperature: 0.1,
      timeoutMs: 25000,
    },
  );
  const tags: string[] = [];
  for (const l of labels) {
    const a = result[l.key];
    if (!l.tag || !Array.isArray(a)) continue;
    for (const v of a)
      if (
        typeof v === "string" &&
        v.length <= 100 &&
        !hasRedactionLabel(v) &&
        (l.values
          ? l.values.some((x) => x.value === v)
          : normTag(text).includes(normTag(v)))
      )
        tags.push(l.key + ":" + v);
  }
  return tags;
}
