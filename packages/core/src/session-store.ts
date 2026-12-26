import type {
  Principal,
  PrivacyTerms,
  RetainInput,
  SpiegelDeps,
  SqlDriver,
  SqlFragment,
} from "./types";
import {
  and,
  bounded,
  check,
  ids,
  ms,
  raw,
  read,
  sql,
  stmt,
  write,
} from "./driver";
import { can, internal, keys, narrowed, safeTerms, scrub } from "./policy";
import {
  bodyTokens,
  identTokens,
  identifiers,
  language,
  queryTerms,
  unique,
} from "./text";
import { now, store } from "./store";
import {
  exchangeAfter,
  opensExchange,
  splitExchanges,
  type ExchangePart,
} from "./sessions";
import { readSaid, type Said } from "./said";
import { settingsStatement, unpack, type SettingsRow } from "./settings";
import { fold, redactSourceRef } from "./redact";
import {
  checkNow,
  followSession,
  readThoughts,
  thinkingOf,
  thoughtInput,
  turnNotSuspended,
  type SessionThought,
  type SessionThoughtsResult,
  type ThoughtOutcome,
} from "./session-thoughts";

export interface SessionConfigInput {
  document?: boolean;
  indexToolOutput?: boolean;
  dropSavedTurns?: boolean;
  retentionDays?: number;
  chunking?: "fixed" | "scan";
  title?: string;
  metadata?: Record<string, unknown>;
  /** Tell the agent about relevant memories unasked. Off until a request sets it; any later append can change it. */
  thoughts?: boolean;
}
export interface SessionToolCall {
  id?: string;
  name: string;
  arguments?: string | Record<string, unknown>;
}
export interface SessionMessageInput {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "developer";
  content?: string;
  toolCalls?: SessionToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolOutput?: string;
  createdAt?: number | string;
}
export interface SessionAppendRequest {
  scope: string;
  sessionId: string;
  messages: SessionMessageInput[];
  turnEnd?: boolean;
  /** Request an immediate handoff at the end of this exchange. Never enables a search-only document. */
  handoff?: boolean;
  status?: "proposed";
  /** Applied when the request creates the session. */
  session?: SessionConfigInput;
  /** The highest `seq` of the thoughts the agent was shown. They are not sent again. */
  ackedThought?: number;
  /** Memories the agent already has in front of it, up to 100. No thought is made of them. */
  knownMemories?: number[];
  /** True when nobody would show a thought to the agent now, as for a subagent. It then waits for a later append. */
  holdThoughts?: boolean;
  /** Same as `RecallRequest.audience`, for the thoughts. It does not limit where the turns are stored. */
  audience?: string[];
}
export interface SessionAppendResult {
  sessionId: string;
  scope: string;
  inserted: number;
  skipped: number;
  held: number;
  lastSeq: number;
  flushed: boolean;
  retained: number;
  truncated?: boolean;
  /** Only for a session with `thoughts` on. */
  thoughts?: SessionThought[];
  /** A check of this session started, so a later append or read may bring a thought. */
  checking?: boolean;
}
export interface SessionView {
  id: number;
  sessionId: string;
  scope: string;
  isInternal: boolean;
  title: string;
  documentEnabled: boolean;
  indexToolOutput: boolean;
  dropSavedTurns: boolean;
  retentionDays: number;
  chunking: "fixed" | "scan";
  metadata: Record<string, unknown>;
  lastSeq: number;
  flushedSeq: number;
  pendingTurnEnds: number;
  flushBatch: number;
  lastActivityAt: number;
  createdAt: number;
  thoughts: boolean;
}
export interface SessionTurnView {
  seq: number;
  clientMsgId: string;
  role: string;
  content: string;
  toolCalls: SessionToolCall[];
  toolCallId: string | null;
  toolName: string | null;
  toolOutput: string;
  privacyState: "clean" | "redacted" | "held";
  turnEnd: boolean;
  createdAt: number;
  expiresAt: number | null;
}
export interface SessionGetRequest {
  scope?: string[];
  afterSeq?: number;
  limit?: number;
}
export interface SessionGetResult {
  session: SessionView;
  turns: SessionTurnView[];
  nextAfterSeq: number | null;
}
export interface SessionListRequest {
  /** Same as `RecallRequest.audience`. */
  audience?: string[];
  scope?: string[];
  limit?: number;
  cursor?: string;
}
export interface SessionSearchRequest {
  /** Same as `RecallRequest.audience`. */
  audience?: string[];
  query: string;
  scope?: string[];
  sessionId?: string;
  excludeSessionId?: string;
  role?: SessionMessageInput["role"];
  after?: number | string;
  before?: number | string;
  limit?: number;
  contextTurns?: number;
}
export interface SessionSearchHit {
  sessionId: string;
  scope: string;
  seq: number;
  role: string;
  score: number;
  content: string;
  toolCalls: SessionToolCall[];
  toolName: string | null;
  toolOutput: string;
  createdAt: number;
  context: {
    seq: number;
    role: string;
    content: string;
    toolCalls: SessionToolCall[];
    toolName: string | null;
    createdAt: number;
  }[];
}
export interface SessionSearchResult {
  hits: SessionSearchHit[];
  totalReturned: number;
}
export interface SessionFlushResult {
  sessionId: string;
  scope: string;
  flushedSeq: number;
  chunks: number;
  retained: number;
  droppedTurns: number;
}
export interface SessionsApi {
  append(p: Principal, req: SessionAppendRequest): Promise<SessionAppendResult>;
  list(
    p: Principal,
    req?: SessionListRequest,
  ): Promise<{ items: SessionView[]; nextCursor: string | null }>;
  get(
    p: Principal,
    sessionId: string,
    opts?: SessionGetRequest,
  ): Promise<SessionGetResult | null>;
  /** With `matches`, only so many of the best matches in the index are looked at, whoever they belong to. */
  search(
    p: Principal,
    req: SessionSearchRequest,
    opts?: { matches?: number },
  ): Promise<SessionSearchResult>;
  flush(
    p: Principal,
    sessionId: string,
    opts?: {
      scope?: string[];
      force?: boolean;
      status?: "proposed";
      maxChunks?: number;
      d1Budget?: number;
    },
  ): Promise<SessionFlushResult>;
  remove(
    p: Principal,
    sessionId: string,
    opts?: { scope?: string[] },
  ): Promise<{ removed: number; memories?: number }>;
  /** The thoughts that wait for an acknowledgement, after taking one. */
  thoughts(
    p: Principal,
    sessionId: string,
    opts?: { scope?: string[]; ackedThought?: number; audience?: string[] },
  ): Promise<SessionThoughtsResult | null>;
  /** Checks a session for a thought now. Hosts with `waitUntil` need not call it: an append starts the check. */
  think(
    p: Principal,
    sessionId: string,
    opts?: { scope?: string[]; audience?: string[] },
  ): Promise<ThoughtOutcome>;
}
export interface SessionScanTurn {
  role: string;
  text: string;
  createdAt: number;
}
export interface SessionChunk {
  text: string;
  start: number;
  end: number;
}

interface SessionRow {
  id: number;
  scope_key: string;
  session_id: string;
  is_internal: number;
  owner_ref: string | null;
  title: string;
  document_enabled: number;
  index_tool_output: number;
  drop_saved_turns: number;
  retention_days: number;
  chunking: "fixed" | "scan";
  metadata_json: string;
  last_seq: number;
  flushed_seq: number;
  pending_turn_ends: number;
  flush_batch: number;
  last_activity_at: number;
  created_at: number;
  thinking?: number | null;
}
interface TurnRow {
  session_pk: number;
  seq: number;
  client_msg_id: string;
  role: string;
  content: string;
  tool_calls_json: string;
  tool_call_id: string | null;
  tool_name: string | null;
  tool_output: string;
  privacy_state: SessionTurnView["privacyState"];
  turn_end: number;
  created_at: number;
  expires_at: number | null;
}

const ID = /^[a-zA-Z0-9._:@-]{1,128}$/;
const validId = (s: unknown): s is string =>
  typeof s === "string" && s !== "." && s !== ".." && ID.test(s);
