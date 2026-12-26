# Benchmarks

Spiegel is tuned on development splits only. Held-out documents and questions are never loaded by the tuning tools (`benchmarks/amb/evaluate.py` accepts `--split dev` only). `scripts/no-benchmark-strings.ts` rejects dataset names in the source tree, and also development IDs and question fragments when the benchmark data is available locally; CI has no data, so there it checks names only.

Before opening any held-out partition for Spiegel v2, the code and configuration were frozen in `benchmarks/FREEZE.md` (runtime-approved commit `ed0d14a`, freeze commit `3cbc2a3`, core source SHA-256 `ec9554734fd6`, signature SHA-256 `f432a28b23f1`). All held-out suites were evaluated once with zero modifications to `packages/core/src/` or defaults.

PrecisionMemBench has no held-out split: all 77 questions were used during development tuning. `swe-chat-pt` was never used during tuning (100% unseen held-out).

## Suites

| Suite             | What it measures                                                 | Metric                     |
| ----------------- | ---------------------------------------------------------------- | -------------------------- |
| PrecisionMemBench | Exact memory sets for agent context, including empty answers     | correct of 77, empty error |
| LoCoMo            | Long conversations, single-hop, multi-hop and temporal questions | R@5, R@10, MRR, nDCG       |
| LongMemEval S     | Long chat histories, multi-session questions                     | R@5, R@10, MRR, nDCG       |
| recall-eval       | Past agent sessions (funes-memory, swe-chat-zh, swe-chat-pt)     | found@8, reply chars p50   |
| Japanese set      | Synthetic Japanese and English topics with aliases               | nDCG@5, empty answers      |
| Scale ladder      | PrecisionMemBench with 35 to 25,008 development noise documents  | correct, empty error       |

PrecisionMemBench runs three ways: text-only (the question alone), `structured` (`zero-llm` raw text with scope tags, extraction labels and a retrieval filter), and `structured_fields` (ideal-extraction upper bound passing `canonicalName` and `aliases` as first-class fields, no LLM).

## Running development evaluations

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

It fits the reranker's probability scale (`shift`, `temp`), `accept` and `floor` on the memory benchmarks and writes `benchmarks/calibration/bge-reranker-base.json`, named by the calibration key (the model name after its last `/`). Copy the printed values into `defaults.calibration` in `packages/core/src/settings.ts`. `margin`, `band` and `near` are chosen on the development split, not fitted.

## Shared memory audits

The [shared-memory design](memory-design.md) calls for three checks. Can another agent use a correction on an ordinary task? Which supporting records does a search admit? How often does it return something when the bank has no answer? These checks do not grade an AI's final prose or measure a production deployment.

### Local handoff and load

```sh
bun install --frozen-lockfile
bun run build
node benchmarks/continuity/handoff.mjs
bun benchmarks/continuity/scale.ts 100000 30
```

The first check starts the built Worker on loopback with temporary local D1, strict privacy, separate credentials and no AI provider. It sends Claude Code and Codex hook events through the built Node executable. The user asks for a meeting invitation without mentioning memory. The next subject is a correction in Japanese. The script checks the current evidence, the older claim in history, bank isolation, a read-only consumer, a live page and a question whose second part is unanswered. These are simulated host events. There is no agent generating or judging an invitation. The same check runs the Node CLI on two linked Japanese Markdown files. It previews them offline, imports twice without duplicates, checks links and exports with a wiki-only key, compares the text and verifies refusal to overwrite an existing directory.

