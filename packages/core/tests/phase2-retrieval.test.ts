import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  buildStageCandidates,
  calendarWindow,
  calibratedProb,
  compile,
  createSpiegel,
  decide,
  defaultPrivacy,
  detectSourceClauses,
  ensureSchema,
  estimatePassageTokens,
  extractHighlights,
  extractSubjectNames,
  fuzzyCorrectName,
  inferStance,
  keysetPolicy,
  pack,
  pairConversationTurns,
  scoreBridgeTerms,
  scoreCandidates,
  selectBridgeTerm,
  shrinkParams,
  type Principal,
} from "../src/index";
import { sqlite } from "../src/drivers/sqlite";

test("compile handles long 16KB queries with span-level masking and query_report", async () => {
  const privacy = defaultPrivacy();
  const terms = await privacy.terms();
  const filler =
    "Investigating retry backoff instability in queue worker dispatch across regions. ";
  const longQuery =
    "Contact customer 91234567 about src/worker/queue.ts TypeError: failed to flush 0xdeadbeef. Why does it time out? " +
    filler.repeat(240);
  const plan = compile(longQuery, { privacy, terms, longQuery: true });
  expect(plan.held).toBe(false);
  expect(plan.report.dropped_chars).toBeGreaterThan(0);
  expect(plan.report.masked.length).toBeGreaterThan(0);
  expect(plan.safe).not.toContain("91234567");
  expect(plan.paths).toContain("src/worker/queue.ts");
  expect(plan.errorSignatures.some((s) => s.includes("#"))).toBe(true);
  expect(
    plan.facets.filter((f) => f.kind === "content").length,
  ).toBeLessThanOrEqual(3);
  expect(plan.report.embed_text_tokens!).toBeLessThanOrEqual(256);
  expect(plan.report.rerank_text_tokens!).toBeLessThanOrEqual(96);

  // Only masked spans with zero clues left should hold.
  const emptyPlan = compile("91234567", { privacy, terms, longQuery: true });
  expect(emptyPlan.held).toBe(true);
  expect(emptyPlan.holdReason).toBe("no_clues");

  // Dictionary unavailable holds immediately.
  const noDict = compile("hello world", { privacy, terms: null });
  expect(noDict.held).toBe(true);
  expect(noDict.holdReason).toBe("dictionary_unavailable");
});

test("detectSourceClauses splits source clauses and blends when remaining IDF share is small", () => {
  const res = detectSourceClauses(
    ["regarding the master agreement", "termination notice period"],
    (clause) =>
      clause.includes("agreement")
        ? { matchedSources: 1, sigma: 0.9, topGap: 0.4 }
        : { matchedSources: 10, sigma: 0.1, topGap: 0.05 },
  );
  expect(res.sourceClauses).toEqual(["regarding the master agreement"]);
  expect(res.contentClauses).toEqual(["termination notice period"]);
  expect(res.blendWithFull).toBe(false);

  const narrow = detectSourceClauses(
    ["long identifying clause referencing specific vendor archive", "why"],
    (clause) =>
      clause.includes("vendor")
        ? { matchedSources: 1, sigma: 0.8, topGap: 0.5 }
        : { matchedSources: 12, sigma: 0.1, topGap: 0.05 },
  );
  expect(narrow.blendWithFull).toBe(true);
});

test("generate helpers: token estimates, turn pairing, stance, subject names & fuzzy correction", () => {
  expect(estimatePassageTokens("a".repeat(100))).toBe(35);
  expect(estimatePassageTokens("日本語".repeat(10))).toBe(18);

  const pairs = pairConversationTurns([
    { role: "user", content: "Use Redis for caching?", at: 100 },
    { role: "assistant", content: "I recommend Redis.", at: 110 },
    {
      role: "user",
      content: "No, rejected Redis; use SQLite instead.",
      at: 120,
    },
  ]);
  expect(pairs).toHaveLength(2);
  expect(pairs[0].text).toContain("Use Redis");
  expect(pairs[0].text).toContain("rejected Redis");

  expect(inferStance("We decided to ship Friday.", { kind: "decision" })).toBe(
    "decided",
  );
  expect(inferStance("Rejected option B.", { kind: "decision" })).toBe(
    "rejected",
  );
  expect(inferStance("TBD pending review", {})).toBe("open");

  const subjects = extractSubjectNames({
    title: "TypeScript config",
    canonicalName: "typescript",
    aliases: ["ts-config", "mongodb"],
  });
  expect(fuzzyCorrectName("typsecript", subjects, () => 0)).toBe("typescript");
  // "mango" -> "mongo" is never matched against body words or short (<5) subject names; only "mongodb" exists at dist 2.
  expect(fuzzyCorrectName("mango", subjects, () => 0)).toBeNull();
  // Words already appearing in scope are never corrected.
  expect(fuzzyCorrectName("typsecript", subjects, () => 3)).toBeNull();
});

