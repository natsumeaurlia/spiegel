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

## Comparison with other memory systems

Spiegel currently evaluates retrieval alone on development splits, with no write-time LLM, no answering LLM, and no LLM judge. Hindsight, Supermemory, Honcho, and Mem0 primarily publish end-to-end QA accuracy evaluated with different extraction, answering, and judge models, context budgets, and full datasets. Retrieval-only benchmarks and end-to-end QA benchmarks are kept in separate tables below.

### Same-metric retrieval benchmarks (no answer LLM)

| Metric                                    | Spiegel (main, dev)                                         | Hindsight                                                             | Supermemory          | Honcho                      | Mem0                 | Tenure (ref)                  |
| ----------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- | -------------------- | --------------------------- | -------------------- | ----------------------------- |
| PMB setup                                 | Zero-LLM text / struct (local `bge-reranker-base`)          | 0.10.0 extraction LLM + `tag_groups` (AMB); paper baseline without it | Default (PMB paper)  | Not published               | Default (PMB paper)  | Structured belief-store proxy |
| PMB correct / 77                          | 53/77 (68.8%) text; 53/77 (68.8%) struct                    | 66/77 (85.7%) AMB; 9/77 (11.7%) paper                                 | 21/77 (27.3%)        | n/a                         | 9/77 (11.7%)         | 77/77 (100.0%)                |
| PMB mean P / R                            | text empty err 0.48 (8/77, 0.88 at 25k); struct 0.04        | 0.85 / 1.00 (AMB); 0.06 / 1.00 (paper)                                | 0.22 / 0.71          | n/a                         | 0.06 / 0.99          | 1.00 / 1.00                   |
| `recall-eval`: `funes-memory` (`found@8`) | 0.653 at `80308c3` (0.625, 45/72 after redaction; dev bank) | 0.800 (192/240, full)                                                 | n/a                  | n/a                         | n/a                  | n/a                           |
| `recall-eval`: `swe-chat-zh` (`found@8`)  | 0.833 (25/30; dev bank)                                     | 0.890 (89/100, full)                                                  | n/a                  | n/a                         | n/a                  | n/a                           |
| `recall-eval`: `swe-chat-pt` (`found@8`)  | Not run (held-out)                                          | 0.972 (35/36, full)                                                   | n/a                  | n/a                         | n/a                  | n/a                           |
| Sources                                   | This repo (`80308c3`, dev)                                  | AMB outputs; `arXiv:2605.11325v4`                                     | `arXiv:2605.11325v4` | `https://honcho.dev/evals/` | `arXiv:2605.11325v4` | `arXiv:2605.11325v4`          |

Spiegel's `recall-eval` numbers use the dev cited-session bank (zero-LLM), whereas Hindsight's (`hindsight-knowledge`) use the full AMB splits.

### Published end-to-end QA benchmarks and architecture (reference only)

End-to-end QA scores are not directly comparable to Spiegel's retrieval-only `Recall@K` and are listed for positioning only.

| Item                      | Spiegel (main, dev)                                                      | Hindsight                                                              | Supermemory                                                        | Honcho                                                                                  | Mem0                                                                         |
| ------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Runtime and storage       | Cloudflare Workers + D1 + Workers AI (optional Vectorize/R2); MIT        | OSS (MIT) / Cloud; PostgreSQL + pgvector + graph                       | Managed Cloud API + connectors (profiles, graph, RAG)              | OSS / Cloud memory agent (deriver + dreamer + dialectic)                                | OSS SDK / Managed Cloud (vector + graph)                                     |
| Write-time LLM            | Optional (off in benchmarks)                                             | Yes (fact/entity/label extraction)                                     | Yes                                                                | Yes (`gemini-2.5-flash-lite` + `claude-haiku-4.5`)                                      | Yes (single-pass ADD-only extraction)                                        |
| LoCoMo (published)        | Retrieval only (dev): R@5 0.838, R@10 0.877, MRR 0.803 (multi-hop 0.598) | QA 92.0% (AMB, Gemini 3.1 Pro, ~36.2K tok); 89.6% (`arXiv:2512.12818`) | QA 93.0% (Claude Sonnet 5.5, ~4.8K tok, Nov 2026)                  | QA 89.9% (Claude Haiku 4.5, ~9.6K tok, Dec 2025)                                        | QA 92.5% (Apr 2026 managed, ~7.0K tok); 66.9% / 68.4% graph (Apr 2025 paper) |
| LongMemEval-S (published) | Retrieval only (dev): R@5 0.953, R@10 0.963, MRR 0.963                   | QA 94.6% (AMB, Gemini 3.1 Pro, ~43.6K tok); 91.4% (`arXiv:2512.12818`) | QA 94.0% (~5.0K tok; earlier 81.6% / 85.2%)                        | QA 90.4% (Haiku 4.5; 92.6% w/ Gemini 3 Pro)                                             | QA 94.4% (Apr 2026 managed, ~6.8K tok); 67.6% earlier                        |
| BEAM 10M (published)      | Not run                                                                  | QA 0.641 (AMB, Gemini 3.1 Pro, ~27.3K tok)                             | QA 0.705 (Claude Sonnet 5.5, ~13.9K tok, Dec 2026, audited rubric) | QA 0.406 to 0.409 (Claude Haiku 4.5)                                                    | QA 0.486 (Apr 2026 managed, ~6.9K tok, GPT-5)                                |
| Primary sources           | This repo (dev split only)                                               | `https://benchmarks.hindsight.ai`, `https://arxiv.org/abs/2512.12818`  | `https://supermemory.ai/research`                                  | `https://honcho.dev/evals/`, `https://blog.plasticlabs.ai/research/Benchmarking-Honcho` | `https://mem0.ai/research`, `https://github.com/mem0ai/mem0`                 |

- Mem0's README states that its April 2026 scores reflect its managed platform with proprietary optimizations not present in the open-source SDK.
- Supermemory's December 2026 BEAM 10M score uses an audited rubric that excludes faulty questions and evaluates event coverage; other systems keep their published figures.
- Spiegel's focus is zero-server Cloudflare deployment, pre-storage privacy redaction, strict scope/source isolation, and calibrated abstention without requiring an LLM on every write or recall; end-to-end QA and BEAM evaluations have not been run yet.

These are development numbers. They guide tuning and are not a claim about held-out or production performance.
