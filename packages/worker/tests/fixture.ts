import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { registry } from "../../core/src/driver";
import type { SqlValue } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import type { Env } from "../src/ports";

mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker } = await import("../src/index");
export function captureQueries() {
  if (process.env.SQL_CAPTURE)
    appendFileSync(
      process.env.SQL_CAPTURE,
      JSON.stringify([...registry]) + "\n",
    );
}

/** The plugin talks to a deployed Worker over HTTPS; here its fetch reaches the same app in process. */
export async function workerFixture() {
  const raw = new Database(":memory:"),
    db = sqlite(raw);
  const meta = (changes = 0, last_row_id = 0) => ({ changes, last_row_id });
  const prepare = (sql: string, binds: SqlValue[] = []) => ({
    sql,
    binds,
    bind: (...v: SqlValue[]) => prepare(sql, v),
    all: async () => ({ results: await db.all(sql, binds), meta: meta() }),
    run: async () => {
      const r = await db.run(sql, binds);
      return { results: [], meta: meta(r.changes, r.lastRowId) };
    },
  });
  const env = {
    DB: {
      prepare,
      async batch(list: ReturnType<typeof prepare>[]) {
        return (await db.batch(list.map((x) => ({ name: "", ...x })))).map(
          (r) => ({ results: r.rows, meta: meta(r.changes, r.lastRowId) }),
        );
      },
    } as unknown as Env["DB"],
    ASSETS: { fetch: async () => new Response("asset") },
    SETUP_TOKEN: "s".repeat(32),
  } as Env;
  const url = "https://spiegel.example.invalid";
  const send = async (
    path: string,
    token = "",
    json?: unknown,
    method = "",
    extra: Record<string, string> = {},
  ) =>
    worker.fetch(
      new Request(url + path, {
        method: method || (json === undefined ? "GET" : "POST"),
        headers: {
          ...extra,
          Authorization: "Bearer " + token,
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: json === undefined ? undefined : JSON.stringify(json),
      }),
      env,
    );
  const body = async (r: Response) => (await r.json()) as any;
  const owner = (
    await body(await send("/api/setup", "", { setup_token: env.SETUP_TOKEN }))
  ).token as string;
  const agent = (
    await body(
      await send("/api/tokens", owner, {
        grants: ["read", "write"],
        scopeKeys: ["space"],
      }),
    )
  ).token as string;
  const issue = async (scopeKeys: string[], grants = ["read", "write"]) => {
    const r = await send("/api/tokens", owner, { grants, scopeKeys });
    if (!r.ok) throw Error("Could not issue a test token: " + r.status);
    return (await body(r)).token as string;
  };
  return { raw, owner, agent, env, worker, url, send, body, issue };
}
