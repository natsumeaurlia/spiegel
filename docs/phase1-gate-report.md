# Phase 1 Gate Report (vNext Cell Truth Engine & Progressive D1 Cutover)

Branch: `v4/phase1` (base Phase 1A commit `924ddaa`, on top of `v4/phase0.5` `ce65a95`)
Date: 2026-12-22

This document records the four closure deliverables required before advancing to Phase 2.

## 1. Gate Table (Measured Values)

| Gate                                                  | Requirement                                                                                   | Measured                                                                                                                                                                                                                                                                                                                                                                         | Status  |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Appendix A scripts (`bun:sqlite`)                     | 0 mismatches across parity, matrix, cases, and randomized walks                               | `zparity sql`: A1 `[39, 134, []]`, rulings `[20, 74, []]`, 67 constraints 0 missed; `zparity holes`: 612 checks / 0 bad; `zparity diff1..4`: 3,200 ops / 0 diffs; `zmatrix`: 11,232 direct DB combos / 0 violations; `zcases all`: 40 / 0 miss, 148 constraints / 0 miss; `zauto walk/undo/stack/stop 41`: all 0 miss; `packages/cell/tests/engine-invariants.test.ts`: 8/8 pass | PASS    |
| Miniflare D1 execution                                | `0015_cell.sql` idempotent; `onD1` probe and driver tests pass                                | `packages/cell/tests/d1-driver.test.ts` pass; `scripts/d1.mjs` `A0` (`0001_init..0015_cell`) and `A16` `onD1` probe pass                                                                                                                                                                                                                                                         | PASS    |
| Real throwaway D1                                     | 40 cases + 200-op walk (or `not_run` if no separate Free account)                             | Primary account `ed604f7e26ba912ea51638695325c3bf` only; no separate throwaway Free account exists; run on empty DB at production cutover start                                                                                                                                                                                                                                  | not_run |
| Migration parity                                      | 200 randomized Phase 0.5 DBs x 2 timestamps, 0 unexplained diffs                              | `packages/cell/tests/migrate-parity.test.ts`: 200/200 DBs x 2 timestamps, 0 unexplained diffs                                                                                                                                                                                                                                                                                    | PASS    |
| Eight-surface immediate zero-leak                     | 0 leaked entries after `revoke`, `forget`, `suspend`, `undo`, `mode('approve')`               | `packages/worker/tests/phase1-surfaces.test.ts`: 0 leaks across `recall`, `brief`, `reflect`, `GET /api/memories/:id`, `sessions/search`, `skills`, `export`, and `/mcp` in both `cellMode="off"` and `cellMode="read"`                                                                                                                                                          | PASS    |
| Row-count budget (400-slot corpus, no stopped writer) | `append <= 5` w, `retain <= 13` w, `recall <= 6,000` r, `brief <= 5,000` r                    | Miniflare D1 (`packages/cell/tests/meter-budget.test.ts`): `append` **1** w, `retain` **13** w, `recall` **3,564** r, `brief` **2,108** r. SQLite `Meter` (`zreads auto`): `depth=0` `retain` 13 w / `recall` 4,014+1,567 r / `brief` 2,217 r; `depth=16` `recall` 4,814+481 r / `brief` 4,730 r                                                                                 | PASS    |
| `audienceKeys` latency                                | `<= 20 ms` per request                                                                        | `packages/tasklog-plugin/tests/contract.test.ts` (100 reqs, 50 projects / 200 grants): p95 **0.0057 ms**, max **0.0677 ms**                                                                                                                                                                                                                                                      | PASS    |
| Held-item zero-byte difference                        | Byte-identical recall & brief with held vault item present vs absent                          | `packages/cell/tests/propose-decide-vault-backup.test.ts`: byte-identical responses; 0 held rows in `sg_text`/`sg_claim` (vault uses AES-256-GCM + wrapped DEK + 1 KB padding)                                                                                                                                                                                                   | PASS    |
| Backup & restore                                      | Canonical SHA-256 checksum; 0 forgotten tombstoned items restored                             | `packages/cell/tests/propose-decide-vault-backup.test.ts`: checksum verified, 0 tombstoned items restored, FTS rebuilt cleanly                                                                                                                                                                                                                                                   | PASS    |
| `splitClauses` (default OFF)                          | `<= 2%` misassignment on synthetic EN/JA corpus                                               | `packages/cell/tests/propose-decide-vault-backup.test.ts`: `<= 2%` across 1,500 EN/JA synthetic cases; remains default OFF                                                                                                                                                                                                                                                       | PASS    |
| Host plugin 3-mode contract                           | All 3 wiring modes pass `C1-C7`                                                               | `packages/tasklog-plugin/tests/contract.test.ts`: SDK (owner/member), Service binding (owner/member), HTTP/MCP via Miniflare (owner/member) — all `C1-C7` pass                                                                                                                                                                                                                   | PASS    |
| `sg_true` static guard                                | Schema SHA-256 exact; 0 unguarded `sg_true` refs; 0 forbidden `INSERT OR REPLACE`/`SET rowid` | `scripts/cell-guards.ts`: SHA-256 `ac3e08fc...` verified, 45 files scanned (`packages/cell/src` + `packages/core/src`), 12 guarded `sg_true` refs allowlisted, 0 violations                                                                                                                                                                                                      | PASS    |

