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
export function frameTurn(current: string, previous?: string, next?: string) {
  return [previous?.slice(-160), current, next?.slice(0, 160)]
    .filter(Boolean)
    .join("\n");
}