const ROLES = ["user", "assistant", "system", "tool", "developer"];
const TARGETS = [
  "path",
  "file_path",
  "filePath",
  "file",
  "url",
  "uri",
  "command",
  "cmd",
  "query",
  "q",
  "pattern",
];
const FLUSH_TURNS = 500;
// Keeps one flush to a few dozen retain calls, so a cron run stays inside the per-invocation query budget.
const FLUSH_CHARS = 16000;
const CUE =
  /^(?:#{1,6}\s|(?:new|next|another|different)\s+(?:task|topic|question|issue)\b|(?:next|task)\s*:|moving on\b|switching (?:to|gears)\b|別の(?:タスク|話|件|質問)|次に|次は|新しい(?:タスク|話題)|話は変わ|ところで|另外|下一个|新任务)/i;
const put = (name: string, s: SqlFragment) => stmt(name, s, "write");
const shown = raw("t.privacy_state IN ('clean','redacted')");
const clip = (s: string, n: number) =>
  s.length <= n ? s : s.slice(0, /[\uD800-\uDBFF]/.test(s[n - 1]) ? n - 1 : n);
function cut(text: string, max: number) {
  const nl = text.lastIndexOf("\n", max - 1);
  const end = nl > max / 2 ? nl + 1 : max;
  return /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}
/** `bodyTokens` reads 16,000 characters. A long tool output often says what went wrong after them. */
const tokens = (text: string) => {
  const lang = language(text),
    rest: string[] = [];
  for (let at = 16000; at < text.length; at += 16000)
    rest.push(...bodyTokens(text.slice(at - 1, at + 16000), lang));
  return [
    ...identTokens(identifiers(text)),
    ...bodyTokens(text, lang),
    ...rest,
  ].join(" ");
};
const scopeOf = (scope?: string[]) => {
  check(
    scope === undefined ||
      (Array.isArray(scope) &&
        scope.length <= 100 &&
        scope.every((x) => typeof x === "string")),
  );
  return scope;
};

/** Packs turns into task-sized chunks: a long pause, a user turn that opens a new task, or the size limit starts the next one. */
export function splitSessionScan(
  turns: SessionScanTurn[],
  opts: { maxChars?: number; gapMs?: number } = {},
): SessionChunk[] {
  const max = opts.maxChars ?? 4000,
    gap = opts.gapMs ?? 30 * 60 * 1000;
  check(Number.isInteger(max) && max >= 2 && gap > 0);
  const out: SessionChunk[] = [];
  let cur: SessionChunk | undefined,
    count = 0,
    seen = new Set<string>();
  for (const t of turns) {
    const body = t.text.replace(/^[a-z]+:\s*/, "");
    const words = queryTerms(body).body.filter((w) => w.length > 1);
    // Short replies such as "ok, do it" carry too few words to show a change of topic.
    const shift =
      t.role === "user" &&
      (CUE.test(body.trimStart()) ||
        (count >= 2 &&
          words.length >= 3 &&
          words.filter((w) => seen.has(w)).length / words.length < 0.15));
    if (
      cur &&
      (shift ||
        t.createdAt - cur.end >= gap ||
        cur.text.length + 1 + t.text.length > max)
    ) {
      out.push(cur);
      cur = undefined;
    }
    if (!cur) {
      cur = { text: "", start: t.createdAt, end: t.createdAt };
      count = 0;
      seen = new Set();
    }
    let rest = t.text;
    while (rest.length > max) {
      const end = cut(rest, max);
      out.push({
        text: rest.slice(0, end),
        start: t.createdAt,
        end: t.createdAt,
      });
      rest = rest.slice(end);
    }
    cur.text += (cur.text ? "\n" : "") + rest;
    cur.end = t.createdAt;
    count++;
    for (const w of bodyTokens(body)) seen.add(w);
  }
  if (cur?.text) out.push(cur);
  return out;
}

/** Values keyed by these names are credentials regardless of shape. */
const SECRET_KEY =
  /pass(?:word|wd|phrase|code)?$|^pwd$|secret|token$|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|(?:set[_-]?)?cookie|パスワード|暗証番号/i;
const hasControl = (s: string) =>
  [...s].some((ch) => {
    const c = ch.charCodeAt(0);
    return c < 0x20 || (c >= 0x7f && c <= 0x9f);
  });
const SESSION_MAX_RAW = 200_000;
const SESSION_MAX_STORED = 20_000;
const OMITTED = "\n[… 途中を省略 …]\n";
const clipEnd = (s: string, max: number) => {
  if (max >= s.length) return s.length;
  const code = s.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
};
const clipStart = (s: string, start: number) => {
  if (start <= 0) return 0;
  const code = s.charCodeAt(start);
  return start < s.length && code >= 0xdc00 && code <= 0xdfff
    ? start + 1
    : start;
};
function trimHeadTail(
  headScrubbed: string,
  tailScrubbed: string,
  headMax = 12_000,
  tailMax = 6_000,
) {
  let headPart = headScrubbed;
  if (headPart.length > headMax) {
    const nl = headPart.lastIndexOf("\n", headMax);
    const minCut = Math.floor(headMax * 0.67);
    headPart = headPart.slice(
      0,
      nl >= minCut ? nl : clipEnd(headPart, headMax),
    );
  }
  let tailPart = tailScrubbed;
  if (tailPart.length > tailMax) {
    const rawStart = tailPart.length - tailMax;
    const nl = tailPart.indexOf("\n", rawStart);
    const maxStart = rawStart + Math.floor(tailMax * 0.33);
    tailPart = tailPart.slice(
      nl >= 0 && nl <= maxStart ? nl + 1 : clipStart(tailPart, rawStart),
    );
  }
  return headPart + OMITTED + tailPart;
}
/** A text as parts of at most 18,000 characters that end with a line where they can. */
function pieces(text: string) {
  if (text.length <= SESSION_MAX_STORED) return [text];
  const out: string[] = [];
  let from = 0;
  while (text.length - from > SESSION_MAX_STORED) {
    const nl = text.lastIndexOf("\n", from + 17_999),
      to = nl >= from + 9000 ? nl + 1 : clipEnd(text, from + 18_000);
    out.push(text.slice(from, to));
    from = to;
  }
  out.push(text.slice(from));
  return out;
}
const toolCalls = (json: string) => JSON.parse(json) as SessionToolCall[];
function target(args: unknown) {
  let a = args;
  if (typeof a === "string")
    try {
      a = JSON.parse(a);
    } catch {
      return "";
    }
  if (!a || typeof a !== "object") return "";
  const v = TARGETS.map((k) => (a as Record<string, unknown>)[k]).find(
    (x) =>
      typeof x === "string" ||
      typeof x === "number" ||
      (Array.isArray(x) && x.every((y) => typeof y === "string")),
  );
  if (v === undefined) return "";
  const s = (Array.isArray(v) ? v.join(" ") : String(v))
    .replace(/\s+/g, " ")
    .trim();
  return s ? " " + clip(s, 120) : "";
}
/** A tool's result never reaches memory text; the call becomes one line. A tool turn's content is its result. */
function render(t: Pick<TurnRow, "role" | "content" | "tool_calls_json">) {
  // A line inside a turn that looks like the start of another speaker's turn moves in by one space.
  const content = t.content.replace(
    /^(?=(?:user|assistant|system|tool|developer|ユーザー|アシスタント|用户|助手)\s*[:：])/gimu,
    " ",
  );
  const lines =
    t.role !== "tool" && content.trim() ? [t.role + ": " + content] : [];
  for (const c of toolCalls(t.tool_calls_json))
    lines.push(`[tool: ${c.name}${target(c.arguments)}]`);
  return lines.join("\n");
}
const parseMeta = (json: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    /* Corrupted metadata falls back to an empty object. */
  }
  return {};
};
const sessionView = (s: SessionRow): SessionView => ({
  id: s.id,
  sessionId: s.session_id,
  scope: s.scope_key,
  isInternal: !!s.is_internal,
  title: s.title,
  documentEnabled: !!s.document_enabled,
  indexToolOutput: !!s.index_tool_output,
  dropSavedTurns: !!s.drop_saved_turns,
  retentionDays: s.retention_days,
  chunking: s.chunking,
  metadata: parseMeta(s.metadata_json),
  lastSeq: s.last_seq,
  flushedSeq: s.flushed_seq,
  pendingTurnEnds: s.pending_turn_ends,
  flushBatch: s.flush_batch,
  lastActivityAt: s.last_activity_at,
  createdAt: s.created_at,
  thoughts: s.thinking === 1,
});
const turnView = (t: TurnRow): SessionTurnView => ({
  seq: t.seq,
  clientMsgId: t.client_msg_id,
  role: t.role,
  content: t.content,
  toolCalls: toolCalls(t.tool_calls_json),
  toolCallId: t.tool_call_id,
  toolName: t.tool_name,
  toolOutput: t.tool_output,
  privacyState: t.privacy_state,
  turnEnd: !!t.turn_end,
  createdAt: t.created_at,
  expiresAt: t.expires_at,
});
function access(d: SpiegelDeps, p: Principal, scope?: string[], alias = "s") {
  const a = raw(alias);
  return and(
    d.scope.readable(p, alias),
    sql`${a}.scope_key IN ${ids(keys(p).filter((k) => !scope || scope.includes(k)))}`,
    p.kind === "agent" ? sql`${a}.is_internal=0` : raw("1"),
    sql`NOT EXISTS(SELECT 1 FROM sp_principals u WHERE u.ref IN (${p.ref},${a}.owner_ref) AND u.state='suspended')`,
  );
}
function configOf(c: SessionConfigInput = {}) {
  const flag = (v: unknown, fallback: boolean) => {
    check(v === undefined || typeof v === "boolean");
    return +(v ?? fallback);
  };
  check(
    !!c &&
      typeof c === "object" &&
      (c.retentionDays === undefined ||
        (Number.isInteger(c.retentionDays) &&
          c.retentionDays >= 0 &&
          c.retentionDays <= 36500)) &&
      (c.chunking === undefined || ["fixed", "scan"].includes(c.chunking)) &&
      (c.title === undefined ||
        (typeof c.title === "string" && c.title.length <= 200)) &&
      (c.metadata === undefined ||
        (!!c.metadata &&
          typeof c.metadata === "object" &&
          !Array.isArray(c.metadata))),
  );
  const metadataObj = c.metadata ?? {};
  const metadata = JSON.stringify(metadataObj);
  check(metadata.length <= 4000);
  return {
    document: flag(c.document, true),
    index: flag(c.indexToolOutput, true),
    thoughts: flag(c.thoughts, false),
    drop: flag(c.dropSavedTurns, false),
    retention: c.retentionDays ?? 0,
    chunking: c.chunking ?? "fixed",
    title: c.title ?? "",
    metadata: metadataObj,
  };
}
function messageOf(m: SessionMessageInput) {
  const text = (v: unknown) => {
    check(
      v === undefined || (typeof v === "string" && v.length <= SESSION_MAX_RAW),
    );
    return (v as string | undefined) ?? "";
  };
  const name = (v: unknown, optional = true) =>
    check(
      (optional && v === undefined) ||
        (typeof v === "string" &&
          v.length > 0 &&
          v.length <= 128 &&
          !hasControl(v)),
    );
  check(!!m && typeof m === "object" && ROLES.includes(m.role));
  name(m.id, false);
  name(m.toolCallId);
  name(m.toolName);
  const calls = m.toolCalls ?? [];
  check(Array.isArray(calls) && calls.length <= 32);
  for (const c of calls) {
    check(!!c && typeof c === "object");
    name(c.name, false);
    name(c.id);
    check(
      c.arguments === undefined ||
        typeof c.arguments === "string" ||
        (!!c.arguments &&
          typeof c.arguments === "object" &&
          !Array.isArray(c.arguments)),
    );
  }
  const json = JSON.stringify(
    calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
  );
  check(json.length <= SESSION_MAX_RAW);
  return {
    id: m.id,
    role: m.role,
    content: text(m.content),
    calls: json,
    callId: m.toolCallId ?? null,
    toolName: m.toolName ?? null,
    output: text(m.toolOutput),
    createdAt: ms(m.createdAt),
  };
}
function matchExpr(q: string) {
  const t = queryTerms(q),
    parts: string[] = [];
  for (const [w, open] of [
    ...unique([...t.ident, ...t.body])
      .slice(0, 24)
      .map((x) => [x, ""] as const),
    ...t.starts.slice(0, 8).map((x) => [x, "*"] as const),
  ]) {
    const next = '"' + w.replaceAll('"', '""') + '"' + open;
    if (parts.join(" OR ").length + next.length + 4 < 512) parts.push(next);
  }
  return parts.join(" OR ");
}

interface FlushTurn extends SessionScanTurn {
  seq: number;
  /** What was said, without the label and the tool lines. */
  said: string;
  forceProposed: boolean;
  unseen?: boolean;
}
interface FlushUnit {
  text: string;
  start: number;
  startSeq: number;
  endSeq: number;
  chunkIdx: number;
  isPartialTurn: boolean;
  forceProposed: boolean;
  exchange?: number;
  part?: ExchangePart;
  /** What the ledgers keep of the user's words, read from whole turns and kept where the unit holds the words. */
  said?: Said;
}

function sliceLongTurn(t: FlushTurn, max: number): FlushUnit[] {
  const parts: string[] = [];
  let rest = t.text;
  while (rest.length > max) {
    const end = cut(rest, max);
    const piece = rest.slice(0, end);
    if (piece.trim()) parts.push(piece);
    rest = rest.slice(end);
  }
  if (rest.trim()) parts.push(rest);
  return parts.map((text, idx) => ({
    text,
    start: t.createdAt,
    startSeq: t.seq,
    endSeq: t.seq,
    chunkIdx: idx,
    isPartialTurn: idx < parts.length - 1,
    forceProposed: t.forceProposed,
  }));
}

/** One unit per short exchange; a longer one keeps its request, its work and its last reply apart. */
function exchangeUnits(
  turns: FlushTurn[],
  open: number | null,
  unfinished: boolean,
): FlushUnit[] {
  return splitExchanges(turns, { open, unfinished }).map((u) => {
    const own = turns.filter(
      (t) => !t.unseen && t.seq >= u.startSeq && t.seq <= u.endSeq,
    );
    return {
      text: u.text,
      start: own[0].createdAt,
      startSeq: u.startSeq,
      endSeq: u.endSeq,
      chunkIdx: u.piece,
      isPartialTurn: u.partial,
      forceProposed: own.some((t) => t.forceProposed),
      exchange: u.exchange,
      part: u.part,
    };
  });
}

function buildFlushUnits(
  turns: FlushTurn[],
  chunking: "fixed" | "scan",
): FlushUnit[] {
  const out: FlushUnit[] = [];
  if (chunking === "scan") {
    const max = 4000,
      gap = 30 * 60 * 1000;
    let cur:
        | {
            text: string;
            start: number;
            end: number;
            startSeq: number;
            endSeq: number;
            forceProposed: boolean;
          }
        | undefined,
      count = 0,
      seen = new Set<string>();
    const pushCur = () => {
      if (cur?.text.trim())
        out.push({
          text: cur.text,
          start: cur.start,
          startSeq: cur.startSeq,
          endSeq: cur.endSeq,
          chunkIdx: 0,
          isPartialTurn: false,
          forceProposed: cur.forceProposed,
        });
      cur = undefined;
      count = 0;
      seen = new Set();
    };
    for (const t of turns) {
      const body = t.text.replace(/^[a-z]+:\s*/, "");
      const words = queryTerms(body).body.filter((w) => w.length > 1);
      const shift =
        t.role === "user" &&
        (CUE.test(body.trimStart()) ||
          (count >= 2 &&
            words.length >= 3 &&
            words.filter((w) => seen.has(w)).length / words.length < 0.15));
      if (
        cur &&
        (shift ||
          t.createdAt - cur.end >= gap ||
          cur.text.length + 1 + t.text.length > max)
      )
        pushCur();
      if (t.text.length > max) {
        out.push(...sliceLongTurn(t, max));
        continue;
      }
      if (!cur)
        cur = {
          text: t.text,
          start: t.createdAt,
          end: t.createdAt,
          startSeq: t.seq,
          endSeq: t.seq,
          forceProposed: t.forceProposed,
        };
      else {
        cur.text += "\n" + t.text;
        cur.end = t.createdAt;
        cur.endSeq = t.seq;
        cur.forceProposed ||= t.forceProposed;
      }
      count++;
      for (const w of bodyTokens(body)) seen.add(w);
    }
    pushCur();
    return out;
  }
  const max = 1200;
  let cur:
    | {
        text: string;
        start: number;
        startSeq: number;
        endSeq: number;
        forceProposed: boolean;
      }
    | undefined;
  const pushCur = () => {
    if (cur?.text.trim())
      out.push({
        text: cur.text,
        start: cur.start,
        startSeq: cur.startSeq,
        endSeq: cur.endSeq,
        chunkIdx: 0,
        isPartialTurn: false,
        forceProposed: cur.forceProposed,
      });
    cur = undefined;
  };
  for (const t of turns) {
    if (cur && cur.text.length + 1 + t.text.length > max) pushCur();
    if (t.text.length > max) {
      out.push(...sliceLongTurn(t, max));
      continue;
    }
    if (!cur)
      cur = {
        text: t.text,
        start: t.createdAt,
        startSeq: t.seq,
        endSeq: t.seq,
        forceProposed: t.forceProposed,
      };
    else {
      cur.text += "\n" + t.text;
      cur.endSeq = t.seq;
      cur.forceProposed ||= t.forceProposed;
    }
  }
  pushCur();
  return out;
}

