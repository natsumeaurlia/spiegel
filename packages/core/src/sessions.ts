const DENSE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/gu;
/**
 * Length in Latin characters' worth of model tokens. A Japanese or Chinese character costs about 1.7 times as much, so a
 * limit in plain characters gives those languages chunks a reranker cannot read to the end and a reader pays three times for.
 */
export const weigh = (s: string) =>
  s.length + 0.72 * (s.match(DENSE)?.length ?? 0);
/** What a reader pays for a text: about a token for four Latin characters or for one Japanese or Chinese character. */
export const readerCost = (s: string) =>
  (s.length + ((weigh(s) - s.length) / 0.72) * 3) / 4;
export const readerTokens = (s: string) => Math.ceil(readerCost(s));
/**
 * Preflight a JSON generation against its daily allowance. Count the exact
 * prompt after escaping, the requested schema and a full reply. Reserve one
 * token per dense character and one per three other UTF-16 units. Providers
 * have different tokenizers and may add their own template or grammar.
 */
export function generationTokens(
  system: string,
  user: string,
  schema: object,
  maxTokens: number,
) {
  const text = [system, user, JSON.stringify(schema)].join("\n");
  const dense = text.match(DENSE)?.length ?? 0;
  return Math.ceil((text.length + 2 * dense) / 3) + maxTokens;
}
/** The longest prefix that weighs at most `max`, ending after a line or a sentence when one ends in its second half. */
function prefix(s: string, max: number) {
  if (weigh(s) <= max) return s.length;
  let weight = 0,
    end = 0;
  for (const ch of s) {
    weight += weigh(ch);
    if (weight > max && end) break;
    end += ch.length;
  }
  const head = s.slice(0, end),
    line = head.lastIndexOf("\n") + 1;
  if (line > end / 2) return line;
  let sentence = 0;
  for (const m of head.matchAll(/[。．！？]+[」』）]?|[.!?]+["')\]]?\s+/gu))
    sentence = m.index + m[0].length;
  return sentence > end / 2 ? sentence : end;
}
/** `s` cut to at most `max` in weight, on a line or sentence where possible. */
export const clipWeight = (s: string, max: number) =>
  s.slice(0, prefix(s, max));
export function pieces(text: string, max: number) {
  const out: string[] = [];
  for (let rest = text; rest;) {
    const end = prefix(rest, max);
    out.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return out;
}
const PERSON = "user|human|ユーザー|用户|使用者",
  MODEL = "assistant|ai|アシスタント|助手",
  LABEL = `${PERSON}|${MODEL}|system|tool|developer`;
const isPerson = new RegExp(`^(?:${PERSON})$`, "i"),
  isModel = new RegExp(`^(?:${MODEL})$`, "i");
// Text a client writes under the user's name is not a request that opens a new exchange.
const scaffold =
  /^\s*(?:<[a-z][\w-]*[\s>]|\[Request interrupted|Caveat:|# AGENTS\.md|This session is being continued)/;
export type ExchangePart = "whole" | "ask" | "work" | "answer";
export interface ExchangeTurn {
  /** Position in the session; the exchange a turn opens takes this number. */
  seq: number;
  role: string;
  /** What is stored, label included. */
  text: string;
  /** What was said, without the label. Defaults to `text` with a leading label removed. */
  said?: string;
  /** A request that may not be shown. It has no text here, but the replies after it answer it and not the one before. */
  unseen?: boolean;
}
export interface ExchangeUnit {
  text: string;
  startSeq: number;
  endSeq: number;
  /** Which piece of a turn too long for one unit, and whether more follow. */
  piece: number;
  partial: boolean;
  exchange: number;
  part: ExchangePart;
}
const saidIn = (t: ExchangeTurn) =>
  (
    t.said ?? t.text.replace(new RegExp(`^(?:${LABEL})\\s*[:：]\\s*`, "i"), "")
  ).trim();
/** A person's own request: it opens an exchange that lasts until the next one. */
export const opensExchange = (t: ExchangeTurn) =>
  !!t.unseen ||
  (isPerson.test(t.role) && !!saidIn(t) && !scaffold.test(saidIn(t)));
/** The exchange the turn after these belongs to, unless it opens one itself. */
export const exchangeAfter = (turns: ExchangeTurn[], open: number | null) =>
  turns.reduce(
    (a, t) => (opensExchange(t) || (a === null && t.text.trim()) ? t.seq : a),
    open,
  );
/**
 * Units of a conversation that follow its exchanges. Short exchanges in a row share a unit. A long one stands alone and
 * keeps the request, the work and the last reply apart, so a hit on any of them can be shown with the request it served
 * and what came of it.
 */
export function splitExchanges(
  turns: ExchangeTurn[],
  {
    max = 1200,
    open,
    join = "\n",
    unfinished = false,
  }: {
    max?: number;
    open?: number | null;
    join?: string;
    /** The last exchange may go on in a later call, which can only find its request if that has a unit of its own. */
    unfinished?: boolean;
  } = {},
): ExchangeUnit[] {
  const out: ExchangeUnit[] = [];
  const groups: { id: number; asked: boolean; turns: ExchangeTurn[] }[] = [];
  for (const t of turns) {
    if (t.unseen) {
      groups.push({ id: t.seq, asked: false, turns: [] });
      continue;
    }
    if (!t.text.trim()) continue;
    const opens = opensExchange(t);
    if (opens || !groups.length)
      groups.push({
        id: opens ? t.seq : (open ?? t.seq),
        asked: opens,
        turns: [],
      });
    groups.at(-1)!.turns.push(t);
  }
  for (const g of groups) {
    const push = (list: ExchangeTurn[], part: ExchangePart) => {
      if (list.length)
        out.push({
          text: list.map((t) => t.text).join(join),
          startSeq: list[0].seq,
          endSeq: list.at(-1)!.seq,
          piece: 0,
          partial: false,
          exchange: g.id,
          part,
        });
    };
    const total = g.turns.reduce((a, t) => a + weigh(t.text) + join.length, 0);
    if (g.asked && total <= max) {
      // A quick back-and-forth says little on its own, so short exchanges in a row share one unit.
      const before = out.at(-1);
      if (
        before?.part === "whole" &&
        !(unfinished && g === groups.at(-1)) &&
        weigh(before.text) + total <= max * 0.75
      ) {
        before.text += join + g.turns.map((t) => t.text).join(join);
        before.endSeq = g.turns.at(-1)!.seq;
      } else push(g.turns, "whole");
      continue;
    }
    const last = g.turns.findLastIndex(
      (t) => isModel.test(t.role) && saidIn(t),
    );
    let pack: ExchangeTurn[] = [],
      size = 0;
    const flush = () => {
      push(pack, "work");
      pack = [];
      size = 0;
    };
    for (const [i, t] of g.turns.entries()) {
      const own: ExchangePart | null =
          i === 0 && g.asked ? "ask" : i === last ? "answer" : null,
        w = weigh(t.text) + join.length;
      if (own || w > max || size + w > max) flush();
      if (own || w > max) {
        const cut = pieces(t.text, max).filter((x) => x.trim());
        for (const [piece, text] of cut.entries())
          out.push({
            text,
            startSeq: t.seq,
            endSeq: t.seq,
            piece,
            partial: piece < cut.length - 1,
            exchange: g.id,
            part: own ?? "work",
          });
        continue;
      }
      pack.push(t);
      size += w;
    }
    flush();
  }
  return out;
}
/** Where a transcript changes speaker: a role label, or a name that opens at least three lines of a chat between a few people. */
function speakerLines(text: string) {
  const seen = new Map<string, number>();
  for (const m of text.matchAll(
    /^([^\s:：#*>|`/\\[\](){}"'<=-][^:：\n#*>|`/\\[\](){}"'<=]{0,23})[:：]\s*\S/gmu,
  ))
    seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
  const all = [...seen.values()].reduce((a, b) => a + b, 0),
    known = new RegExp(`^(?:${LABEL})$`, "i"),
    names = [...seen].filter(([n, k]) => k >= 3 && !known.test(n)),
    lines = text.split("\n").filter((l) => l.trim()).length;
  const chat =
    names.length >= 2 &&
    names.length <= 12 &&
    ![...seen.keys()].some((n) => known.test(n)) &&
    names.reduce((a, [, k]) => a + k, 0) >= Math.max(all * 0.8, lines * 0.4);
  const quoted = names.map(([n]) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return {
    chat,
    split: new RegExp(
      `(?=^(?:${chat ? quoted.join("|") : LABEL})\\s*[:：])`,
      chat ? "gmu" : "gimu",
    ),
    label: new RegExp(
      `^(${chat ? quoted.join("|") : LABEL})\\s*[:：]`,
      chat ? "u" : "iu",
    ),
  };
}
const TURN_IN_JSON = /"(?:speaker|role|author)"\s*:\s*"([^"\\\n]{1,40})"/g;
const TURN_IN_BRACKETS = new RegExp(`^\\[(${LABEL})\\]`, "gimu");
/**
 * Who speaks in a text, in the order they first speak, at most eight. Empty for anything that is not a conversation. A
 * piece of a long chat names a person once or twice, so a name counts here where a JSON turn or a role label shows it.
 */
export function speakersIn(text: string) {
  const { label } = speakerLines(text),
    lines = new RegExp(label.source, label.flags.replace("g", "") + "gm"),
    found = [
      ...text.matchAll(lines),
      ...text.matchAll(TURN_IN_BRACKETS),
      ...text.matchAll(TURN_IN_JSON),
    ].sort((a, b) => a.index - b.index);
  const out: string[] = [];
  for (const [, name] of found) {
    if (out.length >= 8) break;
    const n = new RegExp(`^(?:${LABEL})$`, "i").test(name)
      ? name.toLowerCase()
      : name;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}
/** The turns of a stored transcript, or null when the text is not a conversation with a person's requests in it. */
export function transcriptTurns(text: string): ExchangeTurn[] | null {
  const { split, label } = speakerLines(text);
  const turns = text.split(split).map((t, seq) => ({
    seq,
    role: label.exec(t)?.[1] ?? "",
    text: t,
  }));
  return turns.some(opensExchange) && turns.some((t) => isModel.test(t.role))
    ? turns
    : null;
}
/** Whether a text is a conversation between people or with a model, whatever its source says. */
export const isTalk = (text: string) =>
  speakerLines(text).chat || transcriptTurns(text) !== null;
/** The person's own words at the head of a chunk that opens an exchange. */
export const requestIn = (body: string) =>
  body.split(new RegExp(`\\n(?=(?:${LABEL})\\s*[:：]|\\[tool: )`, "iu"))[0];
/** Split a transcript at speaker changes, then pack complete turns before falling back to fixed spans. */
export function splitSession(text: string, chars = 1200) {
  if (!Number.isInteger(chars) || chars < 2) throw Error("INVALID_INPUT");
  const parts: string[] = [];
  let pending = "";
  for (const turn of text.split(speakerLines(text).split)) {
    if (pending && weigh(pending) + weigh(turn) > chars) {
      parts.push(pending);
      pending = "";
    }
    const cut = pieces(turn, chars);
    if (cut.length > 1 && pending) {
      parts.push(pending);
      pending = "";
    }
    parts.push(...cut.slice(0, -1));
    pending += cut.at(-1) ?? "";
  }
  if (pending) parts.push(pending);
  return parts;
}
/**
 * The cuts `chunk: "auto"` made before exchanges were recorded. A document stored then keeps them, or sending it again
 * would store it twice.
 */
export function splitAsBefore(text: string, chars = 1200) {
  if (text.length <= chars) return [text];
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
/** Prefer a section or paragraph, then a sentence or a word. Keep every
 * character exactly once, including line endings and surrogate pairs. */
export function splitSections(text: string) {
  const chunks: string[] = [],
    cap = 800;
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + cap);
    if (end < text.length) {
      const part = text.slice(start, end);
      for (const boundary of [
        /\r?\n(?=#{1,6}\s)|\r?\n\r?\n/g,
        /[。！？]\s*|[.!?]\s+|\r?\n/g,
        /\s/g,
      ]) {
        const last = [...part.matchAll(boundary)].at(-1);
        if (last && last.index + last[0].length >= cap * 0.55) {
          end = start + last.index + last[0].length;
          break;
        }
      }
      if (
        /[\uD800-\uDBFF]/.test(text[end - 1]) ||
        (text[end - 1] === "\r" && text[end] === "\n")
      )
        end--;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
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
