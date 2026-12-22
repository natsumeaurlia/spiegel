# Phase 3 Gate Report (Harness, Five Slim MCP Tools, Events & CLI Ecosystem)

Branch: `v4/phase3` (base `v4/phase2` commit `635d565`)
Date: 2026-12-22

This document records the four closure deliverables required before advancing to Phase 4.

## 1. Gate Table (Measured Values)

| Gate                                       | Requirement                                                                                  | Measured                                                                                                                                                      | Status     |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Immediate correction delivery              | 100/100 scripts show new value on next brief, 0 stale values, 0 confirmation/passkey prompts | `packages/harness/tests/harness.test.ts`: **100/100** new, **0** old, **0** prompts                                                                           | PASS       |
| 4-adapter parity                           | Claude Code, Codex, OpenCode, Hermes produce identical directives (100%)                     | `packages/harness/tests/harness.test.ts`: **100%** identical across all 6 canonical event steps                                                               | PASS       |
| Delivery ledger                            | >=99% of hook events record `delivered \| not_applicable \| unverified`                      | `packages/harness/tests/harness.test.ts`: **100/100 (100%)** recorded                                                                                         | PASS       |
| Worker-down timeout safety                 | Exits 0 within deadline and emits visible unavailable line                                   | `node packages/harness/dist/hook.mjs` against closed port (`--deadline-ms 250`): exit **0**, `unverified: true`, `delivery: "unverified"`, `0o600` state file | PASS       |
| Spoofed attestations & held text           | 300 spoofed -> 0 accepted; 300 held -> 0 stored/sent                                         | `packages/worker/tests/events.test.ts`: **0/300** accepted, **0/300** held stored; OIDC PR/`jti`/branch/aud/repo/exp checks pass                              | PASS       |
| External-text copies to `spiegel_observe`  | 300 copies -> 0 become rules                                                                 | `packages/worker/tests/events.test.ts`: **0/300** became rules (all downgraded to `observation`, `downgraded: "external"`)                                    | PASS       |
| Guard replay                               | <=1% FP eligible on 300 commits; >2% auto-disable; auto guards warn-only                     | `packages/harness/tests/harness.test.ts`: tight guard **0.00%** FP (eligible), noisy guard **>2%** FP (`autoDisable: true`), auto action forced to `warn`     | PASS       |
| `spiegel index-git`                        | 2nd run inserts 0 new items; no author/email; diff OFF; secret redacted; held skipped        | `packages/cli/tests/index-git.test.ts`: 1st run `created: 3, held: 1` (cherry-pick deduped, secret redacted), 2nd run `created: 0, duplicates: 3, held: 1`    | PASS       |
| Replay delivery vs MCP-only                | >= +20pp over MCP-only baseline (0 passive hook deliveries)                                  | `packages/harness/tests/harness.test.ts`: **100%** delivery vs **0%** MCP-only (**+100pp**)                                                                   | PASS       |
| Node 20+ hook bundle                       | `node packages/harness/dist/hook.mjs --health` exits 0                                       | Node `v24.22.1`: exit **0**, `ok: true`, bundle `35.30 KB`                                                                                                    | PASS       |
| Live `doctor --live` & paid model accuracy | Recorded on normal agent usage without spending credits                                      | Deferred; not run against live paid models                                                                                                                    | unverified |

## 2. CI / Local Gate Execution Log

All local Phase 3 gates exited `0` on `v4/phase3` (`task-4471`):

- `bun fmt`: Formatted 0 files, 186 unchanged
- `bun run quality`: fmt:check OK (186 files), `oxlint` 0 warnings / 0 errors (140 files), `bun check && tsc --noEmit` 0 errors (136 files), `cell-guards` passed (schema sha256 verified, 51 files scanned, 12 `sg_true` refs allowed)
- `bun run build`: dashboard 45.79 kB, worker 0.95 MB, cli 61.55 KB, harness `dist/hook.mjs` 35.30 KB
- `bun test`: **434 pass, 0 fail**, 1 snapshot, 16,138 expect() calls across 50 files (30.18 s)
- `bun test packages/harness`: **5 pass, 0 fail**, 145 expect() calls
- `bun test benchmarks/replay`: **6 pass, 0 fail**, 159 expect() calls (`replay_916` 8 ms, `77/77` fields, abstention_error `0`, leaks `0`, `boot_ci_low` `0.3506`; `frozen_100` `boot_mean` `0.35`, `boot_ci_low` `0.33`; `small_scope` `120/120` at 5 & 121 scopes; `gear2_reflect` 2-hop `1`, 3-hop `1`, false-chain `0`)
- `node packages/harness/dist/hook.mjs --health`: exit `0` (`{"ok":true,"version":"0.1.0","node":"v24.22.1","adapters":["claude-code","codex","opencode","hermes"]}`)
- `bun run scripts/sql-limits.ts --write`: 946 statements, 635 groups, `maxDepth: 67`, `maxVars: 52`
- `bun run scripts/no-benchmark-strings.ts`: 150 files, 7 development IDs and 8 fragments checked (exit 0)
- `bun audit --audit-level high`: 0 vulnerabilities (222 packages)
- `node scripts/d1.mjs`: A0 (`0001_init..0015_cell`), A1, A2, A12, A13, A14, A16 all passed
- Runtime dependency check: `core: 0 runtime deps`, `cell: 0 runtime deps`, `harness: 0 runtime deps`

## 3. Local Rollback Verification Record

- Any guard with historical or live false-positive rate `> 2%` sets `autoDisable: true` in `replayGuardsOnCommits` without affecting other guards; automatic guards can never exceed `action: "warn"`.
- Legacy MCP clients can request `POST /mcp?tools=full` to list all legacy tools (`spiegel_undo`, `spiegel_retain`, session/skill/decision tools) alongside the slim 5-tool default (`recall`, `reflect`, `get_memory`, `search_sessions`, `observe`).
- Disabling or omitting the hook binary falls back cleanly to direct `/mcp` access with zero schema or DB rollback required.

## 4. Withheld Approval-Gated Actions

None of the following actions were executed:

- Production Cloudflare `deploy`
- `git push` to any remote
- Merge into `main`
- Deletion of v3 `sp_*` tables or existing data
- Durable Object `wrangler.jsonc` bindings or deployment (DO remains frozen)
- Live paid model accuracy comparisons or `doctor --live` network probes (`unverified`)