const FLUSH_LEASE_MS = 30000;

type FlushRow = TurnRow & { force_proposed: number; readable: number };
/** Unflushed rows. One that may not be read, held for privacy or expired, comes without its text. */
const flushRows = (time: number) => {
  const readable = sql`(${shown} AND (t.expires_at IS NULL OR t.expires_at>${time}))`;
  return sql`t.seq,t.role,iif(${readable},t.content,'') content,iif(${readable},t.tool_calls_json,'[]') tool_calls_json,t.tool_call_id,t.tool_name,t.turn_end,t.created_at,${readable} readable,EXISTS(SELECT 1 FROM sp_session_review rv WHERE rv.session_pk=t.session_pk AND rv.seq=t.seq) force_proposed`;
};

const unseenAt = (seq: number): FlushTurn => ({
  seq,
  role: "user",
  text: "",
  said: "",
  createdAt: 0,
  forceProposed: false,
  unseen: true,
});
/**
 * The turns of one batch. A request that cannot be read leaves a mark, and so does a gap where turns were deleted: a reply
 * after it answers the missing request, not the one before it.
 */
function sliceFlushBatch(rows: FlushRow[], maxSeq: number, after: number) {
  const turns: FlushTurn[] = [];
  let size = 0,
    used = 0,
    last = after;
  for (const r of rows) {
    if (used >= FLUSH_TURNS) break;
    if (r.seq > maxSeq) break;
    const text = render(r);
    if (size && size + text.length > FLUSH_CHARS) break;
    if (r.seq > last + 1) turns.push(unseenAt(r.seq - 1));
    last = r.seq;
    used++;
    if (!r.readable && r.role === "user") turns.push(unseenAt(r.seq));
    size += text.length;
    if (text)
      turns.push({
        seq: r.seq,
        role: r.role,
        text,
        // Some clients save what a tool returned under the role of the user.
        said: r.tool_call_id || r.tool_name ? "" : r.content,
        createdAt: r.created_at,
        forceProposed: !!r.force_proposed,
      });
  }
  const upto = batchUpto(rows, used, maxSeq);
  if (upto > last) turns.push(unseenAt(upto));
  // The client says when an exchange is over. Until then its reply may still come, in another flush.
  const request = turns.findLast(opensExchange)?.seq ?? 0,
    ended = rows.slice(0, used).some((r) => !!r.turn_end && r.seq >= request);
  return { turns, used, upto, ended };
}

function batchUpto(
  page: readonly { seq: number }[],
  used: number,
  readEnd: number,
) {
  if (used < page.length) return page[used].seq - 1;
  if (page.length < FLUSH_TURNS) return readEnd;
  return page.at(-1)!.seq;
}

