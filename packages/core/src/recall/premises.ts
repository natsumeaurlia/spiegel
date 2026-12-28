import { fold, isJapanese } from "../text";
import type { RecalledMemory } from "../types";

type Source = Pick<
  RecalledMemory,
  | "body"
  | "title"
  | "aliases"
  | "canonical_name"
  | "injection_warning"
  | "evidence"
>;

const compact = (s: string) => fold(s).replace(/[\s・]+/gu, "");
const relatives = [
  ["父", "父親", "お父さん", "父さん", "パパ"],
  ["母", "母親", "お母さん", "母さん", "ママ"],
  ["祖父", "おじいさん", "お爺さん", "おじいちゃん"],
  ["祖母", "おばあさん", "お婆さん", "おばあちゃん"],
  ["叔父", "伯父", "おじさん"],
  ["叔母", "伯母", "おばさん"],
  ["兄", "兄さん", "お兄さん", "兄貴"],
  ["姉", "姉さん", "お姉さん"],
  ["弟"],
  ["妹"],
  ["甥", "甥っ子"],
  ["姪", "姪っ子"],
].map((group) => group.map(fold));
const kin = new RegExp(
  relatives
    .flat()
    .sort((a, b) => b.length - a.length)
    .join("|"),
  "gu",
);
// Mixed compounds can be translated in parts. Only treat simple noun
// pairs as literal anchors, without guessing a split inside a compound.
const simple = /^(?:[\p{Script=Han}]+|[ァ-ヶー]+|[a-z][a-z\d]*)$/iu;
const paired = /それぞれ|比較|合計|差額|違い|両方|どちら|どっち|合わせ|比べ/u;
const unit =
  /(?<![\d.])(\d{1,9}(?:\.\d{1,6})?)\s{0,3}(ミリリットル|リットル|キログラム|センチメートル|ミリメートル|キロメートル|[kcm]m|kg|ml|[gmt]b|l)(?![a-z])/giu;
const units: Record<string, string> = {
  ミリリットル: "ml",
  リットル: "l",
  キログラム: "kg",
  センチメートル: "cm",
  ミリメートル: "mm",
  キロメートル: "km",
};
const canonicalUnit = (s: string) => units[s] ?? s.toLowerCase();

// The same participant and action can appear with a different object. Require
// an actual competing phrase, not just the absence of a literal noun. Match
// within a field so a title and the next record cannot form a phrase.
function competingObjects(
  q: string,
  raw: string,
  data: string,
  gaps: Set<string>,
) {
  const frame =
    /([\p{Script=Han}ァ-ヶー]{2,12}[とでにはが])([\p{Script=Han}ァ-ヶー]{2,20})(を[\p{Script=Hiragana}\p{Script=Han}]{2})/gu;
  const wanted = [...q.matchAll(frame)].filter(
    ([, , noun]) =>
      !/何|誰|どの|如何/u.test(noun) && !data.includes(compact(noun)),
  );
  if (!wanted.length) return;
  for (const [, actor, other, verb] of raw.matchAll(frame)) {
    for (const [, prefix, noun, suffix] of wanted)
      if (
        actor === prefix &&
        suffix === verb &&
        compact(other) !== compact(noun)
      )
        gaps.add(noun);
  }
}

/** Report explicit premises missing from the quoted records. A hit about a
 * different person or model is still useful context. This check can veto a
 * synthesis, never promote a match or prove that a claim is true. */
export function missingPremises(query: string, sources: Source[]): string[] {
  if (!sources.length || query.length > 256 || !isJapanese(query)) return [];
  const q = query.normalize("NFKC");
  const bodies = sources
    .filter((m) => !m.injection_warning && m.evidence !== "context")
    .flatMap((m) => [m.title, m.canonical_name ?? "", ...m.aliases, m.body]);
  const raw = bodies.join("\n|\n").normalize("NFKC");
  const data = compact(raw);
  const gaps = new Set<string>();
  const check = (s: string) => {
    if (!data.includes(compact(s))) gaps.add(s);
  };
  for (const [, literal] of q.matchAll(/[「『]([^「」『』\n]{2,40})[」』]/gu))
    if (!/[?？。]|いつ|何|誰|どこ|どの/u.test(literal)) check(literal);
  const codes = (s: string) =>
    [...s.matchAll(/\b[a-z][a-z0-9_.-]{0,20}\d[a-z0-9-]*\b/giu)].map((m) =>
      fold(m[0]),
    );
  const wanted = codes(q);
  if (wanted.length) {
    const seen = new Set(codes(raw));
    for (const code of wanted) if (!seen.has(code)) gaps.add(code);
  }
  // A translated passage may have none of the Japanese surface forms.
  if (!/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(raw))
    return [...gaps].slice(0, 8);
  for (const [, name] of q.matchAll(
    /([\p{Script=Han}]{2,5}|[ァ-ヶー]{2,12})(?:さん|くん|様|先生|氏|さま)/gu,
  ))
    check(name);

  competingObjects(q, raw, data, gaps);
  const relations = new Set(data.match(kin));
  const folded = fold(q);
  for (const m of folded.matchAll(kin)) {
    if (m.index && !/[がはのに、をと]/u.test(folded[m.index - 1])) continue;
    if (
      !/^(?:が|に|は|の|と|へ|から|を|や|も)/u.test(
        folded.slice(m.index + m[0].length),
      )
    )
      continue;
    if (
      !relatives.some(
        (r) => r.includes(m[0]) && r.some((word) => relations.has(word)),
      )
    )
      gaps.add(
        q.length === folded.length
          ? q.slice(m.index, m.index + m[0].length)
          : m[0],
      );
  }
  if (paired.test(q)) {
    for (const [, a, b] of q.matchAll(
      /([\p{Script=Han}ァ-ヶーa-z\d]{2,20})と[、 ]*([\p{Script=Han}ァ-ヶーa-z\d]{2,20})(?=の|では|[はがをでに]| )/giu,
    )) {
      // If neither side is literal, both may be paraphrases. Dates can
      // also be implicit in the source timestamps.
      if (!simple.test(a) || !simple.test(b)) continue;
      if (data.includes(compact(a))) check(b);
      else if (data.includes(compact(b))) check(a);
    }
  }
  // A dimension qualifies a particular item. Only flag it if a different
  // dimension in the same units is actually present in the records.
  const dimensions = [...raw.matchAll(unit)];
  for (const match of q.matchAll(unit)) {
    const [label, n, u] = match;
    if (q[match.index + label.length] !== "の") continue;
    const matches = dimensions.filter(
      ([, , v]) => canonicalUnit(v) === canonicalUnit(u),
    );
    if (matches.length && !matches.some(([, v]) => Number(v) === Number(n)))
      gaps.add(label);
  }
  return [...gaps].slice(0, 8);
}
