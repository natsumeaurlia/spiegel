import type {
  RetainInput,
  TasklogPrincipal,
  TasklogRemote,
  SqlDriver,
  Spiegel,
  SourceChange,
} from "../types";
export interface ContractFixture {
  db: SqlDriver;
  api: Spiegel;
  client: TasklogRemote;
  as: (keys: string[]) => TasklogPrincipal;
  restrict: (
    change: SourceChange,
    commit: () => Promise<void>,
  ) => Promise<void>;
}
export const audiences = [
  "personal-u1",
  "org-internal",
  "project-p2-shared",
  "project-p2-internal",
  "bot-p2-g3",
];
export async function runScopePolicyContract(
  factory: () => Promise<ContractFixture>,
) {
  const { api, db, client, as, restrict } = await factory();
  const owner = as(audiences),
    shared = audiences[2],
    secret = audiences[3];
  const insert = async (i: RetainInput) =>
    (await client.retain(owner, i)).memories[0].id;
  const recall = async (p: TasklogPrincipal) =>
    (
      await client.recall(p, {
        query: "QuartzPanel",
        limit: 20,
        dedupe: "none",
      })
    ).memories.map((x) => x.id);
  const results: string[] = [];
  function verify(n: number, yes: unknown) {
    if (!yes) throw Error("C" + n + " failed");
    if (!results.includes("C" + n)) results.push("C" + n);
  }
  const base = {
    body: "QuartzPanel manual",
    canonicalName: "QuartzPanel",
    scope: shared,
  };
  const ids = [];
  for (const scope of audiences) ids.push(await insert({ ...base, scope }));
  for (const [i, scope] of audiences.entries()) {
    const hits = await recall(as([scope]));
    for (const [j, id] of ids.entries())
      verify(1, hits.includes(id) === (i === j));
  }
  const id = await insert({
    ...base,
    source: { ref: "protected", visibilityKey: secret },
  });
  verify(
    2,
    (await api.get(owner, id))?.scope === secret &&
      !(await recall(as([shared]))).includes(id),
  );
  await db.run(
    "INSERT INTO sp_memory_sources(memory_id,source_type,source_ref,visibility_key) VALUES(?, 'document','additional',?)",
    [id, shared],
  );
  verify(3, !(await recall(as([secret]))).includes(id));
  await db.run("DELETE FROM sp_memory_sources WHERE memory_id=?", [id]);
  verify(3, !(await recall(owner)).includes(id));
  const card = await insert({ ...base, kind: "card" });
  await db.run("UPDATE sp_memories SET origin='dream' WHERE id=?", [card]);
  await db.run(
    "INSERT INTO sp_digest_members(digest_id,memory_id,memory_version) VALUES(?,?,1)",
    [card, ids[2]],
  );
  verify(4, (await recall(owner)).includes(card));
  await api.revise(owner, ids[2], { body: "A revised manual" });
  verify(4, !(await recall(owner)).includes(card));
  const bot = {
    ...owner,
    kind: "agent" as const,
    connector: { projectId: 2, grantId: 3 },
  };
  const admin: TasklogPrincipal = {
    ...owner,
    kind: "owner",
    grants: ["read", "write", "write:approved", "admin"],
  };
  // What a connector writes applies as its own words, and it can take them back. Where the scope asks for a person
  // first, they wait. A person's connector is held to the same limits as a bot.
  for (const mode of ["auto", "approve"] as const) {
    if (mode === "approve")
      await api.admin.setScopeMode(admin, {
        scope: shared,
        review_mode: mode,
        expected: "auto",
      });
    for (const p of [bot, { ...bot, kind: "member" as const }]) {
      const body = `QuartzPanel ${mode} note of a ${p.kind}`,
        note = (await client.retain(p, { ...base, body })).memories[0],
        seen = await recall(p);
      verify(5, !seen.includes(ids[3]));
      verify(5, seen.includes(note.id) === (mode === "auto"));
      if (mode === "approve") verify(5, note.status === "proposed");
      else {
        verify(5, (await api.get(owner, note.id))?.authority === "observed");
        await client.undo(p, { memory: note.id });
        verify(5, !(await recall(p)).includes(note.id));
      }
    }
  }
  const doc = await insert({ ...base, source: { ref: "memo" } });
  const change: SourceChange = {
    kind: "restricted",
    sourceType: "document",
    sourceRef: "memo",
    visibilityKey: secret,
    internalScope: secret,
  };
  let started = false,
    failed = false;
  try {
    await restrict(change, async () => {
      started = true;
      throw Error("host rollback");
    });
  } catch {
    failed = true;
  }
  verify(6, started && failed && !(await recall(as([shared]))).includes(doc));
  // A protection call that fails stops the host before it commits.
  let committed = false,
    refused = false;
  try {
    await restrict(
      { ...change, kind: "narrowed" } as unknown as SourceChange,
      async () => {
        committed = true;
      },
    );
  } catch {
    refused = true;
  }
  verify(6, refused && !committed);
  verify(7, (await recall({ ...owner, kind: "link" })).length === 0);
  return results;
}
