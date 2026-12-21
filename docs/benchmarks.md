# Benchmarks

Spiegel is tuned on development splits only. Held-out documents and questions are never loaded by the tuning tools, and `scripts/no-benchmark-strings.ts` rejects dataset names, development IDs and question fragments in the source tree.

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

It reports the mean of six primary metrics and accepts a candidate only if the mean improves, no metric falls by more than one standard error and LoCoMo multi-hop does not fall.

To recompute the reranker calibration from a development run:

```sh
benchmarks/amb/calibrate.py TAG
```

It fits the reranker's probability scale (`shift`, `temp`) on the memory benchmarks and writes `benchmarks/calibration/bge-reranker-base.json`. Copy the printed values into `defaults.calibration` in `packages/core/src/settings.ts`.

## Current development results

Measured on the final configuration of the latest tuning round with `--rerank on`. With `--rerank auto` the results are the same within one LoCoMo question, because auto mode reranks whenever a close call or a dense, joint or graph admission needs the reranker. The stored default for a new deployment is `rerank_mode` off; without the reranker PrecisionMemBench text-only is 31 of 77 and LoCoMo R@10 0.861. See `benchmarks/TUNING.md` for every iteration, rejected experiment and the paired bootstrap.

| Suite                      | Result                                             |
| -------------------------- | -------------------------------------------------- |
| PrecisionMemBench text     | 53 of 77, empty error 0.44                         |
| PrecisionMemBench struct   | 53 of 77, empty error 0.04                         |
| LoCoMo                     | R@5 0.848, R@10 0.894, MRR 0.813                   |
| LongMemEval                | R@5 0.963, R@10 0.973, MRR 0.965                   |
| funes-memory               | found@8 0.625                                      |
| swe-chat-zh                | found@8 0.700                                      |
| Scale ladder, 35 to 25,008 | text-only correct 0.688 to 0.104, structured 0.688 |

These are development numbers. They guide tuning and are not a claim about held-out performance.
