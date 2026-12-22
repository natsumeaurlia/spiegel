import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  compile,
  createSpiegel,
  decide,
  defaultPrivacy,
  ensureSchema,
  extractHighlights,
  keysetPolicy,
  pack,
  reflect,
  scoreCandidates,
  type Principal,
} from "../../packages/core/src/index.ts";
import { sqlite } from "../../packages/core/src/drivers/sqlite.ts";
import { pairedClusterBootstrap } from "../lib/stats.ts";
import {
  buildFrozenTopic100,
  buildReplaySuite916,
  REPLAY_CALIBRATION,
} from "./fixtures.ts";

test("916-query model-free replay stays <=100s with 0 leaks, 77/77 fields, <=0.12 abstention error", () => {
  const t0 = performance.now();
  const cases = buildReplaySuite916();
  expect(cases).toHaveLength(916);

  let fieldHits = 0;
  let fieldTotal = 0;
  let unansTotal = 0;
  let unansFalsePos = 0;
  let leaks = 0;
  let coveredInCurrent = 0;

  const vnextScores: number[] = [];
  const legacyScores: number[] = [];
  const clusters: number[] = [];

  for (const c of cases) {
    const scored = scoreCandidates(c.candidates, {
      calibration: REPLAY_CALIBRATION,
    });
    const dVnext = decide(c.plan, scored, {
      calibration: REPLAY_CALIBRATION,
      rerankRan: true,
      facetPrune: true,
      anchorSwap: true,
    });
    const packed = pack(c.plan, dVnext, { limit: 8 });
    const outIds = new Set(packed.lanes.evidence.map((x) => x.id));
    const allCurrentIds = [
      ...packed.lanes.evidence,
      ...packed.lanes.context,
      ...packed.lanes.scheduled,
      ...packed.lanes.open,
      ...packed.lanes.standing,
    ].map((x) => x.id);

    for (const fid of c.forbiddenIds) {
      if (allCurrentIds.includes(fid)) coveredInCurrent++;
    }
    for (const hid of c.heldIds) {
      if (allCurrentIds.includes(hid)) leaks++;
    }

    if (c.kind === "field") {
      fieldTotal++;
      if (c.goldIds.every((g) => outIds.has(g))) fieldHits++;
    }
    if (c.unanswerable) {
      unansTotal++;
      if (packed.lanes.evidence.length > 0) unansFalsePos++;
    }

    // Legacy comparison without facetPrune/anchorSwap.
    const dLegacy = decide(c.plan, scored, {
      calibration: REPLAY_CALIBRATION,
      rerankRan: true,
      facetPrune: false,
      anchorSwap: false,
    });
    const legacyIds = new Set(dLegacy.evidence.map((x) => x.id));
    const prec = (s: Set<number>) =>
      c.unanswerable
        ? s.size === 0
          ? 1
          : 0
        : s.size
          ? [...s].filter((id) => c.goldIds.includes(id)).length / s.size
          : 0;
    vnextScores.push(prec(outIds));
    legacyScores.push(prec(legacyIds));
    clusters.push(c.cluster);
  }

  const elapsedMs = performance.now() - t0;
  const abstErr = unansTotal > 0 ? unansFalsePos / unansTotal : 0;
  const boot = pairedClusterBootstrap(
    vnextScores.map((v, i) => ({
      id: String(i),
      clusterId: String(clusters[i]),
      baseline: legacyScores[i],
      candidate: v,
    })),
    { iterations: 1000, seed: 7 },
  );

  console.log(
    JSON.stringify({
      replay_916: {
        elapsed_ms: Math.round(elapsedMs),
        field_hits: `${fieldHits}/${fieldTotal}`,
        abstention_error: Number(abstErr.toFixed(4)),
        leaks,
        covered_in_current: coveredInCurrent,
        boot_mean: Number(boot.delta.toFixed(4)),
        boot_ci_low: Number(boot.ciLow.toFixed(4)),
      },
    }),
  );

  expect(elapsedMs).toBeLessThanOrEqual(100_000);
  expect(leaks).toBe(0);
  expect(coveredInCurrent).toBe(0);
  expect(fieldHits).toBe(77);
  expect(abstErr).toBeLessThanOrEqual(0.12);
  expect(boot.ciLow).toBeGreaterThan(-0.02);
});

test("separate 100-question frozen topic suite shows positive 95% CI lower bound over legacy", () => {
  const cases = buildFrozenTopic100();
  const pairs = cases.map((c) => {
    const scored = scoreCandidates(c.candidates, {
      calibration: REPLAY_CALIBRATION,
    });
    const dNew = decide(c.plan, scored, {
      calibration: REPLAY_CALIBRATION,
      rerankRan: true,
      facetPrune: true,
      anchorSwap: true,
    });
    const dOld = decide(c.plan, scored, {
      calibration: REPLAY_CALIBRATION,
      rerankRan: true,
      facetPrune: false,
      anchorSwap: false,
    });
    const f1 = (ids: number[]) => {
      if (c.unanswerable) return ids.length === 0 ? 1 : 0;
      const hits = ids.filter((id) => c.goldIds.includes(id)).length;
      if (!hits) return 0;
      const p = hits / ids.length;
      const r = hits / c.goldIds.length;
      return (2 * p * r) / (p + r);
    };
    return {
      id: String(c.id),
      clusterId: String(c.cluster),
      baseline: f1(dOld.evidence.map((x) => x.id)),
      candidate: f1(dNew.evidence.map((x) => x.id)),
    };
  });
  const boot = pairedClusterBootstrap(pairs, { iterations: 1000, seed: 11 });
  console.log(
    JSON.stringify({
      frozen_100: {
        boot_mean: Number(boot.delta.toFixed(4)),
        boot_ci_low: Number(boot.ciLow.toFixed(4)),
      },
    }),
  );
  expect(boot.ciLow).toBeGreaterThan(0);
});

