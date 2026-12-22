# Throwaway Infrastructure Spikes (S1–S4)

> **STOP — NOT DEPLOYED.**
> Never run S1–S4 against a production Cloudflare account. Live execution requires all mechanical conditions below (Z1 §3.3):
>
> 1. The `wrangler whoami` account ID differs from the production deployment account. If it matches, run nothing.
> 2. The throwaway account is on the **Workers Free** plan (quotas and CPU limits are per-account).
> 3. Data consists strictly of synthetic data or public documents (zero user data).
> 4. If no separate throwaway Free account is available, record S1–S4 as **`not_run`**, keep **DO frozen**, and proceed on **D1** without waiting. Tear down any temporary Worker/DB after measurements finish.

## Spike matrix and pass/fail gates

| Spike                | Script                                   | Measurement                                                                                                                                                                                                                            | Pass gate                                                                           | If failed                                    |
| -------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------- |
| **S1** Free DO CPU   | `s1-do-cpu/worker.ts` + `wrangler.jsonc` | (a) CPU loops ~5/10/20/50/100 ms × 200; (b) 5,000 inserts + 500 recalls reading ≥ 5,600 rows each. Collect CPU time and `outcome` via `wrangler tail --format json` (`performance.now()` does not advance without I/O inside workerd). | `0/500` CPU overruns AND (p95 CPU ≤ 7 ms OR 100 ms loop passes `200/200`)           | Freeze DO; stay on D1                        |
| **S2** Billing rows  | `s2-billing-rows.ts`                     | `rows_read` / `rows_written` for `append`, `recall`, `brief`, `forget`, `close_scope` (D1 & DO vs local Meter)                                                                                                                         | Within `±10%` on all 10 pairs                                                       | Redraw row budgets before advancing          |
| **S3** DO cold wake  | `s3-do-wake.ts`                          | 20 cells × 100k compact vector rows, ≥ 15 s idle, 200 cold wakes (`cold: true`)                                                                                                                                                        | Same-region RTT p95 ≤ 150 ms AND wake reads ≤ 50 rows                               | Do not cache vector indexes inside DO memory |
| **S4** Vector recall | `s4-vector-recall.ts`                    | 5,000 public chunks (EN/JA/code), ≥ 1,000 queries; top-10 f32-768d retention in top-200 candidates for f32-256d, int8-256d, bin-256b, bin-768b                                                                                         | Wilson 95% LB ≥ 0.95 (int8-256d) or ≥ 0.97 (binary) overall and ≥ 0.95 per language | Fall back to int8-768d or Vectorize          |

## Branch decision table (Z1 §3.3: S1 × S2 × S5)

| S1      | S2      | S5 (D1 read gate) | Decision                                                                                                         |
| ------- | ------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| pass    | pass    | pass              | **Freeze DO**; stay on D1.                                                                                       |
| pass    | pass    | fail              | Proceed to DO incrementally (must also satisfy Phase 1 DO transition conditions).                                |
| fail    | pass    | either            | **Freeze DO**; if S5 fails, keep reducing D1 reads until it passes and recalculate Free-tier session allowances. |
| either  | fail    | either            | Redraw row budgets from the measured ratio; do not block DDL work.                                               |
| not_run | not_run | either            | **Freeze DO**; proceed on D1.                                                                                    |

S3 failure only prevents storing vector indexes inside DO memory. S4 failure falls back to `int8-768d` or Vectorize. Neither blocks D1-first Phase 1 work.

## Offline checks

```sh
bun benchmarks/spikes/s2-billing-rows.ts --local-only
bun benchmarks/spikes/s4-vector-recall.ts --synthetic-check
```
