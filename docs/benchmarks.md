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

| Benchmark                 | Metric        |   Spiegel | Hindsight | Supermemory | Honcho |  Mem0 |
| ------------------------- | ------------- | --------: | --------: | ----------: | -----: | ----: |
| LongMemEval S             | QA (`*` R@10) | 96.3% `*` |     94.6% |       94.0% |  90.4% | 94.4% |
| LoCoMo                    | QA (`*` R@10) | 87.7% `*` |     92.0% |       93.0% |  89.9% | 92.5% |
| PersonaMem 32K            | QA            |         - |     86.6% |           - |      - |     - |
| LifeBench EN              | QA            |         - |     71.5% |           - |      - |     - |
| BEAM 100K                 | QA            |         - |     73.4% |       75.3% |  63.0% |     - |
| BEAM 500K                 | QA            |         - |     71.1% |       70.8% |  64.6% |     - |
| BEAM 1M                   | QA            |         - |     73.9% |       70.6% |  61.8% | 64.1% |
| BEAM 10M                  | QA            |         - |     64.1% |       70.5% |  40.9% | 48.6% |
| DolphinBench              | acc           |         - |     69.5% |       83.0% |  68.5% | 70.7% |
| PrecisionMemBench         | exact / 77    |     68.8% |     85.7% |       27.3% |      - | 11.7% |
| recall-eval: funes-memory | found@8       | 65.3% `*` |     80.0% |           - |      - |     - |
| recall-eval: swe-chat-zh  | found@8       | 83.3% `*` |     89.0% |           - |      - |     - |
| recall-eval: swe-chat-pt  | found@8       |         - |     97.2% |           - |      - |     - |
| ATM-Bench (retrieval)     | R@10          |         - |     93.1% |           - |      - |     - |
| ATM-Bench (QA)            | QA            |         - |         - |       76.8% |      - | 43.5% |
| LegalBench-RAG mini       | R@5           |         - |     95.0% |           - |      - |     - |
| ViDoRe V3 (PDF)           | NDCG@10       |         - |     68.0% |           - |      - |     - |
| ViDoRe V3 (text)          | NDCG@10       |         - |     66.2% |           - |      - |     - |
| SupportBench              | QA            |         - |     85.1% |           - |      - |     - |
| SDE-Bench (Claude)        | 1st-try       |         - |     80.3% |           - |      - |     - |

- `*` **Spiegel** (`main`, dev split, zero write-time or answer LLM): LongMemEval S and LoCoMo are `R@10` at `80308c3` (`R@5` 95.3% and 83.8%, multi-hop `R@10` 59.8%), not end-to-end QA accuracy. PrecisionMemBench is 53/77 (68.8%) for both text (empty error 0.48, degrading to 8/77 and 0.88 at 25,008 noise docs) and structured (empty error 0.04). `recall-eval` uses the dev cited-session bank (`funes-memory` 65.3% at `80308c3`, 62.5% / 45 of 72 after stricter redaction; `swe-chat-zh` 83.3% / 25 of 30).
- **Hindsight**: AMB runs (`https://benchmarks.hindsight.ai`, Gemini 3.1 Pro on QA suites). PrecisionMemBench 0.10.0 `85.7%` uses an extraction LLM and `tag_groups`; the PMB paper baseline without `tag_groups` is `11.7%`. DolphinBench `69.5%` is the shared 600-test comparison table (AMB Hermes plugin run is `71.3%`). LegalBench-RAG `95.0%` is with filenames (`87.2%` without). SDE-Bench is `80.3%` Claude Code (`62.8%` Codex, `93.4%` OpenCode).
- **Supermemory**: `https://supermemory.ai/research` (Claude Sonnet 5.5 on LoCoMo and BEAM; BEAM uses an audited rubric). PrecisionMemBench `27.3%` is from `arXiv:2605.11325v4` (Tables 1 and 3).
- **Honcho**: `https://honcho.dev/evals/` (Claude Haiku 4.5 + `gemini-2.5-flash-lite`; LongMemEval S is `92.6%` with Gemini 3 Pro). DolphinBench `68.5%` is from the published 600-test comparison.
- **Mem0**: `https://mem0.ai/research` and `https://github.com/mem0ai/mem0` (April 2026 managed platform with proprietary optimizations not in the OSS SDK; earlier paper LoCoMo `66.9%` / `68.4%` graph, LongMemEval `67.6%`). PrecisionMemBench `11.7%` is from `arXiv:2605.11325v4` (Tables 1 and 3). ATM-Bench `43.5%` is from ATM-Bench paper Table 3.
- **Tenure** (reference on PrecisionMemBench, `arXiv:2605.11325v4`): `100.0%` (77/77).

These are development numbers. They guide tuning and are not a claim about held-out or production performance.
