import { requestIn } from "../sessions";
import { bodyTokens, fold, identifiers, unique } from "../text";

interface Part {
  id: number;
  score: number;
  ln_e?: number | null;
  rule: string | null;
  m: {
    scope_key: string;
    source_ref: string | null;
    body: string;
    proposed_by: string | null;
  };
}

/** Count a contiguous expression once, even if the index found a dozen
 * overlapping pairs in it. A single kanji can qualify a noun ("前の仕事").
 * Kana-only grammatical fragments and bare counters are weak evidence. */
function anchors(query: string, docs: number, df: (s: string) => number) {
  const spans =
    query
      .normalize("NFKC")
      .match(
        /[\p{Script=Han}]{2,}|[ァ-ヶー]{2,}|[a-zA-Z][a-zA-Z0-9]+|\p{Script=Han}の[\p{Script=Han}]{2,}/gu,
      ) ?? [];
  return unique(spans.map((s) => fold(s.replace(/^(?:[私僕俺]の|何)/u, ""))))
    .filter((s) => s.length >= 2)
    .slice(0, 24)
    .map((text) => {
      // Use the rarest indexed pair as a proxy. Cap the length bonus and
      // retain a small weight for common words that qualify a rarer name.
      const freq = Math.min(docs / 4, ...bodyTokens(text).map(df));
      const weight =
        Math.log((docs + 1) / (freq + 1)) *
        Math.sqrt(Math.min(4, text.length) / 2);
      return { text, weight };
    });
}

function mentions(text: string) {
  const words = new Set(text.match(/[a-z0-9]+/g));
  return (term: string) =>
    /^[a-z0-9]+$/.test(term) ? words.has(term) : text.includes(term);
}

/** Refine an offline Japanese session search within a single scope. Only
 * already visible, active session chunks enter. Conversation context may
 * help rank a passage, but cannot supply the subject of a new admission. */
export function conversationEvidence(
  query: string,
  items: Part[],
  docs: number,
  df: (s: string) => number,
) {
  const added = new Set<number>();
  const words = anchors(query, docs, df);
  if (!words.length) return added;
  const total = words.reduce((n, x) => n + x.weight, 0);
  const askAssistant =
    /あなた|アシスタント|教えてくれ|提案してくれ|勧めてくれ|おすすめしてくれ/u.test(
      query,
    );
  const personalQuestion =
    !askAssistant &&
    /(?:私|わたし|僕|ぼく|俺|自分)(?:の|は|が|も|たち)/u.test(query);
  const groups = new Map<string, Set<string>>();
  const speakers = new Map<string, Set<string>>();
  const named = new Set(identifiers(query).map(fold));
  const missing = new Set(named);
  const prior = new Set<string>();
  const rows = items.map((x) => {
    const key = JSON.stringify([x.m.source_ref, x.m.proposed_by]);
    const body = mentions(fold(x.m.body));
    const own = /^user: /i.test(x.m.body)
      ? mentions(fold(requestIn(x.m.body).slice(6)))
      : () => false;
    const match = words.filter((w) => body(w.text));
    const quoted = match.filter((w) => own(w.text));
    // A hypothetical example in a reply is not a report of the user's experience.
    if (
      personalQuestion &&
      !quoted.length &&
      x.rule === "R2" &&
      /(?:^|\n)assistant: [\s\S]*(?:例えば|たとえば|一例|例として|かもしれません)/u.test(
        x.m.body,
      )
    )
      x.rule = null;
    for (const w of quoted) {
      const hits = speakers.get(w.text) ?? new Set<string>();
      hits.add(key);
      speakers.set(w.text, hits);
    }
    if (x.rule) {
      prior.add(key);
      for (const name of missing) if (body(name)) missing.delete(name);
    }
    let group = groups.get(key);
    if (!group) groups.set(key, (group = new Set()));
    for (const w of match) group.add(w.text);
    return { x, key, match, own, body, quoted, corroborated: false };
  });

  const best = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const { x, key, match } = row;
    const group = groups.get(key)!;
    const salience = match.reduce((n, w) => n + w.weight, 0);
    const coverage = salience / total;
    const combined =
      words.reduce((n, w) => n + (group.has(w.text) ? w.weight : 0), 0) / total;
    const personal = !askAssistant && row.quoted.length > 0;
    // Keep the original lifecycle and decay penalties. An assistant's long
    // explanation can repeat every noun without saying what its user did.
    const fit = coverage * 0.45 + combined * 0.2 + (personal ? 0.25 : 0);
    x.score *= (0.55 + fit) / 1.45;

    if (prior.has(key) || (!personal && !askAssistant)) continue;
    const substantial =
      coverage >= 0.45 || (coverage >= 0.28 && combined >= 0.7);
    const unlikely =
      (x.ln_e ?? Infinity) <= 0 &&
      (match.length >= 2 || (coverage >= 0.5 && salience >= 3));
    const specific =
      coverage >= 0.8 && salience >= 4 && match.some((w) => named.has(w.text));
    // In a small collection a repeated compound can miss the chance bound
    // even when two conversations independently name exactly the same thing.
    row.corroborated =
      personal &&
      coverage >= 0.8 &&
      (x.ln_e ?? Infinity) <= Math.LN2 &&
      row.quoted.some(
        (w) => w.text.length >= 4 && (speakers.get(w.text)?.size ?? 0) > 1,
      );
    if (!substantial || !(unlikely || specific || row.corroborated)) continue;
    const prev = best.get(key);
    if (!prev || x.score > prev.x.score) best.set(key, row);
  }

  // Only one new quote per conversation. A weaker second hit on the same
  // subject needs a stronger chance bound. Never "complete" a comparison
  // with a quote that only contains one of its named subjects.
  const top = Math.max(...items.map((x) => x.score));
  const choices = [...best.values()].sort((a, b) => b.x.score - a.x.score);
  for (const { x, own, body, corroborated } of choices.slice(0, 4)) {
    if (x.score < 0.6 * top) break;
    if (
      added.size &&
      !corroborated &&
      named.size <= 1 &&
      (x.ln_e ?? Infinity) > -1.5
    )
      continue;
    added.add(x.id);
    for (const name of missing)
      if ((askAssistant ? body : own)(name)) missing.delete(name);
  }
  if (missing.size) added.clear();
  return added;
}

