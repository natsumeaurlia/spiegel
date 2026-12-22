import { words } from "./engine.ts";
import { CELL_SCHEMA_VERSION, cellSchemaStatements } from "./schema.ts";
import {
  BACKUP_TABLES,
  type BackupSnapshot,
  type BackupTableName,
  type CellRow,
  type CellStatement,
  type CellSyncRunner,
  type SqlParam,
  type TombstoneEntry,
} from "./types.ts";

const TABLE_ORDER_SQL: Record<BackupTableName, string> = {
  sg_state: "SELECT k, v FROM sg_state ORDER BY k",
  sg_scope:
    "SELECT id, key, strict, review_mode, open, ctl FROM sg_scope ORDER BY id",
  sg_principal:
    "SELECT id, ref, ceil, open, authored, ctl FROM sg_principal ORDER BY id",
  sg_grant:
    "SELECT principal, scope, can FROM sg_grant ORDER BY principal, scope",
  sg_run:
    "SELECT id, scope, kind, base, spec, lease, used, bound, state FROM sg_run ORDER BY id",
  sg_commit:
    "SELECT seq, at, actor, rank, label, op, run, idem, fp, out, undoes, undoes_run, redo FROM sg_commit ORDER BY seq",
  sg_source:
    "SELECT id, ref, rev, scope, author, root, derived, attest, label, kind, open, said_at, tf, mark, fp, copy, ctl, blob, title FROM sg_source ORDER BY id",
  sg_text: "SELECT id, body, ev, last, cut FROM sg_text ORDER BY id",
  sg_slot:
    "SELECT id, key, scope, entity, pred, cond, base, many, floor, gone, locked FROM sg_slot ORDER BY id",
  sg_claim:
    "SELECT id, scope, slot, kind, value, text FROM sg_claim ORDER BY id",
  sg_span:
    "SELECT claim, tf, tt, vf, vt, state, rank, by, auto_by FROM sg_span ORDER BY claim, tf",
  sg_evidence:
    "SELECT claim, text, a, b, stance, said, root, attest FROM sg_evidence ORDER BY claim, text, a, b",
  sg_cover: "SELECT claim, over FROM sg_cover ORDER BY claim, over",
  sg_artifact:
    "SELECT id, scope, kind, name, body, state, rank, tf, auto_by, ended, meta FROM sg_artifact ORDER BY id",
  sg_dep: "SELECT artifact, claim FROM sg_dep ORDER BY artifact, claim",
  sg_tomb: "SELECT scope, fp, tf FROM sg_tomb ORDER BY scope, fp",
  sg_ask:
    "SELECT id, scope, claim, over, seen, tf, until, state, by FROM sg_ask ORDER BY id",
  sg_cue:
    "SELECT id, scope, topic, kind, source, root, a, b, label, claim, shown, tf FROM sg_cue ORDER BY id",
};

function normalizeValue(v: unknown): unknown {
  if (v instanceof Uint8Array) {
    let bin = "";
    for (const b of v) bin += String.fromCharCode(b);
    return { __sg_bytes: btoa(bin) };
  }
  return v;
}

function canonicalTables(
  tables: Record<BackupTableName, CellRow[]>,
): Record<BackupTableName, CellRow[]> {
  const out = {} as Record<BackupTableName, CellRow[]>;
  for (const name of BACKUP_TABLES) {
    out[name] = (tables[name] ?? []).map((row) => {
      const sorted: CellRow = {};
      for (const key of Object.keys(row).sort()) {
        sorted[key] = normalizeValue(row[key]);
      }
      return sorted;
    });
  }
  return out;
}

