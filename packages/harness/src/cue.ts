/** An instruction to write or prepare something can hide the words that
 * identify what to look up. Keep the whole prompt for recording. Pick at
 * most one literal subject for a task, only with an explicit work verb.
 * No generated terms, speculative entity resolution, or second request. */
const jp =
  /^(?:では[、\s]*|じゃあ[、\s]*|まず[、\s]*)?(.{3,120}?)(?:(?:の|に関する|についての?|向けの?)\s*(?:案内(?:文|状|メール)?|招待(?:状|メール|文)?|メール|告知(?:文)?|連絡(?:文)?|通知(?:文)?|お知らせ|報告(?:書)?|説明(?:文|資料)?|提案書|概要|要約|資料|議事録|返信(?:文)?|下書き|まとめ|アジェンダ|タスク|チェックリスト)(?:を|の下書きを)?|(?:について|に関して|を))\s*(?:作成し|作っ|書い|まとめ|整理し|用意し|準備し|下書きし|起草し|報告し|確認し|説明し|教え)て(?:\s*(?:ください|下さい|ほしい|欲しい|くれる|もらえる|いただけますか|くれますか|おいて))?[。！!？?]*$/u;
const en =
  /^(?:can you |could you |would you )?(?:please )?(?:draft|write|compose|prepare|make|create|send|put together|update)\s+(?:(?:me |us )?(?:an? |the )?(?:short |quick |brief )?(?:email|message|note|invite|invitation|reminder|report|summary|announcement|memo|brief|outline|checklist|agenda|reply|plan|update|slides)\s+(?:on|about|regarding|for|of)\s+)(?:the )?(.{3,120}?)(?: please)?[.!?]*$/iu;
const simple =
  /^(?:please )?(?:summarize|summarise|review|recap|explain|describe|brief me on)\s+(?:the )?(.{3,120}?)(?: please)?[.!?]*$/iu;

export function taskSubject(prompt: string): string | undefined {
  const text = prompt.trim();
  if (text.length > 256 || /[\n\r。！？!?].|\.\s+\S/u.test(text)) return;
  const topic = (jp.exec(text) ??
    en.exec(text) ??
    simple.exec(text))?.[1]?.trim();
  if (
    !topic ||
    /[、,。；;:「」『』"'<>/\\]|(?:なしで|しない|除いて|ではなく|前の件|それ|あれ|この件|その件|例の)|\b(?:it|this|that|them|those|his|her|everything|except|without|don't|not|unrelated|and|or)\b/iu.test(
      topic,
    )
  )
    return;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(topic)) {
    if (topic.length >= 4) return topic;
  } else if (topic.length >= 5 && /\s|[\d_-]/u.test(topic)) return topic;
}

// A focused query can match a different project that shares a common noun.
// Require the complete subject before injecting a record into a prompt.
export function onSubject(topic: string | undefined, value: unknown): boolean {
  if (!topic) return true;
  if (!value || typeof value !== "object") return false;
  const m = value as {
    text?: unknown;
    body?: unknown;
    title?: unknown;
    statements?: unknown[];
  };
  const fold = (s: string) =>
    s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  const needle = fold(topic);
  if (Array.isArray(m.statements))
    return m.statements.some((x) => onSubject(topic, x));
  if (!needle) return false;
  const word = (c: string | undefined) => !!c && /[a-z0-9_-]/u.test(c);
  return [m.body, m.title, m.text].some((x) => {
    if (typeof x !== "string") return false;
    const s = fold(x);
    for (let at = s.indexOf(needle); at >= 0; at = s.indexOf(needle, at + 1)) {
      if (word(needle[0]) && word(s[at - 1])) continue;
      if (word(needle.at(-1)) && word(s[at + needle.length])) continue;
      return true;
    }
    return false;
  });
}
