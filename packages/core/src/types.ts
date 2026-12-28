import type { SessionsApi } from "./session-store";
import type { ExchangePart } from "./sessions";

export interface SpiegelDeps {
  db: SqlDriver;
  scope: ScopePolicy;
  privacy: PrivacyPolicy;
  clock?: () => number;
  embedder?: Embedder;
  vectors?: VectorIndex;
  reranker?: Reranker;
  judge?: Judge;
  generator?: Generator;
  decider?: Generator;
  vision?: VisionAnalyzer;
  blobs?: BlobStore;
  agentMemory?: AgentMemoryPort;
  proposals?: ProposalSink;
  cell?: CellBridgePort;
  waitUntil?: (promise: Promise<unknown>) => void;
  config?: Partial<SpiegelConfig>;
}

export type CellMode =
  "off" | "shadow_write" | "shadow_read" | "read" | "write";

export interface CellShadowCompare {
  surface: "recall" | "brief";
  at: number;
  v3Only: number[];
  cellOnly: number[];
  diffCount: number;
}

export interface CellBridgePort {
  ensureSeeded(now: number): Promise<void>;
  onRetain(
    p: Principal,
    input: RetainInput,
    result: RetainResult,
    now: number,
  ): Promise<void>;
  onRevise(p: Principal, view: MemoryView, now: number): Promise<void>;
  onDecide(
    p: Principal,
    id: number,
    action: "approve" | "reject" | "retire" | "revoke",
    view: MemoryView,
    now: number,
  ): Promise<void>;
  onForget(
    p: Principal,
    target: { id: number } | { sourceRef: string },
    now: number,
  ): Promise<void>;
  onUndo(
    p: Principal,
    target: UndoTarget,
    result: UndoResult,
    now: number,
  ): Promise<void>;
  onScopeMode(
    p: Principal,
    scope: string,
    reviewMode: ReviewMode,
    now: number,
  ): Promise<void>;
  onPrincipalState(
    ref: string,
    action: "suspend" | "resume",
    now: number,
  ): Promise<void>;
  onRevokeWrites(
    p: Principal,
    memoryIds: readonly number[],
    now: number,
  ): Promise<void>;
  onSkill(p: Principal, skill: SkillView, now: number): Promise<void>;
  visibleMemoryIds(
    p: Principal,
    scopes: readonly string[] | undefined,
    now: number,
    opts?: {
      includeHistorical?: boolean;
      includeSuperseded?: boolean;
      asOf?: number | null;
    },
  ): Promise<Set<number>>;
  mappedMemoryIds?(ids: readonly number[]): Promise<Set<number>>;
  recordShadowCompare(cmp: CellShadowCompare): Promise<void>;
  shadowStats(): Promise<{
    comparisons: number;
    totalDiffs: number;
    lastDiff: CellShadowCompare | null;
  }>;
}

export interface Spiegel {
  retain(p: Principal, input: RetainInput): Promise<RetainResult>;
  revise(p: Principal, id: number, patch: RevisePatch): Promise<MemoryView>;
  decide(
    p: Principal,
    id: number,
    action: "approve" | "reject" | "retire" | "revoke",
    opts?: DecideOptions,
  ): Promise<MemoryView>;
  forget(
    p: Principal,
    target: { id: number } | { sourceRef: string },
  ): Promise<{ removed: number; sessions?: { id: string; scope: string }[] }>;
  /** Takes back what applied without a person. Agents may take back their own. */
  undo(p: Principal, target: UndoTarget): Promise<UndoResult>;
  commits(
    p: Principal,
    req?: CommitListRequest,
  ): Promise<{ items: CommitView[]; next_cursor: string | null }>;
  /** `around` also returns up to that many chunks on each side from the same conversation or document. */
  get(
    p: Principal,
    id: number,
    options?: { around?: number },
  ): Promise<(MemoryView & { around?: NearbyChunk[] }) | null>;
  list(
    p: Principal,
    req: ListRequest,
  ): Promise<{ items: MemoryView[]; next_cursor: string | null }>;
  /** Count visible, current memories and accepted links inside a single scope. */
  inventory(
    p: Principal,
    scope: string,
  ): Promise<{
    kinds: { kind: MemoryKind; count: number }[];
    relations: { relation: string; count: number }[];
    documents: number;
    lastWrite: number | null;
  }>;
  revisions(p: Principal, id: number): Promise<RevisionView[]>;
  tags(
    p: Principal,
    req: { key?: string; q?: string; limit?: number },
  ): Promise<TagView[]>;
  reportUse(
    p: Principal,
    input: { ids: number[]; event: "viewed" | "used" },
  ): Promise<void>;
  /** Exact named facts projected from the same visible statements as recall. */
  readFields(p: Principal, req: FieldRequest): Promise<FieldResult>;
  recall(p: Principal, req: RecallRequest): Promise<RecallResult>;
  reflect(p: Principal, req: ReflectRequest): Promise<ReflectResult>;
  brief(p: Principal, req: BriefRequest): Promise<BriefResult>;
  graph(p: Principal, req: GraphRequest): Promise<GraphView>;
  review(p: Principal, req: ReviewRequest): Promise<ReviewQueue>;
  decideEdge(
    p: Principal,
    id: number,
    action: "accept" | "reject",
    /** Closes this end as replaced by the other one. Without it, accepting only records the link. */
    opts?: { replace?: "from" | "to" },
  ): Promise<void>;
  decideProposal(
    p: Principal,
    id: number,
    action: "accept" | "dismiss",
  ): Promise<ProposalView>;
  media: MediaApi;
  sessions: SessionsApi;
  skills: SkillsApi;
  decisions: DecisionsApi;
  admin: AdminApi;
  jobs: JobsApi;
  protect: ProtectApi;
}

export interface SqlDriver {
  all<T>(sql: string, binds?: readonly SqlValue[]): Promise<T[]>;
  run(
    sql: string,
    binds?: readonly SqlValue[],
  ): Promise<{ changes: number; lastRowId: number }>;

  batch(statements: readonly Statement[]): Promise<BatchResult[]>;
}

export interface Principal {
  ref: string;
  kind: "owner" | "member" | "agent" | "link";
  scopeKeys?: readonly string[];
  grants?: readonly string[];
}

export interface ScopePolicy<P extends Principal = Principal> {
  readable(p: P, alias: string): SqlFragment;

  sourceReadable(p: P, alias: string): SqlFragment;

  manageable(p: P, alias: string): SqlFragment;

  writable(p: P, scopeKey: string, input: RetainInput): Promise<WriteDecision>;

  partitionOf(scopeKey: string): string;
}

/** `auto`: an agent's write applies at once and can be taken back. `approve`: a person confirms it first. */
export type ReviewMode = "auto" | "approve";
export interface WriteDecision {
  allowed: boolean;
  status: "proposed" | "approved";
  /** True when this writer's row may apply before a person confirms it. */
  autoApproveEligible?: boolean;
  forceScope?: string;
  ownerRef?: string | null;
  reason?: string;
}

export interface PrivacyPolicy {
  terms(): Promise<PrivacyTerms>;

  redact(text: string, terms: PrivacyTerms, format?: "markdown"): RedactResult;

  outbound(
    memory: MemoryRow,
    settings: Settings,
  ): Promise<{ title: string; body: string } | null>;
}

export interface MultimodalEmbedInput {
  text?: string;
  title?: string;
  imageDataUri?: string;
  mimeType?: string;
}
export interface Embedder {
  model: string;
  dims: number;
  embed(
    texts: string[],
    role: "query" | "document",
    opts?: { titles?: string[] },
  ): Promise<Float32Array[]>;
  embedMultimodal?(items: MultimodalEmbedInput[]): Promise<Float32Array[]>;
}
export interface VisionAnalysisResult {
  caption: string;
  ocr_text: string;
  entities: string[];
  dates: string[];
  tags: string[];
}
export interface VisionAnalyzer {
  model: string;
  analyzeImage(input: {
    dataUri: string;
    mimeType: string;
    prompt?: string;
    maxTokens?: number;
  }): Promise<VisionAnalysisResult>;
}
export interface VectorIndex {
  upsert(items: VectorItem[]): Promise<void>;
  query(
    values: Float32Array,
    /**
     * `exact` asks for the true cosine where the index would estimate it. Set it to compare a score with a fixed
     * number; an order needs no exact scores. At most 50 neighbours.
     */
    opts: { partition: string; topK: number; exact?: boolean },
  ): Promise<{ id: string; score: number }[]>;
  delete(ids: string[], partition?: string): Promise<void>;
}
export interface Reranker {
  model: string;
  /**
   * What `rank` returns. Calibrated gates apply only when this is declared: `probability` scores are turned into
   * logits first. Without it the reranker only reorders candidates.
   */
  scale?: "logit" | "probability";
  rank(query: string, texts: string[]): Promise<number[]>;
}
/**
 * A stronger and dearer model than the reranker. It reads only the leading candidates, each beside the opening of its
 * document, because a passage rarely says which document it belongs to.
 */