To run the optional interoperability check, set the following environment variable to a Python interpreter with the [MCP SDK](https://github.com/modelcontextprotocol/python-sdk) installed. We tested `mcp==1.30.0`. The script launches that interpreter against the same disposable Worker and passes only locally generated test keys on standard input. It checks tool discovery on all three bank routes, storing and reading through different clients, a refreshed live page and a wiki-only key that may submit drafts.

```sh
SPIEGEL_TEST_MCP_PYTHON=/path/to/venv/bin/python node benchmarks/continuity/handoff.mjs
```

The second check inserts five ordinary memories through the API, then bulk loads 99,995 synthetic distractors. It asks the same four questions 30 times each after warm-up. All 120 reads returned the expected top record or abstention. None returned the forbidden example or the outdated meeting as current evidence. With concurrent offline jobs, local p95 was 368 ms for the changed meeting, 286 ms for the other note, 93 ms for an identifier and 93 ms for the unknown fee. This measures repeated SQLite reads on one machine. It gives no production latency or write-throughput guarantee.

### Japanese conversations

[LongMemEval-JA](https://huggingface.co/datasets/hisashi-ito/longmemeval-ja) is a Japanese adaptation of [LongMemEval](https://github.com/xiaowu0162/LongMemEval). The questions share ancestry with earlier English evaluations. These are diagnostic runs. The data, history text and model caches are outside this repository.

```sh
work=$(mktemp -d)
mkdir "$work/control"
git archive 31deea1 packages/core/src | tar -x -C "$work/control"
rev=7b659d3780ef04c3c9fbe1a1f6278a290bca8435
curl --fail --location --output "$work/ja.json" \
  "https://huggingface.co/datasets/hisashi-ito/longmemeval-ja/resolve/$rev/longmemeval_ja_s.json"
echo "7d8343df37fa31a4e2bd409a02ee04d043bb025ad42fdbfc27d4da1968f3d6e5  $work/ja.json" | shasum -a 256 -c -
bun benchmarks/continuity/japanese.ts "$work/ja.json" "$work/control" > "$work/rows.jsonl"
bun benchmarks/continuity/japanese.ts summary "$work/rows.jsonl"
```

Use `SHARD=0/4` through `SHARD=3/4` for four disjoint runs and pass all four JSONL files to `summary`. Confirm 500 rows. For each question the driver builds a fresh, in-memory, personal-mode database with the same new ingestion path for both engines. It preserves conversation dates in Japan time and uses local ordinal IDs. The index sees the turns, roles and timestamps. Only the scorer receives the original session IDs and gold labels. The comparison isolates retrieval and does not compare two historical ingestion pipelines. There are no embeddings, reranker, judge or answer calls. Both sides use an exchange frame and up to eight hits.

| Measure                                                              | Control `31deea1` |  Search | Answer policy |
| -------------------------------------------------------------------- | ----------------: | ------: | ------------: |
| At least one required session admitted                               |           355/470 | 355/470 |       348/470 |
| All required sessions admitted                                       |           260/470 | 260/470 |       257/470 |
| All required sessions admitted on multi-session questions            |           128/300 | 128/300 |       126/300 |
| All complete marked turns present in admitted exchanges              |           221/470 | 221/470 |       220/470 |
| All required sessions in the first eight including extra context     |           397/470 | 397/470 |       397/470 |
| All complete marked turns in the first eight including extra context |           346/470 | 346/470 |       346/470 |
| No admitted memories on absent questions                             |             14/30 |   14/30 |         14/30 |

The 500 rows contain 23,867 sessions and 260,639 turns, counted across questions. A complete turn requires its full NFC-normalized text, ignoring whitespace, in a returned body or exchange field from the correct session. A clipped excerpt may be useful without passing that test. A correct session can still contain the wrong passage. The answer-policy column scores `recall` with a stricter evidence threshold. It does not call `reflect` or grade generated answers.

Initially the strict threshold also affected ordinary search and lowered all-session coverage from 260 to 257. After seeing those aggregate results we limited that policy to answering and explicit pruning. The repeats are regression tests. The outstanding issues are incomplete support across conversations and accepting a related memory on 16 of 30 absent questions. Treat the [earlier held-out results](#round-10-held-out-results-questions-in-japanese) as historical.

### Development replay

See [Round 11](../benchmarks/TUNING.md#round-11) for the separate replay of five development indexes. Reproduction requires local copies of the development corpus, indexes and the exact optional model caches. Given `DEV_ROOT/dev/*_dev.{questions,corpus}.jsonl`, matching `DEV_ROOT/db/*_dev.sqlite` for local retrieval or `DEV_ROOT/dbp/*_dev.sqlite` for cached retrieval, run the following with the control checkout above.

```sh
bun benchmarks/continuity/dev.ts "$DEV_ROOT" "$work/control"
bun benchmarks/continuity/dev.ts "$DEV_ROOT" "$work/control" "$CACHE_A" "$CACHE_B"
ANSWER_POLICY=1 bun benchmarks/continuity/dev.ts "$DEV_ROOT" "$work/control" "$CACHE_A" "$CACHE_B"
```

The driver rejects questions outside the development split. It rebuilds the optional ledgers on temporary copies. Model replay reads previously saved provider results without an online fallback. Check the per-model miss counters and the set names before comparing runs.

## Round 10 held-out results: questions in Japanese

Freeze in `benchmarks/FREEZE.md` (core SHA-256 `0c2a71fea5bc`), `@cf/google/embeddinggemma-2` and `@cf/cloudflare/clef-flash` on Workers AI, a local copy of `bge-reranker-base` (`scale: "logit"`), no model call when storing, unlimited search budget, `limit: 8, fill: 8`, the reply cut at 5,300 tokens. The baseline is the engine of round 9 (`3253e2b`). Each system ran once. The questions of `jqara`, `xor` and `k8s` had never been opened. `locomo_ja` is a new translation of eight LoCoMo conversations: the English originals of three of them belong to the development split of rounds 1 to 5 and those of the other five ran as held-out questions of v2. Brackets hold 95% bootstrap intervals of the paired difference; the mean gives every set the same weight.

| found@8                                |   n | Round 9 |  Round 10 | Difference              | Up / down | Round 10 with the English wording |
| -------------------------------------- | --: | ------: | --------: | ----------------------- | --------- | --------------------------------: |
| `jqara`, Japanese passages             | 200 |   0.890 |     0.935 | +0.045 [+0.015, +0.080] | 10 / 1    |                             0.930 |
| `xor`, English paragraphs              | 200 |   0.975 |     0.975 | 0.000                   | 0 / 0     |                             0.975 |
| `k8s`, documentation in both languages |  57 |   0.737 |     0.807 | +0.070 [+0.000, +0.158] | 5 / 1     |                             0.895 |
| `locomo_ja`, conversations in Japanese | 400 |   0.895 |     0.938 | +0.043 [+0.018, +0.068] | 22 / 5    |                             0.935 |
| **Mean**                               |     |   0.874 | **0.914** | +0.039 [+0.018, +0.064] |           |                             0.934 |

- By the rule set before the run round 10 is better than round 9. The gain on the development questions was +0.044. Without `locomo_ja` the mean goes from 0.867 to 0.906 (+0.038 [+0.011, +0.070]). On `locomo_ja` the conversations of the English development split gain as much (0.907 to 0.947, 150 questions) as the others (0.888 to 0.932, 250 questions).
- The numbers belong to commit `3dfc11f`. A later fix, which keeps a document that mentions a deprecation findable, was measured on development questions only.
- The answer is among `memories`, without `context`, in 0.720 instead of 0.673 of the questions (+0.047 [+0.018, +0.079]). MRR: 0.765 to 0.795 (+0.030 [+0.009, +0.054]). On `xor` it falls by 0.010 [-0.020, -0.003].
- Of the 113 questions without an answer 53 stay silent, as many as before. Of the 857 with an answer 151 stay silent instead of 167.
- **English wording in `also`.** The answer is among `memories` in 0.786 instead of 0.720 (+0.066 [+0.033, +0.101]): on `xor` 0.830 instead of 0.660, on `k8s` 0.754 instead of 0.667, on the Japanese sets level. found@8 of the mean: +0.020 [-0.003, +0.044]. By the rule set before the run the description of the MCP tool keeps asking for it. A small model wrote the wordings here; the model that calls the tool was not measured.
- No set holds memories stored as sessions.

Hindsight 1.4.1 in its strongest setup of the development runs (`bge-m3`, `bge-reranker-v2-m3`, chunks of 800 characters, all local) on the same questions:

|                                     |   n | Hindsight | Round 10 | Hindsight against round 10 |
| ----------------------------------- | --: | --------: | -------: | -------------------------- |
| `k8s`, found@8                      |  57 | **0.965** |    0.807 | +0.158 [+0.070, +0.263]    |
| `locomo_ja`, found@8                | 400 |     0.955 |    0.938 | +0.018 [-0.010, +0.045]    |
| `locomo_ja`, the answer comes first | 400 |     0.723 |    0.770 | -0.048 [-0.092, -0.003]    |
| `locomo_ja`, right answers          | 400 |     0.725 |    0.718 | -                          |

- On long technical documentation Hindsight is ahead. Against the arm with the English wording (0.895) its lead is +0.070 [-0.018, +0.175] and not established. On conversations the two are level. Its reranker is not in the catalogue of Workers AI.
- Right answers: `gpt-oss-120b` answered from the results of each system and `deepseek-v4.1-flash` compared the answer with the reference. Round 9 has 0.695; round 10 is ahead of it by +0.022 [-0.010, +0.052] and behind Hindsight by 0.007 [-0.030, +0.048], so neither difference is established. The results of Hindsight held 5,182 tokens a question, those of round 10 4,627.

## Round 6 held-out results: the judge on documents

Freeze in `benchmarks/FREEZE.md` (core SHA-256 `ab60fb89aacd` at the run), `@cf/google/embeddinggemma-2` and `@cf/cloudflare/clef-flash` on Workers AI, a local copy of `bge-reranker-base` (`scale: "logit"`), no model call when storing, unlimited search budget. The questions are 300 of LegalBench-RAG about contracts that neither LegalBench-RAG mini nor any development question uses, over the full bank of 714 documents. They ran once with the judge (`docs/architecture.md`) and once without it, scored by the scorer of the benchmark with the reply cut at 4,096 tokens.

| Questions   |   n | Without the judge | With the judge | Difference in recall@5, 95% interval | Up / down |
| ----------- | --: | ----------------: | -------------: | ------------------------------------ | --------- |
| ContractNLI | 100 |            0.3640 |         0.5750 | +0.211 [+0.125, +0.301]              | 24 / 2    |
| CUAD        | 100 |            0.4930 |         0.6490 | +0.156 [+0.083, +0.233]              | 20 / 4    |
| MAUD        | 100 |            0.2800 |         0.4420 | +0.162 [+0.102, +0.228]              | 28 / 2    |
| **All**     | 300 |            0.3791 |     **0.5552** | **+0.176 [+0.132, +0.221]**          | 72 / 8    |

- By the rule set before the run, the judge improves documents. The gain on the development questions was +0.154.
- These questions are not those of LegalBench-RAG mini, so neither column can be compared with the mini scores below or with those of other systems. The mini questions did not run again.
- The judge cost 16.4 neurons a question, so the 10,000 free neurons of a day hold about 370 such recalls together with the reranker. The default search budget is smaller and charges the judge's tokens before they are sent, by an estimate about 1.5 times the real count. It stops the judge after about 40 such recalls a day; the reranker goes on alone for about 127 more, where it would do 255 without the judge.
- The conversation questions were not part of this run. 238 of them that had no part in developing the judge ran later, with neighbours from a real Vectorize index: the answer came first in 0.567 instead of 0.475 (MRR +0.068, 95% interval +0.032 to +0.106), and found@8 rose from 0.773 to 0.803 (+0.029, +0.008 to +0.055). They are not held-out questions in the strict sense, since round 5 had scored them. `benchmarks/TUNING.md`, round 6, has the details.

## Round 5 held-out and full results

Freeze in `benchmarks/FREEZE.md` (core SHA-256 `4b6f86f2c065`), `--rerank on`, local `multilingual-e5-base` and `BAAI/bge-reranker-base` (`scale: "logit"`), no model call when storing, unlimited search budget. Every official question ran once with the full banks in the new engine and in the engine of round 4 (`461ff3c`), scored by the scorer of the benchmark. The baseline is the better of two runs of the old engine: sessions with `frame: true`, or fixed 512-token chunks.

| Set                 | Metric   | Split       |   n | Round 4 engine, best run |    Round 5 | Difference, 95% interval | Up / down |
| ------------------- | -------- | ----------- | --: | -----------------------: | ---------: | ------------------------ | --------- |
| `funes-memory`      | found@8  | development |  72 |                   0.6528 |     0.8611 | +0.208 [+0.111, +0.319]  | 17 / 2    |
| `funes-memory`      | found@8  | held-out    | 168 |                   0.6429 | **0.7321** | +0.089 [+0.024, +0.155]  | 24 / 9    |
| `funes-memory`      | found@8  | all         | 240 |                   0.6458 | **0.7708** | +0.125 [+0.071, +0.183]  | 41 / 11   |
| `swe-chat-zh`       | found@8  | development |  30 |                   0.7333 |     0.9000 | +0.167 [+0.033, +0.300]  | 5 / 0     |
| `swe-chat-zh`       | found@8  | held-out    |  70 |                   0.7000 | **0.9000** | +0.200 [+0.086, +0.329]  | 18 / 4    |
| `swe-chat-zh`       | found@8  | all         | 100 |                   0.7100 | **0.9000** | +0.190 [+0.100, +0.290]  | 23 / 4    |
| `swe-chat-pt`       | found@8  | held-out    |  36 |                   0.7500 | **0.8611** | +0.111 [+0.028, +0.222]  | 4 / 0     |
| LegalBench-RAG mini | recall@5 | development | 405 |                   0.3674 |     0.4006 | +0.033 [-0.017, +0.084]  | 97 / 92   |
| LegalBench-RAG mini | recall@5 | held-out    | 371 |                   0.4062 |     0.4512 | +0.045 [-0.005, +0.095]  | 93 / 83   |
| LegalBench-RAG mini | recall@5 | all         | 776 |                   0.3860 |     0.4248 | +0.039 [+0.003, +0.074]  | 190 / 175 |

- **What was indexed.** Sessions keep tool output out of memories, as the product does, and the run left out system messages. That is 54 to 65% of the text of these banks for tool output and 1 to 4% for system messages. Every question has an answer in a message of a person or the assistant. The old engine's session run had the same input, but a system that indexes the whole text, such as the published runs of other systems, had more to search through. The comparison below is not like for like.
- **Token budget.** The scorer reads the first eight or five hits and does not check the budget, so hits past 5,300 or 4,096 tokens (`cl100k_base`) were cut and the saved hits scored again. For the new engine that cut 6 of 1,152 results and changed no score. For the old engine it changed `swe-chat-zh` from 0.72 to 0.71.
- The three conversation sets improved on questions never used in development. On `funes-memory` the gain is less than half of the development gain, so the development score was too optimistic there.
- The held-out interval of LegalBench-RAG reaches below zero, so by the rule set before the run the gain on documents is not established.
- With fixed chunks the old engine scored 0.504, 0.580 and 0.694 on all questions of the three conversation sets.
- A recall sent about 19,000 tokens to the reranker on `swe-chat-pt` and 37,000 on LegalBench-RAG, as the engine estimates them. At 283 neurons per million tokens that is 5 and 11 neurons, so the 10,000 free neurons of a day hold about 1,900 and 940 such recalls. The default search budget of 10,000,000 tokens stops earlier, at about 530 and 270. The judge of round 6 shares that budget (`docs/deployment.md`).
- PrecisionMemBench with 35, 337, 3,262 and 25,008 documents (development noise): 60, 59, 58 and 48 of 77 correct with an empty error of 0.12, 0.16, 0.08 and 0.16. The engine of round 4 gave 59, 59, 58 and 48 with the same empty errors.
- LongMemEval S, LoCoMo and the question answering suites did not run again. The development runs of LoCoMo and LongMemEval are level with the old engine (`benchmarks/TUNING.md`, round 5).

## Frozen v2 held-out and full results

Freeze commit `3cbc2a3`, core SHA-256 `ec9554734fd6`, `--rerank on`, local `multilingual-e5-base` (768d) + `BAAI/bge-reranker-base` (`scale: "logit"`), `dedupe="none"`, `fill=true`, unlimited search budget. Zero leaks and zero degraded queries across every suite.

### LoCoMo and LongMemEval S (two-tier `memories + context` and `memories` only)

| Suite / Split           |    n |  R@5 (all) | R@10 (all) |    MRR | nDCG@5 | nDCG@10 | R@5/R@10 (mem) | MRR (mem) |
| ----------------------- | ---: | ---------: | ---------: | -----: | -----: | ------: | -------------: | --------: |
| LoCoMo `dev`            |  739 |     0.8666 |     0.9350 | 0.8138 | 0.8005 |  0.8271 |         0.3894 |    0.4111 |
| LoCoMo `heldout`        |  754 |     0.8631 |     0.9184 | 0.7987 | 0.7900 |  0.8112 |         0.4209 |    0.4443 |
| **LoCoMo `all`**        | 1493 | **0.8649** | **0.9266** | 0.8062 | 0.7952 |  0.8191 |         0.4053 |    0.4279 |
| LongMemEval S `dev`     |  100 |     0.9688 |     0.9825 | 0.9485 | 0.9411 |  0.9462 |         0.6103 |    0.7400 |
| LongMemEval S `heldout` |  379 |     0.9592 |     0.9760 | 0.9358 | 0.9270 |  0.9342 |         0.6242 |    0.7282 |
| **LongMemEval S `all`** |  479 | **0.9612** | **0.9773** | 0.9384 | 0.9300 |  0.9367 |         0.6213 |    0.7307 |

`locomo-dev` and `long-dev` match the Round 4 development run (`v2-r2-final`) to the fourth decimal place, confirming harness parity.

Category `R@10` (`memories + context`) on `heldout` and `all`:

- **LoCoMo `heldout` (`all`)**: `multi-hop` `0.6959` (`0.6712`, n=42/86), `open-domain` `0.9737` (`0.9794`, n=418/825), `single-hop` `0.8032` (`0.8175`, n=137/274), `temporal` `0.9310` (`0.9535`, n=157/308).
- **LongMemEval S `heldout` (`all`)**: `knowledge-update` `0.9825` (`0.9861`, n=57/72), `multi-session` `0.9648` (`0.9581`, n=99/125), `single-session-assistant` `1.0000` (`1.0000`, n=44/56), `single-session-preference` `0.9583` (`0.9667`, n=24/30), `single-session-user` `1.0000` (`1.0000`, n=51/64), `temporal-reasoning` `0.9652` (`0.9726`, n=104/132).

### `recall-eval` (full official session banks)

Unlike development runs (which index only sessions cited by development questions), this frozen evaluation indexes every official session parquet entry.

| Dataset        | Sessions / Chunks | Queries (dev / held-out) | Mode      | found@8 (dev) | found@8 (held-out) | found@8 (`all`) | mem (`all`) | reply chars p50 |
| -------------- | ----------------: | -----------------------: | --------- | ------------: | -----------------: | --------------: | ----------: | --------------: |
| `funes-memory` |      139 / 26,285 |           240 (72 / 168) | default   |        0.5694 |             0.5060 |          0.5250 |      0.3833 |        15,009.5 |
| `funes-memory` |      139 / 26,285 |           240 (72 / 168) | `--frame` |        0.5972 |             0.5060 |      **0.5333** |      0.3917 |        19,250.0 |
| `swe-chat-zh`  |      635 / 66,937 |            100 (30 / 70) | default   |        0.7000 |             0.7143 |          0.7100 |      0.6500 |         9,755.0 |
| `swe-chat-zh`  |      635 / 66,937 |            100 (30 / 70) | `--frame` |        0.7000 |             0.7429 |      **0.7300** |      0.6700 |        14,193.0 |
| `swe-chat-pt`  |      153 / 25,344 |              36 (0 / 36) | default   |             - |             0.7778 |      **0.7778** |      0.7222 |        13,806.5 |
| `swe-chat-pt`  |      153 / 25,344 |              36 (0 / 36) | `--frame` |             - |             0.7778 |      **0.7778** |      0.7222 |        17,980.0 |

Note: during `swe-chat-zh` evaluation, the external Python cache helper sanitized a lone UTF-16 surrogate in a sliced excerpt before hashing and tokenization; no repository code was changed.

## Round 4 development results (including PrecisionMemBench and scale ladder)

Run `v2-r2-final` (core hash `ec9554734fd6`, `--rerank on`, `benchmarks/amb/tuning.py base v2-r2-final`: `J 0.8908075`, `mean +0.0514117`, `se 0.0114054`, **`accept`**). See `benchmarks/TUNING.md` for every iteration and rejected experiment.

| Suite                                       | Result                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| PrecisionMemBench text (`memories` only)    | 59 of 77 (`76.6%`), empty error `0.12`, precision `0.7305`, recall `0.7901`                                         |
| PrecisionMemBench `structured` (`zero-llm`) | 55 of 77 (`71.4%`), empty error `0.00`, precision `0.6561`, recall `0.6982`                                         |
| PrecisionMemBench `structured_fields`       | 77 of 77 (`100.0%`), empty error `0.04`, precision `1.0000`, recall `1.0000` (no LLM; ideal-extraction upper bound) |
| `benchmarks/jp` (85 core, 21 structural)    | R@20 `1.0`, MRR `1.0`, nDCG@5 `1.0`, companion `1.0`, noAnswer `1.0`, `0` leaks                                     |

### Scale ladder (PrecisionMemBench with development noise, `correct/77`, `empty_error`)

| Documents | `base` text | `v2-r2` `on` (dense) | `v2-r2` `auto` (dense) | `v2-r2` `off` (dense) | `v2-r2` lexical `off` | `v2-r2` lexical `on` | `v2-r2` structured |
| --------- | ----------- | -------------------- | ---------------------- | --------------------- | --------------------- | -------------------- | ------------------ |
| 35        | 53/77, 0.48 | 59/77, 0.12          | 58/77, 0.16            | 47/77, 0.08           | 47/77, 0.08           | 51/77, 0.08          | 55/77, 0.00        |
| 50        | 42/77, 0.60 | 60/77, 0.12          | 60/77, 0.12            | 51/77, 0.08           | 51/77, 0.08           | 54/77, 0.04          | 55/77, 0.00        |
| 100       | 17/77, 0.80 | 63/77, 0.08          | 62/77, 0.12            | 54/77, 0.04           | 53/77, 0.04           | 55/77, 0.04          | 55/77, 0.00        |
| 200       | 9/77, 0.88  | 60/77, 0.12          | 59/77, 0.16            | 52/77, 0.12           | 51/77, 0.12           | 53/77, 0.12          | 55/77, 0.00        |
| 350       | 11/77, 0.88 | 59/77, 0.12          | 59/77, 0.16            | 51/77, 0.12           | 51/77, 0.12           | 53/77, 0.12          | 55/77, 0.00        |
| 3,500     | 7/77, 0.88  | 55/77, 0.04          | 56/77, 0.04            | 48/77, 0.12           | 48/77, 0.12           | 51/77, 0.08          | 55/77, 0.00        |
| 25,008    | 8/77, 0.88  | 49/77, 0.12          | 50/77, 0.12            | 44/77, 0.12           | 45/77, 0.12           | 45/77, 0.12          | 55/77, 0.00        |

All seven sizes meet the `empty_error <= 0.15` scale target for `--rerank on` (dense), `--rerank off` (dense), lexical `off`, lexical `on` and `structured`. In `--rerank auto` (dense), `empty_error` is `0.16` (4 of 25 empty-gold queries) at 35, 200 and 350 documents.

### Benchmark and production differ

- Production runs on Cloudflare Workers with D1, Vectorize, and Workers AI (`@cf/google/embeddinggemma-2`, `@cf/baai/bge-reranker-base` with `SPIEGEL_RERANK_SCALE="probability"`, `@cf/google/gemma-4-26b-a4b-it`). Live end-to-end smoke checks verified all bindings, probability-to-logit conversion, `fill`, `frame`, Japanese recall, abstention, MCP and nightly dreaming.
- Round 6 used the embedding model and the judge of Workers AI. Every other table uses local `multilingual-e5-base` and `bge-reranker-base` (`logit`), and all of them an unlimited search budget. No full AMB run has used Workers AI alone, and every run compared vectors exactly where Vectorize returns approximate neighbours. With the lists of a real Vectorize index in their place, found@8 on 412 conversation questions, reranked but not judged, was 0.774 against 0.772 (Round 6 of `benchmarks/TUNING.md`); documents were only simulated.
- In production each reranked recall reserves the tokens it sends against `search_daily_tokens`, and recall falls back to D1 when the budget is spent. A new deployment starts with `rerank_mode` `on` since migration `0016`; one that was already in use keeps its setting.

## Full AMB end-to-end evaluation (Spiegel v2)

All 18 completed runs below used Spiegel v2 (`ed0d14a` / freeze `3cbc2a3`, core hash `ec9554734fd6`; Wave 1A retrieval suites `recall-eval`, `legalbench-rag`, and `vidore-v3-markdown` ran at `4e52ade`), zero write-time LLM, local `multilingual-e5-base` (768d) + `BAAI/bge-reranker-base` (`scale: "logit"`), `--rerank on`, and zero empty contexts.

| Suite                 | Split         | Queries | Metric      |                    Result | Answer / Judge LLM                                 | Avg context tokens |
| --------------------- | ------------- | ------: | ----------- | ------------------------: | -------------------------------------------------- | -----------------: |
| LongMemEval S         | `s`           |     500 | QA          |           87.0% (435/500) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            6,554.5 |
| LoCoMo                | `locomo10`    |   1,540 | QA          |       90.5% (1,393/1,540) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            6,324.3 |
| PersonaMem 32K        | `32k`         |     589 | QA (MCQ)    |           77.4% (456/589) | `gemini-3.8-flash` / none                          |            6,590.3 |
| LifeBench EN          | `en`          |   2,003 | QA          |       69.9% (1,401/2,003) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            6,355.6 |
| BEAM 100K             | `100k`        |     400 | QA (rubric) |   59.7% (0.5974, 262/400) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            7,089.0 |
| BEAM 500K             | `500k`        |     700 | QA (rubric) |   55.4% (0.5538, 418/700) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            7,170.7 |
| BEAM 1M               | `1m`          |     700 | QA (rubric) |   53.6% (0.5362, 398/700) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            7,229.7 |
| BEAM 10M              | `10m`         |     200 | QA (rubric) |    42.2% (0.4216, 90/200) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            7,340.6 |
| PrecisionMemBench     | `single-turn` |      77 | exact / 77  |        76.6% (59/77 text) | retrieval only                                     |               46.0 |
| SupportBench          | `nextcloud`   |     114 | QA          |            81.6% (93/114) | `gemini-3.1-pro-preview` / `gemini-3.1-flash-lite` |            9,623.9 |
| ATM-Bench (retrieval) | `atm-bench`   |   1,013 | R@10        | 73.0% (0.7297, 786/1,013) | retrieval only                                     |            5,219.3 |
| ATM-Bench (QA)        | `atm-bench`   |   1,013 | QA          |         70.8% (717/1,013) | `gemini-3.8-flash` / `gemini-3.1-flash-lite`       |            5,219.3 |
| LegalBench-RAG mini   | `mini`        |     776 | R@5         |   32.5% (0.3254, 309/776) | retrieval only                                     |            3,974.9 |
| ViDoRe V3 (PDF)       | 8 splits      |  14,514 | NDCG@10     |            32.8% (0.3283) | retrieval only                                     | 4,222.6 to 8,495.1 |
| ViDoRe V3 (text)      | 8 splits      |  14,514 | NDCG@10     |            31.2% (0.3115) | retrieval only                                     | 4,218.3 to 8,162.0 |

- **SupportBench** (`nextcloud`, 114q): `docs_only 84.6%`, `needs_both 76.9%`, `conflict 100.0%`, `exception 69.4%`, `trap_rate 6.1%`.
- **LifeBench EN** (`en`, 2,003q): `information-extraction 82.9%` (595/718), `unanswerable 96.7%` (29/30), `temporal-updating 65.7%` (282/429), `multi-hop 62.0%` (370/597), `nondeclarative 54.6%` (125/229).
- **ATM-Bench (QA)** (`atm-bench`, 1,013q, processed text records + emails): `number 77.8%` (280/360), `open_end 74.5%` (383/514), `list_recall 38.9%` (54/139).
- **ViDoRe V3 (PDF)** (`pypdfium2` text-layer extraction, no VLM page rendering): `computer_science 0.4845`, `pharmaceuticals 0.4012`, `energy 0.4011`, `finance_en 0.3443`, `hr 0.3290`, `industrial 0.2512`, `physics 0.2182`, `finance_fr 0.1969` (mean `0.3283`).
- **ViDoRe V3 (text)** (OCR markdown): `computer_science 0.4650`, `pharmaceuticals 0.3903`, `energy 0.3598`, `finance_en 0.3150`, `hr 0.2921`, `physics 0.2381`, `industrial 0.2278`, `finance_fr 0.2035` (mean `0.3115`).
- **SDE-Bench** (`boltons`, 61 tasks): partial OpenCode (`google/gemini-3-flash-preview`, `provided` arm) completed 6/6 solved and 4/6 first-try before hitting the Gemini project monthly spend cap.

## Comparison with other memory systems

| Benchmark                 | Metric     | Spiegel | Hindsight | Supermemory | Honcho |  Mem0 |
| ------------------------- | ---------- | ------: | --------: | ----------: | -----: | ----: |
| LongMemEval S             | QA         |   87.0% |     94.6% |       94.0% |  90.4% | 94.4% |
| LoCoMo                    | QA         |   90.5% |     92.0% |       93.0% |  89.9% | 92.5% |
| PersonaMem 32K            | QA         |   77.4% |     86.6% |           - |      - |     - |
| LifeBench EN              | QA         |   69.9% |     71.5% |           - |      - |     - |
| BEAM 100K                 | QA         |   59.7% |     73.4% |       75.3% |  63.0% |     - |
| BEAM 500K                 | QA         |   55.4% |     71.1% |       70.8% |  64.6% |     - |
| BEAM 1M                   | QA         |   53.6% |     73.9% |       70.6% |  61.8% | 64.1% |
| BEAM 10M                  | QA         |   42.2% |     64.1% |       70.5% |  40.9% | 48.6% |
| DolphinBench              | acc        |       - |     69.5% |       83.0% |  68.5% | 70.7% |
| PrecisionMemBench         | exact / 77 |   76.6% |     85.7% |       27.3% |      - | 11.7% |
| recall-eval: funes-memory | found@8    |   77.1% |     80.0% |           - |      - |     - |
| recall-eval: swe-chat-zh  | found@8    |   90.0% |     89.0% |           - |      - |     - |
| recall-eval: swe-chat-pt  | found@8    |   86.1% |     97.2% |           - |      - |     - |
| ATM-Bench (retrieval)     | R@10       |   73.0% |     93.1% |           - |      - |     - |
| ATM-Bench (QA)            | QA         |   70.8% |         - |       76.8% |      - | 43.5% |
| LegalBench-RAG mini       | R@5        |   42.5% |     87.2% |           - |      - |     - |
| ViDoRe V3 (PDF)           | NDCG@10    |   32.8% |     68.0% |           - |      - |     - |
| ViDoRe V3 (text)          | NDCG@10    |   31.2% |     66.2% |           - |      - |     - |
| SupportBench              | QA         |   81.6% |     85.1% |           - |      - |     - |
| SDE-Bench (Claude)        | 1st-try    |       - |     80.3% |           - |      - |     - |

- **Spiegel** (frozen v2 core hash `ec9554734fd6`, commit `ed0d14a` / freeze `3cbc2a3`, zero write-time LLM, local `multilingual-e5-base` + `bge-reranker-base`, `--rerank on`, ~5.2k to 7.3k average context tokens on QA suites, zero empty contexts):
  - QA suites (`LongMemEval S` 435/500, `LoCoMo` 1,393/1,540, `PersonaMem 32K` 456/589 MCQ without judge, `LifeBench EN` 1,401/2,003, `BEAM 100K` 0.5974 / `500K` 0.5538 / `1M` 0.5362 / `10M` 0.4216, and `ATM-Bench QA` 717/1,013) used `gemini-3.8-flash` (answer) and `gemini-3.1-flash-lite` (judge).
  - `SupportBench` (93/114, trap rate 6.1%, conflict 100.0%) used `gemini-3.1-pro-preview` (answer) and `gemini-3.1-flash-lite` (judge) with `pypdfium2` text extraction for the two manuals.
  - Retrieval-only `R@10` (`memories + context`) on `LongMemEval S` is `97.7%` all (`97.6%` held-out) and on `LoCoMo` is `92.7%` all (`91.8%` held-out).
  - `PrecisionMemBench` (all 77 queries used in dev tuning): `76.6%` (`59/77`, `ee 0.12`) text-only, `71.4%` (`55/77`, `ee 0.00`) `structured` zero-LLM, `100.0%` (`77/77`, `ee 0.04`) `structured_fields`.
  - `recall-eval` and `LegalBench-RAG` report round 5 (all questions). Frozen v2 had `32.5%` on LegalBench-RAG and these full-bank `--frame` scores on recall-eval (`53.3%`, `73.0%`, `77.8%`; default without `--frame`: `52.5%`, `71.0%`, `77.8%`; AMB default chunker without `--frame`: `53.8%`, `63.0%`, `80.6%`).
  - `ATM-Bench` uses the benchmark's processed text records and emails (no raw image/video encoder); `ViDoRe V3 (PDF)` uses `pypdfium2` text-layer extraction (no VLM page rendering, 8-split mean over 14,514 queries; `ViDoRe V3 (text)` is 8-split mean over OCR markdown).
  - `DolphinBench` (requires Hermes and `CLAUDE_CODE_OAUTH_TOKEN`) and full `SDE-Bench` (61 tasks; partial OpenCode `gemini-3-flash-preview` run completed 6/6 solved and 4/6 first-try before hitting the Gemini project monthly spend cap) are not included in the table.
- **Hindsight**: AMB runs (`https://benchmarks.hindsight.ai`, Gemini 3.1 Pro on QA suites). PrecisionMemBench 0.10.0 `85.7%` uses an extraction LLM and `tag_groups`; the PMB paper baseline without `tag_groups` is `11.7%`. DolphinBench `69.5%` is the shared 600-test comparison table (AMB Hermes plugin run is `71.3%`). LegalBench-RAG `87.2%` is without file names, as Spiegel ran it (`95.0%` with them), and reranks with a dedicated model that judges each passage. SDE-Bench is `80.3%` Claude Code (`62.8%` Codex, `93.4%` OpenCode).
- **Supermemory**: `https://supermemory.ai/research` (Claude Sonnet 5.5 on LoCoMo and BEAM; BEAM uses an audited rubric). PrecisionMemBench `27.3%` is from `arXiv:2605.11325v4` (Tables 1 and 3).
- **Honcho**: `https://honcho.dev/evals/` (Claude Haiku 4.5 + `gemini-2.5-flash-lite`; LongMemEval S is `92.6%` with Gemini 3 Pro). DolphinBench `68.5%` is from the published 600-test comparison.
- **Mem0**: `https://mem0.ai/research` and `https://github.com/mem0ai/mem0` (April 2026 managed platform with proprietary optimizations not in the OSS SDK; earlier paper LoCoMo `66.9%` / `68.4%` graph, LongMemEval `67.6%`). PrecisionMemBench `11.7%` is from `arXiv:2605.11325v4` (Tables 1 and 3). ATM-Bench `43.5%` is from ATM-Bench paper Table 3.
- **Tenure** (reference on PrecisionMemBench, `arXiv:2605.11325v4`): `100.0%` (77/77).
