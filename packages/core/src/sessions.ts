/** Split a transcript at speaker changes, then pack complete turns before falling back to fixed spans. */
export function splitSession(text: string, chars = 1200) {
  if (!Number.isInteger(chars) || chars < 2) throw Error("INVALID_INPUT");
  const parts: string[] = [];
  let pending = "";
  for (const turn of text.split(
    /(?=^(?:user|assistant|system|tool|developer|ユーザー|アシスタント|用户|助手)\s*[:：])/gimu,
  )) {
    if (pending.length + turn.length > chars && pending) {
      parts.push(pending);
      pending = "";
    }
    let at = 0;
    while (turn.length - at > chars) {
      const cut = turn.lastIndexOf("\n", at + chars - 1);
      let end = cut > at + chars / 2 ? cut + 1 : at + chars;
      if (/[\uD800-\uDBFF]/.test(turn[end - 1])) end--;
      parts.push(turn.slice(at, end));
      at = end;
    }
    pending += turn.slice(at);
  }
  if (pending) parts.push(pending);
  return parts;
}
export function balancedPool<T>(
  items: T[],
  kind: (value: T) => string,
  limit: number,
) {
  const groups = new Map<string, T[]>();
  for (const x of items) {
    const k = kind(x);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(x);
  }
  const chosen = new Set<T>();
  for (
    let i = 0;
    i < items.length && chosen.size < Math.min(limit, items.length);
    i++
  ) {
    let count = 0;
    for (const a of groups.values())
      if (i < a.length && chosen.size < limit) {
        chosen.add(a[i]);
        count++;
      }
    if (!count) break;
  }
  return items.filter((x) => chosen.has(x));
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toc = /^(?:table of contents|contents|toc|index|目次|索引)$/i;
const useful = (s?: string) =>
  s && !toc.test(s.replace(/^\[|[\]:：\s]+$/g, "")) ? s : undefined;
const heading = (line: string) =>
  useful(/^#{1,6}\s+(.+?)[\s#]*$/.exec(line.trim())?.[1]);
const clip = (s: string, n: number) =>
  s.length <= n ? s : s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
const clipTail = (s: string, n: number) =>
  s.length <= n ? s : s.slice(-n).replace(/^[\uDC00-\uDFFF]/, "");
function compact(parts: (string | null | undefined)[]) {
  const seen = new Set<string>();
  const kept = parts.flatMap((p) =>
    (p ?? "").split(" | ").flatMap((part) => {
      const s = part.replace(/\s+/g, " ").trim();
      if (!s || seen.has(s.toLowerCase())) return [];
      seen.add(s.toLowerCase());
      return [s];
    }),
  );
  return clip(kept.join(" | "), 320) || null;
}
/** Title, opening heading or party line, source name and date that place a chunk in its document. */
export function extractContextHeader(
  body: string,
  title?: string,
  sourceRef?: string | null,
  mentionedAt?: number | null,
) {
  const lines = body.split("\n", 40).map((l) => l.trim());
  const parties = lines.find(
    (l) =>
      /^between\s.+\sand\s/i.test(l) ||
      /以下「甲」.*以下「乙」/.test(l) ||
      (/^\[[^\]]{3,}\]$/.test(l) && useful(l)),
  );
  const stem = sourceRef
    ?.split(/[\\/]/)
    .pop()
    ?.replace(/[?#].*$/, "")
    .replace(/\.\w{1,5}$/, "");
  return compact([
    title,
    lines.map(heading).find(Boolean),
    parties ? clip(parties, 160) : undefined,
    stem && /\p{L}/u.test(stem) && !uuid.test(stem) ? stem : null,
    mentionedAt != null && Math.abs(mentionedAt) <= 8.64e15
      ? new Date(mentionedAt).toISOString().slice(0, 10)
      : null,
  ]);
}
/** Each chunk keeps its document's header and the nearest heading above where it starts. */
export function chunkHeaders(parts: string[], header: string | null) {
  let section: string | undefined;
  return parts.map((part) => {
    const out = compact([header, section]);
    for (const line of part.split("\n")) section = heading(line) ?? section;
    return out;
  });
}
export function frameTurn(current: string, previous?: string, next?: string) {
  return [
    previous ? clipTail(previous, 160) : undefined,
    current,
    next ? clip(next, 160) : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}