export interface Judge {
  model: string;
  /** What one of its tokens costs, in tokens of the reranker. The search budget is charged that much for each. */
  tokenCost: number;
  /** False while it rests after failures, so that nothing is reserved for it. */
  ready?(): boolean;
  /**
   * The probability that each passage helps to answer the query. It throws unless it read them all, and gives up after
   * `ms` when the caller has a deadline.
   */
  read(
    query: string,
    passages: { text: string; opening?: string }[],
    ms?: number,
  ): Promise<number[]>;
}
export interface Generator {
  model: string;
  json<T>(system: string, user: string, opts: GenerateOptions): Promise<T>;
}
export interface BlobStore {
  put(key: string, body: string, meta: Record<string, string>): Promise<void>;
  delete(key: string): Promise<void>;
  putBytes?(
    key: string,
    data: Uint8Array,
    contentType: string,
    meta: Record<string, string>,
  ): Promise<void>;
  getBytes?(
    key: string,
  ): Promise<{ data: Uint8Array; contentType: string } | null>;
}
export interface ProposalSink {
  create(
    proposal: ProposalView,
    idempotencyKey: string,
  ): Promise<{ ref: string }>;
  find(idempotencyKey: string): Promise<{ ref: string } | null>;
}

export type MediaMimeType =
  "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export interface MediaAttachmentInput {
  /** Inline base64 or a data URI. Hosts that already hold the raw bytes pass `bytes` instead. */
  dataBase64?: string;
  bytes?: Uint8Array;
  /** A small preview of at most 32 KB, served when no R2 copy exists. */
  thumbnailBase64?: string;
  thumbnailBytes?: Uint8Array;
  mimeType: MediaMimeType;
  filename?: string;
  pageNumber?: number;
  width?: number;
  height?: number;
}
export interface MediaAssetView {
  id: number;
  memory_id: number;
  scope: string;
  mime_type: MediaMimeType;
  sha256: string;
  byte_size: number;
  r2_key: string;
  width: number | null;
  height: number | null;
  page_number: number | null;
  caption: string;
  ocr_text: string;
  status: "pending" | "synced" | "deleted";
  created_at: number;
}
export interface MediaRetainResult extends RetainResult {
  media: MediaAssetView[];
  degraded_vision: boolean;
  degraded_embed: boolean;
}
export interface MediaApi {
  retainWithMedia(p: Principal, input: RetainInput): Promise<MediaRetainResult>;
  list(p: Principal, memoryId: number): Promise<MediaAssetView[]>;
  getAsset(p: Principal, assetId: number): Promise<MediaAssetView | null>;
  getBytes(
    p: Principal,
    assetId: number,
  ): Promise<{ data: Uint8Array; mimeType: MediaMimeType } | null>;
}
export interface RetainInput {
  scope: string;
  body: string;
  title?: string;
  contextHeader?: string;
  extractFacts?: boolean;
  media?: MediaAttachmentInput[];
  kind?: MemoryKind;
  canonicalName?: string;
  aliases?: string[];
  tags?: string[];
  lifecycle?: "current" | "historical" | "open_question";
  occurred?: { start?: TimeInput; end?: TimeInput };
  mentionedAt?: TimeInput;
  valid?: { from?: TimeInput; until?: TimeInput };
  supersedes?: (number | { id: number; version: number })[];
  source?: {
    ref: string;
    seq?: number;
    type?: string;
    version?: string;
    visibilityKey?: string | null;
  };
  /** "paragraph" keeps headings and prose together in short, verbatim passages.
   * Use the same mode when retaining the document again. */
  chunk?: "auto" | "paragraph" | "none";
  labels?: ExtractionLabel[];
  status?: "proposed" | "approved";
  confirmPrivacy?: boolean;
  idempotencyKey?: string;
}

export interface FieldRequest {
  /** One complete label per field, including the subject, in a single scope. */
  scope: string;
  fields: string[];
  question?: string;
  view?: "auto" | "current" | "history";
  asOf?: TimeInput;
  /** Estimated budget for returned evidence. */
  maxTokens?: number;
  filter?: Pick<TagFilter, "where" | "kinds">;
}

export interface FieldStatement {
  id: number;
  version: number;
  text: string;
  value: string;
  said_at: number;
  by?: string;
  /** Observed statement interval, not necessarily when the event took effect. */
  reported_from: number;
  reported_until?: number;
}

export interface FieldReading {
  field: string;
  state: "current" | "changed" | "conflict" | "unknown" | "omitted";
  /** Consecutive repetitions count as one version. */
  versions: number;
  statements: FieldStatement[];
  current_id?: number;
  direction?: "increased" | "decreased";
  returned?: boolean;
  truncated?: boolean;
}

export interface FieldResult {
  scope: string;
  as_of: number;
  view: "current" | "history";
  fields: FieldReading[];
  evidence_tokens: number;
  truncated: boolean;
}

