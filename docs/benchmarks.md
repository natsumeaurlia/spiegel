# Benchmarks

Spiegel is tuned on development splits only. Held-out documents and questions are never loaded by the tuning tools. `scripts/no-benchmark-strings.ts` rejects dataset names in the source tree, and also development IDs and question fragments when the benchmark data is available locally; CI has no data, so there it checks names only.

PrecisionMemBench has no held-out split: all 77 questions were used for tuning. The held-out splits of the other suites were used once, for the final measurement of the predecessor project (Tasklog's memory engine), and not since.

## Suites

| Suite             | What it measures                                                 | Metric                     |
| ----------------- | ---------------------------------------------------------------- | -------------------------- |
| PrecisionMemBench | Exact memory sets for agent context, including empty answers     | correct of 77, empty error |
| LoCoMo            | Long conversations, single-hop, multi-hop and temporal questions | R@5, R@10, MRR             |
| LongMemEval       | Long chat histories, multi-session questions                     | R@5, R@10, MRR             |
| recall-eval       | Past agent sessions (funes-memory, swe-chat-zh)                  | found@8                    |
| Japanese set      | Synthetic Japanese and English topics with aliases               | nDCG@5, empty answers      |
| Scale ladder      | PrecisionMemBench with 35 to 25,008 development noise documents  | correct, empty error       |

PrecisionMemBench runs twice: text-only (the question alone) and structured (scope tags, extraction labels and a retrieval filter).

## Running

The harness expects the Agent Memory Benchmark checkout, models and caches under `$AMB_BENCH_HOME` (default `$TMPDIR/amb-bench`).

```sh
benchmarks/amb/run.sh --split dev --tag mytag --rerank on --recall-eval full
benchmarks/amb/run.sh --split dev --tag mytag-scale --rerank on --scale
benchmarks/amb/run.sh --split dev --tag mytag --only locomo-dev,long-dev --config '{"calibration.bge-reranker-base.margin":8}'
```

`--split` accepts only `dev`. Results go to `$AMB_BENCH_HOME/results/spiegel-TAG.json` with the commit, configuration hash and code signature. `--config` overrides any key of the default configuration with a dotted path.

To compare runs with a paired bootstrap:

```sh
benchmarks/amb/tuning.py BASE_TAG CANDIDATE_TAG...
```

Every candidate is compared with the same base, the starting point of the round. A candidate is accepted only if the mean of six primary metrics improves by more than its bootstrap standard error, LoCoMo multi-hop does not fall, and no metric falls by more than one standard error, including PrecisionMemBench text-only correctness and empty-gold correctness at 100 and 200 ladder documents (read from `TAG-scale`, so run the ladder for every candidate).

To recompute the reranker calibration from a development run:

```sh
benchmarks/amb/calibrate.py TAG
```

It fits the reranker's probability scale (`shift`, `temp`), `accept` and `floor` on the memory benchmarks and writes `benchmarks/calibration/bge-reranker-base.json`, named by the calibration key (the model name after its last `/`). Copy the printed values into `defaults.calibration` in `packages/core/src/settings.ts`. `margin`, `band` and `near` are chosen on the development split, not fitted. `calibrate.py TAG --folds` fits on one half of the questions and checks the other; in round 3 the constants of either half gave the same results on the other half as the in-sample fit.

## Current development results

Round 3 final, commit `80308c3`, `--rerank on` with a local `bge-reranker-base` that returns logits and an unlimited search budget. See `benchmarks/TUNING.md` for every iteration, rejected experiment and the paired bootstrap.

| Suite                      | Result                                                                   |
| -------------------------- | ------------------------------------------------------------------------ |
| PrecisionMemBench text     | 53 of 77, empty error 0.48                                               |
| PrecisionMemBench struct   | 53 of 77, empty error 0.04                                               |
| LoCoMo                     | R@5 0.838, R@10 0.877, MRR 0.803; multi-hop R@10 0.598                   |
| LongMemEval                | R@5 0.953, R@10 0.963, MRR 0.963                                         |
| funes-memory               | found@8 0.653                                                            |
| swe-chat-zh                | found@8 0.833                                                            |
| Scale ladder, 35 to 25,008 | text-only correct 53 to 7 of 77, empty error 0.48 to 0.88; structured 53 |

- The scale ladder misses the design target (empty error at most 0.15): from 100 documents on, text-only requests return something for 80 to 88 percent of empty-gold questions. Structured requests stay at 0.04.
- Round 3 traded LoCoMo multi-hop recall (0.684 in round 2, 0.657 for the untuned engine) for the ladder (17 instead of 10 correct at 100 documents). The adoption did not meet the acceptance rule and is recorded as an exception in `benchmarks/TUNING.md`.
- Since round 3 the recall-eval bank holds only sessions cited by development questions, so funes-memory and swe-chat-zh are not comparable with earlier rounds.
- With `--rerank auto` the numbers are the same within one LoCoMo question, because auto mode reranks on 58 of 77 PrecisionMemBench, 718 of 739 LoCoMo and all LongMemEval questions. With `off`, PrecisionMemBench text-only is 30 of 77 and LoCoMo R@10 0.865. A new deployment stores `rerank_mode` off.
- The reranker calibration was fitted on the same development pairs; a two-fold check found no difference on these metrics.

### Benchmark and production differ

- Production uses Workers AI `@cf/baai/bge-reranker-base`. A live probe confirmed it returns probabilities in `(0, 1)` (floor near `3.73e-5`, logit `-10.195`), so the wrangler configs set `SPIEGEL_RERANK_SCALE` to `probability` to enable the calibrated gates. End-to-end benchmark scores on Workers AI itself have not been measured.
- The benchmark runs with an unlimited search budget. In production each reranked recall reserves the tokens it sends against `search_daily_tokens`, and recall falls back to D1 when the budget is spent.
- The benchmark embeds with a local `multilingual-e5-base`. The Worker defaults to Workers AI `@cf/google/embeddinggemma-2`, which has not been measured here.

These are development numbers. They guide tuning and are not a claim about held-out or production performance.
