import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createCellBridge } from "../../cell/src/bridge";
import {
  createSpiegel,
  defaultPrivacy,
  ensureSchema,
  keysetPolicy,
  type Principal,
} from "../src/index";
import { sqlite } from "../src/drivers/sqlite";

const owner: Principal = {
  ref: "owner",
  kind: "owner",
  scopeKeys: ["space", "team-org"],
  grants: ["read", "write", "write:approved", "admin"],
};
const member: Principal = {
  ref: "user:1",
  kind: "member",
  scopeKeys: ["space"],
  grants: ["read", "write"],
};
const agent: Principal = {
  ref: "agent:bot1",
  kind: "agent",
  scopeKeys: ["space", "team-org"],
  grants: ["read", "write"],
};
const link: Principal = {
  ref: "link:share1",
  kind: "link",
  scopeKeys: ["space"],
  grants: ["read"],
};

test("Phase 1B progressive rollout: off -> shadow_write -> shadow_read -> read -> write -> rollback(off)", async () => {
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const cell = createCellBridge(db);
  let clockMs = 1_700_000_000_000;
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    cell,
    clock: () => (clockMs += 1000),
  });

  // 1. Pre-seed v3 DB while cellMode === "off" (zero sg_commit writes).
  const s0 = await api.admin.settings(owner);
  expect(s0.config.runtime?.cellMode).toBe("off");
  const baseRule = (
    await api.retain(owner, {
      scope: "space",
      kind: "rule",
      title: "Deploy target",
      body: "Cedar release ships to production.",
      status: "approved",
    })
  ).memories[0];
  await api.revise(owner, baseRule.id, { pinned: true });
  const factMem = (
    await api.retain(owner, {
      scope: "space",
      kind: "fact",
      body: "Cedar harbor uses port 8443.",
      status: "approved",
    })
  ).memories[0];
  const heldRes = await api.retain(owner, {
    scope: "space",
    kind: "fact",
    body: "Medical note containing 病歴 for vault isolation.",
  });
  expect(heldRes.privacy_state).toBe("held");
  const heldMem = heldRes.memories[0];
  expect(
    (
      raw
        .query("SELECT privacy_state FROM sp_memories WHERE id = ?")
        .get(heldMem.id) as { privacy_state: string }
    ).privacy_state,
  ).toBe("held");
  await api.admin.setScopeMode(owner, {
    scope: "team-org",
    review_mode: "approve",
    expected: "auto",
  });
  const baseSkill = await api.skills.propose(owner, {
    scope: "space",
    name: "deploy-check",
    title: "Deploy Check",
    description: "Verify cedar release steps",
    body: "Step 1: inspect cedar status.",
    sources: [baseRule.id],
  });
  expect(baseSkill.status).toBe("active");

  expect(
    raw.query("SELECT count(*) AS n FROM sg_commit").get() as { n: number },
  ).toEqual({ n: 0 });

  // 2. Patch BOTH legacy_reads and cell_mode in one call; verify neither clobbers the other & consent unchanged.
  const prevConsent = s0.consent_generation;
  const s1 = await api.admin.updateSettings(owner, {
    legacy_reads: true,
    cell_mode: "shadow_write",
  });
  expect(s1.config.runtime?.legacyReads).toBe(true);
  expect(s1.config.runtime?.cellMode).toBe("shadow_write");
  expect(s1.consent_generation).toBe(prevConsent);

  const audits = raw
    .query(
      "SELECT target FROM sp_audit_log WHERE action = 'settings.update' ORDER BY id DESC LIMIT 1",
    )
    .get() as { target: string };
  expect(audits.target).toContain("legacy_reads:false->true");
  expect(audits.target).toContain("cell_mode:off->shadow_write");

  // Confirm initial seed populated sg_* while excluding held text completely.
  expect(
    (raw.query("SELECT count(*) AS n FROM sg_claim").get() as { n: number }).n,
  ).toBeGreaterThanOrEqual(2);
  expect(
    (
      raw
        .query("SELECT count(*) AS n FROM sg_text WHERE body LIKE '%病歴%'")
        .get() as { n: number }
    ).n,
  ).toBe(0);

  // Mirror mutations while in shadow_write.
  const agentFact = await api.retain(agent, {
    scope: "space",
    kind: "fact",
    body: "Cedar harbor canary runs port 9443.",
    supersedes: [{ id: factMem.id, version: 1 }],
  });
  expect(agentFact.memories[0].status).toBe("approved");
  await api.retain(agent, {
    scope: "team-org",
    kind: "rule",
    body: "Org rule waiting in approve mode.",
  });
  const revMem = (
    await api.retain(owner, {
      scope: "space",
      kind: "fact",
      body: "Cedar dock backup note v1.",
      status: "approved",
    })
  ).memories[0];
  await api.revise(owner, revMem.id, { body: "Cedar dock backup note v2." });
  const toForget = (
    await api.retain(owner, {
      scope: "space",
      kind: "fact",
      body: "Cedar temporary scratchpad token.",
      status: "approved",
    })
  ).memories[0];
  await api.forget(owner, { id: toForget.id });
  expect(
    (raw.query("SELECT count(*) AS n FROM sg_tomb").get() as { n: number }).n,
  ).toBeGreaterThanOrEqual(1);
  expect(
    (
      raw
        .query(
          "SELECT count(*) AS n FROM sg_text WHERE body LIKE '%scratchpad%'",
        )
        .get() as { n: number }
    ).n,
  ).toBe(0);

  // 3. Switch to shadow_read: compare recall & brief across owner, member, agent, and link.
  await api.admin.updateSettings(owner, {
    legacy_reads: false,
    cell_mode: "shadow_read",
  });
  for (const p of [owner, member, agent, link]) {
    await api.recall(p, { query: "cedar harbor port" });
    await api.brief(p, { scope: ["space"] });
  }
  const stats = await cell.shadowStats();
  expect(stats.comparisons).toBeGreaterThanOrEqual(8);
  expect(stats.totalDiffs).toBe(0);
  expect(stats.lastDiff).toBeNull();

  // Undo agent cover and confirm shadow_read stays at 0 diffs with base fact restored.
  await api.undo(agent, { memory: agentFact.memories[0].id });
  const postUndo = await api.recall(owner, { query: "cedar harbor port" });
  expect(postUndo.memories.map((m) => m.id)).toContain(factMem.id);
  expect(postUndo.memories.map((m) => m.id)).not.toContain(
    agentFact.memories[0].id,
  );
  const stats2 = await cell.shadowStats();
  expect(stats2.totalDiffs).toBe(0);

  // 4. Switch to cell_mode: "read" and "write": verify sg_* directly gates recall & brief.
  await api.admin.updateSettings(owner, { cell_mode: "read" });
  const readBefore = await api.recall(owner, { query: "cedar dock backup" });
  expect(readBefore.memories.map((m) => m.id)).toContain(revMem.id);
  const briefBefore = await api.brief(owner, { scope: ["space"] });
  expect(briefBefore.text).toContain("Deploy target");

  // Revoke directly inside sg_* to prove cell read gate is authoritative in read/write modes.
  const srcRow = raw
    .query("SELECT v FROM sg_state WHERE k = ?")
    .get(`v3src:${revMem.id}`) as { v: string };
  raw.query("UPDATE sg_source SET open = 0 WHERE id = ?").run(Number(srcRow.v));
  const readAfter = await api.recall(owner, { query: "cedar dock backup" });
  expect(readAfter.memories.map((m) => m.id)).not.toContain(revMem.id);

  await api.admin.updateSettings(owner, { cell_mode: "write" });
  const written = await api.retain(owner, {
    scope: "space",
    kind: "fact",
    body: "Cedar write mode confirmation.",
    status: "approved",
  });
  const writeRecall = await api.recall(owner, {
    query: "cedar write mode confirmation",
  });
  expect(writeRecall.memories.map((m) => m.id)).toContain(
    written.memories[0].id,
  );

  // 5. Instant rollback to "off": v3 tables stay intact and immediately serve revMem again.
  const sOff = await api.admin.updateSettings(owner, { cell_mode: "off" });
  expect(sOff.config.runtime?.cellMode).toBe("off");
  const rolledBack = await api.recall(owner, { query: "cedar dock backup" });
  expect(rolledBack.memories.map((m) => m.id)).toContain(revMem.id);
  const rollbackAudit = raw
    .query(
      "SELECT target FROM sp_audit_log WHERE action = 'settings.update' ORDER BY id DESC LIMIT 1",
    )
    .get() as { target: string };
  expect(rollbackAudit.target).toContain("cell_mode:write->off");

  // Also test config.runtime.cellMode mismatch check and suspend/resume mirroring.
  await expect(
    api.admin.updateSettings(owner, {
      cell_mode: "read",
      config: { runtime: { cellMode: "off" } },
    }),
  ).rejects.toThrow("INVALID_INPUT");

  await api.admin.updateSettings(owner, { cell_mode: "shadow_write" });
  await api.admin.principalState(owner, agent.ref, "suspend");
  const agentRow = raw
    .query("SELECT open, authored FROM sg_principal WHERE ref = ?")
    .get(agent.ref) as { open: number; authored: number };
  expect(agentRow).toEqual({ open: 0, authored: 0 });
  await api.admin.principalState(owner, agent.ref, "resume");
  const agentResumed = raw
    .query("SELECT open, authored FROM sg_principal WHERE ref = ?")
    .get(agent.ref) as { open: number; authored: number };
  expect(agentResumed).toEqual({ open: 1, authored: 1 });
  raw.close();
});