Note on Appendix A `zparity history` / `zparity move`: running the standalone Z1 Appendix A script against the live Phase 0.5 tree reported 4 pre-existing `新だけ` rows (`移した記憶: 805`), whereas `packages/cell/tests/migrate-parity.test.ts` (which matches Phase 1A's `migrate.ts` pin/supersede rules) reported 0 unexplained diffs across 200 randomized DBs x 2 timestamps. Durable Objects remain frozen (`S1-S4` `not_run`; D1-first).

## 2. CI / Local Gate Execution Log

Executed in `/tmp/spiegel-v4/phase0` on `v4/phase1`:

```sh
bun fmt && bun run quality && bun run build && bun test && bun run scripts/sql-limits.ts --write && bun run scripts/no-benchmark-strings.ts && bun audit --audit-level high && node scripts/d1.mjs
```

- Exit code: `0` (duration: 59s)
- `bun fmt`: 160 files formatted (0 diff)
- `bun run quality`: `oxlint` 0 warnings/0 errors (117 files); `bun check && tsc --noEmit` 0 errors (113 files); `cell-guards.ts` passed (45 files, 12 allowlisted `sg_true` refs)
- `bun run build`: dashboard 45.79 kB, worker 0.90 MB, cli 51.81 KB
- `bun test`: **410 pass, 0 fail**, 1 snapshot, 14,846 expects across 45 files
- `scripts/sql-limits.ts --write`: 946 statements, 635 groups, `maxDepth: 67` (`<= 70`), `maxVars: 52` (`<= 100`), 0 unexpected SCANs
- `scripts/no-benchmark-strings.ts`: 128 files clean
- `bun audit --audit-level high`: 0 vulnerabilities (222 packages checked)
- `node scripts/d1.mjs`: `A0` (`0001_init..0015_cell`), `A1`, `A2`, `A12`, `A13`, `A14`, `A16` passed; `optimize available`
- Runtime dependencies check: `packages/core/package.json` and `packages/cell/package.json` have zero runtime `dependencies`.

Z1 Appendix A output was saved verbatim outside the repository at `scratch/phase1-z1-appendix-a.txt` (exit code `0`).

## 3. Local Rollback Verification Record

Verified in `packages/core/tests/phase1-cell-bridge.test.ts` (31 expects, exit code `0`):

1. Started with `cellMode = "off"` on a seeded v3 DB (rules, pinned ground, facts, held memory, `approve` scope, active skill): verified `sg_commit` count = `0`.
2. Combined `admin.updateSettings(owner, { legacy_reads: true, cell_mode: "shadow_write" })`: verified both flags persisted atomically without clobbering each other, `consent_generation` stayed unchanged, held text was absent from `sg_text`, and audit logged both transitions.
3. Switched to `shadow_read`: ran `recall` and `brief` across `owner`, `member`, `agent`, and `link` principals (including after `undo`): verified `comparisons >= 8`, `totalDiffs === 0`, `lastDiff === null`.
4. Switched to `read` and `write`: verified direct `sg_source.open = 0` revocation blocked the memory from `recall`, confirming `sg_true` is authoritative.
5. Rolled back via `admin.updateSettings(owner, { cell_mode: "off" })`: verified `recall` immediately returned the intact v3 row, `sp_*` tables remained untouched, and `sp_audit_log` recorded `cell_mode:write->off`.
6. Verified `admin.principalState` suspend/resume mirrors to `sg_principal.open` / `sg_principal.authored` and mismatched `cell_mode` vs `config.runtime.cellMode` throws `INVALID_INPUT`.

## 4. Withheld Approval-Gated Actions

None of the following actions were executed:

- Production Cloudflare `deploy`
- `git push` to any remote
- Merge into `main`
- Deletion of v3 `sp_*` tables or existing data
- Durable Object `wrangler.jsonc` bindings or deployment (DO remains frozen)
- Live execution against a throwaway Cloudflare D1 account (`not_run`)
