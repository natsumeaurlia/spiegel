export type SqlParam = string | number | bigint | Uint8Array | null;
export type SqlNamedParams = Record<string, SqlParam | undefined>;
export type CellStatement = readonly [sql: string, params: SqlNamedParams];
export type CellRow = Record<string, unknown>;
export type CellSyncRunner = (batch: readonly CellStatement[]) => CellRow[][];
export type CellAsyncBatch = (
  batch: readonly CellStatement[],
) => Promise<CellRow[][]>;
export type CellGenerator<T> = Generator<CellStatement[], T, CellRow[][]>;

export type ClaimKind = "fact" | "event" | "rule" | "pref" | "name" | "void";
export type ArtifactKind = "skill" | "digest" | "card" | "guard";
export type ReviewMode = "auto" | "approve";

export interface CellActor {
  id: number;
  rank: number;
  label: number;
  run?: number | null;
}

export interface HeadRow {
  seq: number;
  at: number;
}

export interface LiveSpan {
  claim: number;
  kind: ClaimKind | string;
  auto?: number | null;
  hid?: [number, number][] | null;
  seen?: number;
  value: string;
  vf: number;
  vt: number;
  rank: number;
  said: number;
}

export interface DeadSpan {
  value: string;
  vf: number;
  vt: number;
  ground?: number;
  at: number;
  said: number | null;
}

export interface PlaceOptions {
  strict: number;
  floor: number;
  many: number;
  gone: number;
  dead: DeadSpan[];
}

export interface PlaceCandidate {
  claim: number;
  kind: ClaimKind | string;
  value: string;
  vf: number;
  vt?: number;
  rank: number;
  label: number;
  said: number;
  over?: number[];
}

export interface PlacedSpan {
  claim: number;
  kind: ClaimKind | string;
  value: string;
  vf: number;
  vt: number;
  rank: number;
  said: number;
}

export interface CoverOptions {
  many?: number;
  gone?: number;
  dead?: DeadSpan[];
}

export type OverRef = number | { id: number; tf?: number };

export interface ClauseInput {
  key?: string | null;
  entity?: string | null;
  pred?: string | null;
  cond?: string | null;
  base?: number | null;
  many?: number;
  kind?: ClaimKind | string;
  value: string;
  text: string;
  head?: string;
  vf?: number;
  vt?: number;
  said?: number;
  a?: number;
  b?: number;
  text_id?: number;
  root?: number;
  attest?: number;
  over?: OverRef[];
  locked?: number | boolean;
}

export interface SourceInput {
  ref: string;
  rev?: number;
  scope?: number;
  author?: number;
  root?: number;
  attest?: number;
  label?: number;
  kind?: string;
  said?: number;
  fp?: string;
  title?: string | null;
  body: string;
  ev?: string;
  copy?: string | null;
  derived?: number;
}

export interface RetainInput {
  scope: number;
  source?: SourceInput;
  clauses: ClauseInput[];
  idem?: string | null;
  fp?: string | null;
  mark?: { id: number; to: number };
}

export interface AppendEvent {
  n: number;
  who: string;
  text: string;
  at: number;
}

export interface RecallInput {
  query: string;
  limit?: number;
  budget?: number;
  first?: number;
}

export interface BriefInput {
  scope: number;
  limit?: number;
}

export interface AdmittedRow {
  id: number;
  scope: number;
  slot: number | null;
  base: number | null;
  text: string;
  vf: number;
  vt: number;
  rank: number;
  auto_applied: number;
  by: number;
  commit_id: number;
  n: number;
}

export interface BriefRuleRow {
  id: number;
  slot: number | null;
  base: number | null;
  text: string;
  rank: number;
  auto_applied: number;
  by: number;
  commit_id: number;
  total: number;
}

export interface BriefToolRow {
  id: number;
  kind: ArtifactKind | string;
  name: string;
  auto_applied: number;
  by: number;
  commit_id: number;
}

export interface BriefRecentRow {
  id: number;
  kind: ClaimKind | string;
  text: string;
  auto_applied: number;
  by: number;
  commit_id: number;
  over: number | null;
}

