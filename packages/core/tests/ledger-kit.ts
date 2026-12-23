import { Database } from "bun:sqlite";
import {
  createSpiegel,
  defaultPrivacy,
  ensureSchema,
  keysetPolicy,
  type Principal,
  type SpiegelDeps,
} from "../src";
import { sqlite } from "../src/drivers/sqlite";
import { sessions } from "../src/session-store";

export const owner: Principal = {
    kind: "owner",
    ref: "user:1",
    scopeKeys: ["team", "other"],
  },
  member: Principal = {
    kind: "member",
    ref: "user:2",
    scopeKeys: ["team"],
    grants: ["read", "write", "write:approved"],
  },
  stranger: Principal = {
    kind: "member",
    ref: "user:3",
    scopeKeys: ["other"],
  };
type Turn = [role: "user" | "assistant" | "tool", content: string];
/** A store whose conversations each happen on a day of their own. */
export async function ledger(config: SpiegelDeps["config"]) {
  const db = sqlite(new Database(":memory:"));
  await ensureSchema(db);
  const clock = { now: Date.now() + 60000 };
  const d: SpiegelDeps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => clock.now,
    config,
  };
  const api = createSpiegel(d),
    log = sessions(d);
  let n = 0;
  const talk = async (
    turns: Turn[],
    { scope = "team", as = owner }: { scope?: string; as?: Principal } = {},
  ) => {
    clock.now += 86400000;
    const sessionId = "s" + ++n;
    await log.append(as, {
      scope,
      sessionId,
      messages: turns.map(([role, content], i) => ({
        id: "m" + i,
        role,
        content,
        createdAt: clock.now + i * 1000,
      })),
    });
    clock.now += 3600000;
    await log.flush(as, sessionId, { force: true });
  };
  const say = (text: string, more?: { scope?: string; as?: Principal }) =>
    talk([["user", text]], more);
  const rows = () =>
    db.all<{ kind: string; term: string; memory_id: number }>(
      "SELECT * FROM sp_ledger ORDER BY memory_id,kind,at,term",
    );
  return { db, d, api, log, clock, talk, say, rows };
}