test("score is pure, shrinks rare kinds toward global, and returns p=null without calibration", () => {
  const shrunk = shrinkParams(
    { n: 30, lambda: 0.2, b: 1, T: 2 },
    {
      n: 1000,
      lambda: 0.7,
      b: 0.2,
      T: 3.5,
      alpha: 0,
      beta: 0.5,
      gamma: -0.25,
      tau: 0.65,
      auc: 0.85,
    },
    200,
  );
  expect(shrunk.lambda).toBeCloseTo((30 * 0.2 + 200 * 0.7) / 230, 5);
  expect(calibratedProb(5, -10, null)).toBeNull();

  const uncal = scoreCandidates([
    {
      id: 1,
      source: "s1",
      origin: "s1",
      seq: 0,
      kind: "fact",
      rank: { ident: 1 },
      lnE: -2,
      logit: 8,
      exactIdent: false,
      covers: [0],
    },
  ]);
  expect(uncal[0].p).toBeNull();
  expect(uncal[0].calibrated).toBe(false);
});

test("decide enforces covered exclusion, anchor swap, facet pruning & uncalibrated safety", () => {
  const plan = compile("release port", { facets: ["release", "port"] });
  const cal = {
    n: 200,
    lambda: 0.7,
    b: 0,
    T: 2,
    alpha: 0,
    beta: 0.8,
    gamma: -0.1,
    tau: 0.65,
    auc: 0.82,
  };
  const scored = scoreCandidates(
    [
      {
        id: 1,
        source: "s1",
        origin: "s1",
        seq: 0,
        kind: "rule",
        text: "Old covered release port",
        rank: { body_strict: 1 },
        lnE: -10,
        logit: 9,
        exactIdent: true,
        covers: [0, 1],
        coveredBy: 2,
        authority: "stated",
      },
      {
        id: 2,
        source: "s2",
        origin: "s2",
        seq: 0,
        kind: "rule",
        text: "Current release uses port 8443",
        rank: { body_strict: 2 },
        lnE: -8,
        logit: 4.5,
        exactIdent: false,
        covers: [0, 1],
        authority: "observed",
        proposedBy: "agent:bot",
        commitId: 42,
      },
      {
        id: 3,
        source: "s3",
        origin: "s3",
        seq: 0,
        kind: "fact",
        text: "Weaker duplicate release doc",
        rank: { body_strict: 3 },
        lnE: -7,
        logit: 0.5,
        exactIdent: false,
        covers: [0],
        external: true,
      },
      {
        id: 4,
        source: "s4",
        origin: "s4",
        seq: 0,
        kind: "fact",
        text: "Dedicated port rule",
        rank: { body_strict: 4 },
        lnE: -7,
        logit: 0.4,
        exactIdent: false,
        covers: [1],
      },
    ],
    { calibration: cal },
  );
  // Make anchor cover only facet 0 so id=4 keeps facet 1 while id=3 is pruned!
  scored.find((c) => c.id === 2)!.covers = [0];
  const d = decide(plan, scored, {
    calibration: cal,
    rerankRan: true,
    facetPrune: true,
    anchorSwap: true,
  });
  expect(d.evidence.map((c) => c.id)).not.toContain(1);
  expect(d.context.map((c) => c.id)).not.toContain(1);
  expect(d.prunedIds).toContain(3);
  expect(d.context.map((c) => c.id)).toContain(3);
  expect(d.evidence.map((c) => c.id)).toContain(4);

  const p = pack(plan, d, { highlights: false });
  const autoItem = p.lanes.evidence.find((x) => x.id === 2)!;
  expect(autoItem.provenance).toBe("auto:agent:bot c42");
  const extItem = p.lanes.context.find((x) => x.id === 3)!;
  expect(extItem.untrusted).toBe(true);
  expect(extItem.text.startsWith("<memory>")).toBe(true);
  expect(extItem.text.endsWith("</memory>")).toBe(true);

  // Historical plan keeps covered claim marked `prior_value: true`.
  const histPlan = compile("previously release port", {
    facets: ["release", "port"],
    asOf: 1000,
  });
  const histCands = buildStageCandidates(
    histPlan,
    [
      {
        id: 1,
        m: {
          id: 1,
          scope_key: "space",
          source_ref: "s1",
          source_seq: 0,
          origin: "user",
          authority: "stated",
          kind: "rule",
          title: "",
          body: "Old covered release port",
          status: "approved",
          lifecycle: "current",
          covered_by: 2,
        },
        legs: [{ leg: "body_strict", rank: 1, raw: 1, norm: 1 }],
        ln_e: -8,
        rerank_logit: 4,
        rule: "R2",
      },
    ],
    { asOf: 1000 },
  );
  expect(histCands).toHaveLength(1);
  expect(histCands[0].priorValue).toBe(true);
});