async function flushSession(
  d: SpiegelDeps,
  p: Principal,
  s: SessionRow,
  force = false,
  opts: { maxChunks?: number; d1Budget?: number; status?: "proposed" } = {},
  meta?: { calls: number; worked: boolean },
): Promise<SessionFlushResult> {
  const maxChunks = bounded(opts.maxChunks, 16, 100);
  const d1Budget = opts.d1Budget;
  check(d1Budget === undefined || (Number.isInteger(d1Budget) && d1Budget > 0));
  const result: SessionFlushResult = {
    sessionId: s.session_id,
    scope: s.scope_key,
    flushedSeq: s.flushed_seq,
    chunks: 0,
    retained: 0,
    droppedTurns: 0,
  };
  if ((!s.document_enabled && !force) || s.flushed_seq >= s.last_seq)
    return result;
  if (opts.status === "proposed") {
    const scopeDecision = await d.scope.writable(p, s.scope_key, {
      scope: s.scope_key,
      body: "session",
      status: "proposed",
      source: { type: "session", ref: "session:" + s.session_id },
      ...(d.config?.extract?.enabled !== undefined
        ? { extractFacts: d.config.extract.enabled }
        : {}),
    });
    check(
      scopeDecision.allowed &&
        (scopeDecision.forceScope ?? s.scope_key) === s.scope_key,
      "FORBIDDEN",
    );
  }
  let d1Calls = 0;
  const countedDb: SqlDriver = {
    all: (q, b) => {
      d1Calls++;
      return d.db.all(q, b);
    },
    run: (q, b) => {
      d1Calls++;
      return d.db.run(q, b);
    },
    batch: (ss) => {
      d1Calls++;
      return d.db.batch(ss);
    },
  };
  let cachedTerms: Promise<PrivacyTerms> | undefined;
  const fd: SpiegelDeps = {
    ...d,
    db: d1Budget !== undefined ? countedDb : d.db,
    privacy: {
      ...d.privacy,
      terms: () => {
        if (!cachedTerms) {
          if (d1Budget !== undefined) d1Calls++;
          cachedTerms = d.privacy.terms();
        }
        return cachedTerms;
      },
    },
  };
  if (
    d1Budget !== undefined &&
    d1Budget < (opts.status === "proposed" ? 4 : 3)
  ) {
    if (meta) meta.calls = d1Calls;
    check(opts.status !== "proposed", "CONFLICT");
    return result;
  }
  const lockKey = "session_flush:" + s.id,
    holder = crypto.randomUUID(),
    start = now(d);
  let acquired: { changes: number };
  try {
    acquired = await write(
      fd.db,
      put(
        "session.lock_acquire",
        sql`INSERT INTO sp_queue_locks(name,holder,expires_at) VALUES(${lockKey},${holder},${start + FLUSH_LEASE_MS}) ON CONFLICT(name) DO UPDATE SET holder=excluded.holder,expires_at=excluded.expires_at WHERE expires_at<=${start}`,
      ),
    );
  } catch (e) {
    if (meta) meta.calls = d1Calls;
    throw e;
  }
  if (!acquired.changes) {
    if (meta) meta.calls = d1Calls;
    check(opts.status !== "proposed", "CONFLICT");
    return result;
  }
  try {
    const time = now(d);
    const [
      reloaded,
      progressRes,
      progressReviewRes,
      boundariesRes,
      turnsRes,
      maxSeqRes,
      settingsRes,
      authorsRes,
      openRes,
    ] = await fd.db.batch([
      stmt(
        "session.reload",
        sql`SELECT s.*,EXISTS(SELECT 1 FROM sp_principals u WHERE u.ref=s.owner_ref AND u.state='suspended') owner_suspended,EXISTS(SELECT 1 FROM sp_principals cp WHERE cp.ref=${p.ref} AND cp.state='suspended') caller_suspended FROM sp_sessions s WHERE s.id=${s.id} LIMIT 1`,
      ),
      stmt(
        "session.progress",
        sql`SELECT turn_seq,chunk_index FROM sp_session_progress WHERE session_pk=${s.id} LIMIT 1`,
      ),
      stmt(
        "session.progress_review",
        sql`SELECT 1 ok FROM sp_session_review WHERE session_pk=${s.id} AND seq=0 LIMIT 1`,
      ),
      stmt(
        "session.boundaries",
        sql`SELECT upto_seq FROM sp_session_boundaries WHERE session_pk=${s.id} AND upto_seq>(SELECT flushed_seq FROM sp_sessions WHERE id=${s.id}) AND upto_seq<=(SELECT last_seq FROM sp_sessions WHERE id=${s.id}) ORDER BY upto_seq LIMIT 500`,
      ),
      stmt(
        "session.unflushed",
        sql`SELECT ${flushRows(time)} FROM sp_session_turns t WHERE t.session_pk=${s.id} AND t.seq>(SELECT flushed_seq FROM sp_sessions WHERE id=${s.id}) AND t.seq<=coalesce((SELECT min(b.upto_seq) FROM sp_session_boundaries b WHERE b.session_pk=${s.id} AND b.upto_seq>(SELECT flushed_seq FROM sp_sessions WHERE id=${s.id}) AND b.upto_seq<=(SELECT last_seq FROM sp_sessions WHERE id=${s.id})),(SELECT last_seq FROM sp_sessions WHERE id=${s.id})) ORDER BY t.seq LIMIT ${FLUSH_TURNS}`,
      ),
      stmt(
        "session.max_seq",
        sql`SELECT max(m.source_seq) seq,max(CASE WHEN m.source_seq>=9007199254740991 OR m.source_seq<-9007199254740991 THEN 1 ELSE 0 END) unsafe FROM sp_memories m WHERE m.scope_key=${s.scope_key} AND m.source_ref=${"session:" + s.session_id} AND m.source_ref IS NOT NULL AND EXISTS(SELECT 1 FROM sp_memory_sources ms WHERE ms.memory_id=m.id AND ms.source_type='session' AND ms.source_ref=${"session:" + s.session_id})`,
      ),
      settingsStatement(),
      stmt(
        "session.authors",
        sql`SELECT seq_from,ref,kind,approves FROM sp_session_authors WHERE session_pk=${s.id} ORDER BY seq_from`,
      ),
      // The exchange an earlier flush left open goes on in this one.
      stmt(
        "session.open_exchange",
        sql`SELECT open,by_exchange FROM sp_session_exchange WHERE session_pk=${s.id} LIMIT 1`,
      ),
    ]);
    const fresh = reloaded.rows[0] as
      | (SessionRow & { owner_suspended: number; caller_suspended: number })
      | undefined;
    if (
      !fresh ||
      fresh.owner_suspended ||
      (!fresh.document_enabled && !force) ||
      fresh.flushed_seq >= fresh.last_seq
    )
      return result;
    check(!fresh.caller_suspended, "FORBIDDEN");
    result.flushedSeq = fresh.flushed_seq;
    const progress = progressRes.rows[0] as
      { turn_seq: number; chunk_index: number } | undefined;
    const place = openRes.rows[0] as
        { open: number | null; by_exchange: number } | undefined,
      openExchange = place?.open ?? null;
    const rows = turnsRes.rows as FlushRow[];
    // Held turns and tool results are passed over too, or the session would stay due forever.
    const boundaryList = (boundariesRes.rows as { upto_seq: number }[])
      .map((r) => r.upto_seq)
      .filter((seq) => seq > fresh.flushed_seq && seq <= fresh.last_seq);
    const activeWindow = boundaryList[0];
    const readEnd = activeWindow ?? fresh.last_seq;
    const {
      turns,
      used: consumedRows,
      upto,
      ended,
    } = sliceFlushBatch(rows, readEnd, fresh.flushed_seq);
    type AuthorRow = {
      seq_from: number;
      ref: string;
      kind: Principal["kind"];
      approves: number;
    };
    const authors = authorsRes.rows as AuthorRow[];
    const authorOf = (seq: number) =>
      authors.findLast((a) => a.seq_from <= seq) ?? null;
    // A chunk never mixes writers, or stopping one of them would hide or keep the words of the other.
    const unitsOf = (all: FlushTurn[], ended: boolean) => {
      const runs: { author: AuthorRow | null; turns: FlushTurn[] }[] = [];
      for (const t of all) {
        const author = authorOf(t.seq),
          last = runs.at(-1);
        if (
          last &&
          last.author?.ref === author?.ref &&
          last.author?.kind === author?.kind &&
          last.author?.approves === author?.approves
        )
          last.turns.push(t);
        else runs.push({ author, turns: [t] });
      }
      let open = openExchange;
      return runs.flatMap((r, k) => {
        const units = byExchange
          ? exchangeUnits(r.turns, open, !(ended && k === runs.length - 1))
          : buildFlushUnits(
              r.turns.filter((t) => !t.unseen),
              fresh.chunking,
            );
        open = exchangeAfter(r.turns, open);
        // Only the turns the client saved as the user's; a label inside another turn is text somebody could have written.
        const said = r.turns.flatMap((t) =>
          t.role === "user" && !t.unseen
            ? [{ seq: t.seq, ...readSaid(t.said) }]
            : [],
        );
        return units.map((u) => {
          const own = said.filter(
            (x) => x.seq >= u.startSeq && x.seq <= u.endSeq,
          );
          return {
            ...u,
            author: r.author,
            said: {
              quotes: own.flatMap((x) => x.quotes),
              open: !u.chunkIdx && own.some((x) => x.open),
              values: own.flatMap((x) => x.values),
              topics: own.flatMap((x) => x.topics),
            },
          };
        });
      });
    };
    const activeProgress =
      progress && progress.turn_seq > fresh.flushed_seq ? progress : undefined;
    // A turn half stored before exchanges were recorded keeps the cuts it was started with, or a piece would be lost.
    const byExchange =
      fresh.chunking === "fixed" && !(activeProgress && !place?.by_exchange);
    const allUnits = unitsOf(turns, ended);
    /** Records where the exchange stands once the turns up to `seq` are stored, when `done` holds. */
    const setOpen = (seq: number, done: SqlFragment) =>
      put(
        "session.open_exchange_set",
        sql`INSERT INTO sp_session_exchange(session_pk,open,by_exchange) SELECT ${fresh.id},${exchangeAfter(
          turns.filter((t) => t.seq <= seq),
          openExchange,
        )},${+byExchange} WHERE ${done} ON CONFLICT(session_pk) DO UPDATE SET open=excluded.open,by_exchange=excluded.by_exchange`,
      );
    const units = activeProgress
      ? allUnits.filter(
          (u) =>
            !(
              u.endSeq < activeProgress.turn_seq ||
              (u.startSeq === activeProgress.turn_seq &&
                u.endSeq === activeProgress.turn_seq &&
                u.chunkIdx < activeProgress.chunk_index)
            ),
        )
      : allUnits;
    const flushSettings = unpack(settingsRes.rows[0] as SettingsRow, fd);
    const extractFacts = flushSettings.config.extract?.enabled;
    const memories = store(fd);
    const nextBatch = fresh.flush_batch + 1;
    let curFlushedSeq = fresh.flushed_seq;
    let chunksDone = 0;
    const seqBase = activeProgress ? activeProgress.chunk_index : 0;
    const MAX_SAFE = Number.MAX_SAFE_INTEGER;
    const maxRow = maxSeqRes.rows[0] as
      { seq: number | null; unsafe: number | null } | undefined;
    const prevMaxSeq = maxRow?.seq ?? null;
    const scanEnd =
      rows.length === FLUSH_TURNS
        ? rows.at(-1)!.seq
        : activeWindow !== undefined
          ? Math.max(rows.at(-1)?.seq ?? fresh.flushed_seq, activeWindow)
          : (rows.at(-1)?.seq ?? fresh.flushed_seq);
    const hasMorePages =
      (activeWindow !== undefined || rows.length === FLUSH_TURNS) &&
      scanEnd < fresh.last_seq;
    const hasTrailingRows = consumedRows < rows.length || hasMorePages;
    const needSeq =
      units.length > 0 || (opts.status === "proposed" && hasTrailingRows);
    const allocateSeqRange = (
      prevMax: number | null,
      batchNum: number,
      baseOffset: number,
      count: number,
    ) => {
      const planned = Math.max(1, count);
      let startSeq: number;
      if (prevMax !== null) {
        check(
          Number.isSafeInteger(prevMax) &&
            prevMax < MAX_SAFE &&
            (prevMax < 0 || MAX_SAFE - prevMax >= planned),
          "CONFLICT",
        );
        startSeq = prevMax + 1;
      } else {
        const batchBase = batchNum * 1000;
        check(
          Number.isSafeInteger(batchNum) &&
            Number.isSafeInteger(batchBase) &&
            Number.isSafeInteger(baseOffset) &&
            (batchBase < 0 || MAX_SAFE - batchBase >= baseOffset) &&
            (batchBase + baseOffset < 0 ||
              MAX_SAFE - (batchBase + baseOffset) >= planned - 1),
          "CONFLICT",
        );
        startSeq = batchBase + baseOffset;
      }
      check(
        Number.isSafeInteger(startSeq) &&
          Number.isSafeInteger(startSeq + planned - 1),
        "CONFLICT",
      );
      return startSeq;
    };
    let seqStart = 0;
    if (needSeq) {
      check(!maxRow?.unsafe, "CONFLICT");
      if (units.length > 0)
        seqStart = allocateSeqRange(
          prevMaxSeq,
          fresh.flush_batch,
          seqBase,
          units.length,
        );
    }
    const unitRetainInput = (
      u: (typeof units)[number],
      seq: number,
      status: RetainInput["status"],
    ): RetainInput => ({
      scope: fresh.scope_key,
      body: u.text,
      chunk: "none",
      source: {
        type: "session",
        ref: "session:" + fresh.session_id,
        seq,
      },
      idempotencyKey:
        "session:" +
        fresh.id +
        ":" +
        fresh.scope_key +
        ":" +
        fresh.session_id +
        ":" +
        u.startSeq +
        ":" +
        u.endSeq +
        ":" +
        u.chunkIdx,
      mentionedAt: u.start,
      status,
      extractFacts,
    });
    const ownerActiveGuard =
      fresh.owner_ref !== null
        ? sql`NOT EXISTS(SELECT 1 FROM sp_principals su WHERE su.ref=${fresh.owner_ref} AND su.state='suspended')`
        : raw("1");
    const callerActiveGuard = sql`NOT EXISTS(SELECT 1 FROM sp_principals cp WHERE cp.ref=${p.ref} AND cp.state='suspended')`;
    const leaseGuard = () =>
      sql`EXISTS(SELECT 1 FROM sp_queue_locks sl WHERE sl.name=${lockKey} AND sl.holder=${holder} AND sl.expires_at>${now(fd)})`;
    const sessionActiveGuard = (lg: SqlFragment) =>
      sql`EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.scope_key=${fresh.scope_key} AND sx.is_internal=${fresh.is_internal} AND sx.owner_ref IS ${fresh.owner_ref}) AND (${ownerActiveGuard}) AND (${lg})`;
    if (opts.status === "proposed") {
      if (fresh.scope_key !== s.scope_key) {
        const freshDecision = await d.scope.writable(p, fresh.scope_key, {
          scope: fresh.scope_key,
          body: "session",
          status: "proposed",
          source: { type: "session", ref: "session:" + fresh.session_id },
          extractFacts,
        });
        check(
          freshDecision.allowed &&
            (freshDecision.forceScope ?? fresh.scope_key) === fresh.scope_key,
          "FORBIDDEN",
        );
      }
      for (const [ui, u] of units.entries()) {
        const ud = await d.scope.writable(
          p,
          fresh.scope_key,
          unitRetainInput(u, seqStart + ui, "proposed"),
        );
        check(
          ud.allowed && (ud.forceScope ?? fresh.scope_key) === fresh.scope_key,
          "FORBIDDEN",
        );
      }
      const ceilings: number[] = [];
      let loadedBoundaries = boundaryList;
      let moreBoundaries =
        loadedBoundaries.length === 500 &&
        loadedBoundaries.at(-1)! < fresh.last_seq;
      let boundaryAfter = loadedBoundaries.at(-1) ?? fresh.flushed_seq;
      for (const b of loadedBoundaries)
        if (b > upto && b <= fresh.last_seq) ceilings.push(b);
      while (moreBoundaries) {
        if (d1Budget !== undefined && d1Budget - d1Calls < 3)
          check(false, "CONFLICT");
        const nextBoundaries = await read<{ upto_seq: number }>(
          fd.db,
          stmt(
            "session.boundaries_page",
            sql`SELECT upto_seq FROM sp_session_boundaries WHERE session_pk=${fresh.id} AND upto_seq>${boundaryAfter} AND upto_seq<=${fresh.last_seq} ORDER BY upto_seq LIMIT 500`,
          ),
        );
        if (!nextBoundaries.length) break;
        for (const { upto_seq } of nextBoundaries)
          if (upto_seq > upto && upto_seq <= fresh.last_seq)
            ceilings.push(upto_seq);
        boundaryAfter = nextBoundaries.at(-1)!.upto_seq;
        moreBoundaries =
          nextBoundaries.length === 500 && boundaryAfter < fresh.last_seq;
      }
      if (!ceilings.length || ceilings.at(-1)! < fresh.last_seq)
        ceilings.push(fresh.last_seq);
      let pendingRows = rows.slice(consumedRows);
      let scanAfter = scanEnd;
      let morePages = hasMorePages;
      let simSeq = upto;
      let simMaxSeq = units.length ? seqStart + units.length - 1 : prevMaxSeq;
      let simBatch = fresh.flush_batch + 1;
      for (const ceiling of ceilings) {
        while (simSeq < ceiling) {
          let avail = 0;
          while (
            avail < pendingRows.length &&
            pendingRows[avail].seq <= ceiling
          )
            avail++;
          while (morePages && avail < FLUSH_TURNS && scanAfter < ceiling) {
            // Reserve 3 calls: this page read + review_mark_flush batch + finally lock_release.
            if (d1Budget !== undefined && d1Budget - d1Calls < 3)
              check(false, "CONFLICT");
            const pageRows = await read<FlushRow>(
              fd.db,
              stmt(
                "session.unflushed_page",
                sql`SELECT ${flushRows(time)} FROM sp_session_turns t WHERE t.session_pk=${fresh.id} AND t.seq>${scanAfter} AND t.seq<=${fresh.last_seq} ORDER BY t.seq LIMIT ${FLUSH_TURNS}`,
              ),
            );
            if (!pageRows.length) {
              morePages = false;
              break;
            }
            pendingRows.push(...pageRows);
            scanAfter = pageRows.at(-1)!.seq;
            morePages =
              pageRows.length === FLUSH_TURNS && scanAfter < fresh.last_seq;
            avail = 0;
            while (
              avail < pendingRows.length &&
              pendingRows[avail].seq <= ceiling
            )
              avail++;
          }
          const page = pendingRows.slice(0, Math.min(avail, FLUSH_TURNS));
          const batch = sliceFlushBatch(page, ceiling, simSeq);
          pendingRows = pendingRows.slice(batch.used);
          const batchUnits = unitsOf(batch.turns, batch.ended);
          if (batchUnits.length > 0) {
            const batchSeqStart = allocateSeqRange(
              simMaxSeq,
              simBatch,
              0,
              batchUnits.length,
            );
            for (const [bi, u] of batchUnits.entries()) {
              const ud = await d.scope.writable(
                p,
                fresh.scope_key,
                unitRetainInput(u, batchSeqStart + bi, "proposed"),
              );
              check(
                ud.allowed &&
                  (ud.forceScope ?? fresh.scope_key) === fresh.scope_key,
                "FORBIDDEN",
              );
            }
            simMaxSeq = batchSeqStart + batchUnits.length - 1;
          }
          simSeq = batch.upto;
          simBatch++;
        }
      }
      if (d1Budget !== undefined && d1Budget - d1Calls < 2)
        check(false, "CONFLICT");
      const lg = leaseGuard();
      const [callerCheck, , , leaseCheck] = await fd.db.batch([
        stmt(
          "session.caller_check",
          sql`SELECT 1 suspended FROM sp_principals WHERE ref=${p.ref} AND state='suspended' LIMIT 1`,
        ),
        put(
          "session.review_mark_flush",
          sql`INSERT OR IGNORE INTO sp_session_review(session_pk,seq) SELECT t.session_pk,t.seq FROM sp_session_turns t WHERE t.session_pk=${fresh.id} AND t.seq>${fresh.flushed_seq} AND t.seq<=${fresh.last_seq} AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.scope_key=${fresh.scope_key} AND sx.is_internal=${fresh.is_internal} AND sx.owner_ref IS ${fresh.owner_ref}) AND (${ownerActiveGuard}) AND (${callerActiveGuard}) AND (${lg})`,
        ),
        put(
          "session.boundary_mark_flush",
          sql`INSERT OR IGNORE INTO sp_session_boundaries(session_pk,upto_seq) SELECT ${fresh.id},${fresh.last_seq} WHERE EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.scope_key=${fresh.scope_key} AND sx.is_internal=${fresh.is_internal} AND sx.owner_ref IS ${fresh.owner_ref}) AND (${ownerActiveGuard}) AND (${callerActiveGuard}) AND (${lg})`,
        ),
        stmt(
          "session.lease_check",
          sql`SELECT 1 ok FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.scope_key=${fresh.scope_key} AND sx.is_internal=${fresh.is_internal} AND sx.owner_ref IS ${fresh.owner_ref} AND (${ownerActiveGuard}) AND (${callerActiveGuard}) AND (${lg}) AND EXISTS(SELECT 1 FROM sp_session_boundaries b WHERE b.session_pk=${fresh.id} AND b.upto_seq=${fresh.last_seq}) AND NOT EXISTS(SELECT 1 FROM sp_session_turns t WHERE t.session_pk=${fresh.id} AND t.seq>${fresh.flushed_seq} AND t.seq<=${fresh.last_seq} AND NOT EXISTS(SELECT 1 FROM sp_session_review rv WHERE rv.session_pk=t.session_pk AND rv.seq=t.seq)) LIMIT 1`,
        ),
      ]);
      check(!callerCheck.rows.length, "FORBIDDEN");
      check(leaseCheck.rows.length > 0, "CONFLICT");
    }
    if (!units.length) {
      if (d1Budget !== undefined && d1Budget - d1Calls < 2) return result;
      const lg = leaseGuard();
      const active = sessionActiveGuard(lg);
      const batchStmts = [
        put(
          "session.flushed",
          sql`UPDATE sp_sessions SET flushed_seq=${upto},pending_turn_ends=iif(${upto}<last_seq,pending_turn_ends,0),flush_batch=${nextBatch} WHERE id=${fresh.id} AND scope_key=${fresh.scope_key} AND is_internal=${fresh.is_internal} AND owner_ref IS ${fresh.owner_ref} AND flushed_seq=${curFlushedSeq} AND (${ownerActiveGuard}) AND (${lg})`,
        ),
        put(
          "session.progress_clear",
          sql`DELETE FROM sp_session_progress WHERE session_pk=${fresh.id} AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq>=${upto}) AND (${active})`,
        ),
        ...(fresh.drop_saved_turns
          ? [
              put(
                "session.drop",
                sql`DELETE FROM sp_session_turns WHERE session_pk=${fresh.id} AND seq<=min(${upto},(SELECT flushed_seq FROM sp_sessions WHERE id=${fresh.id})) AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq>=${upto}) AND (${active}) RETURNING id`,
              ),
            ]
          : []),
        put(
          "session.review_clear",
          sql`DELETE FROM sp_session_review WHERE session_pk=${fresh.id} AND seq>=0 AND seq<=min(${upto},(SELECT flushed_seq FROM sp_sessions WHERE id=${fresh.id})) AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq>=${upto}) AND (${active})`,
        ),
        put(
          "session.boundary_clear",
          sql`DELETE FROM sp_session_boundaries WHERE session_pk=${fresh.id} AND upto_seq<=(SELECT flushed_seq FROM sp_sessions WHERE id=${fresh.id}) AND (${active})`,
        ),
        setOpen(
          upto,
          sql`EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq=${upto}) AND (${active})`,
        ),
      ];
      const res = await fd.db.batch(batchStmts);
      check(res[0].changes === 1, "FORBIDDEN");
      const dropped = fresh.drop_saved_turns ? res[2] : undefined;
      result.flushedSeq = upto;
      result.droppedTurns += dropped?.rows.length ?? 0;
      if (meta) meta.worked = true;
      return result;
    }
    let expectedProgress:
      { turn_seq: number; chunk_index: number } | undefined = activeProgress;
    let progressForceProposed = progressReviewRes.rows.length > 0;
    for (let idx = 0; idx < units.length; idx++) {
      if (chunksDone >= maxChunks) break;
      if (d1Budget !== undefined && d1Budget - d1Calls < 6) break;
      const u = units[idx];
      const isLastOfBatch = idx === units.length - 1;
      const nextFlushedSeq = isLastOfBatch ? upto : u.endSeq;
      const isSystemFlush = p.ref === "system";
      // Turns saved before writers were recorded answer to the job itself. Internal scopes still ask.
      const unitForcedByAuthor =
        isSystemFlush &&
        !!fresh.is_internal &&
        (!u.author || u.author.kind === "agent");
      const unitPrincipal: Principal =
        isSystemFlush && u.author && !unitForcedByAuthor
          ? {
              ref: u.author.ref,
              kind: u.author.kind,
              grants: [
                "read",
                "write",
                ...(u.author.approves ? (["write:approved"] as const) : []),
              ],
              scopeKeys: [fresh.scope_key],
            }
          : p;
      const unitForceProposed =
        opts.status === "proposed" ||
        unitForcedByAuthor ||
        u.forceProposed ||
        (!!expectedProgress &&
          expectedProgress.turn_seq === u.startSeq &&
          progressForceProposed);
      const unitStatus: RetainInput["status"] =
        flushSettings.auto_approve_agent_writes && !unitForceProposed
          ? undefined
          : "proposed";
      const lg = leaseGuard();
      const active = sessionActiveGuard(lg);
      const progressGuard =
        expectedProgress && expectedProgress.turn_seq === u.startSeq
          ? sql`EXISTS(SELECT 1 FROM sp_session_progress pr WHERE pr.session_pk=${fresh.id} AND pr.turn_seq=${expectedProgress.turn_seq} AND pr.chunk_index=${expectedProgress.chunk_index})`
          : sql`NOT EXISTS(SELECT 1 FROM sp_session_progress pr WHERE pr.session_pk=${fresh.id} AND pr.turn_seq=${u.startSeq})`;
      const authorActiveGuard =
        unitPrincipal.ref !== p.ref
          ? sql` AND NOT EXISTS(SELECT 1 FROM sp_principals au WHERE au.ref=${unitPrincipal.ref} AND au.state='suspended')`
          : raw("");
      const extraGuard = sql`EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.scope_key=${fresh.scope_key} AND sx.is_internal=${fresh.is_internal} AND sx.owner_ref IS ${fresh.owner_ref} AND sx.flushed_seq=${curFlushedSeq}) AND (${ownerActiveGuard}) AND (${lg}) AND (${progressGuard})${authorActiveGuard}`;
      const retained = await memories.retain(
        unitPrincipal,
        unitRetainInput(u, seqStart + chunksDone, unitStatus),
        {
          forceInternal: !!fresh.is_internal,
          forceOwnerRef: fresh.owner_ref,
          requireScopeMatch: true,
          requireAutoApprove: unitStatus === undefined,
          run: "flush:" + fresh.id + ":" + nextBatch,
          author: u.author?.ref ?? null,
          actorIndependentKey: true,
          said: u.said,
          ...(u.exchange !== undefined && u.part
            ? {
                exchange: {
                  // The row's own ID: a session that is removed and made again under its name is another conversation.
                  // Row IDs repeat between deployments, and an export of each may meet in a third.
                  thread: "session:" + fresh.id + ":" + fresh.created_at,
                  exchange: u.exchange,
                  turn: u.startSeq,
                  piece: u.chunkIdx,
                  part: u.part,
                },
              }
            : {}),
          extraGuard,
          afterReceipt: (_fresh, existing) =>
            u.isPartialTurn
              ? [
                  put(
                    "session.progress_set",
                    sql`INSERT INTO sp_session_progress(session_pk,turn_seq,chunk_index) SELECT ${fresh.id},${u.startSeq},${u.chunkIdx + 1} WHERE EXISTS(SELECT 1 FROM sp_memories m WHERE ${existing}) AND (${extraGuard}) ON CONFLICT(session_pk) DO UPDATE SET turn_seq=excluded.turn_seq,chunk_index=excluded.chunk_index`,
                  ),
                  put(
                    "session.boundary_set",
                    sql`INSERT OR IGNORE INTO sp_session_boundaries(session_pk,upto_seq) SELECT ${fresh.id},${upto} WHERE EXISTS(SELECT 1 FROM sp_memories m WHERE ${existing}) AND EXISTS(SELECT 1 FROM sp_session_progress pr WHERE pr.session_pk=${fresh.id} AND pr.turn_seq=${u.startSeq} AND pr.chunk_index=${u.chunkIdx + 1}) AND (${active})`,
                  ),
                  ...(unitForceProposed
                    ? [
                        put(
                          "session.progress_review_set",
                          sql`INSERT OR IGNORE INTO sp_session_review(session_pk,seq) SELECT ${fresh.id},0 WHERE EXISTS(SELECT 1 FROM sp_memories m WHERE ${existing}) AND EXISTS(SELECT 1 FROM sp_session_progress pr WHERE pr.session_pk=${fresh.id} AND pr.turn_seq=${u.startSeq} AND pr.chunk_index=${u.chunkIdx + 1}) AND (${active})`,
                        ),
                      ]
                    : []),
                  setOpen(
                    curFlushedSeq,
                    sql`EXISTS(SELECT 1 FROM sp_session_progress pr WHERE pr.session_pk=${fresh.id} AND pr.turn_seq=${u.startSeq} AND pr.chunk_index=${u.chunkIdx + 1}) AND (${active})`,
                  ),
                ]
              : [
                  put(
                    "session.flushed",
                    sql`UPDATE sp_sessions SET flushed_seq=${nextFlushedSeq},pending_turn_ends=iif(${nextFlushedSeq}<last_seq,pending_turn_ends,0),flush_batch=${nextBatch} WHERE id=${fresh.id} AND scope_key=${fresh.scope_key} AND is_internal=${fresh.is_internal} AND owner_ref IS ${fresh.owner_ref} AND flushed_seq=${curFlushedSeq} AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${existing}) AND (${ownerActiveGuard}) AND (${lg}) AND (${progressGuard})`,
                  ),
                  put(
                    "session.progress_clear",
                    sql`DELETE FROM sp_session_progress WHERE session_pk=${fresh.id} AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq>=${nextFlushedSeq}) AND (${active})`,
                  ),
                  ...(fresh.drop_saved_turns
                    ? [
                        put(
                          "session.drop",
                          sql`DELETE FROM sp_session_turns WHERE session_pk=${fresh.id} AND seq<=min(${nextFlushedSeq},(SELECT flushed_seq FROM sp_sessions WHERE id=${fresh.id})) AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${existing}) AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq>=${nextFlushedSeq}) AND (${active}) RETURNING id`,
                        ),
                      ]
                    : []),
                  put(
                    "session.review_clear",
                    sql`DELETE FROM sp_session_review WHERE session_pk=${fresh.id} AND seq>=0 AND seq<=min(${nextFlushedSeq},(SELECT flushed_seq FROM sp_sessions WHERE id=${fresh.id})) AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq>=${nextFlushedSeq}) AND (${active})`,
                  ),
                  nextFlushedSeq < upto
                    ? put(
                        "session.boundary_set",
                        sql`INSERT OR IGNORE INTO sp_session_boundaries(session_pk,upto_seq) SELECT ${fresh.id},${upto} WHERE EXISTS(SELECT 1 FROM sp_memories m WHERE ${existing}) AND EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq=${nextFlushedSeq}) AND (${active})`,
                      )
                    : put(
                        "session.boundary_clear",
                        sql`DELETE FROM sp_session_boundaries WHERE session_pk=${fresh.id} AND upto_seq<=(SELECT flushed_seq FROM sp_sessions WHERE id=${fresh.id}) AND (${active})`,
                      ),
                  setOpen(
                    nextFlushedSeq,
                    sql`EXISTS(SELECT 1 FROM sp_sessions sx WHERE sx.id=${fresh.id} AND sx.flushed_seq=${nextFlushedSeq}) AND (${active})`,
                  ),
                ],
          onAfterResults: (afterRes) => {
            if (!u.isPartialTurn) {
              const dropped = fresh.drop_saved_turns ? afterRes[2] : undefined;
              result.droppedTurns += dropped?.rows.length ?? 0;
            }
          },
        },
      );
      result.retained += retained.created;
      chunksDone++;
      result.chunks = chunksDone;
      if (u.isPartialTurn) {
        expectedProgress = {
          turn_seq: u.startSeq,
          chunk_index: u.chunkIdx + 1,
        };
        if (unitForceProposed) progressForceProposed = true;
      } else {
        curFlushedSeq = nextFlushedSeq;
        result.flushedSeq = curFlushedSeq;
        expectedProgress = undefined;
        progressForceProposed = false;
      }
      if (meta) meta.worked = true;
    }
    return result;
  } finally {
    try {
      await write(
        fd.db,
        put(
          "session.lock_release",
          sql`DELETE FROM sp_queue_locks WHERE name=${lockKey} AND holder=${holder}`,
        ),
      );
    } finally {
      if (meta) meta.calls = d1Calls;
    }
  }
}

