import { fold, isJapanese, queryTerms } from "../text";
import { excerptWindows, safeSpan } from "./ranking";
import { quotedText } from "../policy";
import { datedPhrases } from "../dating";

/** Ask for evidence first so the model checks each source before writing the answer. */
export const answerSchema = {
  type: "object",
  properties: {
    quotes: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "integer" }, text: { type: "string" } },
        required: ["id", "text"],
        additionalProperties: false,
      },
    },
    answer: { type: "string" },
    answerable: { type: "boolean" },
  },
  required: ["quotes", "answer", "answerable"],
  additionalProperties: false,
};

export function answerPrompt(question: string) {
  return isJapanese(question)
    ? '会話の user は質問者です。質問そのものは証拠になりません。次の順で JSON を返します。まず quotes に、答えの根拠となる記録の番号を整数の id、原文の短い引用を text として入れます。次に answer に、引用から分かる答えを日本語で簡潔に書き、根拠ごとに [m番号] を添えます。最後に、質問に答える情報が資料にあれば answerable を true にします。尋ねられていない詳細は不要です。記録の相対日は発言日 (said)、質問の相対日は質問日 (As of) を基準に計算します。同じ対象の累計や状態が変わったら、指定時点までの最新の明言を使います。比較や合計は全対象を確認します。別の人や物、仮定、アシスタントの例を本人の事実として扱わず、前提が違う場合や答えが不足する場合は answerable を false、answer を "" にします。'
    : 'Use only the records. The question is not evidence. Distinguish the user’s account from assistant examples and suggestions. Output JSON in this order. First, in quotes, for each record used copy a short verbatim excerpt into text and the integer from its [m<number>] into id. Then in answer reply briefly in the question’s language, citing each source as [m<number>]. Resolve relative dates from the day the record was written (said) or the question date (as of), as appropriate. For a comparison or total verify all operands. Last, set answerable to true only if the people, items, dates and relationships match and all parts are supported. For a wrong premise or missing facts set answerable to false and answer to "".';
}

/** Calendar arithmetic alongside the quote. Do not make the dates part
 * of the evidence itself or interpret an event date as a statement date. */
export function calendarHints(
  text: string,
  written: string,
  asOf: string,
  weekStart?: 0 | 1,
) {
  return datedPhrases(text, written, weekStart)
    .slice(0, 4)
    .map(({ text, from, to }) => {
      if (to) return text + "=" + from + ".." + to;
      const days = (Date.parse(asOf) - Date.parse(from)) / 86400000;
      const gap =
        Number.isInteger(days) && days > 0
          ? " (" + days + "d before As of)"
          : "";
      return text + "=" + from + gap;
    })
    .join(", ");
}

const normalize = (s: string) =>
  s.normalize("NFKC").trim().replace(/\s+/gu, " ");

/** Work on scrubbed text. Keep the role at the start of a transcript. A
 * long standalone note may instead put the answer well past its preamble. */
export function recordExcerpt(
  text: string,
  query: string,
  chars: number,
  session: boolean,
) {
  const clean = quotedText(text);
  if (clean.length <= chars) return clean;
  const span = safeSpan(clean, 0, chars);
  if (
    session ||
    chars < 120 ||
    /^(?:user|human|assistant|system|tool|developer|ai|ユーザー|アシスタント|用户|助手)\s*[:：]/imu.test(
      clean,
    ) ||
    fold(clean).length !== clean.length
  )
    return clean.slice(...span);
  const { body, ident } = queryTerms(query);
  const units = [...new Set([...ident, ...body])]
    .filter((x) => x.length >= 2)
    .slice(0, 48);
  // Compare contiguous excerpts, so even across a sentence boundary a
  // verified quotation cannot splice together two unrelated passages.
  const [window] = excerptWindows(clean, units, { chars });
  return clean.slice(...window);
}

/** Validate each quoted passage under its own ID. If the model supplied
 * structured citations but no inline markers, render the verified IDs once
 * at the end. Never repair an incorrect or truncated inline citation. A
 * quote establishes provenance, not the correctness of an inference. */
export function citedAnswer(
  answer: unknown,
  input: unknown,
  excerpts: ReadonlyMap<number, string>,
): { text: string; ids: number[] } | null {
  if (
    typeof answer !== "string" ||
    !Array.isArray(input) ||
    !input.length ||
    input.length > 64
  )
    return null;
  const raw = answer.trim();
  const withoutCitations = raw.replace(/\[m[1-9]\d*\]/gu, "");
  if (
    !/[\p{L}\p{N}]/u.test(withoutCitations) ||
    /[\[［]\s*m\s*(?:\d|[<番号])/iu.test(withoutCitations)
  )
    return null;
  const verified = new Set<number>();
  for (const item of input) {
    if (
      !item ||
      !Number.isSafeInteger(item.id) ||
      typeof item.text !== "string" ||
      item.text.length > 1200
    )
      return null;
    const excerpt = excerpts.get(item.id);
    const text = normalize(item.text);
    // Some structured decoders repeat the XML escapes in the prompt.
    const plain = text
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
    if (
      !excerpt ||
      !/[\p{L}\p{N}]/u.test(plain) ||
      !(normalize(excerpt).includes(text) || normalize(excerpt).includes(plain))
    )
      return null;
    verified.add(item.id);
  }
  const citations = (s: string) =>
    [...s.matchAll(/\[m(\d+)\]/gu)].map((m) => Number(m[1]));
  const all = citations(raw);
  if (!all.length) {
    const ids = [...verified];
    const text = raw + " " + ids.map((id) => "[m" + id + "]").join(" ");
    return text.length <= 4000 ? { text, ids } : null;
  }
  if (!all.every((id) => verified.has(id))) return null;
  const text = raw.slice(...safeSpan(raw, 0, 4000));
  const ids = citations(text);
  return ids.length ? { text, ids } : null;
}