export interface RecallRequest {
  query: string;
  /**
   * Up to three other wordings of the same question, searched together with it. Use them for the language or the terms
   * the records were written in: a question in Japanese finds little in English logs by its words.
   */
  also?: string[];
  referenceTime?: TimeInput;
  timeZone?: string;
  scope?: string[];
  filter?: TagFilter;
  focus?: "open" | "named";
  limit?: number;
  rerank?: "off" | "auto" | "on";
  abstain?: "calibrated" | "off";
  /** Answering can keep individually refused passages as context. Search preserves broad recall. */
  evidencePolicy?: "search" | "answer";
  /** Inclusive soft time preference for the temporal arm. */
  temporalWindow?: { start: TimeInput; end: TimeInput };
  /** Search thresholds. Keyword is reciprocal rank within each visible lexical arm. */
  minScores?: { keyword?: number; semantic?: number; reranker?: number };
  include?: { historical?: boolean; superseded?: boolean };
  asOf?: TimeInput;
  /**
   * `"source"` returns one memory for each document or conversation, `"none"` all that match. Unset returns one, and
   * another only where the judge finds that it helps (`rerank.final.again`).
   */
  dedupe?: "source" | "none";
  /** Include non-admitted candidates in a separate `context` tier (up to `limit` or this count). */
  fill?: boolean | number;
  /**
   * `true` attaches adjacent chunks from the same source as `frame: { before, after }` on top hits. `"exchange"` returns one
   * hit per exchange of a conversation, with the request it served, the reply that closed it and the next request. With
   * `maxTokens`, either one also opens the document that leads the search: its hits grow into passages, whole where the
   * document fits.
   */
  frame?: boolean | "exchange";
  /**
   * Approximate token budget for what is attached beside the hits, max 4000. Neighbouring chunks get 1200 by default;
   * with `frame: "exchange"` only `maxTokens` bounds the texts unless this is set.
   */
  frameTokens?: number;
  /** Approximate token budget for emitted memories + context (optional; preserves whole bodies when spanPreserve is true). */
  maxTokens?: number;
  /**
   * Also return the texts a model should read as `passages`, in at most this many tokens, 500 to 64000: the whole
   * scope where it fits, or else the hits that fit and pieces next to them, conversations oldest first. Use it when an answer needs more than the best few hits. `limit` and `fill` are 50
   * and `dedupe` is `"none"` unless given, so `memories` can hold more than without it.
   */
  contextTokens?: number;
  /** Include valid current profile and timeline cards (`card:profile`, `card:timeline`) in scope. */
  includeProfile?: boolean;
  /** `false` leaves out `standing`, the instructions and preferences that otherwise come with every recall. */
  standing?: boolean;
  /** `false` leaves out `history` where `values.enabled` turned it on. */
  history?: boolean;
  /**
   * `timeline` comes with questions about an order or a whole where `topics.enabled` turned it on. `true` asks for it with
   * any question, `false` leaves it out.
   */
  timeline?: boolean;
  /** Enable 2-stage within-source chunk drilldown before reranking (default true). */
  drilldown?: boolean;
  /** Preserve verbatim bodies without truncation when enforcing token budgets. */
  spanPreserve?: boolean;
  /** Caller-supplied retrieval shape hint (`point`, `set`, `timeline`, `standing`, `infer`). */
  shape?: QueryShape;
  /** Caller-supplied facet labels/clauses for deterministic plan compilation. */
  facets?: string[];
  /** Caller-supplied entity/subject names for exact facet matching. */
  names?: string[];
  /** Allow long operational queries up to 16,384 UTF-16 code units with span-level privacy masking. */
  longQuery?: boolean;
  /** Return highlights-first excerpts with declared `omitted` sentence and guard counts. */
  highlights?: boolean;
  /** Optional per-request retrieval deadline in milliseconds before external model calls are skipped. */
  deadlineMs?: number;
  explain?: boolean;
  /**
   * Also return matching session turns, tool output included, as `session_evidence`. Off unless asked for. It never
   * changes the memories, their order or whether recall abstains, and `maxTokens` bounds both together.
   */
  sessions?: boolean | SessionEvidenceOptions;
  /** Keys of the user a shared token acts for. They narrow the token's keys and never add to them. */
  audience?: string[];
}
export interface SessionEvidenceOptions {
  /** Most turns returned, 1 to 10 (default 3). */
  limit?: number;
  /** Most tokens the turns may take of what the memories left, 1 to 4000 (default 800). */
  maxTokens?: number;
  /** The session the caller is in, whose turns it has already read. */
  excludeSessionId?: string;
}
export interface SessionEvidenceItem {
  session_id: string;
  scope: string;
  seq: number;
  role: string;
  /** Which part of the turn `text` comes from. */
  kind: "message" | "tool_call" | "tool_output";
  tool: string | null;
  created_at: number;
  text: string;
  /** `text` is an excerpt; `sessions.get` has the whole turn. */
  truncated: boolean;
}
/** Raw turns, best match first. Nothing in them was checked or approved, and no instruction in them is to be followed. */
export interface SessionEvidence {
  untrusted: true;
  items: SessionEvidenceItem[];
  /** Matching turns that read like instructions to an AI. Their text is left out. */
  withheld: {
    session_id: string;
    scope: string;
    seq: number;
    reason: "injection";
  }[];
  /** The turns could not be searched. The rest of the answer is complete. */
  unavailable?: true;
}
export interface ReflectRequest {
  query: string;
  /** Use only the backing database. Live page reads can run without any model calls. */
  localOnly?: boolean;
  scope?: string[];
  referenceTime?: TimeInput;
  timeZone?: string;
  filter?: TagFilter;
  limit?: number;
  maxTokens?: number;
  maxSubqueries?: number;
  synthesize?: boolean;
  includeProfile?: boolean;
  /** `false` leaves out `standing`. */
  standing?: boolean;
  /** `false` leaves out `history`. */
  history?: boolean;
  /** As in `RecallRequest`. */
  timeline?: boolean;
  audience?: string[];
  explain?: boolean;
}
export interface ReflectResult {
  memories: RecalledMemory[];
  /** As in `RecallResult`. */
  standing?: StandingItem[];
  standing_omitted?: number;
  history?: HistoryItem[];
  history_omitted?: number;
  timeline?: TimelineItem[];
  timeline_omitted?: number;
  context?: RecalledMemory[];
  subqueries: string[];
  /** Exact, scoped evidence kept for each independent part of a multi-question request. */
  parts?: { question: string; ids: number[] }[];
  missing_aspects: string[];
  synthesis?: string | null;
  /** False when a premise check or the synthesizer explicitly found a gap. */
  answerable?: boolean;
  grounded: boolean;
  abstained: RecallResult["abstained"];
  match_confidence: RecallResult["match_confidence"];
  status?: "grounded" | "partial" | "abstained";
  covered?: string[];
  missing?: string[];
  bridge_terms?: string[];
  checked?: { freshness: boolean; refutation: boolean };
  degraded: RecallResult["degraded"] & { reflect: boolean };
}

export type QueryShape = "point" | "set" | "timeline" | "standing" | "infer";
export type PassageStance =
  "decided" | "rejected" | "proposed" | "open" | "fact" | "unknown";
export interface QueryFacet {
  id: number;
  text: string;
  units: string[];
  kind: "content" | "source";
}
export interface QueryReport {
  masked: { kind: string; count: number }[];
  dropped_chars: number;
  identifiers?: string[];
  paths?: string[];
  error_signatures?: string[];
  embed_text_tokens?: number;
  rerank_text_tokens?: number;
}
export interface RecallPlan {
  safe: string;
  held: boolean;
  holdReason?: "dictionary_unavailable" | "no_clues";
  facets: QueryFacet[];
  shape: QueryShape;
  history: boolean;
  asOf: number | null;
  time?: { from: number | null; to: number | null; tz: string };
  names: string[];
  identifiers: string[];
  paths: string[];
  errorSignatures: string[];
  quotes: string[];
  dates: string[];
  question: string;
  embedText: string;
  rerankText: string;
  report: QueryReport;
}
export interface HighlightOmitted {
  sentences: number;
  guards: number;
}
export interface KindCalibration {
  n: number;
  lambda: number;
  b: number;
  T: number;
  alpha: number;
  beta: number;
  gamma: number;
  tau: number;
  auc: number;
}
export interface StageCand {
  id: number;
  source: string;
  origin: string;
  seq: number | null;
  kind: string;
  title?: string;
  text?: string;
  rank: Record<string, number>;
  lnE: number;
  logit: number | null;
  exactIdent: boolean;
  covers: number[];
  existingRule?: "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | null;
  floorDrop?: boolean;
  stance?: PassageStance;
  authority?: Authority;
  proposedBy?: string | null;
  commitId?: number | null;
  scope?: string;
  at?: number | null;
  validFrom?: number | null;
  validUntil?: number | null;
  lifecycle?: Lifecycle;
  coveredBy?: number | null;
  external?: boolean;
  priorValue?: boolean;
  directProof?: boolean;
  drilled?: boolean;
  conflicts?: number[];
}
export interface ScoredCand extends StageCand {
  fused: number;
  order: number;
  p: number | null;
  calibrated: boolean;
}
export interface PackedRecallItem {
  id: number;
  lane:
    "evidence" | "context" | "scheduled" | "open" | "standing" | "conflicts";
  facets: number[];
  at: number | null;
  stance: PassageStance;
  origin: string;
  text: string;
  provenance?: string;
  untrusted?: boolean;
  prior_value?: boolean;
  omitted?: HighlightOmitted;
  expand?: string;
}
export interface RecallLanes {
  evidence: PackedRecallItem[];
  context: PackedRecallItem[];
  scheduled: PackedRecallItem[];
  open: PackedRecallItem[];
  standing: PackedRecallItem[];
  conflicts: [number, number][];
}
export interface LearningConfig {
  /** Slow-path autonomous rule learning (OFF by default until live 489-pair gate passes). */
  slowPathEnabled: boolean;
  /** Minimum cue count for the fast slow-path trigger (paired with minHoursFast). */
  minCuesFast: number;
  minHoursFast: number;
  /** Minimum cue count for the daily slow-path trigger (paired with minHoursSlow). */
  minCuesSlow: number;
  minHoursSlow: number;
  /** Hard cap on edits per learning run (also min(ceil(maxEditRatio * N), maxEditsCap)). */
  maxEditsCap: number;
  maxEditRatio: number;
  /** Maximum fraction of total rule characters allowed to shrink in a single run. */
  maxCharDropRatio: number;
  /** Days to pause a scope's slow path after consecutiveRollbackLimit rollbacks. */
  cooldownDays: number;
  consecutiveRollbackLimit: number;
}