/** Learns from sessions that went quiet. What it stores applies at once and can be undone by run; a scope that asks first, an explicit proposed mark or a privacy hold keeps it for a person. */
export async function flushDueSessions(
  d: SpiegelDeps,
  opts: {
    limit?: number;
    idleMs?: number;
    maxChunks?: number;
    d1Budget?: number;
  } = {},
) {
  const idle = opts.idleMs ?? 600000;
  check(
    Number.isSafeInteger(idle) &&
      idle >= 0 &&
      (opts.d1Budget === undefined ||
        (Number.isInteger(opts.d1Budget) && opts.d1Budget > 0)),
  );
  const due = await read<SessionRow>(
    d.db,
    stmt(
      "session.flush_due",
      sql`SELECT s.* FROM sp_sessions s WHERE s.document_enabled=1 AND s.flushed_seq<s.last_seq AND s.last_activity_at<=${now(d) - idle} AND NOT EXISTS(SELECT 1 FROM sp_principals u WHERE u.ref=s.owner_ref AND u.state='suspended') AND NOT EXISTS(SELECT 1 FROM sp_session_authors a CROSS JOIN sp_principals u ON u.ref=a.ref WHERE a.session_pk=s.id AND u.state='suspended') AND NOT EXISTS(SELECT 1 FROM sp_session_backoff b WHERE b.session_pk=s.id AND b.retry_after>${now(d)}) ORDER BY s.last_activity_at LIMIT ${bounded(opts.limit, 20, 100)}`,
    ),
  );
  const out = { sessions: 0, chunks: 0, retained: 0, failed: 0 };
  let remaining = opts.d1Budget !== undefined ? opts.d1Budget - 1 : undefined;
  for (const s of due) {
    if (remaining !== undefined && remaining < 6) break;
    const meta = { calls: 0, worked: false };
    try {
      const p: Principal = {
        ref: "system",
        kind: "owner",
        scopeKeys: [s.scope_key],
      };
      const r = await flushSession(
        d,
        p,
        s,
        false,
        { maxChunks: opts.maxChunks, d1Budget: remaining },
        meta,
      );
      if (meta.worked) {
        out.sessions++;
        out.chunks += r.chunks;
        out.retained += r.retained;
      }
    } catch {
      out.failed++;
      if (remaining === undefined || remaining >= 2) {
        try {
          await write(
            d.db,
            stmt(
              "session.backoff",
              sql`INSERT INTO sp_session_backoff(session_pk,retry_after) VALUES(${s.id},${now(d) + 300000}) ON CONFLICT(session_pk) DO UPDATE SET retry_after=excluded.retry_after`,
            ),
          );
          if (remaining !== undefined) remaining = Math.max(0, remaining - 1);
        } catch {
          /* Best-effort backoff recording. */
        }
      }
    } finally {
      if (remaining !== undefined)
        remaining = Math.max(0, remaining - meta.calls);
    }
  }
  return out;
}

