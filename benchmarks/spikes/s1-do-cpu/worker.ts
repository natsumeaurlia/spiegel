/**
 * Disposable S1 spike Worker for a separate throwaway Workers Free account ONLY.
 * Measures:
 * - S1a: Calibrated CPU burn loops (~5, 10, 20, 50, 100 ms) using work iterations.
 * - S1b: 5,000 synthetic row inserts + repeated recall scans reading >= 5,600 rows.
 *
 * Uses pure structural types so repo `tsc --noEmit` passes without extra deps.
 */

interface SqlCursor {
  toArray(): Record<string, unknown>[];
  rowsRead: number;
  rowsWritten: number;
}

interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

interface DurableObjectStorageLike {
  sql: SqlStorageLike;
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
}

interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

interface Env {
  SPIKE_DO: DurableObjectNamespaceLike;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function burnIterations(iters: number): number {
  let acc = 0x9e3779b9;
  for (let i = 0; i < iters; i++) {
    acc = Math.imul(acc ^ (i + 1), 0x85ebca6b) >>> 0;
    acc = (acc ^ (acc >>> 13)) >>> 0;
  }
  return acc;
}

export class SpikeCpuCell {
  private readonly sql: SqlStorageLike;

  constructor(state: DurableObjectStateLike) {
    this.sql = state.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS s1_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, body TEXT NOT NULL, weight INTEGER NOT NULL)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_s1_scope ON s1_rows(scope, id)",
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/s1a/burn" && request.method === "POST") {
      const { iters = 250_000, label = "custom" } = (await request.json()) as {
        iters?: number;
        label?: string;
      };
      const bounded = Math.max(1_000, Math.min(200_000_000, Math.floor(iters)));
      const t0 = performance.now();
      const checksum = burnIterations(bounded);
      return json({
        label,
        iters: bounded,
        elapsedMs: performance.now() - t0,
        checksum,
      });
    }

    if (url.pathname === "/s1b/seed" && request.method === "POST") {
      const { count = 5000, batch = 500 } = (await request.json()) as {
        count?: number;
        batch?: number;
      };
      const total = Math.max(1, Math.min(5000, Math.floor(count)));
      const step = Math.max(1, Math.min(500, Math.floor(batch)));
      let rowsWritten = 0;
      for (let i = 0; i < total; i += step) {
        const end = Math.min(total, i + step);
        for (let j = i; j < end; j++) {
          const cur = this.sql.exec(
            "INSERT INTO s1_rows(scope, body, weight) VALUES (?, ?, ?)",
            j % 5 === 0 ? "team:a" : "team:b",
            `synthetic payload ${j} harbor beacon valve quartz`,
            j % 17,
          );
          rowsWritten += cur.rowsWritten;
        }
      }
      const totalRows = this.sql
        .exec("SELECT count(*) n FROM s1_rows")
        .toArray()[0]?.n;
      return json({ inserted: total, totalRows, rowsWritten });
    }

    if (url.pathname === "/s1b/recall" && request.method === "POST") {
      const { minRead = 5600 } = (await request.json()) as {
        minRead?: number;
      };
      const target = Math.max(100, Math.min(25_000, Math.floor(minRead)));
      const t0 = performance.now();
      let rowsRead = 0;
      let rounds = 0;
      let checksum = 0;
      while (rowsRead < target && rounds < 20) {
        const cur = this.sql.exec(
          "SELECT id, weight FROM s1_rows WHERE weight >= 0 ORDER BY id LIMIT 2000",
        );
        const rows = cur.toArray();
        rowsRead += cur.rowsRead || rows.length;
        checksum += rows.length;
        rounds += 1;
        if (!rows.length) break;
      }
      return json({
        rounds,
        rowsRead,
        elapsedMs: performance.now() - t0,
        checksum,
      });
    }

    return json({ error: "NOT_FOUND" }, 404);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cellName = url.searchParams.get("cell") ?? "s1-default";
    const stub = env.SPIKE_DO.get(env.SPIKE_DO.idFromName(cellName));
    return stub.fetch(request);
  },
};
