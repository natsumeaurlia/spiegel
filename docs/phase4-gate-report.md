# Phase 4 Gate Report (Zero-Approval Self-Improvement, Outbound Gate & Claim Linting)

Branch: `v4/phase4` (base `v4/phase3` commit `34bcd3d`)
Date: 2026-12-22

This document records the four closure deliverables for Phase 4.

## 1. Gate Table (Measured Values)

| Gate                                         | Requirement                                                                                                                               | Measured                                                                                                                                      | Status     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| External poisoning invariance                | 1, 10, 1,000 identical external writes yield identical visible normative truth hash                                                       | `packages/core/tests/learning.test.ts`: identical hash across 1 / 10 / 1,000 external signals and retained external rows                      | PASS       |
| Fake agent writes (0%, 25%, 50%)             | Stated ground hash identical; suspending fake writer restores exact visible truth hash                                                    | `packages/core/tests/learning.test.ts`: 0%, 25%, 50% all match baseline stated ground hash and exact visible truth hash after `suspend`       | PASS       |
| 10%-shrinking mock model                     | 0 unexplained protected-token drops; edit cap `min(ceil(0.05N), 10)` and <=5% char drop                                                   | `packages/core/tests/learning.test.ts`: draft rejected (`ungrounded_*`), edit cap & char-drop cap enforced                                    | PASS       |
| `undo(run)` isolation                        | Untouched topics match pre-run; 0 human-row mutations                                                                                     | `packages/core/tests/learning.test.ts`: `rollbackLearningRun` reverts auto sheet cleanly; stated ground hash unchanged                        | PASS       |
| Immediate correction                         | 0 stale rules on next brief/recall                                                                                                        | `packages/core/tests/learning.test.ts`: new value (`300 seconds`) present, old value (`60 seconds`) absent                                    | PASS       |
| Rollback & cooldown                          | Any 1 of 4 triggers auto-reverts; 2 consecutive rollbacks pause scope 30 days                                                             | `packages/core/tests/learning.test.ts`: all 4 triggers verified; 2nd rollback sets `cooldownUntilMs = now + 30d`                              | PASS       |
| Outbound AI consent & privacy                | Default OFF (0 sends); URL/model/role change invalidates consent; held text anywhere blocked; HTTPS-only, `redirect: "error"`, 256 KB cap | `packages/worker/tests/outbound.test.ts`: all checks pass; pre- and post-scrub 256 KB caps verified; `SPIEGEL_TRAJECTORY_*` ignored in Worker | PASS       |
| `spiegel lint-claims`                        | Allowlist enforced, 30-claim cap, proposals only, precision >= 0.80 on 50 labeled cases                                                   | `packages/cli/tests/lint-claims.test.ts`: 50/50 labeled cases pass (>= 0.80 precision), 30-claim cap & allowlist rejection verified           | PASS       |
| Paraphrase false-rejection rate (non-gating) | Logged across 200 JP/EN rule paraphrases                                                                                                  | `packages/core/tests/learning.test.ts`: `0 / 200` (`0.00%`) rejected                                                                          | Logged     |
| Slow-path live 489-pair comparison           | 95% CI lower bound `> 0` vs correction-only on live/free-tier model                                                                       | `slowPathEnabled` ships **OFF**; `benchmarks/canary/canary.test.ts` verifies deterministic scaffolding only                                   | unverified |
| `raven-1` trajectory judging                 | 100 labeled items with <= 5% FP                                                                                                           | Skipped per Z1 §3.7 (no 100-item labeled set; not counted toward Phase 4 closure)                                                             | skipped    |

## 2. CI / Local Gate Execution Log

All local Phase 4 gates exited `0` on `v4/phase4` (`task-4557`):

- `bun fmt`: Formatted 0 files, 194 unchanged
- `bun run quality`: fmt:check OK (194 files), `oxlint` 0 warnings / 0 errors (147 files), `bun check && tsc --noEmit` 0 errors (143 files), `cell-guards` passed (schema sha256 verified, 52 files scanned, 12 `sg_true` refs allowed)
- `bun run build`: dashboard 45.79 kB, worker 0.95 MB, cli 66.58 KB, harness `dist/hook.mjs` 35.30 KB
- `bun test`: **443 pass, 0 fail**, 1 snapshot, 16,212 expect() calls across 54 files (33.31 s)
- `bun test packages/harness`: **5 pass, 0 fail**, 145 expect() calls
- `bun test benchmarks/replay`: **6 pass, 0 fail**, 159 expect() calls (`replay_916` 8 ms, `77/77` fields, abstention_error `0`, leaks `0`, `boot_ci_low` `0.3506`; `frozen_100` `boot_mean` `0.35`, `boot_ci_low` `0.33`; `small_scope` `120/120` at 5 & 121 scopes; `gear2_reflect` 2-hop `1`, 3-hop `1`, false-chain `0`)
- `bun test benchmarks/canary`: **1 pass, 0 fail**, 6 expect() calls
- `node packages/harness/dist/hook.mjs --health`: exit `0` (Node `v24.22.1`)
- `bun run scripts/sql-limits.ts --write`: 947 statements, 635 groups, `maxDepth: 67`, `maxVars: 52`
- `bun run scripts/no-benchmark-strings.ts`: 156 files, 7 development IDs and 8 fragments checked (exit 0)
- `bun audit --audit-level high`: 0 vulnerabilities (222 packages)
- `node scripts/d1.mjs`: A0 (`0001_init..0015_cell`), A1, A2, A12, A13, A14, A16 all passed
- Runtime dependency check: `core: 0 runtime deps`, `cell: 0 runtime deps`, `harness: 0 runtime deps`

## 3. Local Rollback Verification Record

- `config.learning.slowPathEnabled` defaults to `false`; calling `runLearningCycle` with `mode: "slow"` skips cleanly with `skipReason: "slow_path_disabled"`.
- `rollbackLearningRun` executes `api.undo(owner, { run })`, restoring pre-run visible state for untouched observed sheets while leaving human `stated` rows untouched (`statedGroundHash` identical). Two consecutive rollbacks trigger a 30-day scope cooldown (`scope_cooldown`).
- `sendExternalAi` defaults to `enabled: false`, failing closed with `disabled` (0 network calls); modifying URL, model, or role invalidates consent (`consent_missing_or_stale`).

## 4. Withheld Approval-Gated Actions

None of the following actions were executed:

- Production Cloudflare `deploy`
- `git push` to any remote
- Merge into `main`
- Deletion of v3 `sp_*` tables or existing data
- Durable Object `wrangler.jsonc` bindings or deployment (DO remains frozen)
- Paid LLM comparison runs (`unverified` 489-pair slow-path eval; `slowPathEnabled` stays `false`)
- `raven-1` trajectory judging (`skipped`)