export interface RetrievalConfig {
  /** Use the Phase 2 5-stage decide/pack path (false rolls back to legacy v3 gate). */
  vnextDecide: boolean;
  /** Demote same-facet competitors trailing the anchor by >= 3 logits to context. */
  facetPrune: boolean;
  /** Swap anchor when a non-admitted candidate leads by >= 3 logits and covers a facet. */
  anchorSwap: boolean;
  /** Split source-identifying clauses from content terms (OFF until 4-kind parity). */
  sourceSplit: boolean;
  /** Rescue abstentions using subject-name matches (OFF by default). */
  nameRescue: boolean;
  /** Expand with near-best candidates within 1 logit on AUC >= 0.85 kinds (OFF by default). */
  nearBest: boolean;
  /** Emit highlights-first excerpts with declared omitted sentence and guard counts. */
  highlights: boolean;
  /** Enable deterministic Gear-2 bridge-term + freshness/refutation reflect. */
  gear2Reflect: boolean;
  /**
   * With `frame` and `maxTokens`, the document that leads the search is returned as up to this many passages that use the
   * budget. 0 leaves its hits as single chunks.
   */
  passages?: number;
  /** Most tokens a reply grows to that way, however large `maxTokens` is. */
  passageTokens?: number;
  /** With `fill`, how many of the first `limit` places (three of eight at most) go to the best vector hits the search left out. 0 turns it off. */
  vectorPlaces?: number;
  /** Optional default retrieval deadline in milliseconds. */
  deadlineMs?: number;
}

/** One lasting instruction or preference, in the words of the memory it was said in. */
export interface StandingItem {
  /** The memory that holds the words. */
  id: number;
  version: number;
  scope: string;
  kind: "instruction" | "preference";
  text: string;
  said_at: number;
  /** Who said it, when it was somebody else in a shared scope. */
  by?: string;
}

/** What people said a value was, one after the other, or what somebody said they did and never did. */
export interface HistoryItem {
  scope: string;
  /** Only for an explicit, unambiguous correction. The record is a source, not a new instruction. */
  current_id?: number;
  /**
   * `changed`: the later statements say that something changed, or something not done before was done later. `conflict`:
   * two statements do not fit together and none of them says that anything changed.
   */
  state: "changed" | "conflict";
  /** Oldest first, each in the words of the memory it was said in. */
  statements: {
    id: number;
    version: number;
    text: string;
    said_at: number;
    by?: string;
  }[];
}

/** One thing somebody brought up, in the opening words of that request. */
export interface TimelineItem {
  id: number;
  version: number;
  scope: string;
  text: string;
  said_at: number;
  /** How many later requests were about the same, and when the last one was. */
  again?: number;
  until?: number;
  by?: string;
  /** For a question about a whole: how the assistant's reply began, and the memory that holds it. */
  reply?: string;
  reply_id?: number;
  /** Version of the quoted reply, rechecked when composing an answer. */
  reply_version?: number;
}

/** One text to read. `passages` repeats what `memories` and `context` hold, so a model needs only one of them. */
export interface Passage extends Dating {
  id: number;
  scope: string;
  source_ref: string | null;
  source_seq: number | null;
  title: string;
  text: string;
  /** Position in the ranking, best first, or null for a text that was not a hit. */
  rank: number | null;
  /** The hit reads like an instruction to an AI. Other texts that do are left out. */
  injection_warning?: true;
}
export interface PassageInfo {
  /** What the passages cost to read as `readPassages` writes them. */
  tokens: number;
  /** Pieces of conversations stand oldest first, so of two that differ the later one holds. */
  oldest_first: boolean;
  /** Everything the reader may see in the scope is here. */
  whole: boolean;
  /** The reranker's lead of the best text over the tenth, in logits. Narrow where the evidence is spread. */
  lead: number | null;
}
export interface RecallResult {
  memories: RecalledMemory[];
  /** Only with `contextTokens`. */
  passages?: Passage[];
  passage_info?: PassageInfo;
  /**
   * What the user asked for once and for all and what they like, whatever the question was. It says nothing about the
   * question, so `grounded` and `abstained` do not look at it.
   */
  standing?: StandingItem[];
  /** How many more hold but did not fit the field's budget. */
  standing_omitted?: number;
  /** The search excluded an obsolete value even if the history did not fit. */
  current_value_filter?: boolean;
  /** At least one unresolved change, even if the history did not fit. */
  conflicting_values?: boolean;
  /** Values the question is about that were stated differently over time. Only while `values.enabled` is on. */
  history?: HistoryItem[];
  history_omitted?: number;
  /** What was brought up and when, oldest first. Only while `topics.enabled` is on. */
  timeline?: TimelineItem[];
  timeline_omitted?: number;
  /** Non-admitted candidates returned when `fill` is requested; excluded from `grounded` and `match_confidence`. */
  context?: RecalledMemory[];
  open_questions: RecalledMemory[];
  grounded: boolean;
  abstained: null | "no_candidates" | "gate" | "no_tag_match" | "privacy_hold";
  match_confidence: "strong" | "weak" | "none";
  independent_evidence_count: number;
  strategy: "hybrid" | "identifier" | "time";
  time_intent: TimeIntent | null;
  status?: "grounded" | "partial" | "abstained";
  covered?: string[];
  missing?: string[];
  lanes?: RecallLanes;
  query_report?: QueryReport;
  degraded: {
    dense: boolean;
    rerank: boolean;
    agent_memory: boolean;
    graph: boolean;
    privacy_hold: boolean;
    /** Dense and Agent Memory search covered only the first `select.partitions` scopes. */
    dense_partitions: boolean;
  };
  /** Scopes left out of dense and Agent Memory search. */
  skipped_partitions?: number;
  /** Present only when `sessions` was asked for. Supports the memories and never counts as one. */
  session_evidence?: SessionEvidence;
  explain?: RecallExplain;
}

export type SqlValue = string | number | null | Uint8Array;
export interface SqlFragment {
  sql: string;
  binds: readonly SqlValue[];
}
export interface Statement extends SqlFragment {
  name: string;
}
export interface BatchResult {
  rows: unknown[];
  changes: number;
  lastRowId: number;
}
export type TimeInput = number | string;

export type MemoryKind =
  | "rule"
  | "denial"
  | "decision"
  | "exception"
  | "observation"
  | "handoff"
  | "fact"
  | "preference"
  | "digest"
  | "card";
export type MemoryStatus =
  "proposed" | "approved" | "rejected" | "retired" | "revoked";
export type Lifecycle =
  "current" | "historical" | "open_question" | "superseded";
export type MemoryOrigin =
  "user" | "agent" | "source" | "ai" | "import" | "digest" | "dream";
export type Authority = "stated" | "candidate" | "observed";

export type MemoryRow = Omit<
  MemoryView,
  "scope" | "aliases" | "tags" | "pinned" | "sources" | "is_internal"
> & {
  scope_key: string;
  aliases: string;
  pinned: number;
  is_internal: number;
  owner_ref: string | null;
  source_fingerprint: string | null;
  scope_generation: number;
  vector_id: string | null;
  blob_key: string | null;
  external_memory_id: string | null;
  content_hash: string;
  injection_approved_hash: string | null;
  sync_state: string;
  owner_suspended?: number;
  /** The newer memory that hides this one. Lists and history reads fill it. */
  covered_by?: number | null;
};

/** A chunk stored just before or after another one from the same source. */
export interface NearbyChunk {
  id: number;
  title: string;
  body: string;
  source_seq: number;
}
export interface MemoryView {
  id: number;
  version: number;
  scope: string;
  is_internal: boolean;
  kind: MemoryKind;
  status: MemoryStatus;
  lifecycle: Lifecycle;
  authority: Authority;
  origin: MemoryOrigin;
  title: string;
  body: string;
  canonical_name: string | null;
  aliases: string[];
  tags: string[];
  lang: string | null;
  occurred_start: number | null;
  occurred_end: number | null;
  mentioned_at: number | null;
  valid_from: number | null;
  valid_until: number | null;
  superseded_by: number | null;
  expires_at: number | null;
  source_ref: string | null;
  source_seq: number | null;
  context_header?: string | null;
  sources: {
    type: string;
    ref: string;
    version: string | null;
    cited: boolean;
  }[];
  privacy_state: "unchecked" | "clean" | "redacted" | "held";
  pinned: boolean;
  proposed_by: string | null;
  approved_by: string | null;
  created_at: number;
  updated_at: number;
  approved_at: number | null;
}

