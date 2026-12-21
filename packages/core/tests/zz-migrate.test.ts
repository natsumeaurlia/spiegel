import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { sqlite } from "../src/drivers/sqlite";
import { ensureSchema } from "../src/schema";

const FILE = "0013_containment.sql";

test("an existing database keeps its people's choices when re-applying 0013", async () => {
  const raw = new Database(":memory:"),
    db = sqlite(raw);
  // A database made by the release before: every migration up to this one.
  for (const f of readdirSync("packages/core/migrations")
    .filter((f) => f.slice(0, 4) < FILE.slice(0, 4))
    .sort()) {
    raw.exec(readFileSync("packages/core/migrations/" + f, "utf8"));
    raw.run("INSERT OR IGNORE INTO sp_migrations(name) VALUES(?)", [
      f.replace(".sql", ""),
    ]);
  }
  const add = (
    id: number,
    kind: string,
    authority: string,
    origin: string,
    by: string | null,
    ok: string | null,
    ref: string | null = null,
  ) =>
    raw.run(
      "INSERT INTO sp_memories(id,scope_key,kind,authority,origin,status,proposed_by,approved_by,source_ref,content_hash,body) VALUES(?,'space',?,?,?,'approved',?,?,?,?,'x')",
      [id, kind, authority, origin, by, ok, ref, "h" + id],
    );
  add(1, "rule", "candidate", "agent", "token:a", "owner");
  add(2, "rule", "stated", "agent", "token:a", "token:a");
  add(3, "observation", "stated", "agent", "token:a", "token:a");
  add(4, "rule", "stated", "user", "owner", "owner");
  add(5, "observation", "stated", "source", "system", "system", "session:s1");
  add(7, "rule", "candidate", "user", "owner", "owner");
  // Facts the release before read out of rows 3, 4 and 5, all stored as if a person had stated them.
  for (const [id, parent] of [
    [8, 3],
    [9, 4],
    [10, 5],
  ]) {
    add(id, "rule", "stated", "ai", "system", "system");
    raw.run(
      "INSERT INTO sp_digest_members(digest_id,memory_id,memory_version) VALUES(?,?,1)",
      [id, parent],
    );
  }
  // An agent's row whose current text a person wrote.
  add(11, "rule", "stated", "agent", "token:a", "token:a");
  raw.run(
    "INSERT INTO sp_memory_revisions(memory_id,version,title,body,kind,lifecycle,content_hash,privacy_state,edited_by) VALUES(11,1,'','x','rule','current','h11','clean','owner')",
  );
  await ensureSchema(db);
  expect(
    raw.query("SELECT id,authority FROM sp_memories ORDER BY id").all(),
  ).toEqual(
    [
      [1, "candidate"],
      [2, "observed"],
      [3, "observed"],
      [4, "stated"],
      [5, "observed"],
      [7, "candidate"],
      [8, "observed"],
      [9, "stated"],
      [10, "observed"],
      [11, "stated"],
    ].map(([id, authority]) => ({ id, authority })) as any,
  );
  // A fact answers to the writer of the row it was read from.
  expect(
    raw
      .query(
        "SELECT id,proposed_by FROM sp_memories WHERE origin='ai' ORDER BY id",
      )
      .all(),
  ).toEqual([
    { id: 8, proposed_by: "token:a" },
    { id: 9, proposed_by: "system" },
    { id: 10, proposed_by: "system" },
  ]);
  const rows = () =>
    raw
      .query(
        "SELECT id,status,authority,owner_ref FROM sp_memories ORDER BY id",
      )
      .all();
  raw.run(
    "INSERT INTO sp_memories(id,scope_key,kind,authority,origin,status,proposed_by,approved_by,content_hash,body) VALUES(6,'space','rule','stated','agent','approved','bot','bot','h6','a host that lets this agent state rules')",
  );
  const before = JSON.stringify(rows());
  raw.exec(readFileSync("packages/core/migrations/" + FILE, "utf8"));
  expect(JSON.stringify(rows())).toBe(before);
});

test("applying 0013 via wrangler before ensureSchema leaves later host-approved agent rules stated", async () => {
  const raw = new Database(":memory:"),
    db = sqlite(raw);
  for (const f of readdirSync("packages/core/migrations")
    .filter((f) => f.endsWith(".sql") && f.slice(0, 4) <= FILE.slice(0, 4))
    .sort()) {
    raw.exec(readFileSync("packages/core/migrations/" + f, "utf8"));
    raw.run("INSERT OR IGNORE INTO sp_migrations(name) VALUES(?)", [
      f.replace(".sql", ""),
    ]);
  }
  raw.run(
    "INSERT INTO sp_memories(id,scope_key,kind,authority,origin,status,proposed_by,approved_by,content_hash,body) VALUES(1,'space','rule','stated','agent','approved','bot','bot','h1','host rule')",
  );
  await ensureSchema(db);
  expect(
    raw.query("SELECT authority FROM sp_memories WHERE id=1").get(),
  ).toEqual({
    authority: "stated",
  });
});
