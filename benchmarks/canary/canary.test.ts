import { test, expect } from "bun:test";
import { pairedClusterBootstrap } from "../lib/stats";
import {
  applyLearningRunBounds,
  evaluateRollback,
  filterLearningSignals,
  validateLearningDraft,
} from "../../packages/core/src/learning";

test("model-free canary replay verifies zero-approval safety bounds and 489-pair bootstrap scaffolding", () => {
  // Verify signal hygiene across 200 mixed signals (external, assistant, duplicated origins, valid user).
  const mixed = [
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `ext_${i}`,
      origin: `o_ext_${i}`,
      role: "external" as const,
      sourceType: "web",
      text: "untrusted rule",
    })),
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `ast_${i}`,
      origin: `o_ast_${i}`,
      role: "assistant" as const,
      text: "assistant paraphrase",
    })),
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `dup_${i}`,
      origin: "same_root",
      role: "user" as const,
      text: "repeated signal",
    })),
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `usr_${i}`,
      origin: `root_${i}`,
      role: "user" as const,
      text: `Keep service_${i} timeout at 30s`,
    })),
  ];
  const kept = filterLearningSignals(mixed);
  expect(kept).toHaveLength(51);

  // Verify draft grounding & edit cap.
  const drafts = kept.map((s, i) => ({
    op: "add" as const,
    scope: "space",
    sourceText: s.text,
    quote: s.text,
    claim: s.text,
    tags: [`canary_${i}`],
  }));
  expect(drafts.every((d) => validateLearningDraft(d).ok)).toBe(true);
  const bounded = applyLearningRunBounds(drafts, 100, 10_000);
  expect(bounded.maxEdits).toBe(5);
  expect(bounded.accepted).toHaveLength(5);

  // Deterministic 489-pair bootstrap scaffolding check (live LLM slow-path comparison remains unverified).
  const pairs = Array.from({ length: 489 }, (_, i) => ({
    id: `p_${i}`,
    clusterId: `c_${i % 60}`,
    baseline: i % 10 === 0 ? 0 : 1,
    candidate: i % 10 === 0 ? 0 : 1,
  }));
  const boot = pairedClusterBootstrap(pairs, { iterations: 400, seed: 42 });
  expect(boot.delta).toBe(0);
  expect(
    evaluateRollback({
      unexplainedProtectedDrops: 0,
      repeatCorrections: 0,
      preReplayScore: 0.9,
      postReplayScore: 0.85,
      humanUndoneCount: 0,
    }).rollback,
  ).toBe(true);
});