/** Long lists often run out of indexed terms before their last item.
 * Group adjacent nonempty lines without ever turning a heading into a query. */
export function listParts(query: string) {
  if (!query.includes("\n") || query.length < 80) return [];
  const lines = query
    .split(/\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.filter((s) => s.length >= 16).length < 2) return [];
  const parts: string[] = [];
  let part = "";
  const target = Math.max(65, query.length / 4);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      part.length >= target * 0.6 &&
      part.length + line.length > target * 1.25 &&
      parts.length < 2
    ) {
      parts.push(part);
      part = "";
    }
    part += (part ? "\n" : "") + line;
  }
  if (part.length < 24 && parts.length) parts[parts.length - 1] += "\n" + part;
  else if (part) parts.push(part);
  return parts.length > 1 ? parts : [];
}

/** For long lists, prefer a thread that supplies different named details.
 * A second paraphrase of the same part can still be returned as context. */
export function coverRequests<T extends Part & { words: Set<string> }>(
  items: T[],
  terms: string[],
  key: (x: T) => string,
) {
  if (items.length < 2) return;
  const byKey = new Map<
    string,
    { parts: T[]; held: Set<string>; prior: number }
  >();
  const df = new Map<string, number>();
  for (const x of items) {
    const k = key(x);
    let g = byKey.get(k);
    if (!g) byKey.set(k, (g = { parts: [], held: new Set(), prior: 0 }));
    g.parts.push(x);
    g.prior = Math.max(g.prior, x.score);
    for (const w of terms)
      if (x.words.has(w) && !g.held.has(w)) {
        g.held.add(w);
        df.set(w, (df.get(w) ?? 0) + 1);
      }
  }
  const pool = [...byKey.values()];
  const seen = new Set<string>(),
    highest = Math.max(...pool.map((g) => g.prior));
  if (!highest || pool.length < 4) return;
  // Count occurrences once per thread. Repeated turns in one long
  // discussion must not make an uncommon subject seem commonplace.
  const weight = new Map(
    [...df].map(([w, n]) => [w, Math.log((byKey.size + 1) / (n + 1)) ** 2]),
  );
  const gain = (g: (typeof pool)[number]) => {
    let fresh = 0;
    for (const w of g.held) fresh += weight.get(w)! * (seen.has(w) ? 0.1 : 1);
    return fresh * (0.5 + g.prior / highest);
  };
  let best = 0;
  while (pool.length) {
    const gains = pool.map(gain);
    const max = Math.max(...gains);
    if (!best && !max) return;
    best ||= max;
    const g = pool.splice(gains.indexOf(max), 1)[0];
    const factor = max / best;
    for (const x of g.parts) {
      x.score = (x.score + highest * factor) / 2;
      // Keep weak repetitions in the optional context tier. Identity
      // matches and strong reranker decisions retain their own authority.
      if (factor < 0.25 && x.rule === "R2") x.rule = null;
    }
    if (g.parts.some((x) => x.rule)) for (const w of g.held) seen.add(w);
  }
}

/** A long, detailed request can yield many plausible near duplicates.
 * Keep a reranker-only match as context if both its calibrated probability
 * and its fit relative to the best admitted exchange are below one half.
 * If the leading exchange itself lacks a confident model score, protect
 * alternatives with fewer than 0.01 expected accidental lexical matches.
 * Never undo independent matches, or remove a sole answer this way. */
export function demoteWeakReranks(
  items: {
    score: number;
    rule: string | null;
    rerank_logit: number | null;
    ln_e?: number | null;
  }[],
  midpoint: number,
) {
  const best = Math.max(0, ...items.filter((x) => x.rule).map((x) => x.score));
  const confident = items.some(
    (x) =>
      x.rule && x.score === best && (x.rerank_logit ?? -Infinity) >= midpoint,
  );
  for (const x of items)
    if (
      x.rule === "R6" &&
      x.rerank_logit !== null &&
      x.rerank_logit < midpoint &&
      (confident || (x.ln_e ?? Infinity) > Math.log(0.01)) &&
      x.score < best / 2
    )
      x.rule = null;
}