export interface BriefConflictRow {
  id: number;
  text: string;
  commit_id: number;
}

export interface BriefResult {
  rules: BriefRuleRow[];
  tools: BriefToolRow[];
  recent: BriefRecentRow[];
  conflicts: BriefConflictRow[];
  omitted: number;
}

export interface UndoInput {
  commit?: number | null;
  run?: number | null;
}

export interface UndoResult {
  commit: number | null;
  restored: number;
  kept: number[];
  left: number[];
}

export interface PinInput {
  scope: number;
  key: string;
  locked?: number | boolean;
}

export interface SuspendInput {
  principal: number;
  on?: number | boolean;
}

export interface ModeInput {
  scope: number;
  to: ReviewMode;
}

export interface SkillInput {
  scope: number;
  kind?: ArtifactKind;
  name: string;
  body: string;
  deps: number[];
  meta?: string;
}

export interface ProposeInput {
  scope: number;
  claim?: number | null;
  over?: number | null;
  untilDays?: number;
}

export interface ProposeResult {
  askId: number;
  seq: number;
}

export interface DecideInput {
  ask: number;
  action: "approve" | "reject" | "expire";
  note?: string;
}

export interface DecideResult {
  commit: number;
  claimId: number | null;
  state: 1 | 2 | 3;
}

export interface GcSuspendedInput {
  scope: number;
  olderThanMs?: number;
}

export interface GcSuspendedResult {
  run: number | null;
  commit?: number;
  closed: number;
}

export interface ReceiptRow {
  id: number;
  kind: ClaimKind | string;
  commit_id: number;
  applied: number;
  auto_applied: number;
  pinned: number;
  previous: string;
}

export interface SplitClause {
  key: string | null;
  value: string;
  text: string;
  kind: ClaimKind;
}

export interface VaultItemPayload {
  scope: string;
  kind?: string;
  title?: string;
  body: string;
  metadata?: Record<string, unknown>;
}

export interface VaultDriver {
  run: (sql: string, binds?: readonly SqlParam[]) => Promise<CellRow[]>;
}

export interface VaultHandle {
  seal: (
    whoRef: string,
    payload: VaultItemPayload,
    now: number,
    ttlDays?: number,
  ) => Promise<string>;
  inspect: (
    actorRef: string,
    itemId: string,
    now: number,
    isVaultAdmin?: boolean,
  ) => Promise<VaultItemPayload | null>;
  release: (
    actorRef: string,
    itemId: string,
    now: number,
    commitToCell: (payload: VaultItemPayload) => Promise<unknown>,
    isVaultAdmin?: boolean,
  ) => Promise<boolean>;
  purge: (
    actorRef: string,
    itemId: string,
    now: number,
    isVaultAdmin?: boolean,
  ) => Promise<boolean>;
  sweepExpired: (now: number) => Promise<number>;
}

export const BACKUP_TABLES = [
  "sg_state",
  "sg_scope",
  "sg_principal",
  "sg_grant",
  "sg_commit",
  "sg_run",
  "sg_source",
  "sg_text",
  "sg_slot",
  "sg_claim",
  "sg_span",
  "sg_evidence",
  "sg_cover",
  "sg_artifact",
  "sg_dep",
  "sg_tomb",
  "sg_ask",
  "sg_cue",
] as const;

export type BackupTableName = (typeof BACKUP_TABLES)[number];

export interface BackupSnapshot {
  version: 1;
  schemaVersion: number;
  checksum: string;
  tables: Record<BackupTableName, CellRow[]>;
}

export interface TombstoneEntry {
  scope: number;
  fp: string;
  tf: number;
}

export interface OldDbReader {
  q: (sql: string, binds?: readonly SqlParam[]) => { rows: CellRow[] };
}

export interface MigrateOptions {
  owner?: string;
}

export interface MigrateReport {
  adopted: number;
  covers: number;
  proposed: number[];
  held: number[];
  broken: number[];
  ended: number[];
  stalePins: string[];
  skills: number;
  sessionsMigrated: number;
  dismissedMigrated: number;
  claim: Map<number, number>;
}
