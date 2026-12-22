# Spike Gate S1–S4 Record

Branch: `v4/phase0.5` (after Phase 0.5 Step B commit `ca4e7d3`)
Date: 2026-12-22

## 1. Gate Table and Account Decision

### 1.1 Throwaway Account Check (`wrangler whoami`)

- Only the primary Cloudflare account is configured (`ed604f7e26ba912ea51638695325c3bf`, `ヤリカノ LINE Herness`).
- No separate throwaway Workers Free account is available.
- Per Z1 §3.3, nothing was deployed or executed against the primary account.

### 1.2 Spike Gate Matrix

| Spike / Gate                | Status    | Decision / Evidence                                                                                                                                               |
| --------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1** Free DO CPU          | `not_run` | No separate throwaway Free account; CPU/`outcome` collection via `wrangler tail --format json` documented.                                                        |
| **S2** Billing rows (live)  | `not_run` | No separate throwaway Free account; local SQLite baseline recorded below.                                                                                         |
| **S3** DO cold wake (live)  | `not_run` | No separate throwaway Free account; harness now requires 200 `cold: true` samples.                                                                                |
| **S4** Vector recall (live) | `not_run` | No separate throwaway Free account; synthetic dequantized `int8` parity check recorded below.                                                                     |
| **S5** D1 read budget       | **PASS**  | Verified on 10k rows (`ca4e7d3`): `COVER=0` recall mean 7,304 / p95 11,942 / brief 6,317; `COVER=300` recall mean 7,293 / p95 13,034 / brief 6,511; parity 40/40. |

**Branch decision (Z1 §3.3 table — `not_run / not_run / pass`)**: **DO is frozen.** Proceed directly to Phase 1 (`packages/cell` + `0015`) on **D1**.

### 1.3 Offline Harness Verification Outputs

`bun benchmarks/spikes/s2-billing-rows.ts --local-only` (exit `0`):

```json
{
  "mode": "local-only",
  "local": [
    { "op": "append", "rowsRead": 2, "rowsWritten": 43 },
    { "op": "recall", "rowsRead": 15, "rowsWritten": 6 },
    { "op": "brief", "rowsRead": 1, "rowsWritten": 0 },
    { "op": "forget", "rowsRead": 1, "rowsWritten": 1 },
    { "op": "close_scope", "rowsRead": 0, "rowsWritten": 1 }
  ]
}
```

`bun benchmarks/spikes/s4-vector-recall.ts --synthetic-check` (exit `0`):

- `f32_256:all` = `125/150` (`0.8333`, CI `[0.7655, 0.8845]`); `en` `40/50`, `ja` `41/50`, `code` `44/50`.
- `int8_256:all` = `125/150` (`0.8333`, CI `[0.7655, 0.8845]`); `en` `40/50`, `ja` `41/50`, `code` `44/50` (exact parity with `f32_256`).
- `bin_256:all` = `108/150` (`0.7200`); `bin_768:all` = `141/150` (`0.9400`).

Note: synthetic checks validate harness correctness only; live S4 evaluation remains `not_run` until a separate throwaway Free account is used.

## 2. CI / Local Check Log

- `bun benchmarks/spikes/s2-billing-rows.ts --local-only` — exit `0`
- `bun benchmarks/spikes/s4-vector-recall.ts --synthetic-check` — exit `0`
- `bun fmt && bun run quality && bun run scripts/no-benchmark-strings.ts && bun test benchmarks/lib/lib.test.ts` — verified after updating docs (exit `0`)

## 3. Rollback / DO-Freeze Posture

- Durable Objects remain frozen and unused; no DO binding, migration, or deployment was added.
- Phase 1 proceeds additively inside D1 alongside existing v3 tables, keeping rollback to v3 reads intact.
- If a separate throwaway Workers Free account becomes available later, S1–S4 can be run strictly against that account following [benchmarks/spikes/README.md](../benchmarks/spikes/README.md).

## 4. Withheld Approval-Gated Actions

- No Cloudflare deploy (production or spike) was performed.
- No `git push` or `main` merge was performed.
- No v3 tables or data were deleted.
- No paid LLM comparison benchmarks were run.
