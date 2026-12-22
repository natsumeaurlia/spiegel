import { CELL_SCHEMA_VERSION, cellSchemaStatements } from "../schema.ts";
import type { CellRow, CellStatement, CellSyncRunner } from "../types.ts";
import { bindNamedToPositional } from "./named.ts";

/** Structural interface for Durable Object SQLite storage (keeps DO frozen and dependency-free). */
export interface DoSqlCursorLike {
  toArray: () => CellRow[];
}

export interface DoSqlLike {
  exec: (sql: string, ...bindings: unknown[]) => DoSqlCursorLike;
}

export interface DoSqlStorageLike {
  sql: DoSqlLike;
  transactionSync: <T>(closure: () => T) => T;
}

export function applyCellSchemaDo(storage: DoSqlStorageLike): void {
  storage.transactionSync(() => {
    for (const s of cellSchemaStatements) storage.sql.exec(s);
    storage.sql.exec(
      "INSERT OR IGNORE INTO sg_state (k, v) VALUES ('schema_version', ?)",
      String(CELL_SCHEMA_VERSION),
    );
  });
}

export function createDoCellDriver(storage: DoSqlStorageLike): {
  run: CellSyncRunner;
} {
  const run: CellSyncRunner = (batch: readonly CellStatement[]) =>
    storage.transactionSync(() =>
      batch.map(([sql, params]) => {
        const { sql: posSql, binds } = bindNamedToPositional(sql, params);
        return storage.sql.exec(posSql, ...binds).toArray();
      }),
    );
  return { run };
}