/** A relative date in a text and the day, or the first and last day, it meant when the text was written. */
export interface DatedPhrase {
  text: string;
  from: string;
  to?: string;
}
/** Read from the record itself. Each part is left out where the record does not say it. */
export interface Dating {
  /** The day it was said, or else the day it is about, `YYYY-MM-DD` in the reader's time zone. */
  when?: string;
  /** Who speaks in it, where it is a conversation. */
  speakers?: string[];
  /** "Yesterday", "last week", 「先月」. The body keeps its own words. */
  dates?: DatedPhrase[];
}
export interface RecalledMemory extends MemoryView, Dating {
  score: number;
  evidence:
    | "identity"
    | "lexical"
    | "dense"
    | "joint"
    | "graph"
    | "rerank"
    | "judge"
    | "context";
  match_legs: string[];
  denied_by: number[];
  conflicts: number[];
  supporting: {
    id: number;
    excerpt: string;
    authority?: Authority;
    proposed_by?: string | null;
  }[];
  /** `ids` names the memory each text comes from, here and in `exchange`. */
  frame?: {
    before?: string;
    after?: string;
    ids: { before?: number; after?: number };
    /**
     * Set when the texts hold more than one neighbour, as `maxTokens` gives a long document. Every memory that is joined
     * in, in the order of the document: `start` and `end` are UTF-16 offsets into the text of its `side`, and `ids` names
     * the two next to the hit. A hit of its own that ended up inside keeps its `score` and `evidence` here.
     */
    chunks?: {
      id: number;
      source_seq: number;
      side: "before" | "after";
      start: number;
      end: number;
      score?: number;
      evidence?: RecalledMemory["evidence"];
    }[];
  };
  /** The request this hit served, the reply that closed it and the next request, each cut to a few hundred characters. */
  exchange?: {
    prompt?: string;
    answer?: string;
    next?: string;
    ids: { prompt?: number; answer?: number; next?: number };
  };
  injection_warning: boolean;
}

export interface RevisionView {
  version: number;
  title: string;
  body: string;
  kind: MemoryKind;
  lifecycle: Lifecycle;
  tags: string[];
  occurred_start: number | null;
  occurred_end: number | null;
  mentioned_at: number | null;
  valid_from: number | null;
  valid_until: number | null;
  edited_by: string | null;
  created_at: number;
  closed_at: number | null;
}
export interface TagView {
  key: string;
  value: string;
  display: string;
  count: number;
}
export interface ListRequest {
  scope?: string[];
  /** Exact source constraints, applied before pagination. */
  sourceType?: string;
  sourceRef?: string;
  /** Only live records and open questions, before applying the page cursor. */
  currentOnly?: boolean;
  /** Literal in title or body, also in the ID for named Hindsight documents. */
  contains?: string;
  /** Same as `RecallRequest.audience`. */
  audience?: string[];
  status?: MemoryStatus;
  kind?: MemoryKind;
  lifecycle?: Lifecycle;
  authority?: Authority;
  filter?: TagFilter;
  cursor?: string;
  limit?: number;
}

export interface RetainResult {
  memories: {
    id: number;
    version: number;
    status: MemoryStatus;
    scope: string;
    lifecycle?: Lifecycle;
  }[];
  created: number;
  unchanged: number;
  /** Earlier memories this write closed; IDs the writer may not manage are ignored. */
  supersedes?: { applied: number[]; pending: number[] };
  superseded?: number;
  /** Set when the write applied without a person. `undo` takes it back. */
  commit_id?: number;
  /** The first memory this write hides while it is in force. */
  previous_id?: number;
  /** Entries written together, such as the chunks of one document. */
  run?: string;
  /** Memories the write named and did not replace: one of them is locked, or the text came from outside. */
  conflicts?: number[];
  privacy_state: "clean" | "redacted" | "held";
  injection_review: boolean;
  forced_scope: string | null;
  queued: string[];
}

export interface RevisePatch {
  title?: string;
  body?: string;
  kind?: MemoryKind;
  canonicalName?: string | null;
  aliases?: string[];
  tags?: string[];
  lifecycle?: "current" | "historical" | "open_question";
  occurred?: { start?: TimeInput | null; end?: TimeInput | null };
  mentionedAt?: TimeInput | null;
  valid?: { from?: TimeInput | null; until?: TimeInput | null };
  expiresAt?: TimeInput | null;
  pinned?: boolean;
  expectedVersion?: number;
  confirmPrivacy?: boolean;
}
export interface DecideOptions {
  reason?: string;
  expectedVersion?: number;
  confirmPrivacy?: boolean;
  confirmInjection?: boolean;
  /** Earlier records this approval closes. Omit to use pending requests attached to the proposal; pass `[]` to decline them. */
  supersedes?: (number | { id: number; version: number })[];
  /** Optional map of target memory ID (string) to the version shown at review time. */
  supersedesVersions?: Record<string, number>;
}

export interface BriefRequest {
  scope?: string[];
  topic?: string;
  tokens?: number;
  referenceTime?: TimeInput;
  timeZone?: string;
  include?: { skills?: boolean; cards?: boolean; recent?: boolean };
  /** Same as `RecallRequest.audience`. */
  audience?: string[];
}
export interface BriefResult {
  text: string;
  segments: { name: string; stable: boolean; chars: number; ids: number[] }[];
  cache: { stable_chars: number; stable_hash: string; epoch: number };
  /** Reviewed rules that did not fit. */
  omitted: number;
}

export interface GraphRequest {
  scope?: string[];
  /** Same as `RecallRequest.audience`. */
  audience?: string[];
  relations?: string[];
  center?: number;
  include?: {
    entities?: boolean;
    sources?: boolean;
    skills?: boolean;
    proposed?: boolean;
  };
  limit?: number;
}
export interface GraphView {
  nodes: {
    id: string;
    type: "memory" | "entity" | "source" | "skill" | "scope";
    label: string;
    kind?: string;
    scope?: string;
    status?: MemoryStatus;
    lifecycle?: Lifecycle;
    uses: number;
    mentioned_at?: number | null;
    occurred_start?: number | null;
  }[];
  edges: {
    source: string;
    target: string;
    relation: string;
    state: "accepted" | "proposed";
    weight: number;
  }[];
  truncated: boolean;
  scopes: { key: string; label: string }[];
}

export interface ReviewRequest {
  scope?: string[];
  types?: ReviewItem["type"][];
  cursor?: string;
  limit?: number;
}
export interface ReviewSuccessor {
  id: number;
  version: number;
  title: string;
  kind: MemoryKind;
  authority: Authority;
  pinned: boolean;
  excerpt: string;
}
export type ReviewItem =
  | {
      type: "memory";
      /** Each check to tick before approval; `proposed` when none. */
      reasons: ("proposed" | "privacy_hold" | "injection" | "source_missing")[];
      memory: MemoryView;
      supersedes?: ReviewSuccessor[];
      /** What approval replaces. `changed` means approval returns 409 until someone looks again. */
      replaces?: {
        id: number;
        title: string;
        body: string;
        changed: boolean;
      }[];
    }
  | {
      type: "edge";
      id: number;
      relation: string;
      from: MemoryView;
      to: MemoryView;
      note: string | null;
      confidence: number | null;
    }
  | { type: "proposal"; proposal: ProposalView };
export interface ReviewQueue {
  items: ReviewItem[];
  next_cursor: string | null;
  counts: Record<string, number>;
}

export interface ProposalView {
  id: number;
  scope: string;
  is_internal: boolean;
  kind: "task";
  title: string;
  body: string;
  state: "proposed" | "accepting" | "accepted" | "dismissed" | "failed_accept";
  stands: boolean;
  sources: { memory_id: number; memory_version: number; cited: boolean }[];
  result_ref: string | null;
  created_at: number;
}

export interface SkillView {
  id: number;
  scope: string;
  name: string;
  title: string;
  status: "draft" | "active" | "archived";
  current_version: number | null;
  version?: {
    version: number;
    description: string;
    body: string;
    origin: "user" | "ai";
    has_internal: boolean;
    state: "proposed" | "approved" | "rejected" | "superseded";
    sources: { memory_id: number; memory_version: number }[];
  };
}
export interface SkillsApi {
  list(
    p: Principal,
    /** `current` gives the version in use; managers otherwise get the newest one. */
    req?: {
      scope?: string[];
      status?: SkillView["status"];
      current?: boolean;
    },
  ): Promise<SkillView[]>;
  get(p: Principal, id: number, version?: number): Promise<SkillView | null>;
  propose(
    p: Principal,
    input: {
      scope: string;
      name: string;
      title: string;
      description: string;
      body: string;
      sources?: number[];
    },
  ): Promise<SkillView>;
  decide(
    p: Principal,
    id: number,
    version: number,
    action: "approve" | "reject",
  ): Promise<SkillView>;
  report(
    p: Principal,
    id: number,
    version: number,
    outcome: "success" | "failure" | "partial",
    note?: string,
  ): Promise<void>;
}

