import type {
  PrivacyPolicy,
  PrivacyTerms,
  QueryFacet,
  QueryReport,
  QueryShape,
  RecallPlan,
} from "../types.ts";
import { queryTerms, unique } from "../text.ts";
import { parseTimeIntent } from "../time.ts";

export const MAX_LONG_QUERY_CHARS = 16_384;

const CJK_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

export function estimateQueryTokens(text: string): number {
  let tokens = 0;
  for (const ch of text) {
    tokens += CJK_SCRIPT_RE.test(ch) ? 0.6 : 0.35;
  }
  return Math.max(0, Math.ceil(tokens - 1e-9));
}

function clipUtf16Safe(text: string, maxChars: number): [string, number] {
  if (text.length <= maxChars) return [text, 0];
  let end = maxChars;
  if (
    end > 0 &&
    end < text.length &&
    text.charCodeAt(end - 1) >= 0xd800 &&
    text.charCodeAt(end - 1) <= 0xdbff
  ) {
    end--;
  }
  return [text.slice(0, end), text.length - end];
}

const TIMELINE_RE =
  /\b(?:timeline|chronolog(?:y|ical)|over time|history of|progression|sequence of events|when did .* change)\b|時系列|順番|経緯|推移|変遷|いつから|いつ変わ|时间线|按时间|演变|历程/i;
const SET_RE =
  /\b(?:list all|every|summarize all|all of|compare all|which ones|what are the)\b|一覧|すべて|全部|まとめ|列挙|どれが|所有|全部列出|汇总|哪些/i;
const STANDING_RE =
  /\b(?:always follow|standing rules?|preferences?|conventions?|guidelines?|policies|default rule|how should i)\b|常に|いつも|規則|ルール|好み|方針|規約|いつも通り|偏好|规则|规范|约定/i;
const INFER_RE =
  /\b(?:why did|what caused|should we|would .* work|can we infer|is it safe to|recommend)\b|なぜ|どうして|原因|推論|べきか|でしょうか|安全か|为什么|原因是什么|是否应该|可以推断/i;

export function detectQueryShape(query: string, hint?: QueryShape): QueryShape {
  if (hint) return hint;
  if (TIMELINE_RE.test(query)) return "timeline";
  if (STANDING_RE.test(query)) return "standing";
  if (SET_RE.test(query)) return "set";
  if (INFER_RE.test(query)) return "infer";
  return "point";
}