test("calendarWindow handles DST spring-forward and fall-back transitions cleanly", () => {
  // Europe/Berlin clocks fall back on 2026-10-25 (25-hour local day).
  const afterFallBack = Date.parse("2026-10-26T12:00:00Z");
  const [startB, endB] = calendarWindow(afterFallBack, 1, "Europe/Berlin");
  expect(endB).toBe(afterFallBack);
  // 2026-10-25 00:00 CEST (UTC+2) === 2026-10-24T22:00:00Z
  expect(new Date(startB).toISOString()).toBe("2026-10-24T22:00:00.000Z");

  // America/New_York clocks spring forward on 2026-03-08 (23-hour local day).
  const afterSpring = Date.parse("2026-03-09T12:00:00Z");
  const [startNY] = calendarWindow(afterSpring, 1, "America/New_York");
  // 2026-03-08 00:00 EST (UTC-5) === 2026-03-08T05:00:00Z
  expect(new Date(startNY).toISOString()).toBe("2026-03-08T05:00:00.000Z");
});

test("extractHighlights keeps code/diffs verbatim and declares every omitted guard", () => {
  const code = "```ts\nconst x = 1;\n```\nSome prose.\nMore prose.";
  expect(extractHighlights(code, [["prose"]]).keptWhole).toBe(true);

  const prose = [
    "Harbor service runs nightly backups.",
    "Unrelated cafeteria menu offers soup.",
    "Unrelated parking lot opens at dawn.",
    "Harbor backups must never exceed 500 GB.",
    "Unrelated lobby plants are watered Mondays.",
    "Unrelated conference room chair is fixed.",
    "Except on Sunday, no manual restart is allowed.",
    "Unrelated mailroom closes at noon.",
  ].join(" ");
  const hl = extractHighlights(prose, [["harbor", "backups"]]);
  expect(hl.keptWhole).toBe(false);
  expect(hl.text).toContain("Harbor service runs nightly backups.");
  expect(hl.text).toContain("must never exceed 500 GB");
  expect(hl.omitted.sentences).toBeGreaterThan(0);
  expect(hl.omitted.guards).toBeGreaterThanOrEqual(1);
});

test("scoreBridgeTerms & selectBridgeTerm pick unambiguous high-IDF hop entities", () => {
  const cands = scoreBridgeTerms(
    [
      {
        id: 1,
        title: "Service Map",
        body: "GatewayAlpha forwards billing requests directly to ServiceBeta42.",
      },
    ],
    "GatewayAlpha latency",
    "billing destination",
  );
  expect(cands.length).toBeGreaterThan(0);
  const picked = selectBridgeTerm(cands);
  expect(picked?.term.toLowerCase()).toBe("servicebeta42");
});

test("pipeline deadlineMs skips external calls and vnextDecide=false rolls back cleanly", async () => {
  const raw = new Database(":memory:");
  const db = sqlite(raw);
  await ensureSchema(db);
  const owner: Principal = {
    ref: "owner",
    kind: "owner",
    scopeKeys: ["space"],
    grants: ["read", "write", "write:approved", "admin"],
  };
  let embedCalls = 0;
  const api = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    embedder: {
      model: "mock-embed",
      dims: 4,
      async embed(texts) {
        embedCalls++;
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    },
    config: {
      retrieval: {
        vnextDecide: true,
        facetPrune: true,
        anchorSwap: true,
        sourceSplit: false,
        nameRescue: false,
        nearBest: false,
        highlights: true,
        gear2Reflect: true,
      },
    },
  });
  await api.retain(owner, {
    scope: "space",
    body: "Harbor gateway uses port 8443. Always keep backups encrypted.",
    status: "approved",
  });
  const timedOut = await api.recall(owner, {
    query: "harbor gateway port",
    deadlineMs: 10,
  });
  expect(embedCalls).toBe(0);
  expect(timedOut.lanes).toBeDefined();
  expect(timedOut.query_report).toBeDefined();

  // Rollback flag `vnextDecide: false` omits vNext lanes and uses legacy gate.
  const legacyApi = createSpiegel({
    db,
    scope: keysetPolicy(),
    privacy: defaultPrivacy(db),
    config: {
      retrieval: {
        vnextDecide: false,
        facetPrune: false,
        anchorSwap: false,
        sourceSplit: false,
        nameRescue: false,
        nearBest: false,
        highlights: false,
        gear2Reflect: false,
      },
    },
  });
  const legacyRes = await legacyApi.recall(owner, {
    query: "harbor gateway port",
  });
  expect(legacyRes.lanes).toBeUndefined();
  expect(legacyRes.memories.length).toBeGreaterThan(0);
  raw.close();
});
