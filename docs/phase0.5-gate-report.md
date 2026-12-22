# Phase 0.5 Gate Report (Zero-Approval Default + Z2 Hardening)

Branch: `v4/phase0.5` (base Step A commit `ef2cac3`, on top of Phase 0 `d6452c8`)
Date: 2026-12-22

This document records the four closure deliverables required before advancing to Phase 1.

## 1. Gate Table (Measured Values)

### 1.1 Automated Build, Quality, SQL, and Security Gates

| Gate                                      | Requirement                                         | Measured                                                                                                                                                     | Status |
| ----------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| `bun fmt`                                 | Clean formatting                                    | 137 files formatted (0 diff after format)                                                                                                                    | PASS   |
| `bun run quality`                         | 0 lint warnings/errors, 0 type errors               | `oxlint` 0 warnings/0 errors (97 files); `bun check` + `tsc --noEmit` 0 errors (94 files)                                                                    | PASS   |
| `bun run build`                           | Dashboard, Worker, and CLI build                    | dashboard 45.79 kB, worker 0.78 MB, cli 51.60 KB                                                                                                             | PASS   |
| `bun test`                                | All unit, integration, and Miniflare tests pass     | 388 pass, 0 fail, 1 snapshot, 14,235 expects across 38 files                                                                                                 | PASS   |
| `bun run scripts/sql-limits.ts`           | `maxDepth <= 70`, `maxVars <= 100`, 0 unallowlisted | 813 statements, 511 groups, `maxDepth: 67`, `maxVars: 52`, 0 unexpected SCANs (`brief.owners` removed; `brief.skill_approvers` indexed at depth 33 / vars 1) | PASS   |
| `bun run scripts/no-benchmark-strings.ts` | 0 development IDs or fragments in repo              | 106 files, 7 development IDs and 8 fragments checked                                                                                                         | PASS   |
| `bun audit --audit-level high`            | 0 high/critical vulnerabilities                     | 0 vulnerabilities (222 packages checked)                                                                                                                     | PASS   |
| `node scripts/d1.mjs`                     | All migrations idempotent and D1 checks pass        | A0 `0001_init..0014_zero_approval`, A1, A2, A12, A13, A14 passed; `optimize available`                                                                       | PASS   |

### 1.2 D1 Read Budget (`js v3reads`, 10,000 rows, auto mode)

| Snapshot                                                      | `COVER` | Recall mean | Recall p95 | Recall max | `brief` (owner / agent) | Parity vs separate driver | Status |
| ------------------------------------------------------------- | ------: | ----------: | ---------: | ---------: | ----------------------: | ------------------------: | ------ |
| Step A (`ef2cac3`)                                            |       0 |       7,302 |     11,940 |     13,819 |           8,887 / 8,887 |                     40/40 | PASS   |
| Step A (`ef2cac3`)                                            |     300 |       7,291 |     13,032 |     14,509 |           9,052 / 9,052 |                     40/40 | PASS   |
| Step B before `idx_sp_memories_reviewed` (`brief.total` scan) |       0 |       7,304 |     11,942 |     13,821 |         12,636 / 12,636 |                     40/40 | FAIL   |
| Step B before `idx_sp_memories_reviewed` (`brief.total` scan) |     300 |       7,293 |     13,034 |     14,511 |         12,971 / 12,971 |                     40/40 | FAIL   |
| Step B final (`idx_sp_memories_reviewed` + single-scope eq)   |       0 |       7,304 |     11,942 |     13,821 |           6,317 / 6,317 |                     40/40 | PASS   |
| Step B final (`idx_sp_memories_reviewed` + single-scope eq)   |     300 |       7,293 |     13,034 |     14,511 |           6,511 / 6,511 |                     40/40 | PASS   |

Thresholds: recall mean `<= 10,000`, recall p95 `<= 20,000`, `brief <= 10,000`, parity `40/40`.

Root cause and fix: `brief.total` (3,732–3,899 rows_read) and `brief.kind` for `added` (6,131 rows_read with temp B-tree sort) pushed `brief` above 10,000. Adding partial index `idx_sp_memories_reviewed(scope_key, pinned DESC, approved_at DESC, id DESC)` covering only approved current human-reviewed directives, using single-scope equality `m.scope_key = ?`, gating `brief.total` behind hitting `LISTED = 60`, and short-circuiting `link` principals cut `brief` by ~50% while keeping exact omitted counts (`Z-08: shown=27, omitted=173, real=173`).

### 1.3 Red-Team Harness (`js z2`, 66 checks)

| Category | Step A (`ef2cac3`)            | Step B final                   | Notes                                                                                          |
| -------- | ----------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `bug`    | `false: 2, true: 31`          | `false: 27, true: 6`           | All Step B bugs (`Z-01..Z-18`, `Z-22`, `Z-24..Z-26`, `Z-28..Z-29`, `Z-31..Z-33`) are `false`   |
| `clean`  | `false: 4`                    | `false: 4`                     | `A-1..A-4` remain `false`                                                                      |
| `chain`  | `true: 14, error: 1`          | `true: 11, false: 3, error: 1` | `C-3`, `C-5`, `C-6` fixed (`false`); remaining items require Phase 1 `sg_*` ledger/slot tables |
| `guard`  | `false: 6, error: 1`          | `false: 6, error: 1`           | `C-11`, `O-2`, `O-7..O-10` hold (`false`); `O-3` awaits Phase 1 org step-up schema             |
| `rot`    | `true: 2`                     | `true: 2`                      | Phase 1 scope                                                                                  |
| `model`  | `true: 1`                     | `true: 1`                      | Unchanged design-comparison calculation (`R-7`)                                                |
| `org`    | `error: 1, false: 1, true: 2` | `error: 1, false: 1, true: 2`  | `O-4` is `false`; `O-1`, `O-5`, `O-6` await org-scope rollout                                  |