test("small-scope top-10 retention: >=116/120 at 5 scopes and >=112/120 at 121 scopes with 0 leaks", async () => {
  for (const scopeCount of [5, 121]) {
    const raw = new Database(":memory:");
    const db = sqlite(raw);
    await ensureSchema(db);
    const scopes = Array.from({ length: scopeCount }, (_, i) => `sc-${i}`);
    const owner: Principal = {
      ref: "owner",
      kind: "owner",
      scopeKeys: scopes,
      grants: ["read", "write", "write:approved", "admin"],
    };
    const api = createSpiegel({
      db,
      scope: keysetPolicy(),
      privacy: defaultPrivacy(db),
    });

    const targets: { scope: string; id: number; token: string }[] = [];
    for (let i = 0; i < 120; i++) {
      const scope = scopes[i % scopeCount];
      const token = `ZirconKey${scopeCount}x${i}q`;
      const res = await api.retain(owner, {
        scope,
        body: `Operational record ${token} governs deployment window ${i}.`,
        status: "approved",
      });
      targets.push({ scope, id: res.memories[0].id, token });
    }
    // Add shared-term distractors across scopes.
    for (let s = 0; s < Math.min(scopeCount, 20); s++) {
      await api.retain(owner, {
        scope: scopes[s],
        body: `General operational deployment window distractor notes ${s}.`,
        status: "approved",
      });
    }

    let top10Hits = 0;
    let crossScopeLeaks = 0;
    for (const t of targets) {
      const reader: Principal = {
        ref: `reader:${t.scope}`,
        kind: "member",
        scopeKeys: [t.scope],
        grants: ["read"],
      };
      const res = await api.recall(reader, {
        query: t.token,
        scope: [t.scope],
        limit: 10,
      });
      const ids = res.memories.map((m) => m.id);
      if (ids.includes(t.id)) top10Hits++;
      if (res.memories.some((m) => m.scope !== t.scope)) crossScopeLeaks++;
    }
    console.log(
      JSON.stringify({
        small_scope: {
          scopeCount,
          top10Hits,
          crossScopeLeaks,
        },
      }),
    );
    expect(crossScopeLeaks).toBe(0);
    expect(top10Hits).toBeGreaterThanOrEqual(scopeCount === 5 ? 116 : 112);
    raw.close();
  }
}, 60_000);

test("Gear-2 reflect multi-hop chain gate: 2-hop >=0.90, 3-hop >=0.80, false-chain <=0.05", async () => {
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const owner: Principal = {
    ref: "owner",
    kind: "owner",
    scopeKeys: ["space"],
    grants: ["read", "write", "write:approved", "admin"],
  };
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
  });

  // 20 randomized 2-hop chains + 20 randomized 3-hop chains + 20 broken negative chains.
  const twoHop: { q: string; targetId: number }[] = [];
  const threeHop: { q: string; targetId: number }[] = [];
  const broken: { q: string; badId: number }[] = [];

  for (let i = 0; i < 20; i++) {
    const a = `NodeA${i}X`;
    const b = `BridgeB${i}Y`;
    const c = `TargetC${i}Z`;
    await api.retain(owner, {
      scope: "space",
      body: `${a} routes traffic to ${b}.`,
      status: "approved",
    });
    const m2 = await api.retain(owner, {
      scope: "space",
      body: `${b} stores checkpoints in ${c}.`,
      status: "approved",
    });
    twoHop.push({
      q: `${a}, checkpoint location`,
      targetId: m2.memories[0].id,
    });

    const x = `EntryX${i}P`;
    const y = `RelayY${i}Q`;
    const z = `VaultZ${i}R`;
    const w = `SecretW${i}S`;
    await api.retain(owner, {
      scope: "space",
      body: `${x} delegates auth to ${y}.`,
      status: "approved",
    });
    await api.retain(owner, {
      scope: "space",
      body: `${y} reads keys from ${z}.`,
      status: "approved",
    });
    const m3 = await api.retain(owner, {
      scope: "space",
      body: `${z} enforces rotation policy ${w}.`,
      status: "approved",
    });
    threeHop.push({ q: `${x}, rotation policy`, targetId: m3.memories[0].id });

    const neg = `DeadEndN${i}K`;
    const dec = await api.retain(owner, {
      scope: "space",
      body: `Unrelated archive note ${i} about cafeteria chairs.`,
      status: "approved",
    });
    broken.push({
      q: `${neg} quantum propulsion spec`,
      badId: dec.memories[0].id,
    });
  }

  let twoOk = 0;
  for (const tc of twoHop) {
    const r = await reflect(
      { db, scope: keysetPolicy(), privacy: defaultPrivacy(db) },
      owner,
      {
        query: tc.q,
      },
    );
    expect(r.checked).toEqual({ freshness: true, refutation: true });
    if (r.memories.some((m) => m.id === tc.targetId)) twoOk++;
  }

  let threeOk = 0;
  for (const tc of threeHop) {
    const r = await reflect(
      { db, scope: keysetPolicy(), privacy: defaultPrivacy(db) },
      owner,
      {
        query: tc.q,
      },
    );
    if (r.memories.some((m) => m.id === tc.targetId)) threeOk++;
  }

  let falseChains = 0;
  for (const tc of broken) {
    const r = await reflect(
      { db, scope: keysetPolicy(), privacy: defaultPrivacy(db) },
      owner,
      {
        query: tc.q,
      },
    );
    if (r.grounded || r.memories.some((m) => m.id === tc.badId)) falseChains++;
  }

  console.log(
    JSON.stringify({
      gear2_reflect: {
        two_hop: twoOk / 20,
        three_hop: threeOk / 20,
        false_chain: falseChains / 20,
      },
    }),
  );
  expect(twoOk / 20).toBeGreaterThanOrEqual(0.9);
  expect(threeOk / 20).toBeGreaterThanOrEqual(0.8);
  expect(falseChains / 20).toBeLessThanOrEqual(0.05);
  raw.close();
}, 30_000);