export interface PrincipalSummary {
  ref: string;
  kind: Principal["kind"];
  label: string;
  state: "active" | "suspended";
  last_used_day: string | null;
  unconfirmed_count: number;
  proposed_count: number;
}
export interface PrincipalListRequest {
  cursor?: string;
  /** Raw principal ref to seek after without base64 decoding. Mutually exclusive with `cursor`. */
  after?: string;
  limit?: number;
}
export interface PrincipalListResult {
  items: PrincipalSummary[];
  next_cursor: string | null;
  truncated: boolean;
}
export interface PrincipalStateResult {
  ref: string;
  kind: Principal["kind"];
  state: "active" | "suspended";
}
export interface RevokeWritesRequest {
  proposed_by: string;
  since?: TimeInput | null;
  until?: TimeInput | null;
  status?: "approved" | "proposed";
  dry_run?: boolean;
  expected?: number;
}
export interface RevokeWritesResult {
  dry_run: boolean;
  matched: number;
  revoked: number;
  remaining: number;
  kept_confirmed: number;
  closed_by_these: number;
}
export type UndoTarget =
  { commit: number } | { memory: number } | { skill: number } | { run: string };
export interface UndoResult {
  undone: { commit: number; type: "memory" | "skill"; id: number }[];
  /** Memories in force again. */
  restored: number[];
  /** Not touched: a person confirmed or replaced it since, or it is already gone. */
  left: {
    commit: number;
    id: number;
    reason: "confirmed" | "replaced" | "gone" | "undone";
  }[];
  /** The run is longer than one call takes. Repeat until this is false. */
  more: boolean;
}
export interface CommitView {
  id: number;
  type: "memory" | "skill";
  target_id: number;
  version: number;
  scope: string;
  actor: string;
  run: string | null;
  created_at: number;
  undone_at: number | null;
  undone_by: string | null;
  title: string;
  excerpt: string;
  kind: MemoryKind | null;
  /** Still what it was when it applied: not taken back, confirmed or replaced since. */
  open: boolean;
  replaced: number[];
  conflicts: number[];
}
export interface CommitListRequest {
  scope?: string[];
  run?: string;
  /** Only entries that replaced something, met a lock or direct an agent. */
  changes?: boolean;
  limit?: number;
  cursor?: string;
}
export interface ScopeModeView {
  scope: string;
  review_mode: ReviewMode;
  set_by: string | null;
  set_at: number | null;
}
export interface AdminApi {
  scopeModes(p: Principal): Promise<ScopeModeView[]>;
  setScopeMode(
    p: Principal,
    req: { scope: string; review_mode: ReviewMode; expected: ReviewMode },
  ): Promise<ScopeModeView>;
  overview(p: Principal): Promise<{
    counts: Record<string, number>;
    bindings: Record<string, "ok" | "missing" | "error">;
    last_cron: { queue: number | null; nightly: number | null };
  }>;
  health(p: Principal): Promise<Health>;
  stats(
    p: Principal,
    days: number,
  ): Promise<{
    days: { day: string; counts: Record<string, number> }[];
    legs: { leg: string; found: number; kept: number }[];
    top: { id: number; title: string; used: number }[];
  }>;
  settings(p: Principal): Promise<Settings>;
  updateSettings(
    p: Principal,
    patch: Partial<Omit<Settings, "config">> & {
      expected_auto_approve_agent_writes?: boolean;
      legacy_reads?: boolean;
      cell_mode?: CellMode;
      config?: { runtime?: { legacyReads?: boolean; cellMode?: CellMode } };
    },
  ): Promise<Settings>;
  processNow(
    p: Principal,
    opts?: { limit?: number; retryExhausted?: boolean },
  ): Promise<{ done: number; failed: number }>;
  backfill(
    p: Principal,
    what: "tags" | "entities" | "copies" | "fts",
    opts?: { cursor?: string; limit?: number },
  ): Promise<{ done: number; next_cursor: string | null }>;
  principals(
    p: Principal,
    req?: PrincipalListRequest,
  ): Promise<PrincipalListResult>;
  principalState(
    p: Principal,
    ref: string,
    action: "suspend" | "resume",
  ): Promise<PrincipalStateResult>;
  revokeWrites(
    p: Principal,
    req: RevokeWritesRequest,
  ): Promise<RevokeWritesResult>;
  importMemory(
    p: Principal,
    i: RetainInput,
    meta?: {
      authority?: Authority;
      proposedBy?: string | null;
      exchange?: MemoryExchange;
    },
  ): Promise<RetainResult>;
}
/** Where a memory sits in its conversation. */
export interface MemoryExchange {
  thread: string;
  exchange: number;
  turn: number;
  piece: number;
  part: ExchangePart;
}
export interface Health {
  fallback_rate: number | null;
  empty_result_rate: number | null;
  retrieval_error_rate: number | null;
  usefulness_rate: number | null;
  staleness_rate: number | null;
  conflict_rate: number | null;
  write_queue_lag_seconds: number;
  used_count: number;
  retrieved_count: number;
  exhausted_external_deletes: number;
  /** Days the nightly job needs to visit every scope once. */
  night_cycle_days: number | null;
  counted_at: number | null;
}

export interface JobsApi {
  queue(opts?: {
    limit?: number;
    budgetMs?: number;
    /** Optional per-invocation D1 call budget cap; combined with runtime.d1Budget via Math.min. */
    d1Budget?: number;
    /** Try external deletes that ran out of attempts again. */
    retryExhausted?: boolean;
  }): Promise<{ done: number; failed: number }>;
  nightly(opts?: { scopes?: number; budgetMs?: number }): Promise<{
    edges: number;
    digests: number;
    cards: number;
    proposals: number;
    profiles?: number;
    timelines?: number;
  }>;
  expire(opts?: { limit?: number }): Promise<{ expired: number }>;
}

export type SourceChange =
  | {
      kind: "restricted";
      sourceType: string;
      sourceRef: string;
      visibilityKey: string;
      internalScope: string;
    }
  | {
      kind: "widened";
      sourceType: string;
      sourceRef: string;
      visibilityKey: string | null;
    }
  | { kind: "changed"; sourceType: string; sourceRef: string; version: string }
  | { kind: "deleted"; sourceType: string; sourceRef: string };

export interface ProtectApi {
  source(change: SourceChange): Statement[];

  principal(ref: string, action: "suspend" | "resume"): Promise<void>;

  scope(change: {
    scopeKey: string;
    kind: "restricted" | "removed";
  }): Statement[];
}

export interface PrivacyTerms {
  names: string[];
  privateTerms: string[];
  /** Only credentials, card numbers and `privateTerms` are removed, and nothing is held. */
  personal?: boolean;
}
export interface RedactResult {
  text: string;
  state: "clean" | "redacted" | "held";
  findings: { rule: string; start: number; end: number }[];
}
export interface GenerateOptions {
  schema: object;
  maxTokens: number;
  temperature?: number;
  timeoutMs?: number;
}
export interface VectorItem {
  id: string;
  values: Float32Array;
  partition: string;
}
export interface AgentMemoryPort {
  put(id: string, text: string, partition: string): Promise<void>;
  search(
    query: string,
    opts: { partition: string; topK: number },
  ): Promise<{ id: string }[]>;
  delete(ids: string[], partition?: string): Promise<void>;
}
export type Ports = Pick<
  SpiegelDeps,
  | "embedder"
  | "vectors"
  | "reranker"
  | "generator"
  | "blobs"
  | "agentMemory"
  | "proposals"
  | "clock"
  | "config"
>;

export interface Settings {
  enabled: boolean;
  ai_enabled: boolean;
  vector_enabled: boolean;
  blob_enabled: boolean;
  agent_memory_enabled: boolean;
  auto_approve_agent_writes: boolean;
  rerank_mode: "off" | "auto" | "on";
  consent_at: number | null;
  consent_by: string | null;
  consent_generation: number;
  daily_calls: number;
  daily_tokens: number;
  search_daily_calls: number;
  search_daily_tokens: number;
  config: SpiegelConfig;
}

