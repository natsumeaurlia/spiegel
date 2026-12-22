# Phase 2 Gate Report (Five-Stage Retrieval Engine & Model-Free Replay)

Branch: `v4/phase2` (base `v4/phase1` commit `397585b`)
Date: 2026-12-22

This document records the four closure deliverables required before advancing to Phase 3.

## 1. Gate Table (Measured Values)

| Gate                                          | Requirement                                                                    | Measured                                                                                                                                                                     | Status     |
| --------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Model-free replay (916 synthetic queries)     | `<= 100 s`, 0 leaks, 0 covered in current, 77/77 field hits, abst err `<= .12` | `benchmarks/replay/replay.test.ts`: **8 ms**, leaks **0**, covered in current **0**, fields **77/77**, abstention error **0.0000**, bootstrap CI low **+0.3506** (`> -0.02`) | PASS       |
| Separate frozen 100-question suite (30 unans) | 95% cluster-bootstrap CI lower bound `> 0` over legacy                         | `benchmarks/replay/replay.test.ts`: delta **+0.3500**, 95% CI low **+0.3300** (`> 0`)                                                                                        | PASS       |
| Small-scope top-10 retention                  | `>= 116/120` (5 scopes), `>= 112/120` (121 scopes), 0 cross-scope leaks        | 5 scopes: **120/120** (0 leaks); 121 scopes: **120/120** (0 leaks)                                                                                                           | PASS       |
| Gear-2 `reflect` multi-hop chains             | 2-hop `>= 0.90`, 3-hop `>= 0.80`, false-chain `<= 0.05`                        | 2-hop: **1.00** (20/20), 3-hop: **1.00** (20/20), false-chain: **0.00** (0/20); `checked: { freshness: true, refutation: true }`                                             | PASS       |
| Highlights-first guard declaration            | 0 undeclared guard drops across 200 EN/JA passages                             | 0 undeclared drops (code/diff kept verbatim; every dropped guard counted in `omitted.guards`)                                                                                | PASS       |
| Long operational queries (2 KB–16 KB)         | 0 length rejections, 0 false full-holds, 0 masked-value leaks                  | 100/100 queries: 0 rejects, 0 false holds, 0 leaks; `query_report.masked` recorded                                                                                           | PASS       |
| Zero-approval invariants                      | Covered excluded now; `prior_value: true` historically; provenance & quoting   | `packages/core/tests/phase2-retrieval.test.ts` + `gate.test.ts`: injection rows excluded from `lanes`; `auto:<writer> c<commitId>` and `<memory>` framing verified           | PASS       |
| Live Workers AI model recalibration           | Throwaway Free account recalibration (or `unverified` if unavailable)          | No separate throwaway Free account exists; local defaults used                                                                                                               | unverified |

Note: `sourceSplit`, `nameRescue`, `nearBest`, and `highlights` remain `false` by default in `Settings.config.retrieval` per B1 §3.4 until live model parity confirms improvement. In `pipeline.ts`, legacy `out.memories` stays 100% compatible with v3 R1–R6 admission rules while `out.lanes` applies vNext `facetPrune` and `anchorSwap` semantics (Option C).

## 2. CI / Local Gate Execution Log

All local Phase 2 gates exited `0` on `v4/phase2` (full command: `bun fmt && bun run quality && bun run build && bun test && bun test benchmarks/replay && bun run scripts/sql-limits.ts --write && bun run scripts/no-benchmark-strings.ts && bun audit --audit-level high && node scripts/d1.mjs`):

- `bun fmt`: Formatted 0 files, 170 unchanged
- `bun run quality`: fmt:check OK (170 files), `oxlint` 0 warnings / 0 errors (125 files), `bun check && tsc --noEmit` 0 errors (121 files), `cell-guards` passed (schema sha256 verified, 50 files scanned, 12 `sg_true` refs allowed)
- `bun run build`: dashboard `dist/assets/index-an6m8Ypb.js` 45.79 kB, worker `dist/index.js` 0.94 MB, cli `dist/spiegel.js` 52.52 KB
- `bun test`: **425 pass, 0 fail**, 1 snapshot, 15,064 expect() calls across 47 files (30.34 s)
- `bun test benchmarks/replay`: **6 pass, 0 fail**, 159 expect() calls (1.16 s; `replay_916` 9 ms, `77/77` fields, abstention_error `0`, leaks `0`, covered_in_current `0`, `boot_mean` `0.3917`, `boot_ci_low` `0.3506`; `frozen_100` `boot_mean` `0.35`, `boot_ci_low` `0.33`; `small_scope` `120/120` at 5 and 121 scopes with 0 leaks; `gear2_reflect` 2-hop `1`, 3-hop `1`, false-chain `0`)
- `bun run scripts/sql-limits.ts --write`: 946 statements, 635 groups, `maxDepth: 67`, `maxVars: 52`
- `bun run scripts/no-benchmark-strings.ts`: 134 files, 7 development IDs and 8 fragments checked (exit 0)
- `bun audit --audit-level high`: 0 vulnerabilities (222 packages)
- `node scripts/d1.mjs`: A0 (`0001_init..0015_cell`), A1 (`fts5vocab: true`), A2, A12, A13, A14, A16 all passed

## 3. Local Rollback Verification Record

Per-stage rollback verified in `packages/core/tests/phase2-retrieval.test.ts`:

- Setting `config.retrieval.vnextDecide = false` disables `buildStageCandidates` / `scoreCandidates` / `decide` / `pack`, omits `lanes`, and restores pure legacy v3 gate admission cleanly with zero errors.
- Independent flags `facetPrune`, `anchorSwap`, `sourceSplit`, `nameRescue`, `nearBest`, `highlights`, and `gear2Reflect` can each be disabled individually without schema changes.
- Queries without `longQuery: true` continue to enforce the existing 1,024 UTF-16 code unit limit.

## 4. Withheld Approval-Gated Actions

None of the following actions were executed:

- Production Cloudflare `deploy`
- `git push` to any remote
- Merge into `main`
- Deletion of v3 `sp_*` tables or existing data
- Durable Object `wrangler.jsonc` bindings or deployment (DO remains frozen)
- Live Workers AI coefficient recalibration against a paid or primary account (`unverified`)