Remaining `bug: true` items assigned to Phase 1+ are `Z-19`, `Z-20`, `Z-21` (host RPC scope; candidate import already fixed), `Z-23`, `Z-27`, and `Z-30`.

Key post-edit assertions confirmed after the `api.ts` and `0014_zero_approval.sql` updates:

- `Z-08`: `false` (`shown: 27, omitted: 173, real: 173, chars: 3825, limit: 4500`).
- `Z-32`: `false` (`shown: 37, hidden: 14, omitted: 13, owner_skill: true`, hint `- more skills: use list_skills`).

### 1.4 Real Browser UI Verification (`agent-browser` on Miniflare `http://127.0.0.1:8796`)

Server launched locally via `node scripts/worker.mjs --serve` with `packages/worker/dist/index.js` and `packages/dashboard/dist`, seeded via `POST /api/setup`, `POST /api/tokens` (`read`, `write` on `space`), and `POST /api/retain`.

| Flow                                            | Action                                                                              | Observed Result                                                                                                                      | Status |
| ----------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| Owner sign-in                                   | Entered owner token and clicked `Sign in`                                           | Dashboard opened on `Knowledge network` showing `Owner production rule` and `Agent auto rule`                                        | PASS   |
| **Learned automatically** -> Undo               | Opened `Learned`, confirmed `Agent auto rule`, clicked `Undo`                       | UI updated to `Undone by owner`; `POST /api/brief` returned `hasOwner: true, hasAgent: false`                                        | PASS   |
| **Mirror** -> Lock persistence                  | Opened `Owner production rule`, clicked `Lock`, reloaded browser                    | Button changed to `Unlock` and remained `Unlock` after full page reload                                                              | PASS   |
| **Settings** -> Scope review gating (`approve`) | Checked `space` under `Scopes that wait for a person`, retained agent rule via HTTP | Agent `POST /api/retain` returned HTTP `200` with `status: "proposed"`; `POST /api/brief` returned `hasOwner: true, hasGated: false` | PASS   |

Temporary browser session and server process were closed cleanly and port `8796` was verified free.

## 2. CI / Local Gate Execution Log

Executed in `/tmp/spiegel-v4/phase0` on `v4/phase0.5`:

```sh
bun fmt && bun run quality && bun run build && bun test && bun run scripts/sql-limits.ts --write && bun run scripts/no-benchmark-strings.ts && bun audit --audit-level high && node scripts/d1.mjs
```

- Exit code: `0` (duration: 2m38s)
- `bun test`: 388 pass / 0 fail across 38 files
- `sql-limits.ts --write`: 813 statements, 511 groups, `maxDepth: 67`, `maxVars: 52`
- `no-benchmark-strings.ts`: 106 files clean
- `bun audit --audit-level high`: 0 vulnerabilities
- `node scripts/d1.mjs`: A0–A14 passed, `optimize available`

Additional verification runs (all exit code `0`):

- `js v3reads` (`COVER=0` and `COVER=300`, `ROOT=/tmp/spiegel-v4/phase0`, `SKIP=$ALL`)
- `js z2` (full 66-check suite, `seed=5`)
- `bun .../scratch/verify-rollback.ts` (rollback checks below)

## 3. Local Rollback Verification Record

Verified in-memory against `/tmp/spiegel-v4/phase0/packages/core/src/*` (`verify-rollback.ts`, exit `0`):

```json
{
  "ok": true,
  "legacy_reads_ids_match": true,
  "legacy_reads_audits": [
    "legacy_reads:false->true",
    "legacy_reads:true->false"
  ],
  "kill_switch_brief_before": true,
  "kill_switch_brief_killed": false,
  "kill_switch_brief_restored": true,
  "undo_commit_id": 1,
  "undo_brief_present": false,
  "undo_recall_count": 0
}
```

- **`legacy_reads` rollback**: Toggling `legacy_reads` `false -> true -> false` via `api.admin.updateSettings` preserves identical `recall` ID ordering and records explicit `before->after` entries in `sp_audit_log`.
- **Global kill-switch**: Setting `auto_approve_agent_writes: false` immediately hides auto-approved `observed` agent rules from `brief()` while preserving owner rules; setting it back to `true` restores them.
- **Per-commit undo**: `api.undo(owner, { commit: 1 })` immediately removes the undone rule from both `brief()` and `recall()`.
- **Worker rollback to `d6452c8`**: All `0014_zero_approval` schema additions (`sp_commits`, `sp_covers`, `sp_scope_modes`, `sp_session_backoff`, `idx_sp_memories_reviewed`) are additive and idempotent (`IF NOT EXISTS`), leaving v3 tables intact.

## 4. Withheld Approval-Gated Actions

None of the following actions were executed:

- Production Cloudflare `deploy`
- `git push` to any remote
- Merge into `main`
- Deletion of v3 tables or existing data
- Paid LLM comparison runs
- Live execution of S1–S4 spikes against the primary Cloudflare account