async function sha256Hex(text: string): Promise<string> {
  const buf = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

function tombKey(scope: number, fp: string): string {
  return `${scope}\0${fp}`;
}

export async function exportCell(
  query: (sql: string, binds?: readonly unknown[]) => CellRow[],
): Promise<BackupSnapshot> {
  const raw = {} as Record<BackupTableName, CellRow[]>;
  for (const name of BACKUP_TABLES) {
    raw[name] = query(TABLE_ORDER_SQL[name]);
  }
  const tables = canonicalTables(raw);
  const checksum = await sha256Hex(JSON.stringify(tables));
  return {
    version: 1,
    schemaVersion: CELL_SCHEMA_VERSION,
    checksum,
    tables,
  };
}

function insertStatement(table: BackupTableName, row: CellRow): CellStatement {
  const cols = Object.keys(row);
  const placeholders = cols.map((c) => ":" + c).join(", ");
  const params: Record<string, SqlParam> = {};
  for (const c of cols) {
    const val = row[c];
    if (
      val &&
      typeof val === "object" &&
      "__sg_bytes" in (val as Record<string, unknown>)
    ) {
      const b64 = String((val as { __sg_bytes: string }).__sg_bytes);
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      params[c] = bytes;
    } else {
      params[c] = (val === undefined ? null : val) as SqlParam;
    }
  }
  return [
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`,
    params,
  ];
}

/**
 * Restores a backup snapshot into a cell database while strictly filtering out
 * any source (and derived/solely-evidenced claims/artifacts) matching either
 * snapshot tombstones or `currentTombstones`.
 */
export async function restoreCell(
  run: CellSyncRunner,
  query: (sql: string, binds?: readonly unknown[]) => CellRow[],
  snapshot: BackupSnapshot,
  currentTombstones: readonly TombstoneEntry[] = [],
): Promise<{
  restoredSources: number;
  droppedSources: number;
  restoredClaims: number;
  droppedClaims: number;
  tombstones: number;
}> {
  if (snapshot.version !== 1) throw new Error("400 unsupported backup version");
  const normalized = canonicalTables(snapshot.tables);
  const expected = await sha256Hex(JSON.stringify(normalized));
  if (expected !== snapshot.checksum)
    throw new Error("400 backup checksum mismatch");

  // Merge snapshot tombstones and current tombstones (keeping highest commit rank/tf).
  const tombMap = new Map<string, TombstoneEntry>();
  for (const row of normalized.sg_tomb) {
    const entry: TombstoneEntry = {
      scope: Number(row.scope),
      fp: String(row.fp),
      tf: Number(row.tf),
    };
    tombMap.set(tombKey(entry.scope, entry.fp), entry);
  }
  for (const entry of currentTombstones) {
    const key = tombKey(entry.scope, entry.fp);
    const prev = tombMap.get(key);
    if (!prev || entry.tf > prev.tf) tombMap.set(key, entry);
  }

  // Block any source whose fp or copy is tombstoned, plus any derived source rooted at a blocked source.
  const blockedSources = new Set<number>();
  for (const s of normalized.sg_source) {
    const scope = Number(s.scope);
    const fp = String(s.fp);
    const copy =
      s.copy === null || s.copy === undefined ? null : String(s.copy);
    if (
      tombMap.has(tombKey(scope, fp)) ||
      (copy !== null && tombMap.has(tombKey(scope, copy)))
    ) {
      blockedSources.add(Number(s.id));
    }
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const s of normalized.sg_source) {
      const id = Number(s.id);
      if (
        !blockedSources.has(id) &&
        Number(s.derived) === 1 &&
        blockedSources.has(Number(s.root))
      ) {
        blockedSources.add(id);
        expanded = true;
      }
    }
  }

  const keptSources = normalized.sg_source.filter(
    (s) => !blockedSources.has(Number(s.id)),
  );
  const keptTexts = normalized.sg_text.filter(
    (t) => !blockedSources.has(Math.floor(Number(t.id) / 2 ** 20)),
  );
  const keptTextIds = new Set(keptTexts.map((t) => Number(t.id)));
  const keptEvidence = normalized.sg_evidence.filter(
    (e) =>
      !blockedSources.has(Math.floor(Number(e.text) / 2 ** 20)) &&
      keptTextIds.has(Number(e.text)),
  );
  const claimHadEvidence = new Set(
    normalized.sg_evidence.map((e) => Number(e.claim)),
  );
  const claimKeptEvidence = new Set(keptEvidence.map((e) => Number(e.claim)));

  // Drop claims that lost all their evidence.
  const keptClaims = normalized.sg_claim.filter((c) => {
    const id = Number(c.id);
    if (claimHadEvidence.has(id) && !claimKeptEvidence.has(id)) return false;
    return true;
  });
  const keptClaimIds = new Set(keptClaims.map((c) => Number(c.id)));
  const finalEvidence = keptEvidence.filter((e) =>
    keptClaimIds.has(Number(e.claim)),
  );
  const keptSpans = normalized.sg_span.filter((s) =>
    keptClaimIds.has(Number(s.claim)),
  );
  const keptCovers = normalized.sg_cover.filter(
    (c) =>
      keptClaimIds.has(Number(c.claim)) && keptClaimIds.has(Number(c.over)),
  );
  const droppedArtifactIds = new Set<number>();
  for (const d of normalized.sg_dep) {
    if (!keptClaimIds.has(Number(d.claim)))
      droppedArtifactIds.add(Number(d.artifact));
  }
  const keptArtifacts = normalized.sg_artifact.filter(
    (a) => !droppedArtifactIds.has(Number(a.id)),
  );
  const keptArtifactIds = new Set(keptArtifacts.map((a) => Number(a.id)));
  const keptDeps = normalized.sg_dep.filter(
    (d) =>
      keptArtifactIds.has(Number(d.artifact)) &&
      keptClaimIds.has(Number(d.claim)),
  );
  const keptAsks = normalized.sg_ask.filter(
    (a) =>
      (a.claim === null || keptClaimIds.has(Number(a.claim))) &&
      (a.over === null || keptClaimIds.has(Number(a.over))) &&
      (a.claim !== null || a.over !== null),
  );
  const keptCues = normalized.sg_cue.filter(
    (q) =>
      !blockedSources.has(Number(q.source)) &&
      !blockedSources.has(Number(q.root)) &&
      (q.claim === null || keptClaimIds.has(Number(q.claim))),
  );

  // Drop sg_* triggers temporarily so historical commit/span/ask rows load without live-ordering aborts.
  // CHECK and FOREIGN KEY constraints stay active throughout, and all triggers/views are recreated right after.
  const triggers = query(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sg_%'",
  );
  const clearTables: BackupTableName[] = [
    "sg_cue",
    "sg_ask",
    "sg_dep",
    "sg_artifact",
    "sg_cover",
    "sg_evidence",
    "sg_span",
    "sg_claim",
    "sg_slot",
    "sg_text",
    "sg_source",
    "sg_tomb",
    "sg_commit",
    "sg_run",
    "sg_grant",
    "sg_principal",
    "sg_scope",
    "sg_state",
  ];
  const commitSeqs = new Set(normalized.sg_commit.map((c) => Number(c.seq)));
  const tombRows = [...tombMap.values()].filter((t) => commitSeqs.has(t.tf));

  const batch: CellStatement[] = [
    ...triggers.map((t): CellStatement => [
      `DROP TRIGGER IF EXISTS "${String(t.name)}"`,
      {},
    ]),
    ...clearTables.map((t): CellStatement => [`DELETE FROM ${t}`, {}]),
    ["DELETE FROM sg_claim_fts", {}],
    ["DELETE FROM sg_text_fts", {}],
    ...normalized.sg_state.map((r) => insertStatement("sg_state", r)),
    ...normalized.sg_scope.map((r) => insertStatement("sg_scope", r)),
    ...normalized.sg_principal.map((r) => insertStatement("sg_principal", r)),
    ...normalized.sg_grant.map((r) => insertStatement("sg_grant", r)),
    ...normalized.sg_commit.map((r) =>
      insertStatement("sg_commit", { ...r, run: null }),
    ),
    ...normalized.sg_run.map((r) => insertStatement("sg_run", r)),
    ...normalized.sg_commit
      .filter((r) => r.run !== null && r.run !== undefined)
      .map((r): CellStatement => [
        "UPDATE sg_commit SET run = :run WHERE seq = :seq",
        { run: Number(r.run), seq: Number(r.seq) },
      ]),
    ...tombRows.map((t) =>
      insertStatement("sg_tomb", { scope: t.scope, fp: t.fp, tf: t.tf }),
    ),
    ...keptSources.map((r) => insertStatement("sg_source", r)),
    ...keptTexts.map((r) => insertStatement("sg_text", r)),
    ...normalized.sg_slot.map((r) => insertStatement("sg_slot", r)),
    ...keptClaims.map((r) => insertStatement("sg_claim", r)),
    ...finalEvidence.map((r) => insertStatement("sg_evidence", r)),
    ...keptSpans.map((r) => insertStatement("sg_span", r)),
    ...keptCovers.map((r) => insertStatement("sg_cover", r)),
    ...keptArtifacts.map((r) => insertStatement("sg_artifact", r)),
    ...keptDeps.map((r) => insertStatement("sg_dep", r)),
    ...keptAsks.map((r) => insertStatement("sg_ask", r)),
    ...keptCues.map((r) => insertStatement("sg_cue", r)),
    ...keptClaims.map((c): CellStatement => [
      "INSERT INTO sg_claim_fts (rowid, acl, head, body) VALUES (:id, :acl, '', :body)",
      {
        id: Number(c.id),
        acl: "s" + Number(c.scope),
        body: words(String(c.text)),
      },
    ]),
    ...keptSources
      .filter((s) => Number(s.open) === 1)
      .map((s): CellStatement => {
        const sid = Number(s.id);
        const textRow = keptTexts.find((t) => Number(t.id) === sid * 2 ** 20);
        return textRow
          ? [
              "INSERT INTO sg_text_fts (rowid, acl, body) VALUES (:id, :acl, :body)",
              {
                id: sid * 2 ** 24,
                acl: "s" + Number(s.scope),
                body: words(String(textRow.body)),
              },
            ]
          : ["SELECT 1 WHERE 0", {}];
      }),
    ...cellSchemaStatements
      .filter((s) => /^CREATE\s+(?:TRIGGER|VIEW)\b/i.test(s))
      .map((s): CellStatement => [s, {}]),
  ];
  run(batch);

  return {
    restoredSources: keptSources.length,
    droppedSources: normalized.sg_source.length - keptSources.length,
    restoredClaims: keptClaims.length,
    droppedClaims: normalized.sg_claim.length - keptClaims.length,
    tombstones: tombRows.length,
  };
}