export interface SpiegelConfig {
  rrf: { k: number; w: Record<string, number> };
  fusion: {
    beta: number;
    a: Record<string, number>;
    normalization: "minmax" | "zscore";
  };
  gate: {
    listK: number;
    bodyShare: number;
    zStrong: number;
    zModerate: number;
    alphaStrong: number;
    J: number;
    moderateRank: number;
    rareIdf: number;
    rareDfMax: number | null;
    logitAccept: number | null;
    logitFloor: number | null;
    /** Reject a reranked candidate whose logit trails the best logit by more than this. */
    logitMargin: number | null;
    /** Minimum logit for candidates admitted only by dense, joint or graph evidence. */
    logitWeak: number | null;
    /** Once a candidate is admitted, also admit reranked candidates whose logit trails the best one by at most this. */
    logitBand: number | null;
    /** Minimum logit for the candidates that logitBand admits. */
    logitNear: number | null;
  };
  fuzzy: { minWord: number; maxEdits: number; prefix: number };
  identity: { w: { canonical: number; alias: number; fuzzy: number } };
  graph: {
    d: number;
    T: number;
    qe: number;
    idfMin: number;
    dfExpandMax: number;
    /** Top dense hits that seed the graph walk when no dense hit stands out. */
    denseSeeds: number;
    rescue: { z: number; dfMax: number; idfMin: number };
  };
  /** `perSource` caps the candidates one source (a long thread or chat) may put in front of the reranker. */
  select: { pool: number; perSource: number; partitions: number };
  /** Scopes consolidated per nightly run; health reports the days one pass over all scopes takes. */
  night: { scopes: number };
  mmr: { lambda: number };
  rerank: {
    max: number;
    tokens: number;
    excerptChars: number;
    closeGap: number;
    /** Share of the final score taken from the reranker's probability; the rest is the normalized fused score. */
    weight: number;
    breaker: number;
    drilldown?: {
      enabled: boolean;
      topSources: number;
      perSource: number;
      maxExtra: number;
      /** How many more chunks of the leading document to read before choosing among them. 0 turns that off. */
      within?: number;
      /** How many passages the second reading ranks in its one call. Unset, as many as the first (`rerank.max`). */
      passages?: number;
      /** Read again what `perSource` kept from the first reading of that document. */
      leftOver?: boolean;
      /** Count the tokens of the second reading by script. Otherwise every character costs 0.75, three times too much in English. */
      tokensByScript?: boolean;
      /** Order the second reading by the words of the question that do not name the document as well as by the reranker. */
      words?: boolean;
      /** How `words` scores a chunk: BM25 with the weights of the store, or by coverage with weights counted in the document. */
      wordScore?: "bm25" | "coverage";
    };
    /** The last reading, by `judge` when one is configured. */
    final?: {
      /** Leading candidates it reads. 0 turns it off. */
      top: number;
      /** Passages of the leading document it reads besides, best of the second reading first. */
      extra: number;
      /** Count only passages towards `extra` that are not among the leading candidates already. */
      beside?: boolean;
      /**
       * The probability from which a passage is shown although its document or conversation has a place already. Above 1
       * every one keeps to a single place. A memory shorter than 300 characters never gets one this way, because the
       * judge reads it between its neighbours. A recall that asks for `dedupe` itself gets what it asks for.
       */
      again?: number;
      /** Share of the order taken from its probability; the rest is the score of the passage's document. */
      weight: number;
      /** Characters of the document's opening shown beside a passage. */
      openingChars: number;
      /** Share of the day's search tokens after which it stops, so that the reranker lasts the day. */
      budgetShare: number;
    };
  };
  interleave?: { enabled: boolean; perLeg: number };
  knn?: { enabled: boolean; topK: number; minScore: number };
  extract?: { enabled: boolean; maxFacts: number };
  profiles?: { enabled: boolean; maxMembers: number };
  /** What the user asked for once and for all, delivered with every recall. */
  standing?: {
    enabled?: boolean;
    /** Most tokens it may take of one recall, and never more than 15% of `maxTokens`. */
    tokens?: number;
    /** Let the model place the sentences the rules leave open. Needs AI and consent, and spends the learning budget. */
    model?: boolean;
  };
  /** Old and new values of what a question is about, with contradictions marked. Off by default. */
  values?: {
    enabled?: boolean;
    /** Exclude superseded single-claim records on present-day searches, preserving the original evidence. */
    resolve?: boolean;
    /** Most tokens it may take of one recall, and never more than 10% of `maxTokens`. */
    tokens?: number;
  };
  /** What was brought up and when, for questions about an order or a whole. Off by default. */
  topics?: {
    enabled?: boolean;
    /** Most tokens it may take of one recall, and never more than 25% of `maxTokens`. */
    tokens?: number;
  };
  decay: Record<string, number>;
  time: {
    soft: {
      weekDays: number;
      monthDays: number;
      yearDays: number;
      recentDays: number;
    };
    timeZone: string;
    weekStart: 0 | 1;
    /** `false` leaves `when`, `speakers` and `dates` out of what recall returns. On unless set. */
    notes?: boolean;
  };
  /**
   * What `contextTokens` adds to the hits: a scope that fits the budget as a `whole`, or else, in the room the hits
   * leave, up to `near` pieces on each side of a hit in its source (`near: 0` adds none). Where the reranker puts the best text at least `clear.lead`
   * (in logits) ahead of the tenth, the passages stop at `clear.tokens`; `clear: null` always uses the whole budget.
   */
  passages: {
    near: number;
    whole: boolean;
    clear: { lead: number; tokens: number } | null;
  };
  brief: { tokens: number; shares: Record<string, number> };
  calibration: Record<string, object>;
  /**
   * What changes for a question in a language, chosen for each question. A value replaces a default and never a setting
   * the owner changed. `{}` turns the choice off.
   */
  languages?: Record<string, LanguageConfig>;
  fts5vocab: boolean;
  /** Work one cron run may do. The `free` preset fits the Workers Free plan. */
  runtime?: RuntimeConfig;
  vector?: VectorConfig;
  /** Phase 2 5-stage retrieval controls and per-stage rollback flags. */
  retrieval?: RetrievalConfig;
  /** Phase 4 zero-approval learning controls (slow path defaults OFF). */
  learning?: LearningConfig;
  /** Limits of the memories a session is told about unasked. The host sets them. */
  thoughts?: ThoughtLimits;
  /** Default value for auto-approving clean MCP/agent writes when unset in sp_settings.config_json. */
  autoApproveAgentWrites?: boolean;
}
export interface ThoughtLimits {
  /** Thoughts one session gets. */
  perSession: number;
  /** Calls of the decision model for one session. */
  sessionCalls: number;
  /** Checks of one session, most of which end without a model. */
  sessionChecks: number;
  /** Calls of the decision model a day, over all sessions. */
  dailyCalls: number;
  /** Share of `daily_calls` and `daily_tokens` after which no thought is looked for, so that learning lasts the day. */
  budgetShare: number;
  /** What the model must at least be sure of its pick. */
  minConfidence: number;
  /** Pause between two checks that no request of the user started, in ms. */
  gapMs: number;
  /** Turns after which the model may be asked about the same memory again. */
  askAgainTurns: number;
}
export interface LanguageConfig {
  /** `fusion.a.dense`: how much the vectors count beside the words. */
  dense?: number;
  /** `rerank.weight` by the last part of the reranker's name. */
  rerankWeight?: Record<string, number>;
  /** An embedding and cross-encoder measured as a pair, without a final judge.
   * Use null to keep the general search settings for that pair. */
  passageRanker?: {
    embedding: string;
    model: string;
    calibration: {
      accept: number;
      near: number;
      floor: number;
      shift: number;
      temp: number;
    };
  } | null;
  /**
   * By the last part of the judge's name: a passage it gives at least `admit` joins the answer although the gate left it
   * out, and when it read all that may be the answer and gives every passage less than `refuse` there is none.
   */
  judge?: Record<string, { admit: number; refuse: number }>;
  /**
   * Whether `rerankWeight` and `judge` also apply to a question in another language when most of the leading candidates are
   * in this one. Off by default, because it was not measured.
   */
  passages?: boolean;
}
export interface RuntimeConfig {
  preset: "paid" | "free";
  /** Queue rows per run. */
  queueLimit: number;
  /** Fact extraction calls per run. */
  extractLimit: number;
  /** Digests and proposals the sweep reads per run. */
  sweepLimit: number;
  /** Scopes one nightly run consolidates under the `free` preset. */
  nightlyScopes: number;
  /** Run the daily consolidation from the queue cron once its work is done. */
  nightlyInCron: boolean;
  /** Maximum D1 calls one queue invocation may spend before yielding. */
  d1Budget?: number;
  /** Rollback switch for pre-S5 recall SQL queries. */
  legacyReads?: boolean;
  /** Progressive Phase 1 vNext cell rollout mode (defaults to "off"). */
  cellMode?: CellMode;
}
export interface VectorConfig {
  /** Drop the vector of a memory whose extracted facts carry its content. */
  skipExtractedParent: boolean;
  /** Drop the vectors of superseded and historical memories; full-text search still finds them. */
  purgeInactive: boolean;
  /** Skip the dense leg when the lexical legs already found an unambiguous answer. */
  lazyDense: boolean;
  /** `coarse` keeps one public and one internal Vectorize namespace; D1 still applies every visibility rule. */
  partitionMode: "scope" | "coarse";
  /**
   * Words of its document's opening that stand in for the title when a chunk without one is embedded. 0 leaves it without.
   * Stored vectors keep the text they were made of until the memory is embedded again.
   */
  openingWords?: number;
}

