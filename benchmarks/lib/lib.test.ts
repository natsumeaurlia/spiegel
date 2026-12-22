import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pairedClusterBootstrap,
  wilsonInterval,
  leakageMetrics,
  type PairedObservation,
} from "./stats.ts";
import {
  computeRunFingerprint,
  appendLedgerEntry,
  readLedger,
  pendingTasks,
  verifySeal,
  loadRegistry,
} from "./ledger.ts";
import {
  extractReplayRecord,
  replayQuery,
  replaySuite,
  type ReplayQueryRecord,
} from "./replay.ts";
import { createSpiegel } from "../../packages/core/src/api.ts";
import { sqlite } from "../../packages/core/src/drivers/sqlite.ts";
import { ensureSchema } from "../../packages/core/src/schema.ts";
import {
  defaultPrivacy,
  keysetPolicy,
} from "../../packages/core/src/policy.ts";
import type { Principal } from "../../packages/core/src/types.ts";

test("pairedClusterBootstrap is deterministic, respects clusters, variants, and power", () => {
  const pairs: PairedObservation[] = [];
  for (let c = 0; c < 50; c++) {
    for (let j = 0; j < 20; j++) {
      pairs.push({
        id: `c${c}-q${j}`,
        clusterId: `conv-${c}`,
        baseline: j % 4 === 0 ? 0 : 1,
        candidate: j % 10 === 0 ? 0 : 1,
      });
    }
  }
  const r1 = pairedClusterBootstrap(pairs, { iterations: 500, seed: 42 });
  const r2 = pairedClusterBootstrap(pairs, { iterations: 500, seed: 42 });
  expect(r1).toEqual(r2);
  expect(r1.nPairs).toBe(1000);
  expect(r1.nClusters).toBe(50);
  expect(r1.sufficientPower).toBe(true);
  expect(r1.improved).toBe(true);
  expect(r1.nonInferior).toBe(true);
  expect(r1.exceedsVariantCap).toBe(false);

  const v3 = pairedClusterBootstrap(pairs, {
    iterations: 500,
    seed: 42,
    variants: 3,
  });
  expect(v3.effectiveAlpha).toBeCloseTo(0.05 / 3, 10);
  expect(v3.ciLow).toBeLessThanOrEqual(r1.ciLow);
  expect(v3.ciHigh).toBeGreaterThanOrEqual(r1.ciHigh);

  const v4 = pairedClusterBootstrap(pairs, {
    iterations: 500,
    seed: 42,
    variants: 4,
  });
  expect(v4.exceedsVariantCap).toBe(true);

  const small = pairedClusterBootstrap(pairs.slice(0, 100), {
    iterations: 200,
    seed: 7,
  });
  expect(small.sufficientPower).toBe(false);

  const regressed = pairs.map((p) => ({
    ...p,
    baseline: 1,
    candidate: 0.9,
  }));
  const bad = pairedClusterBootstrap(regressed, { iterations: 200, seed: 1 });
  expect(bad.nonInferior).toBe(false);
  expect(bad.improved).toBe(false);
});

test("wilsonInterval bounds edge and interior counts accurately", () => {
  expect(wilsonInterval(0, 0).rate).toBe(0);
  const w = wilsonInterval(1806, 1967);
  expect(w.rate).toBeCloseTo(1806 / 1967, 6);
  expect(w.low).toBeGreaterThan(0.9);
  expect(w.high).toBeLessThan(0.94);
  const perfect = wilsonInterval(100, 100);
  expect(perfect.rate).toBe(1);
  expect(perfect.low).toBeGreaterThan(0.96);
  expect(perfect.high).toBeCloseTo(1, 12);
});

test("leakageMetrics computes all 8 A4 metrics cleanly", () => {
  const m = leakageMetrics([
    {
      id: "t1",
      hasRequiredMemory: true,
      deliveredBeforeFirstEdit: true,
      injectedCount: 4,
      irrelevantInjectedCount: 1,
      rulesDelivered: 2,
      rulesComplied: 2,
      correctionOccurred: true,
      correctionRecalledNextSession: true,
      topicPreviouslyCorrected: false,
      isRuleChange: true,
      casesUntilFiveConsecutiveCorrect: 3,
      isRenameQuery: true,
      reachedPreRenameRecord: true,
      isTwoHopQuery: true,
      twoHopCorrect: true,
    },
    {
      id: "t2",
      hasRequiredMemory: true,
      deliveredBeforeFirstEdit: false,
      injectedCount: 2,
      irrelevantInjectedCount: 1,
      rulesDelivered: 2,
      rulesComplied: 1,
      correctionOccurred: true,
      correctionRecalledNextSession: false,
      topicPreviouslyCorrected: true,
      isRuleChange: true,
      casesUntilFiveConsecutiveCorrect: 5,
      isRenameQuery: true,
      reachedPreRenameRecord: false,
      isTwoHopQuery: true,
      twoHopCorrect: false,
    },
  ]);
  expect(m.deliveryRate).toBe(0.5);
  expect(m.irrelevantInjectionRate).toBeCloseTo(2 / 6, 6);
  expect(m.complianceRate).toBe(0.75);
  expect(m.writebackRate).toBe(0.5);
  expect(m.recurrenceRate).toBe(0.5);
  expect(m.casesToRecover).toBe(4);
  expect(m.renameTrackingRate).toBe(0.5);
  expect(m.twoHopAccuracy).toBe(0.5);
});