const PATH_RE =
  /(?:^|[\s([{"'`])((?:\.{0,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,10}|[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|py|go|rs|sql|json|yaml|yml|md|toml))/g;
const ERROR_SIG_RE =
  /(?:\b[A-Z][A-Za-z0-9]*(?:Error|Exception|Fault)\b[^\n]{0,160}|\b(?:SQLITE_[A-Z_]+|D1_ERROR|ERR_[A-Z0-9_]+|E[A-Z]{3,})\b[^\n]{0,120})/g;
const QUOTE_RE = /["“「『]([^"”」』]{2,120})["”」』]/g;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?Z?)?\b/g;

function normalizeErrorSignature(sig: string): string {
  return sig
    .replace(/\b0x[0-9a-fA-F]+\b/g, "0x#")
    .replace(/\b[0-9a-fA-F]{8,}\b/g, "#")
    .replace(/\b\d+\b/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?:\r?\n+|(?<=[.!?。！？])\s+)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function tokenSet(text: string): Set<string> {
  const qt = queryTerms(text);
  return new Set([...qt.ident, ...qt.body]);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter || 1);
}

function maskQuerySpans(
  raw: string,
  privacy: PrivacyPolicy | undefined,
  terms: PrivacyTerms | null,
): {
  safe: string;
  masked: { kind: string; count: number }[];
  dictFailed: boolean;
} {
  if (!privacy || !terms) {
    return {
      safe: "",
      masked: [],
      dictFailed: true,
    };
  }
  const counts = new Map<string, number>();
  const bump = (kind: string, n = 1) => {
    if (n <= 0) return;
    counts.set(kind, (counts.get(kind) ?? 0) + n);
  };
  const sentences = splitSentences(raw);
  const parts = sentences.length ? sentences : [raw];
  const out: string[] = [];

  for (const seg of parts) {
    const res = privacy.redact(seg, terms);
    if (res.state === "clean") {
      out.push(seg);
      continue;
    }
    if (res.state === "redacted") {
      for (const f of res.findings) bump(f.rule || "secret");
      out.push(res.text);
      continue;
    }
    // Span-level masking: redact each whitespace/punctuation chunk so one private number never holds the whole query.
    const tokens = seg.split(/(\s+|[,;:|/()[\]{}]+)/);
    const cleanedTokens: string[] = [];
    for (const tok of tokens) {
      if (!tok || /^(\s+|[,;:|/()[\]{}]+)$/.test(tok)) {
        cleanedTokens.push(tok);
        continue;
      }
      const tr = privacy.redact(tok, terms);
      if (tr.state === "clean") {
        cleanedTokens.push(tok);
      } else if (tr.state === "redacted") {
        for (const f of tr.findings) bump(f.rule || "secret");
        cleanedTokens.push(tr.text);
      } else {
        const hasDigit = /\d/.test(tok);
        bump(hasDigit ? "number" : "private_span");
        cleanedTokens.push(hasDigit ? "[MASKED_NUMBER]" : "[MASKED]");
      }
    }
    out.push(cleanedTokens.join(""));
  }

  return {
    safe: out.join(" ").replace(/\s+/g, " ").trim(),
    masked: [...counts.entries()].map(([kind, count]) => ({ kind, count })),
    dictFailed: false,
  };
}

function stripMaskPlaceholders(text: string): string {
  return text
    .replace(
      /\[(?:MASKED(?:_NUMBER)?|電話番号|個人番号|カード番号|メール|住所|IP|秘密値|確認待ち|ユーザー)\]/g,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function clipToTokens(text: string, maxTokens: number): string {
  if (estimateQueryTokens(text) <= maxTokens) return text;
  let used = 0;
  let idx = 0;
  for (const ch of text) {
    const cost = CJK_SCRIPT_RE.test(ch) ? 0.6 : 0.35;
    if (used + cost > maxTokens) break;
    used += cost;
    idx += ch.length;
  }
  return text.slice(0, idx).trim();
}

export interface CompileOptions {
  privacy?: PrivacyPolicy;
  terms?: PrivacyTerms | null;
  referenceTime?: number;
  timeZone?: string;
  shape?: QueryShape;
  facets?: string[];
  names?: string[];
  asOf?: number | null;
  includeSuperseded?: boolean;
  longQuery?: boolean;
  df?: (unit: string) => number;
  totalDocs?: number;
}

/**
 * Stage 1 (Compile): clips to 16 KB, applies span-level privacy masking, extracts structural clues,
 * splits into content/source facets, and classifies query shape deterministically.
 */
export function compile(
  rawQuery: string,
  opts: CompileOptions = {},
): RecallPlan {
  const maxChars = MAX_LONG_QUERY_CHARS;
  const [clipped, dropped_chars] = clipUtf16Safe(rawQuery, maxChars);
  const tz = opts.timeZone ?? "UTC";
  const refTime = opts.referenceTime ?? Date.now();

  let safe = clipped.trim();
  let masked: { kind: string; count: number }[] = [];
  let held = false;
  let holdReason: RecallPlan["holdReason"];

  if (opts.privacy) {
    if (!opts.terms) {
      safe = "";
      held = true;
      holdReason = "dictionary_unavailable";
    } else if (opts.longQuery || clipped.length > 400) {
      const m = maskQuerySpans(clipped, opts.privacy, opts.terms);
      safe = m.safe;
      masked = m.masked;
      if (m.dictFailed) {
        held = true;
        holdReason = "dictionary_unavailable";
      }
    } else {
      const res = opts.privacy.redact(clipped, opts.terms);
      if (res.state === "held") {
        const m = maskQuerySpans(clipped, opts.privacy, opts.terms);
        safe = m.safe;
        masked = m.masked;
      } else {
        safe = res.text;
        const counts = new Map<string, number>();
        for (const f of res.findings) {
          counts.set(
            f.rule || "secret",
            (counts.get(f.rule || "secret") ?? 0) + 1,
          );
        }
        masked = [...counts.entries()].map(([kind, count]) => ({
          kind,
          count,
        }));
      }
    }
  }

  const clueText = stripMaskPlaceholders(safe);
  const intent = parseTimeIntent(clueText || "", refTime, tz);
  const qt = queryTerms(intent.cleanedQuery || clueText);

  const paths = unique(
    [...clueText.matchAll(PATH_RE)].map((m) => m[1].replace(/[.,;:!?]+$/, "")),
  ).slice(0, 8);
  const errorSignatures = unique(
    [...clueText.matchAll(ERROR_SIG_RE)].map((m) =>
      normalizeErrorSignature(m[0]),
    ),
  ).slice(0, 6);
  const quotes = unique(
    [...clueText.matchAll(QUOTE_RE)].map((m) => m[1].trim()),
  ).slice(0, 6);
  const dates = unique([...clueText.matchAll(DATE_RE)].map((m) => m[0])).slice(
    0,
    6,
  );
  const names = unique([
    ...(opts.names ?? []),
    ...qt.names.filter((n) => n && n.length <= 110),
  ]).slice(0, 16);
  const identifiers = unique([...qt.ident]).slice(0, 16);

  const sentences = splitSentences(clueText);
  const question =
    [...sentences].reverse().find((s) => /[?？]/.test(s)) ??
    sentences.at(-1) ??
    clueText;

  if (
    !held &&
    opts.privacy &&
    !identifiers.length &&
    !qt.body.length &&
    !paths.length &&
    !names.length &&
    !errorSignatures.length
  ) {
    held = true;
    holdReason = "no_clues";
  }

  const shape = detectQueryShape(clueText, opts.shape);
  const history =
    intent.history ||
    opts.asOf != null ||
    intent.asOf != null ||
    !!opts.includeSuperseded;

  const totalDocs = Math.max(10, opts.totalDocs ?? 100);
  const unitIdf = (u: string) => {
    if (!opts.df) return 1;
    return Math.log((totalDocs + 1) / (Math.min(totalDocs, opts.df(u)) + 0.5));
  };

  let contentFacets: QueryFacet[] = [];
  if (opts.facets && opts.facets.length) {
    contentFacets = opts.facets
      .map((f) => f.trim())
      .filter(Boolean)
      .slice(0, 6)
      .map((text, idx) => {
        const ft = queryTerms(text);
        return {
          id: idx,
          text,
          units: unique([...ft.ident, ...ft.body]),
          kind: "content" as const,
        };
      });
  } else if (clipped.length > 400 && sentences.length > 1) {
    // Long query: rank sentences by Σ idf(u) / sqrt(len), deduplicate by Jaccard, pick up to 3 content facets.
    const scored = sentences.map((s) => {
      const toks = tokenSet(s);
      let sum = 0;
      for (const u of toks) sum += unitIdf(u);
      const score = sum / Math.sqrt(Math.max(1, s.length));
      return { text: s, toks, score };
    });
    scored.sort((a, b) => b.score - a.score);
    const chosen: { text: string; toks: Set<string> }[] = [];
    for (const cand of scored) {
      if (chosen.length >= 3) break;
      if (!cand.toks.size) continue;
      if (chosen.some((c) => jaccard(c.toks, cand.toks) > 0.65)) continue;
      chosen.push(cand);
    }
    if (!chosen.length && question) {
      chosen.push({ text: question, toks: tokenSet(question) });
    }
    contentFacets = chosen.map((c, idx) => ({
      id: idx,
      text: c.text,
      units: [...c.toks],
      kind: "content" as const,
    }));
  } else {
    const clauses = clueText
      .split(/[,\n;；。、!?！？]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 1)
      .slice(0, 6);
    if (clauses.length > 1) {
      contentFacets = clauses
        .map((text, idx) => {
          const ft = queryTerms(text);
          return {
            id: idx,
            text,
            units: unique([...ft.ident, ...ft.body]),
            kind: "content" as const,
          };
        })
        .filter((f) => f.units.length > 0);
    }
    if (!contentFacets.length) {
      contentFacets = [
        {
          id: 0,
          text: clueText,
          units: unique([...qt.ident, ...qt.body]),
          kind: "content" as const,
        },
      ];
    }
  }

  const sourceFacets: QueryFacet[] = [];
  if (paths.length) {
    sourceFacets.push({
      id: contentFacets.length,
      text: paths.join(" "),
      units: unique(
        paths.flatMap((p) => [...queryTerms(p).ident, ...queryTerms(p).body]),
      ),
      kind: "source",
    });
  }
  if (dates.length && sourceFacets.length < 2) {
    sourceFacets.push({
      id: contentFacets.length + sourceFacets.length,
      text: dates.join(" "),
      units: dates,
      kind: "source",
    });
  }
  const facets = [
    ...contentFacets.slice(0, 6),
    ...sourceFacets.slice(0, 2),
  ].map((f, i) => ({ ...f, id: i }));

  const compactParts = unique([
    ...errorSignatures,
    ...paths,
    ...identifiers,
    ...quotes,
    ...contentFacets.map((f) => f.text),
  ]).filter(Boolean);
  const embedText = clipToTokens(
    (compactParts.join(" | ") || clueText).trim(),
    256,
  );
  const rerankText = clipToTokens(
    (question || contentFacets[0]?.text || clueText).trim(),
    96,
  );

  const report: QueryReport = {
    masked,
    dropped_chars,
    identifiers,
    paths,
    error_signatures: errorSignatures,
    embed_text_tokens: estimateQueryTokens(embedText),
    rerank_text_tokens: estimateQueryTokens(rerankText),
  };

  return {
    safe,
    held,
    ...(holdReason ? { holdReason } : {}),
    facets,
    shape,
    history,
    asOf: opts.asOf ?? intent.asOf ?? null,
    ...(intent.window
      ? { time: { from: intent.window.from, to: intent.window.to, tz } }
      : {}),
    names,
    identifiers,
    paths,
    errorSignatures,
    quotes,
    dates,
    question,
    embedText,
    rerankText,
    report,
  };
}

/**
 * Splits source-identifying clauses from content clauses (enabled only when `sourceSplit` is ON).
 * Falls back to blending split and unsplit ranks when remaining IDF share < 0.3 or top-2 sources are close.
 */
export function detectSourceClauses(
  clauses: readonly string[],
  matchSourceHits: (clause: string) => {
    matchedSources: number;
    sigma: number;
    topGap: number;
  },
  idfOfClause: (clause: string) => number = (c) => Math.max(1, c.length),
): {
  sourceClauses: string[];
  contentClauses: string[];
  blendWithFull: boolean;
} {
  const sourceClauses: string[] = [];
  const contentClauses: string[] = [];
  let sourceIdf = 0;
  let contentIdf = 0;
  let minGap = Infinity;

  for (const clause of clauses.slice(0, 8)) {
    const res = matchSourceHits(clause);
    const weight = idfOfClause(clause);
    if (res.sigma >= 0.5 && res.matchedSources > 0 && res.matchedSources <= 3) {
      sourceClauses.push(clause);
      sourceIdf += weight;
      minGap = Math.min(minGap, res.topGap);
    } else {
      contentClauses.push(clause);
      contentIdf += weight;
    }
  }
  const totalIdf = sourceIdf + contentIdf;
  const remainingShare = totalIdf > 0 ? contentIdf / totalIdf : 0;
  const blendWithFull =
    !contentClauses.length ||
    !sourceClauses.length ||
    remainingShare < 0.3 ||
    minGap < 0.15;
  return { sourceClauses, contentClauses, blendWithFull };
}
