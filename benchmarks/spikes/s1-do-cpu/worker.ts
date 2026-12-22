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
      "CREATE TABLE IF NOT EXISTS sg_mem (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'fact', lifecycle TEXT NOT NULL DEFAULT 'current', body TEXT NOT NULL, weight INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_sg_mem_scope_live ON sg_mem(scope, lifecycle, updated_at DESC, id DESC)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_sg_mem_kind ON sg_mem(scope, kind, id)",
    );
    this.sql.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS sg_mem_fts USING fts5(body, content='sg_mem', content_rowid='id')",
    );
    this.sql.exec(
      "CREATE TRIGGER IF NOT EXISTS sg_mem_ai AFTER INSERT ON sg_mem BEGIN INSERT INTO sg_mem_fts(rowid, body) VALUES (NEW.id, NEW.body); END",
    );
    this.sql.exec(
      "CREATE TRIGGER IF NOT EXISTS sg_mem_ad AFTER DELETE ON sg_mem BEGIN INSERT INTO sg_mem_fts(sg_mem_fts, rowid, body) VALUES ('delete', OLD.id, OLD.body); END",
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
      const checksum = burnIterations(bounded);
      return json({
        label,
        iters: bounded,
        checksum,
        measurementNote:
          "Measure actual CPU time via wrangler tail --format json (cpuTime); performance.now() does not advance without I/O in Workers.",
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
            "INSERT INTO sg_mem(scope, kind, lifecycle, body, weight, updated_at) VALUES (?, 'fact', 'current', ?, ?, ?)",
            j % 5 === 0 ? "team:a" : "team:b",
            `synthetic payload ${j} harbor beacon valve quartz`,
            j % 17,
            j * 1000,
          );
          rowsWritten += cur.rowsWritten;
        }
      }
      const totalRows = this.sql
        .exec("SELECT count(*) n FROM sg_mem")
        .toArray()[0]?.n;
      return json({ inserted: total, totalRows, rowsWritten });
    }

    if (url.pathname === "/s1b/recall" && request.method === "POST") {
      const { minRead = 5600 } = (await request.json()) as {
        minRead?: number;
      };
      const target = Math.max(100, Math.min(25_000, Math.floor(minRead)));
      let rowsRead = 0;
      let rounds = 0;
      let checksum = 0;
      while (rowsRead < target && rounds < 20) {
        const cur = this.sql.exec(
          "SELECT m.id, m.weight FROM sg_mem_fts f CROSS JOIN sg_mem m ON m.id = f.rowid WHERE sg_mem_fts MATCH 'harbor' LIMIT 2000",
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
        checksum,
        measurementNote:
          "Measure actual CPU time via wrangler tail --format json (cpuTime); performance.now() does not advance without I/O in Workers.",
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