export async function sweepExpiredSessionTurns(
  d: SpiegelDeps,
  opts: { limit?: number } = {},
) {
  const lim = bounded(opts.limit, 200, 500),
    time = now(d);
  // D1 counts trigger and cascade changes too, so deleted rows are counted from RETURNING.
  const expiredIds = sql`SELECT id FROM sp_session_turns WHERE expires_at IS NOT NULL AND expires_at<=${time} ORDER BY expires_at,id LIMIT ${lim}`;
  const [, , , , turns] = await d.db.batch([
    stmt(
      "session.sweep_review",
      sql`DELETE FROM sp_session_review WHERE rowid IN (SELECT r.rowid FROM sp_session_turns t CROSS JOIN sp_session_review r ON r.session_pk=t.session_pk AND r.seq=t.seq WHERE t.id IN (${expiredIds}))`,
    ),
    stmt(
      "session.sweep_progress_review",
      sql`DELETE FROM sp_session_review WHERE rowid IN (SELECT r.rowid FROM sp_session_turns t CROSS JOIN sp_session_progress pr ON pr.session_pk=t.session_pk AND pr.turn_seq=t.seq CROSS JOIN sp_session_review r ON r.session_pk=pr.session_pk AND r.seq=0 WHERE t.id IN (${expiredIds}))`,
    ),
    stmt(
      "session.sweep_progress",
      sql`DELETE FROM sp_session_progress WHERE session_pk IN (SELECT pr.session_pk FROM sp_session_turns t CROSS JOIN sp_session_progress pr ON pr.session_pk=t.session_pk AND pr.turn_seq=t.seq WHERE t.id IN (${expiredIds}))`,
    ),
    stmt(
      "session.sweep_boundaries",
      sql`WITH exp AS MATERIALIZED (SELECT id,session_pk,seq FROM sp_session_turns WHERE expires_at IS NOT NULL AND expires_at<=${time} ORDER BY expires_at,id LIMIT ${lim}), sess AS MATERIALIZED (SELECT session_pk,min(seq) min_seq FROM exp GROUP BY session_pk), bounds AS MATERIALIZED (SELECT g.session_pk,g.min_seq,(SELECT r.seq FROM sp_session_turns r WHERE r.session_pk=g.session_pk AND r.seq>s.flushed_seq AND r.id NOT IN (SELECT id FROM exp) ORDER BY r.seq LIMIT 1) first_live FROM sess g INNER JOIN sp_sessions s ON s.id=g.session_pk) DELETE FROM sp_session_boundaries WHERE rowid IN (SELECT b.rowid FROM bounds g CROSS JOIN sp_session_boundaries b ON b.session_pk=g.session_pk AND b.upto_seq>=g.min_seq AND b.upto_seq<=coalesce(g.first_live-1,9223372036854775807))`,
    ),
    stmt(
      "session.sweep",
      sql`DELETE FROM sp_session_turns WHERE id IN (${expiredIds}) RETURNING id`,
    ),
    stmt(
      "session.sweep_seen",
      sql`DELETE FROM sp_session_seen WHERE rowid IN (SELECT rowid FROM sp_session_seen WHERE expires_at IS NOT NULL AND expires_at<=${time} ORDER BY expires_at LIMIT ${lim})`,
    ),
  ]);
  return { deleted: turns.rows.length };
}

async function checkSessionId(
  d: SpiegelDeps,
  sessionId: string,
  preloaded?: PrivacyTerms | null,
) {
  check(validId(sessionId));
  const terms =
    preloaded !== undefined ? preloaded : await safeTerms(d.privacy);
  check(
    !!terms && redactSourceRef("session:" + sessionId, terms).state === "clean",
    "PRIVACY_HOLD",
  );
  return terms;
}

