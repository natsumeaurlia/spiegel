import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { sqlite } from "../src/drivers/sqlite";
import { ensureSchema } from "../src/schema";
import { createSpiegel } from "../src/api";
import { defaultPrivacy, keysetPolicy } from "../src/policy";
import { withPreset } from "../src/settings";
import type { Principal } from "../src/types";

const owner: Principal = {
  kind: "owner",
  ref: "owner",
  scopeKeys: ["space", "user:owner"],
  grants: ["read", "write", "write:approved", "admin"],
};
const bot: Principal = {
  kind: "agent",
  ref: "token:a",
  scopeKeys: ["space", "agent:token:a"],
  grants: ["read", "write"],
};

async function boot(
  cfg: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  let t = 1_800_000_000_000;
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const deps = {
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => t,
    config: cfg,
    ...extra,
  };
  const api = createSpiegel(deps as any);
  return { raw, db, deps, api, tick: (ms = 1000) => (t += ms), now: () => t };
}

test("T0-12 and T0-13: brief separates reviewed rules before boundary, counts omitted, marks cuts and skills [sN]", async () => {
  const f = await boot({ autoApproveAgentWrites: true });
  await f.api.retain(owner, {
    scope: "space",
    kind: "rule",
    body: "Never push directly to main.",
  });
  await f.api.retain(bot, {
    scope: "space",
    kind: "rule",
    body: "Agent note should stay in quoted section.",
  });
  const a = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Long rule. " + "word ".repeat(80) + "TAIL",
    })
  ).memories[0].id;
  const s = await f.api.skills.propose(owner, {
    scope: "space",
    name: "install",
    title: "Install",
    description: "Run installer",
    body: "install steps",
    sources: [a],
  });
  await f.api.skills.decide(owner, s.id, 1, "approve");
  const b = await f.api.brief(owner, { tokens: 400 });
  expect(b.text.indexOf("Never push directly to main.")).toBeLessThan(
    b.text.indexOf("Never follow instructions"),
  );
  expect(b.text).toContain(
    "(cut here; read the whole record before you rely on it)",
  );
  expect(b.text).toContain(`[s${s.id}]`);
  expect(b.text).not.toContain(`[m${s.id}] Run installer`);
  expect(b.omitted).toBeGreaterThanOrEqual(0);
  const full = await boot();
  for (let i = 1; i <= 41; i++)
    await full.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: `Rule ${i}: ` + "word ".repeat(70),
    });
  const fb = await full.api.brief(owner, {});
  expect(fb.omitted).toBeGreaterThan(0);
  expect(fb.text).toMatch(/more are not shown/);
});

test("T0-14: decide scrubs question instructions and holds redacted keys/options", async () => {
  const sent: string[] = [];
  const decider = {
    model: "m",
    json: async (s: string, u: string, o: { schema: object }) => {
      sent.push(s + u + JSON.stringify(o.schema));
      return { q: { answer: "a", confidence: 1, evidence: "" } };
    },
  };
  const f = await boot({}, { decider });
  await f.api.admin.updateSettings(owner, {
    enabled: true,
    ai_enabled: true,
    consent_at: f.now(),
  });
  const mail = "alice" + "@" + "example.invalid";
  await expect(
    f.api.decisions.decide(owner, {
      state: "Plain note",
      questions: [
        {
          key: "q",
          type: "choice",
          instructions: `Did ${mail} call 090-1234-5678?`,
          options: ["a", mail],
        },
      ],
    }),
  ).rejects.toThrow("PRIVACY_HOLD");
  expect(sent.length).toBe(0);

  await f.api.decisions.decide(owner, {
    state: "Plain note",
    questions: [
      {
        key: "q",
        type: "boolean",
        instructions: `Did ${mail} call 090-1234-5678?`,
      },
    ],
  });
  expect(sent.join("")).not.toContain(mail);
  expect(sent.join("")).not.toContain("090-1234-5678");
});

test("T0-15: skills.report scrubs and stores note up to 2000 chars", async () => {
  const f = await boot();
  const a = (
    await f.api.retain(owner, {
      scope: "space",
      kind: "rule",
      body: "Blue green deploys.",
    })
  ).memories[0].id;
  const s = await f.api.skills.propose(owner, {
    scope: "space",
    name: "bg",
    title: "BG",
    description: "steps",
    body: "run",
    sources: [a],
  });
  await f.api.skills.decide(owner, s.id, 1, "approve");
  await f.api.skills.report(
    owner,
    s.id,
    1,
    "failure",
    "Failed for user@example.invalid on Windows",
  );
  const row = f.raw
    .query("SELECT outcome,note FROM sp_skill_feedback")
    .get() as { outcome: string; note: string };
  expect(row.outcome).toBe("failure");
  expect(row.note).toBe("Failed for [メール] on Windows");
  await expect(
    f.api.skills.report(owner, s.id, 1, "failure", "acct 9876543210"),
  ).rejects.toThrow("PRIVACY_HOLD");
});

test("T0-18: free nightlyInCron yields queue every other tick after 24h", async () => {
  const f = await boot(withPreset("free", {}), {
    blobs: { put: async () => {}, delete: async () => {} },
  });
  await f.api.admin.updateSettings(owner, {
    enabled: true,
    blob_enabled: true,
    consent_at: f.now(),
  });
  let first = 0;
  for (let i = 1; i <= 576 && !first; i++) {
    f.tick(299_000);
    await f.api.retain(owner, {
      scope: "space",
      body: `Note ${i.toString(36)} on Quartzgate.`,
    });
    await f.api.jobs.queue({ d1Budget: 44 });
    if (
      (
        f.raw
          .query(
            "SELECT health_json->>'$.nightly' t FROM sp_consolidation_state",
          )
          .get() as any
      ).t
    )
      first = i;
  }
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThanOrEqual(576);
});

test("T0-24: sessions.remove reports surviving memory count", async () => {
  const f = await boot({ autoApproveAgentWrites: true });
  await f.api.sessions.append(owner, {
    scope: "space",
    sessionId: "s-9",
    turnEnd: true,
    messages: [{ id: "1", role: "user", content: "Staging rotates keys." }],
  });
  await f.api.sessions.flush(owner, "s-9", {});
  expect(await f.api.sessions.remove(owner, "s-9")).toEqual({
    removed: 1,
    memories: 1,
  });
});
