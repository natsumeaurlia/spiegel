# Throwaway Infrastructure Spikes (S1–S4)

> **STOP — NOT DEPLOYED.**
> Do **not** run S1–S3 against a production Cloudflare account. All live spikes require:
>
> 1. Explicit owner approval (decision #2 and #5 in the Phase 0 master blueprint).
> 2. A **separate throwaway Workers Free account** (quotas and CPU limits are per-account).
> 3. Synthetic data or public documents only (zero user data).

## Spike matrix and pass/fail gates

| Spike                | Script                                   | Measurement                                                                                                                                    | Pass gate                                                                           | If failed                                      |
| -------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------- |
| **S1** Free DO CPU   | `s1-do-cpu/worker.ts` + `wrangler.jsonc` | (a) CPU loops ~5/10/20/50/100 ms × 200; (b) 5,000 inserts + 500 recalls reading ≥ 5,600 rows each                                              | `0/500` CPU overruns AND (p95 CPU ≤ 7 ms OR 100 ms loop passes `200/200`)           | Freeze DO; stay on D1                          |
| **S2** Billing rows  | `s2-billing-rows.ts`                     | `rows_read` / `rows_written` for `append`, `recall`, `brief`, `forget`, `close scope` (D1 & DO vs local Meter)                                 | Within `±10%` on all 10 pairs                                                       | Recompute storage/quota budgets before Phase 1 |
| **S3** DO cold wake  | `s3-do-wake.ts`                          | 20 cells × 100k compact vector rows, ≥ 15 s idle, 200 wakes                                                                                    | Same-region RTT p95 ≤ 150 ms AND wake reads ≤ 50 rows                               | Do not cache vector indexes inside DO memory   |
| **S4** Vector recall | `s4-vector-recall.ts`                    | 5,000 public chunks (EN/JA/code), ≥ 1,000 queries; top-10 f32-768d retention in top-200 candidates for f32-256d, int8-256d, bin-256b, bin-768b | Wilson 95% LB ≥ 0.95 (int8-256d) or ≥ 0.97 (binary) overall and ≥ 0.95 per language | Fall back to int8-768d or Vectorize            |

## Branch decision table (S1/S2 × S5)

- S1 pass + S2 pass + S5 fail → Proceed to DO incrementally.
- S1 pass + S2 pass + S5 pass → **Freeze DO**; keep tuning v3 on D1.
- S1 fail + S5 pass → **Freeze DO**.
- S1 fail + S5 fail → Owner decides whether to lower the Free session target or require Paid.
- S2 fail → Pause until row budgets are redrawn.

## Offline checks

```sh
bun benchmarks/spikes/s2-billing-rows.ts --local-only
bun benchmarks/spikes/s4-vector-recall.ts --synthetic-check
```