export function sessions(d: SpiegelDeps): SessionsApi {
  const db = d.db;
  async function find(p: Principal, sessionId: string, scope?: string[]) {
    await checkSessionId(d, sessionId);
    const rows = await read<SessionRow>(
      db,
      stmt(
        "session.find",
        sql`SELECT s.*,${thinkingOf("s")} FROM sp_sessions s WHERE s.session_id=${sessionId} AND ${access(d, p, scopeOf(scope))} LIMIT 2`,
        "visible",
      ),
    );
    check(rows.length < 2, "CONFLICT");
    return rows[0];
  }
  const writer = (p: Principal) =>
    check(p.kind !== "link" && can(p, "write"), "FORBIDDEN");
  async function append(
    p: Principal,
    req: SessionAppendRequest,
  ): Promise<SessionAppendResult> {
    writer(p);
    check(
      !!req &&
        typeof req.scope === "string" &&
        req.scope.length > 0 &&
        req.scope.length <= 64 &&
        !req.scope.startsWith("!") &&
        validId(req.sessionId) &&
        Array.isArray(req.messages) &&
        req.messages.length > 0 &&
        req.messages.length <= 100 &&
        (req.turnEnd === undefined || typeof req.turnEnd === "boolean") &&
        (req.handoff === undefined || typeof req.handoff === "boolean") &&
        (req.status === undefined || req.status === "proposed"),
    );
    const config = configOf(req.session),
      input = req.messages.map(messageOf),
      noted = thoughtInput(req),
      reader = narrowed(p, req.audience);
    const decision = await d.scope.writable(p, req.scope, {
      scope: req.scope,
      body: "session",
    });
    check(decision.allowed, "FORBIDDEN");
    const mustReview =
      req.status === "proposed" ||
      (decision.status === "proposed" && decision.autoApproveEligible !== true);
    const key = decision.forceScope ?? req.scope;
    check(
      typeof key === "string" &&
        key.length > 0 &&
        key.length <= 64 &&
        !key.startsWith("!"),
      "FORBIDDEN",
    );
    const terms = await checkSessionId(d, req.sessionId);
    for (const m of req.messages) {
      check(redactSourceRef(m.id, terms).state === "clean", "PRIVACY_HOLD");
      if (m.toolCallId !== undefined)
        check(
          redactSourceRef(m.toolCallId, terms).state === "clean",
          "PRIVACY_HOLD",
        );
      for (const c of m.toolCalls ?? [])
        if (c.id !== undefined)
          check(redactSourceRef(c.id, terms).state === "clean", "PRIVACY_HOLD");
    }
    const scrubbed = (s: string) =>
      s ? scrub(d.privacy, terms, s) : { text: "", state: "clean" as const };
    const scrubMetaValue = (v: unknown): { value: unknown; held: boolean } => {
      if (typeof v === "string") {
        const r = scrubbed(v);
        return { value: r.text, held: r.state === "held" };
      }
      if (typeof v === "number") {
        const r = scrubbed(String(v));
        if (r.state === "held") return { value: null, held: true };
        return { value: r.state === "redacted" ? r.text : v, held: false };
      }
      if (Array.isArray(v)) {
        const out: unknown[] = [];
        for (const item of v) {
          const r = scrubMetaValue(item);
          if (r.held) return { value: null, held: true };
          out.push(r.value);
        }
        return { value: out, held: false };
      }
      if (v && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v)) {
          const rk = scrubbed(k);
          if (rk.state === "held") return { value: null, held: true };
          const rv = scrubMetaValue(val);
          if (rv.held) return { value: null, held: true };
          out[rk.text] = rv.value;
        }
        return { value: out, held: false };
      }
      return { value: v, held: false };
    };
    const title = scrubbed(config.title),
      metaScrubbed = scrubMetaValue(config.metadata);
    let metadataJson = "{}";
    if (!metaScrubbed.held) {
      try {
        const s = JSON.stringify(metaScrubbed.value);
        if (s.length <= 4000) {
          const parsed: unknown = JSON.parse(s);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            metadataJson = s;
        }
      } catch {
        metadataJson = "{}";
      }
    }
    const scrubLong = (s: string) => {
      if (s.length <= SESSION_MAX_STORED || terms.personal)
        return { ...scrubbed(s), truncated: false };
      // Scrub head and tail windows separately at safe boundaries so secrets split by the cut never leak.
      const hEnd = clipEnd(s, 18_000);
      let hRaw: string;
      if (hEnd < s.length && s[hEnd] !== "\n") {
        const lastNl = s.lastIndexOf("\n", hEnd - 1);
        if (lastNl > 0) hRaw = s.slice(0, lastNl);
        else {
          const lastWs = s.slice(0, hEnd).search(/\s[^\s]*$/);
          hRaw = lastWs > 0 ? s.slice(0, lastWs) : s.slice(0, hEnd);
        }
      } else hRaw = s.slice(0, hEnd);
      const tStart = clipStart(s, s.length - 18_000);
      let tailFrom = -1;
      if (tStart > 0 && s[tStart - 1] !== "\n") {
        const firstNl = s.indexOf("\n", tStart);
        if (firstNl >= 0 && firstNl + 1 < s.length) tailFrom = firstNl + 1;
      } else tailFrom = tStart;
      const tRawInitial = tailFrom >= 0 ? s.slice(tailFrom) : "";
      let tLines = tRawInitial ? tRawInitial.split("\n") : [];
      const pemMarkRe = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
      const pemFirstRe = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/;
      const secretTriggerRe =
        /(?:[:=]|(?:\b(?:Bearer|Basic))|(?:パスワード|パスコード|暗証番号|合言葉)\s*(?:は|が))$/i;
      const stepPem = (line: string, inPem: boolean) => {
        pemMarkRe.lastIndex = 0;
        for (const m of fold(line).matchAll(pemMarkRe))
          inPem = m[0].startsWith("-----BEGIN");
        return inPem;
      };
      const dropUntilPemClosed = (startIdx: number, initialInPem: boolean) => {
        let inPem = initialInPem;
        for (let i = startIdx; i < tLines.length; i++) {
          inPem = stepPem(tLines[i], inPem);
          if (!inPem) {
            const lastFold = fold(tLines[i]).trim();
            tLines = tLines.slice(i + 1);
            return lastFold;
          }
        }
        tLines = [];
        return "";
      };
      let pendingTrigger = false;
      if (tLines.length && tailFrom > 0) {
        let inPem = false;
        pemMarkRe.lastIndex = 0;
        for (const m of fold(s.slice(0, tailFrom)).matchAll(pemMarkRe))
          inPem = m[0].startsWith("-----BEGIN");
        if (inPem) {
          const closedFold = dropUntilPemClosed(0, true);
          pendingTrigger =
            closedFold.length > 0 &&
            secretTriggerRe.test(closedFold.slice(-256));
        } else {
          // Walk backwards across blank/whitespace/invisible lines so `password:\n\nvalue` split across the cut cannot leak.
          let lineEnd = tailFrom;
          let prevFold = "";
          while (lineEnd > 0) {
            const prevNl = s.lastIndexOf("\n", lineEnd - 1);
            const folded = fold(s.slice(prevNl + 1, lineEnd)).trim();
            if (folded.length > 0) {
              prevFold = folded.slice(-256);
              break;
            }
            lineEnd = prevNl;
          }
          pendingTrigger = secretTriggerRe.test(prevFold);
        }
      }
      while (tLines.length) {
        if (pendingTrigger) {
          pendingTrigger = false;
          let k = 0;
          while (k < tLines.length && fold(tLines[k]).trim() === "") k++;
          if (k >= tLines.length) {
            tLines = [];
            break;
          }
          const line = tLines[k];
          const lineFold = fold(line).trim();
          const openedPem = stepPem(line, false);
          tLines = tLines.slice(k + 1);
          if (openedPem) {
            const closedFold = dropUntilPemClosed(0, true);
            pendingTrigger =
              closedFold.length > 0 &&
              secretTriggerRe.test(closedFold.slice(-256));
          } else {
            pendingTrigger = secretTriggerRe.test(lineFold.slice(-256));
          }
          continue;
        }
        let firstKind: "begin" | "end" | null = null;
        let firstLine = -1;
        for (let i = 0; i < tLines.length; i++) {
          const m = pemFirstRe.exec(fold(tLines[i]));
          if (m) {
            firstKind = m[0].startsWith("-----BEGIN") ? "begin" : "end";
            firstLine = i;
            break;
          }
        }
        if (firstKind === "end") {
          const closedFold = dropUntilPemClosed(firstLine, false);
          pendingTrigger =
            closedFold.length > 0 &&
            secretTriggerRe.test(closedFold.slice(-256));
          continue;
        }
        break;
      }
      const tRaw = tLines.join("\n");
      const h = hRaw ? scrubbed(hRaw) : { text: "", state: "clean" as const };
      const t = tRaw ? scrubbed(tRaw) : { text: "", state: "clean" as const };
      if (h.state === "held" || t.state === "held")
        return { text: "", state: "held" as const, truncated: true };
      return {
        text: trimHeadTail(h.text, t.text),
        state:
          h.state === "redacted" || t.state === "redacted"
            ? ("redacted" as const)
            : ("clean" as const),
        truncated: true,
      };
    };
    // Arguments are cleaned value by value: removing a number or a header must not break the JSON around it.
    const scrubCalls = (json: string) => {
      let state: "clean" | "redacted" = "clean";
      let truncated = false;
      let nodes = 0;
      const MAX_NODES = 4096;
      const drop = (label: string) => {
        state = "redacted";
        return label;
      };
      const walk = (v: unknown, key: string, depth: number): unknown => {
        if (depth > 32 || ++nodes > MAX_NODES) return drop("[確認待ち]");
        if (
          key &&
          SECRET_KEY.test(key) &&
          v !== null &&
          v !== undefined &&
          (typeof v !== "string" || v.trim().length > 0)
        )
          return drop("[秘密値]");
        if (typeof v === "string" || typeof v === "number") {
          const text = String(v);
          if (typeof v === "string" && /^\s*[[{]/.test(v))
            try {
              return JSON.stringify(walk(JSON.parse(v), key, depth + 1));
            } catch (err) {
              if (err instanceof RangeError) return drop("[確認待ち]");
              /* Not JSON after all: cleaned as text below. */
            }
          const r =
            typeof v === "string" && v.length > SESSION_MAX_STORED
              ? scrubLong(text)
              : { ...scrubbed(text), truncated: false };
          if (r.truncated) truncated = true;
          if (r.state === "held") return drop("[確認待ち]");
          if (r.state === "redacted") return drop(r.text);
          return r.truncated ? r.text : v;
        }
        if (Array.isArray(v)) return v.map((x) => walk(x, key, depth + 1));
        if (v && typeof v === "object")
          return Object.fromEntries(
            Object.entries(v).map(([k, x]) => {
              const name = scrubbed(k);
              return [
                name.state === "clean" ? k : drop("[鍵]"),
                walk(x, k, depth + 1),
              ];
            }),
          );
        return v;
      };
      let calls = (JSON.parse(json) as SessionToolCall[]).map((c) => ({
        ...c,
        name: walk(c.name, "", 0),
        arguments: walk(c.arguments, "", 0),
      }));
      let serialized = JSON.stringify(calls);
      if (serialized.length > SESSION_MAX_STORED) {
        truncated = true;
        const argStrings = calls.map((c) =>
          c.arguments === undefined
            ? ""
            : typeof c.arguments === "string"
              ? c.arguments
              : JSON.stringify(c.arguments),
        );
        let headBudget = 12_000;
        let tailBudget = 6_000;
        while (serialized.length > SESSION_MAX_STORED && headBudget >= 32) {
          const perCall = Math.max(
            64,
            Math.floor((headBudget + tailBudget) / Math.max(1, calls.length)),
          );
          const hCap = Math.max(16, Math.floor((perCall * 2) / 3));
          const tCap = Math.max(16, perCall - hCap);
          for (const [i, c] of calls.entries()) {
            const rawArg = argStrings[i];
            if (rawArg.length > hCap + tCap) {
              c.arguments = {
                truncated: true,
                text: trimHeadTail(
                  rawArg.slice(0, clipEnd(rawArg, hCap)),
                  rawArg.slice(clipStart(rawArg, rawArg.length - tCap)),
                  hCap,
                  tCap,
                ),
              };
            }
          }
          serialized = JSON.stringify(calls);
          headBudget = Math.floor(headBudget * 0.7);
          tailBudget = Math.floor(tailBudget * 0.7);
        }
        if (serialized.length > SESSION_MAX_STORED) {
          for (const c of calls)
            if (c.arguments !== undefined)
              c.arguments = { truncated: true, text: "" };
          serialized = JSON.stringify(calls);
        }
        if (serialized.length > SESSION_MAX_STORED) {
          calls = [
            {
              name: "truncated",
              arguments: { truncated: true, omittedCalls: calls.length },
            },
          ];
          serialized = JSON.stringify(calls);
        }
      }
      return { text: serialized, state, truncated };
    };
    const whole = input.map((m) => {
      const content = scrubLong(m.content);
      const output = scrubLong(m.output);
      const calls = scrubCalls(m.calls);
      const toolName = m.toolName ? scrubbed(m.toolName) : null;
      const parts = [content, calls, output, ...(toolName ? [toolName] : [])];
      const held = parts.some((x) => x.state === "held");
      const truncated =
        content.truncated || output.truncated || calls.truncated;
      const state = held
        ? "held"
        : parts.some((x) => x.state === "redacted")
          ? "redacted"
          : "clean";
      return {
        ...m,
        content,
        calls,
        output,
        toolName: toolName
          ? toolName.state === "held"
            ? null
            : toolName.text
          : null,
        state,
        truncated,
      };
    });
    // A personal memory keeps every word. A turn holds 20,000 characters, so a longer message takes several in a row, cut
    // after the secrets are out.
    const prepared = whole.flatMap((m) => {
      const contents = pieces(m.content.text),
        outputs = pieces(m.output.text);
      return Array.from(
        { length: Math.max(contents.length, outputs.length) },
        (_, i) => ({
          ...m,
          id: i ? m.id + "#" + (i + 1) : m.id,
          first: !i,
          content: { ...m.content, text: contents[i] ?? "" },
          output: { ...m.output, text: outputs[i] ?? "" },
          calls: i ? { ...m.calls, text: "[]" } : m.calls,
        }),
      );
    });
    const at = sql`s.scope_key=${key} AND s.session_id=${req.sessionId}`;
    check(
      keys(p).includes(key) && (p.kind !== "agent" || !internal(key)),
      "FORBIDDEN",
    );
    for (let attempt = 0; ; attempt++) {
      const time = now(d);
      const [, , , found, seen] = await db.batch([
        put(
          "session.create",
          sql`INSERT OR IGNORE INTO sp_sessions(scope_key,session_id,is_internal,owner_ref,title,document_enabled,index_tool_output,drop_saved_turns,retention_days,chunking,metadata_json,flush_batch,last_activity_at,created_at)
 SELECT ${key},${req.sessionId},${+internal(key)},${decision.ownerRef ?? null},${title.state === "held" ? "" : title.text},${config.document},${config.index},${config.drop},${config.retention},${config.chunking},${metadataJson},-1,${time},${time}
 WHERE NOT EXISTS(SELECT 1 FROM sp_principals u WHERE u.ref IN (${p.ref},${decision.ownerRef ?? null}) AND u.state='suspended')`,
        ),
        put(
          "session.create_cleanup",
          sql`DELETE FROM sp_sessions WHERE scope_key=${key} AND session_id=${req.sessionId} AND flush_batch=-1 AND NOT EXISTS(SELECT 1 FROM sp_sessions s WHERE s.id=sp_sessions.id AND ${access(d, p)})`,
        ),
        put(
          "session.create_commit",
          sql`UPDATE sp_sessions SET flush_batch=0 WHERE scope_key=${key} AND session_id=${req.sessionId} AND flush_batch=-1`,
        ),
        stmt(
          "session.open",
          sql`SELECT s.*,${thinkingOf("s")} FROM sp_sessions s WHERE ${at} AND ${access(d, p)} LIMIT 1`,
          "visible",
        ),
        stmt(
          "session.seen",
          sql`SELECT t.client_msg_id id FROM sp_sessions s CROSS JOIN sp_session_turns t ON t.session_pk=s.id WHERE ${at} AND t.client_msg_id IN ${ids(prepared.map((m) => m.id))} UNION SELECT k.client_msg_id id FROM sp_sessions s CROSS JOIN sp_session_seen k ON k.session_pk=s.id WHERE ${at} AND k.client_msg_id IN ${ids(prepared.map((m) => m.id))}`,
          "visible",
        ),
      ]);
      const s = found.rows[0] as SessionRow | undefined;
      check(s, "FORBIDDEN");
      const skip = new Set((seen.rows as { id: string }[]).map((x) => x.id));
      const fresh = prepared.filter((m) => {
        if (skip.has(m.id)) return false;
        skip.add(m.id);
        return true;
      });
      const anyTruncated = fresh.some((m) => m.truncated);
      const result: SessionAppendResult = {
        sessionId: req.sessionId,
        scope: key,
        inserted: fresh.filter((m) => m.first).length,
        skipped: input.length - fresh.filter((m) => m.first).length,
        held: fresh.filter((m) => m.first && m.state === "held").length,
        lastSeq: s.last_seq,
        flushed: false,
        retained: 0,
        ...(anyTruncated ? { truncated: true } : {}),
      };
      if (!fresh.length)
        return followSession(d, reader, s, req, noted, result, []);
      const callerActive = sql`NOT EXISTS(SELECT 1 FROM sp_principals WHERE ref=${p.ref} AND state='suspended')`;
      // Each sequence number is taken from the row this batch just advanced, so concurrent appends never share one. The
      // guard holds only after that: the row then stands at least this many turns past what was read above.
      const turnGuard = sql`s.id=${s.id} AND s.last_seq>=${s.last_seq + fresh.length} AND s.flushed_seq<=s.last_seq-${fresh.length} AND ${callerActive}`;
      const ss = [
        put(
          "session.advance",
          sql`UPDATE sp_sessions SET last_seq=last_seq+${fresh.length},last_activity_at=${time},pending_turn_ends=pending_turn_ends+${+!!req.turnEnd} WHERE id=${s.id} AND EXISTS(SELECT 1 FROM sp_sessions s WHERE s.id=${s.id} AND ${access(d, p)}) AND ${callerActive} RETURNING *`,
        ),
      ];
      // One row per change of writer, so a flush by the cron still knows who wrote each turn.
      const canApprove = +can(p, "write:approved");
      ss.push(
        put(
          "session.author",
          sql`INSERT OR IGNORE INTO sp_session_authors(session_pk,seq_from,ref,kind,approves) SELECT s.id,s.last_seq-${fresh.length - 1},${p.ref},${p.kind},${canApprove} FROM sp_sessions s WHERE ${turnGuard} AND (${p.ref}||char(0)||${p.kind}||char(0)||CAST(${canApprove} AS INTEGER)) IS NOT (SELECT a.ref||char(0)||a.kind||char(0)||a.approves FROM sp_session_authors a WHERE a.session_pk=s.id ORDER BY a.seq_from DESC LIMIT 1)`,
        ),
      );
      for (const [i, m] of fresh.entries()) {
        const back = fresh.length - 1 - i,
          created =
            m.createdAt !== null
              ? Math.min(m.createdAt, time + 86400000)
              : time;
        ss.push(
          put(
            "session.turn",
            sql`INSERT INTO sp_session_turns(session_pk,scope_key,seq,client_msg_id,role,content,tool_calls_json,tool_call_id,tool_name,tool_output,privacy_state,turn_end,created_at,expires_at)
 SELECT s.id,s.scope_key,s.last_seq-${back},${m.id},${m.role},${m.content.text},${m.state === "held" ? "[]" : m.calls.text},${m.callId},${m.toolName},${m.output.text},${m.state},${+(!!req.turnEnd && !back)},${created},iif(s.retention_days>0,${created}+s.retention_days*86400000,NULL) FROM sp_sessions s WHERE ${turnGuard}`,
          ),
          put(
            "session.seen_insert",
            sql`INSERT INTO sp_session_seen(session_pk,client_msg_id,expires_at) SELECT s.id,${m.id},iif(s.retention_days>0,${created}+s.retention_days*86400000,NULL) FROM sp_sessions s WHERE ${turnGuard}`,
          ),
        );
        if (mustReview)
          ss.push(
            put(
              "session.review_mark",
              sql`INSERT OR IGNORE INTO sp_session_review(session_pk,seq) SELECT s.id,s.last_seq-${back} FROM sp_sessions s WHERE ${turnGuard}`,
            ),
          );
        if (m.state === "held") continue;
        const tool = m.role === "tool";
        const calls = toolCalls(m.calls.text)
          .map(
            (c) =>
              c.name +
              " " +
              (typeof c.arguments === "string"
                ? c.arguments
                : JSON.stringify(c.arguments ?? {})),
          )
          .join("\n");
        const output = s.index_tool_output
          ? m.output.text + (tool ? "\n" + m.content.text : "")
          : "";
        ss.push(
          put(
            "session.index",
            sql`INSERT INTO sp_session_turns_fts(rowid,content_tokens,tool_tokens) SELECT t.id,${tokens(tool ? "" : m.content.text)},${tokens([calls, m.toolName ?? "", output].join("\n"))} FROM sp_sessions s CROSS JOIN sp_session_turns t ON t.session_pk=s.id AND t.seq=s.last_seq-${back} WHERE ${turnGuard}`,
          ),
        );
      }
      let advanced: SessionRow | undefined;
      try {
        advanced = (await db.batch(ss))[0].rows[0] as SessionRow | undefined;
      } catch (error) {
        // A concurrent retry stored one of these messages first; reading again turns it into a skip.
        if (attempt < 2 && /UNIQUE/.test(String(error))) continue;
        throw error;
      }
      if (!advanced) {
        if (attempt < 2) continue;
        throw Error("FORBIDDEN");
      }
      result.lastSeq = advanced.last_seq;
      if (
        advanced.document_enabled &&
        (advanced.pending_turn_ends >= 10 || (req.turnEnd && req.handoff))
      )
        try {
          result.retained = (
            await flushSession(d, p, advanced, false, {
              status: mustReview ? "proposed" : req.status,
            })
          ).retained;
          result.flushed = true;
        } catch {
          /* The turns are stored; the idle flush learns from them later. */
        }
      return followSession(
        d,
        reader,
        s,
        req,
        noted,
        result,
        fresh.map((m) => ({ role: m.role, content: m.content.text })),
      );
    }
  }
  return {
    append,
    async list(p, req = {}) {
      const limit = bounded(req.limit, 50, 100);
      let after = raw("1");
      if (req.cursor) {
        const [time, id] = String(req.cursor).split(":").map(Number);
        check(Number.isSafeInteger(time) && Number.isSafeInteger(id));
        after = sql`(s.last_activity_at,s.id)<(${time},${id})`;
      }
      if (p.kind === "link") return { items: [], nextCursor: null };
      const rows = await read<SessionRow>(
        db,
        stmt(
          "session.list",
          sql`SELECT s.*,${thinkingOf("s")} FROM sp_sessions s WHERE ${access(d, p, scopeOf(req.scope))} AND ${after} ORDER BY s.last_activity_at DESC,s.id DESC LIMIT ${limit + 1}`,
          "visible",
        ),
      );
      const last = rows[limit - 1];
      return {
        items: rows.slice(0, limit).map(sessionView),
        nextCursor:
          rows.length > limit ? last.last_activity_at + ":" + last.id : null,
      };
    },
    async get(p, sessionId, opts = {}) {
      const after = opts.afterSeq ?? 0,
        limit = bounded(opts.limit, 50, 200);
      check(Number.isSafeInteger(after) && after >= 0);
      if (p.kind === "link") return null;
      const s = await find(p, sessionId, opts.scope);
      if (!s) return null;
      const rows = await read<TurnRow>(
        db,
        stmt(
          "session.turns",
          sql`SELECT * FROM sp_session_turns t WHERE t.session_pk=${s.id} AND t.seq>${after} AND ${shown} AND ${turnNotSuspended} AND (t.expires_at IS NULL OR t.expires_at>${now(d)}) ORDER BY t.seq LIMIT ${limit + 1}`,
          "visible",
        ),
      );
      return {
        session: sessionView(s),
        turns: rows.slice(0, limit).map(turnView),
        nextAfterSeq: rows.length > limit ? rows[limit - 1].seq : null,
      };
    },
    async search(p, req, opts = {}) {
      check(
        !!req &&
          typeof req.query === "string" &&
          !!req.query.trim() &&
          req.query.length <= 1024 &&
          (req.sessionId === undefined || validId(req.sessionId)) &&
          (req.excludeSessionId === undefined ||
            typeof req.excludeSessionId === "string") &&
          (req.role === undefined || ROLES.includes(req.role)) &&
          (req.contextTurns === undefined || Number.isFinite(req.contextTurns)),
      );
      const limit = bounded(req.limit, 20, 50),
        around = Math.max(0, Math.min(5, Math.trunc(req.contextTurns ?? 1))),
        after = ms(req.after),
        before = ms(req.before),
        scope = scopeOf(req.scope);
      const empty = { hits: [], totalReturned: 0 };
      if (p.kind === "link") return empty;
      const terms = await safeTerms(d.privacy);
      if (req.sessionId !== undefined)
        await checkSessionId(d, req.sessionId, terms);
      const q = scrub(d.privacy, terms, req.query);
      const expr = q.state === "held" ? "" : matchExpr(q.text);
      if (!expr) return empty;
      const time = now(d);
      const readable = ids(keys(p).filter((k) => !scope || scope.includes(k)));
      // The index holds every scope. What the turn itself can settle is asked first, so that a turn of others costs one
      // row more and not its session and writers too.
      const where = [
        sql`t.scope_key IN ${readable}`,
        ...(req.excludeSessionId
          ? [
              sql`t.session_pk NOT IN (SELECT x.id FROM sp_sessions x WHERE x.scope_key IN ${readable} AND x.session_id=${req.excludeSessionId})`,
            ]
          : []),
        access(d, p, scope),
        shown,
        turnNotSuspended,
        sql`(t.expires_at IS NULL OR t.expires_at>${time})`,
      ];
      if (req.sessionId) where.push(sql`s.session_id=${req.sessionId}`);
      if (req.role) where.push(sql`t.role=${req.role}`);
      if (after !== null) where.push(sql`t.created_at>=${after}`);
      if (before !== null) where.push(sql`t.created_at<${before}`);
      const rows = await read<
        TurnRow & { session_id: string; scope_key: string; score: number }
      >(
        db,
        stmt(
          "session.search",
          // `ORDER BY f.rank` reads turns best first and stops at the limit, once enough of them are the caller's to
          // read. Ordering by `bm25()` reads every match.
          sql`SELECT t.session_pk,t.seq,t.role,t.content,t.tool_calls_json,t.tool_name,t.tool_output,t.created_at,s.session_id,s.scope_key,-f.rank score FROM ${opts.matches ? sql`(SELECT x.rowid,x.rank FROM sp_session_turns_fts x WHERE sp_session_turns_fts MATCH ${expr} ORDER BY x.rank LIMIT ${opts.matches})` : raw("sp_session_turns_fts")} f CROSS JOIN sp_session_turns t ON t.id=f.rowid CROSS JOIN sp_sessions s ON s.id=t.session_pk WHERE ${opts.matches ? raw("1") : sql`sp_session_turns_fts MATCH ${expr}`} AND ${and(...where)} ORDER BY f.rank LIMIT ${limit}`,
          "visible",
        ),
      );
      const near =
        around && rows.length
          ? await read<TurnRow & { k: number }>(
              db,
              stmt(
                "session.context",
                sql`SELECT j.key k,t.seq,t.role,t.content,t.tool_calls_json,t.tool_name,t.created_at FROM json_each(${JSON.stringify(rows.map((r) => [r.session_pk, r.seq]))}) j CROSS JOIN sp_session_turns t ON t.session_pk=j.value->>0 AND t.seq BETWEEN (j.value->>1)-${around} AND (j.value->>1)+${around} WHERE t.seq<>j.value->>1 AND ${shown} AND ${turnNotSuspended} AND (t.expires_at IS NULL OR t.expires_at>${time}) ORDER BY j.key,t.seq LIMIT 500`,
                "visible",
              ),
            )
          : [];
      const hits = rows.map((r, i) => ({
        sessionId: r.session_id,
        scope: r.scope_key,
        seq: r.seq,
        role: r.role,
        score: r.score,
        content: r.content,
        toolCalls: toolCalls(r.tool_calls_json),
        toolName: r.tool_name,
        toolOutput: r.tool_output,
        createdAt: r.created_at,
        context: near
          .filter((c) => c.k === i)
          .map((c) => ({
            seq: c.seq,
            role: c.role,
            content: c.content,
            toolCalls: toolCalls(c.tool_calls_json),
            toolName: c.tool_name,
            createdAt: c.created_at,
          })),
      }));
      return { hits, totalReturned: hits.length };
    },
    async flush(p, sessionId, opts = {}) {
      writer(p);
      check(
        (opts.force === undefined || typeof opts.force === "boolean") &&
          (opts.status === undefined || opts.status === "proposed") &&
          (opts.d1Budget === undefined ||
            (Number.isInteger(opts.d1Budget) && opts.d1Budget > 0)),
      );
      const s = await find(p, sessionId, opts.scope);
      check(s, "FORBIDDEN");
      if (opts.force && !s.document_enabled)
        check(
          (can(p, "write:approved") && p.kind !== "agent") ||
            s.owner_ref === p.ref,
          "FORBIDDEN",
        );
      return flushSession(d, p, s, opts.force, {
        maxChunks: opts.maxChunks,
        d1Budget: opts.d1Budget,
        status: opts.status,
      });
    },
    async remove(p, sessionId, opts = {}) {
      writer(p);
      const s = await find(p, sessionId, opts.scope);
      if (!s) return { removed: 0 };
      check(
        (can(p, "write:approved") && p.kind !== "agent") ||
          s.owner_ref === p.ref,
        "FORBIDDEN",
      );
      const rows = await read(
        db,
        put(
          "session.remove",
          sql`DELETE FROM sp_sessions WHERE id=${s.id} RETURNING id`,
        ),
      );
      // What was learned from the session stays until someone forgets it, so say how much that is.
      const [left] = await read<{ n: number }>(
        db,
        stmt(
          "session.memories",
          sql`SELECT count(*) n FROM sp_memories m WHERE m.scope_key=${s.scope_key} AND m.source_ref=${"session:" + s.session_id}`,
        ),
      );
      return { removed: rows.length, memories: left.n };
    },
    async thoughts(p, sessionId, opts = {}) {
      const { acked } = thoughtInput(opts);
      if (p.kind === "link") return null;
      check(can(p, "read"), "FORBIDDEN");
      if (acked) writer(p);
      const s = await find(p, sessionId, opts.scope);
      return s ? readThoughts(d, p, s, acked) : null;
    },
    async think(p, sessionId, opts = {}) {
      writer(p);
      const s = await find(p, sessionId, opts.scope);
      check(s, "FORBIDDEN");
      return checkNow(d, p, s);
    },
  };
}
