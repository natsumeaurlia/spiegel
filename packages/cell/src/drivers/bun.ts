import { Database } from "bun:sqlite";
import { CELL_SCHEMA_VERSION, cellSchemaStatements } from "../schema.ts";
import type { CellRow, CellStatement, CellSyncRunner } from "../types.ts";
import { bindNamedToPositional } from "./named.ts";

let savepointCounter = 0;

function runOne(
  db: Database,
  sql: string,
  binds: readonly unknown[],
): CellRow[] {
  const st = db.prepare(sql);
  try {
    return st.all(...(binds as Parameters<typeof st.all>)) as CellRow[];
  } finally {
    st.finalize();
  }
}

export function applyCellSchema(db: Database): void {
  db.run("PRAGMA foreign_keys = ON");
  for (const s of cellSchemaStatements) db.run(s);
  db.prepare(
    "INSERT OR IGNORE INTO sg_state (k, v) VALUES ('schema_version', ?)",
  ).run(String(CELL_SCHEMA_VERSION));
}

export function createBunCellDriver(db: Database): {
  run: CellSyncRunner;
  query: (sql: string, binds?: readonly unknown[]) => CellRow[];
} {
  db.run("PRAGMA foreign_keys = ON");
  const run: CellSyncRunner = (batch: readonly CellStatement[]) => {
    const sp = `sp_cell_${++savepointCounter}`;
    db.run(`SAVEPOINT ${sp}`);
    try {
      const results: CellRow[][] = [];
      for (const [sql, params] of batch) {
        const { sql: posSql, binds } = bindNamedToPositional(sql, params);
        results.push(runOne(db, posSql, binds));
      }
      db.run(`RELEASE ${sp}`);
      return results;
    } catch (err) {
      db.run(`ROLLBACK TO ${sp}`);
      db.run(`RELEASE ${sp}`);
      throw err;
    }
  };
  return {
    run,
    query: (sql: string, binds: readonly unknown[] = []) =>
      runOne(db, sql, binds),
  };
}

export function openBunCell(path = ":memory:"): {
  db: Database;
  run: CellSyncRunner;
  query: (sql: string, binds?: readonly unknown[]) => CellRow[];
} {
  const db = new Database(path);
  applyCellSchema(db);
  return { db, ...createBunCellDriver(db) };
}
