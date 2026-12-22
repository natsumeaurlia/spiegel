import { onD1 } from "../engine.ts";
import { CELL_SCHEMA_VERSION, cellSchemaStatements } from "../schema.ts";
import type {
  CellAsyncBatch,
  CellGenerator,
  CellRow,
  CellStatement,
} from "../types.ts";
import { bindNamedToPositional } from "./named.ts";

export interface D1StatementLike {
  bind: (...values: unknown[]) => D1StatementLike;
  first?: unknown;
  run?: unknown;
  all?: unknown;
  raw?: unknown;
}

export interface D1ResultLike {
  results: unknown[];
}

export interface D1DatabaseLike<S = D1StatementLike> {
  prepare: (sql: string) => S;
  batch: (statements: S[]) => Promise<D1ResultLike[]>;
}

export async function applyCellSchemaD1<S extends D1StatementLike>(
  db: D1DatabaseLike<S>,
): Promise<void> {
  const stmts = [
    ...cellSchemaStatements.map((s) => db.prepare(s)),
    db
      .prepare(
        "INSERT OR IGNORE INTO sg_state (k, v) VALUES ('schema_version', ?)",
      )
      .bind(String(CELL_SCHEMA_VERSION)) as S,
  ];
  await db.batch(stmts);
}

export function createD1CellDriver<S extends D1StatementLike>(
  db: D1DatabaseLike<S>,
): {
  batch: CellAsyncBatch;
} {
  const batch: CellAsyncBatch = async (
    statements: readonly CellStatement[],
  ) => {
    const prepared = statements.map(([sql, params]) => {
      const { sql: posSql, binds } = bindNamedToPositional(sql, params);
      const st = db.prepare(posSql);
      return (binds.length ? st.bind(...binds) : st) as S;
    });
    const out = await db.batch(prepared);
    return out.map((r) => (r.results ?? []) as CellRow[]);
  };
  return { batch };
}

export async function runOnD1<T, S extends D1StatementLike>(
  db: D1DatabaseLike<S>,
  make: () => CellGenerator<T>,
): Promise<T> {
  const { batch } = createD1CellDriver(db);
  return onD1(batch, make);
}