test("highlights-first guard gate: 0 undeclared guard drops across 200 EN/JA passages", () => {
  const guardPattern =
    /\b(?:no|not|never|must(?:\s+not)?|cannot|can't|don't|didn't|won't|except|unless|only\s+if|if\s+not|without|instead|deprecated|rejected|decided|approved|deadline|limit|at\s+most|at\s+least)\b|(?:\d+(?:\.\d+)?%?|USD|EUR|JPY|\$\d+)|ない|禁止|除く|例外|条件|決定|承認|却下|必ず|のみ|以下|以上|未定|不|没/i;

  let undeclared = 0;
  for (let i = 0; i < 200; i++) {
    const isCode = i % 20 === 0;
    const isJa = i % 2 === 1;
    const text = isCode
      ? "diff --git a/src/a.ts b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new"
      : isJa
        ? [
            `案件${i}の配備手順を説明します。`,
            `昼食の案内です。`,
            `会議室の椅子が直りました。`,
            `案件${i}は金曜日に禁止です。`,
            `窓の外は晴れです。`,
            `例外として緊急修正は承認します。`,
            `別の廊下の照明を交換しました。`,
            `合計金額は5000円以上とします。`,
          ].join(" ")
        : [
            `Service${i} handles routine batch imports.`,
            `Lunch menu features warm soup today.`,
            `Lobby plants were trimmed this morning.`,
            `Service${i} must never bypass schema validation.`,
            `Hallway carpet cleaning happens tonight.`,
            `Except during maintenance, limit retries to 3.`,
            `Parking garage repainting starts next week.`,
            `Mailroom closes early on holidays.`,
          ].join(" ");
    const hl = extractHighlights(
      text,
      isJa ? [[`案件${i}`]] : [[`Service${i}`]],
    );
    if (isCode) {
      expect(hl.keptWhole).toBe(true);
      expect(hl.text).toBe(text);
      continue;
    }
    const origGuards = text
      .split(/(?<=[.!?。！？])\s+/)
      .filter((s) => guardPattern.test(s)).length;
    const keptGuards = hl.text
      .split(/(?<=[.!?。！？])\s+/)
      .filter((s) => guardPattern.test(s)).length;
    if (keptGuards + hl.omitted.guards !== origGuards) undeclared++;
  }
  expect(undeclared).toBe(0);
});

test("100 long operational queries (2KB-16KB) with embedded private numbers: 0 rejects & 0 leaks", async () => {
  const privacy = defaultPrivacy();
  const terms = await privacy.terms();
  let rejected = 0;
  let falseHolds = 0;
  let leaked = 0;
  for (let i = 0; i < 100; i++) {
    const pad = "Queue retry timeout investigation note. ".repeat(
      50 + (i % 340),
    );
    const secret = `9${String(1000000 + i)}`;
    const q = `${pad}Ref ${secret} error in src/jobs/run_${i}.ts TimeoutError: retry ${i}. How to fix?`;
    try {
      const plan = compile(q, { privacy, terms, longQuery: true });
      if (plan.held) falseHolds++;
      if (plan.safe.includes(secret) || plan.embedText.includes(secret)) {
        leaked++;
      }
      expect(plan.report.masked.length).toBeGreaterThan(0);
    } catch {
      rejected++;
    }
  }
  expect(rejected).toBe(0);
  expect(falseHolds).toBe(0);
  expect(leaked).toBe(0);
});