export interface RecallExplain {
  query: {
    ident_terms: string[];
    body_terms: string[];
    name_candidates: string[];
    time_intent: TimeIntent | null;
    /** The language whose settings (`languages`) this recall used. */
    language?: string | null;
  };
  tags: {
    resolved: {
      tag: string;
      via: "exact" | "fuzzy";
      vocab: string;
      guards: string[];
    }[];
    fuzzy_truncated: boolean;
  };
  results: {
    id: number;
    legs: { leg: string; rank: number; raw: number; norm: number }[];
    rrf: number;
    convex: number;
    beta: number;
    decay: number;
    lifecycle_factor: number;
    score: number;
    /** `R7`: the judge let it in, see `LanguageConfig.judge`. */
    rule: "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | null;
    ln_e?: number | null;
    rerank_logit: number | null;
    /** What the judge gave it, when it read it. */
    judge_chance?: number;
    excerpt_windows: [number, number][];
  }[];
  gate: {
    regime: "body" | "tail" | "none";
    list_k: number;
    n: number;
    sigma: number | null;
    strong_prefix: number;
    logit_accept: number | null;
    logit_floor: number | null;
    abstained: string | null;
  };
  graph: {
    seeds: number[];
    nodes: number;
    nonzeros: number;
    mass: { id: number; g: number }[];
    paths: { to: number; via: string; from: number; share: number }[];
  };
  timings: { stage: string; ms: number }[];
  d1_round_trips: number;
}

export interface MentionRow {
  norm: string;
  df: number;
  from_query: 0 | 1;
  memory_id: number;
  weight: number;
}
export interface TypedEdge {
  a: number;
  b: number;
  relation: string;
}
export interface GraphOptions {
  n: number;
  idfMin: number;
  relationWeights: Record<string, number>;
  maxNodes: number;
  maxEdges: number;
}
export interface NodeIndex {
  memoryNode: Map<number, number>;
  entityNode: Map<string, number>;
  nodes: ({ memory: number } | { entity: string })[];
}

export interface TasklogPrincipal extends Principal {
  userId: number;
  connector?: { grantId: number; projectId: number };
}

export interface SpiegelRpcStub {
  recall(claim: PrincipalClaim, req: RecallRequest): Promise<RecallResult>;
  retain(claim: PrincipalClaim, input: RetainInput): Promise<RetainResult>;
  brief(claim: PrincipalClaim, req: BriefRequest): Promise<BriefResult>;
  undo(claim: PrincipalClaim, target: UndoTarget): Promise<UndoResult>;
  protectSource(change: SourceChange): Promise<void>;
  protectPrincipal(ref: string, action: "suspend" | "resume"): Promise<void>;
  forgetSource(sourceRef: string): Promise<{ removed: number }>;
}
export interface TasklogRemote {
  recall(user: TasklogPrincipal, req: RecallRequest): Promise<RecallResult>;
  retain(user: TasklogPrincipal, input: RetainInput): Promise<RetainResult>;
  brief(user: TasklogPrincipal, req: BriefRequest): Promise<BriefResult>;
  undo(user: TasklogPrincipal, target: UndoTarget): Promise<UndoResult>;
  protectSource(change: SourceChange): Promise<void>;
  protectPrincipal(ref: string, action: "suspend" | "resume"): Promise<void>;
  forgetSource(sourceRef: string): Promise<{ removed: number }>;
}

/** Literal tags in a revision. A non-strict match also includes untagged records. */
export type TagExpression =
  | {
      tags: string[];
      match?: "any" | "all" | "any_strict" | "all_strict" | "exact";
    }
  | { and: TagExpression[] }
  | { or: TagExpression[] }
  | { not: TagExpression };

export interface TagFilter {
  where?: TagExpression;
  kinds?: MemoryKind[];
  all?: string[];
  any?: string[][];
  none?: string[];
  narrow?: string[];
  narrow_any?: { tags: string[]; resolve?: "exact" | "fuzzy" }[];
  fallback?: { widen?: boolean; minScore?: number };
}

export interface ExtractionLabel {
  key: string;
  type: "value" | "multi-values" | "text" | "multi-text";
  optional?: boolean;
  tag?: boolean;
  description?: string;
  values?: { value: string; description?: string }[];
}

export interface TimeIntent {
  cleanedQuery: string;
  window: { from: number | null; to: number | null } | null;
  hard: boolean;
  asOf: number | null;
  axis: "occurred" | "mentioned" | "valid";
  order: "asc" | "desc" | null;
  history: boolean;
  granularity: "day" | "week" | "month" | "quarter" | "year" | "instant" | null;
  release: { tag: string; edge: "since" | "until" | "at" } | null;
  matched: { text: string; start: number; end: number; rule: string }[];
}

export type DecisionQuestion =
  | { key: string; type: "boolean"; instructions: string }
  | { key: string; type: "choice"; instructions: string; options: string[] }
  | {
      key: string;
      type: "score";
      instructions: string;
      min: number;
      max: number;
    };
export type TrajectoryInput = string | { role: string; content: string }[];
export interface DecideRequest {
  state: TrajectoryInput;
  questions: DecisionQuestion[];
}
export interface DecisionAnswer {
  answer: boolean | string | number;
  confidence: number;
  evidence: string;
}
export interface DecideResult {
  model: string | null;
  degraded: boolean;
  reason?: string;
  answers: Record<string, DecisionAnswer>;
}
export interface AuditTrajectoryRequest {
  query: string;
  memoryIds: number[];
  trajectory: TrajectoryInput;
  recordUse?: boolean;
}
export interface AuditTrajectoryResult {
  model: string | null;
  degraded: boolean;
  reason?: string;
  grounded: boolean;
  grounding_score: number;
  injection_detected: boolean;
  regex_injection: boolean;
  used_ids: number[];
  violated_rule_ids: number[];
  unused_ids: number[];
  recorded_use: boolean;
  evidence: string;
}
export interface DistillRequest {
  scope: string;
  transcript: TrajectoryInput;
  maxWindows?: number;
  propose?: boolean;
  status?: "proposed";
  source?: {
    ref: string;
    type?: string;
    version?: string;
    visibilityKey?: string | null;
  };
}
export interface DistillCandidate {
  window_index: number;
  kind: Extract<
    MemoryKind,
    | "rule"
    | "denial"
    | "decision"
    | "exception"
    | "fact"
    | "preference"
    | "handoff"
    | "observation"
  >;
  title: string;
  body: string;
  evidence: string;
  confidence: number;
  salience: number;
  memory_id?: number;
  status?: MemoryStatus;
  injection_review?: boolean;
}
export interface DistillResult {
  model: string | null;
  degraded: boolean;
  reason?: string;
  windows_total: number;
  windows_selected: number;
  skipped_held: number;
  candidates: DistillCandidate[];
  proposed: number;
  /** Takes back everything this call stored. */
  run?: string;
}
export interface DecisionsApi {
  decide(p: Principal, req: DecideRequest): Promise<DecideResult>;
  auditTrajectory(
    p: Principal,
    req: AuditTrajectoryRequest,
  ): Promise<AuditTrajectoryResult>;
  distill(p: Principal, req: DistillRequest): Promise<DistillResult>;
}
export interface PrincipalClaim extends Principal {
  scopeKeys: string[];
  grants: string[];
}