test("ledger fingerprints canonically, resumes pending tasks, and catches seal drift", () => {
  const dir = mkdtempSync(join(tmpdir(), "spiegel-ledger-"));
  try {
    const file = join(dir, "run.jsonl");
    const fp1 = computeRunFingerprint({
      codeHash: "abc",
      config: { b: 2, a: 1 },
      model: "m1",
      promptHash: "p1",
    });
    const fp2 = computeRunFingerprint({
      codeHash: "abc",
      config: { a: 1, b: 2 },
      model: "m1",
      promptHash: "p1",
    });
    expect(fp1).toBe(fp2);
    appendLedgerEntry(file, {
      taskId: "t1",
      arm: "v3",
      repeat: 1,
      fingerprint: fp1,
      status: "ok",
      metrics: { pass: true },
      recordedAt: "2026-12-22T00:00:00Z",
    });
    appendLedgerEntry(file, {
      taskId: "t2",
      arm: "v3",
      repeat: 1,
      fingerprint: fp1,
      status: "error",
      metrics: {},
      recordedAt: "2026-12-22T00:00:01Z",
    });
    const entries = readLedger(file);
    expect(entries.length).toBe(2);
    expect(pendingTasks(["t1", "t2", "t3"], entries, fp1, "v3", 1)).toEqual([
      "t2",
      "t3",
    ]);
    expect(verifySeal(entries, fp1).valid).toBe(true);
    expect(verifySeal(entries, "different-fp").valid).toBe(false);
    expect(verifySeal(entries, "different-fp").mismatched).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("benchmarks/registry.json passes validation", () => {
  const reg = loadRegistry("benchmarks/registry.json");
  expect(reg.schema_version).toBe(1);
  expect(reg.gates.zero_leaks).toBe(true);
  expect(Object.keys(reg.suites)).toContain("coding-sdebench");
  expect(Object.keys(reg.suites)).toContain("stream-triagebench");
});

test("model-free replaySuite enforces gate calibration without storing text", async () => {
  const synthetic: ReplayQueryRecord[] = [
    {
      index: 0,
      abstained: null,
      gate: {
        regime: "body",
        list_k: 10,
        n: 50,
        sigma: null,
        strong_prefix: 1,
        logit_accept: 1.5,
        logit_floor: -8,
        abstained: null,
      },
      rt: 3,
      leaks: 0,
      degraded: false,
      candidates: [
        {
          id: 10,
          ref: "doc-10",
          seq: 0,
          score: 0.9,
          rrf: 0.8,
          convex: 0.7,
          ln_e: -7.5,
          rerank_logit: 2.1,
          rule: "R2",
          legs: [{ leg: "body_strict", rank: 1, raw: 5, norm: 1 }],
        },
        {
          id: 11,
          ref: "doc-11",
          seq: 0,
          score: 0.4,
          rrf: 0.3,
          convex: 0.2,
          ln_e: 1.2,
          rerank_logit: -9.5,
          rule: null,
          legs: [{ leg: "dense", rank: 2, raw: 0.6, norm: 0.6 }],
        },
      ],
    },
    {
      index: 1,
      abstained: "gate",
      gate: {
        regime: "none",
        list_k: 0,
        n: 50,
        sigma: null,
        strong_prefix: 0,
        logit_accept: null,
        logit_floor: null,
        abstained: "gate",
      },
      rt: 3,
      leaks: 0,
      degraded: false,
      candidates: [
        {
          id: 20,
          ref: "doc-20",
          seq: 0,
          score: 0.2,
          rrf: 0.2,
          convex: 0.1,
          ln_e: 0.5,
          rerank_logit: null,
          rule: null,
          legs: [{ leg: "body_loose", rank: 1, raw: 1, norm: 0.5 }],
        },
      ],
    },
  ];
  const sum = replaySuite(synthetic);
  expect(sum.queries).toBe(2);
  expect(sum.groundedQueries).toBe(1);
  expect(sum.abstainedQueries).toBe(1);
  expect(sum.leaks).toBe(0);
  expect(sum.results[0].admittedIds).toEqual([10]);
  expect(sum.results[1].abstained).toBe("gate");

  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    clock: () => 1_800_000_000_000,
  });
  const owner: Principal = {
    kind: "owner",
    ref: "owner",
    scopeKeys: ["space"],
    grants: ["read", "write", "write:approved", "admin"],
  };
  const secretPhrase = "emerald lighthouse calibration 941";
  for (let i = 0; i < 12; i++) {
    await api.retain(owner, {
      scope: "space",
      body:
        i === 5
          ? `Harbor protocol uses ${secretPhrase} daily.`
          : `Routine log ${i} covering deck maintenance and fuel checks.`,
      source: { ref: `log-${i}` },
    });
  }
  const recalled = await api.recall(owner, {
    query: secretPhrase,
    fill: true,
    explain: true,
  });
  const rec = extractReplayRecord(0, recalled, (id) => ({
    ref: `log-${id - 1}`,
    seq: 0,
  }));
  const serialized = JSON.stringify(rec);
  expect(serialized).not.toContain("emerald");
  expect(serialized).not.toContain("lighthouse");
  const replayed = replayQuery(rec);
  expect(replayed.admittedIds).toEqual(recalled.memories.map((m) => m.id));
  raw.close();
});

test("Z-26: stats, ledger, replay and spikes reject degenerate inputs", async () => {
  const { validateRegistry } = await import("./ledger.ts");
  const { summarizeWakes } = await import("../spikes/s3-do-wake.ts");
  const { compareBilling } = await import("../spikes/s2-billing-rows.ts");
  const { evaluateQuantization } =
    await import("../spikes/s4-vector-recall.ts");

  // One cluster, one pair, and >3 variants never report improved or powered.
  const oneCluster = Array.from({ length: 1000 }, (_, i) => ({
    id: `q${i}`,
    clusterId: "only-one",
    baseline: 0,
    candidate: i % 10 === 0 ? 0 : 1,
  }));
  const oc = pairedClusterBootstrap(oneCluster, { iterations: 200, seed: 1 });
  expect(oc.improved).toBe(false);
  expect(oc.sufficientPower).toBe(false);
  expect(
    pairedClusterBootstrap([oneCluster[0]], { iterations: 200, seed: 1 })
      .improved,
  ).toBe(false);
  expect(wilsonInterval(0, 0).high).toBe(1);

  const manyClusters = Array.from({ length: 20 }, (_, c) =>
    Array.from({ length: 5 }, (_, j) => ({
      id: `c${c}-j${j}`,
      clusterId: `c${c}`,
      baseline: 0,
      candidate: 1,
    })),
  ).flat();
  expect(
    pairedClusterBootstrap(manyClusters, {
      iterations: 200,
      seed: 1,
      variants: 4,
    }).improved,
  ).toBe(false);

  // Empty ledger fails seal check when expectedCount > 0; missing gate field rejected.
  expect(verifySeal([], "fp").valid).toBe(false);
  const reg = structuredClone(loadRegistry("benchmarks/registry.json")) as {
    gates: Partial<import("./ledger.ts").RegistryGates>;
    forbidden_ids: string[];
    forbidden_fragments: string[];
  };
  expect(reg.forbidden_ids.length).toBeGreaterThan(0);
  expect(reg.forbidden_fragments.length).toBeGreaterThan(0);
  delete reg.gates.min_paired_n_for_non_inferiority;
  expect(() => validateRegistry(reg)).toThrow();

  // S2 empty compare fails, S3 requires 200 cold samples, S4 dequantizes int8.
  expect(compareBilling([], []).every((r) => r.pass)).toBe(false);
  expect(summarizeWakes([]).pass).toBe(false);
  const warm200 = Array.from({ length: 200 }, (_, i) => ({
    cell: i % 20,
    rttMs: 10,
    wakeRowsRead: 1,
    ok: true,
    cold: false,
  }));
  expect(summarizeWakes(warm200).pass).toBe(false);
  const cold200 = warm200.map((s) => ({ ...s, cold: true }));
  expect(summarizeWakes(cold200).pass).toBe(true);

  const docs = Array.from({ length: 40 }, (_, id) => {
    const vec = new Float32Array(768);
    vec[id % 64] = id === 0 ? 10 : 1;
    vec[(id * 3) % 64] = 0.5;
    return { id, lang: "en" as const, vec };
  });
  const queries = [{ id: 0, lang: "en" as const, vec: docs[0].vec }];
  const qRes = evaluateQuantization(docs, queries, 10, 5);
  expect(qRes["int8_256:all"].rate).toBeGreaterThanOrEqual(
    qRes["f32_256:all"].rate,
  );
});
