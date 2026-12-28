# Benchmark Freeze (Spiegel v2)

This file freezes Spiegel v2 before opening any held-out benchmark partition. No code under `packages/core/src/`, no database migration, and no retrieval default may change after this freeze without starting a new round on development splits only.

## Frozen Revision and Hashes

- Runtime-approved commit: `ed0d14a` (audit verdict: `APPROVE`, P0 0 / P1 0 / P2 0 / Nit 3)
- Freeze test commit (test-only, `packages/core/tests/gate.test.ts` A-N1): `65c1a1c` (`packages/core/src/` unchanged)
- Core source SHA-256 (`packages/core/src/**/*.ts`, sorted path byte concatenation):
  `ec9554734fd62b62f6af3f84d82f43a69fb6585b3e78897697045e5ac3cf3e57` (`ec9554734fd6`)
- Core + migrations signature SHA-256 (`packages/core/src/**/*.ts` + `packages/core/migrations/*.sql`):
  `f432a28b23f16da0841c078f29f2778296f44fec711cb4beac369d4a2e901e49` (`f432a28b23f1`)
- Runtime dependencies in `packages/core/package.json`: none (0)

## Frozen Retrieval Configuration

- Configuration source: `defaults` in `packages/core/src/settings.ts` (unmodified)
- Embedder (local evaluation): `multilingual-e5-base` (768 dimensions, cosine)
- Reranker (local evaluation): `BAAI/bge-reranker-base` (`scale: "logit"`, `--rerank on`)
- Calibration (`benchmarks/calibration/bge-reranker-base.json`, fitted on dev `80308c3`, 23,697 pairs):
  - `accept`: `1.791015625`
  - `floor`: `-10.1953125`
  - `margin`: `6`
  - `band`: `2`
  - `near`: `-6`
  - `shift`: `0.223`
  - `temp`: `3.472`
- Search budget: unlimited (`search_daily_calls = 10000000`, `search_daily_tokens = 10000000000`)
- Chunking: `cl100k_base` 512 non-overlapping tokens, `chunk="none"` on retain, `confirmPrivacy=true`
- Dedupe / windows: `dedupe="none"`, `windows=1`

## One-Shot Held-Out Protocol

All held-out suites are evaluated once from this frozen commit using an external read-only runner script. `benchmarks/amb/evaluate.py` and `benchmarks/amb/knowledge.py` remain development-only in the repository.

- **LoCoMo**: `locomo-heldout` (5 conversations) and `locomo-all` (all 10 conversations: 5 dev + 5 held-out), `top=20`, `dedupe="none"`, `rerank="on"`, `fill=true`. Reports both `memories + context` and `memories` only (`R@5`, `R@10`, `MRR`, `nDCG@5`, `nDCG@10`, and category breakdown including `multi-hop`).
- **LongMemEval S**: `long-heldout` (379 conversations) and `long-all` (all 479 conversations: 100 dev + 379 held-out), `top=20`, `dedupe="none"`, `rerank="on"`, `fill=true`. Reports both `memories + context` and `memories` only (`R@5`, `R@10`, `MRR`, `nDCG@5`, `nDCG@10`, and all 6 categories).
- **recall-eval** (full official session bank, every session in `sessions*.jsonl`, not the dev-cited subset):
  - `funes-memory`: 240 queries (72 dev / 168 held-out)
  - `swe-chat-zh`: 100 queries (30 dev / 70 held-out)
  - `swe-chat-pt`: 36 queries (100% unseen held-out)
  - Settings: `top=8`, `dedupe="none"`, `rerank="on"`, `fill=true`, measured twice: default (`frame=false`) and framed (`frame=true`, default `frameTokens=1200`). Reports `found@8`, `found@8_mem`, `reply_chars_p50`, `leaks`, `degraded` for `dev`, `heldout`, and `all`.
- **PrecisionMemBench**: explicitly disclosed as having no held-out split. All 77 questions were used during development tuning and are reported from the frozen Round 4 development run (`v2-r2-final`): text-only (`memories` only), `structured` (`zero-llm`), `structured_fields` (ideal-extraction upper bound), and the 7-size scale ladder (35 to 25,008 documents).
- **Japanese regression set** (`benchmarks/jp`): 85 core + 21 structural queries.

## Acceptance Rules After Opening Held-Out

- Report aggregate metrics only in `README.md` and `docs/benchmarks.md`; never commit raw held-out records or question text.
- Record every leak, degradation, and discrepancy against dev parity checks honestly.
- Do not modify `packages/core/src/` or defaults based on held-out scores.

# Benchmark Freeze (Round 5)

This section freezes round 5 before its held-out questions are opened. The rules above stay: nothing under `packages/core/src/`, no migration and no retrieval default changes because of a held-out score.

- Core source SHA-256, same method as above: `4b6f86f2c065fc7d8246224203906030efda965ecbb25215b3f19af26b41efd0` (`4b6f86f2c065`, 40 files)
- Core and migrations signature SHA-256, same method as above: `f3183dced9f5d20588f8e560c9aaf6113fd40122b9fa7e9633ea8a653717a240`
- Models: local `multilingual-e5-base` and `BAAI/bge-reranker-base` (`scale: "logit"`), rerank `on`, no model call when storing, unlimited search budget
- Configuration: `defaults` in `packages/core/src/settings.ts`, unmodified

Every official question of four sets runs once with the full banks, in the new engine and in the engine of round 4 (`461ff3c`), and is scored by the scorer of the benchmark:

| Set                 | Metric   | Questions | Never used in development                                         |
| ------------------- | -------- | --------: | ----------------------------------------------------------------- |
| `funes-memory`      | found@8  |       240 | 168                                                               |
| `swe-chat-zh`       | found@8  |       100 | 70                                                                |
| `swe-chat-pt`       | found@8  |        36 | 36                                                                |
| LegalBench-RAG mini | recall@5 |       776 | 371 (by a hash of the ID; the other 405 are the development half) |

- New engine: conversations through the session API with `frame: "exchange"`; documents with `chunk: "auto"` and `frame: true`.
- Engine of round 4: conversations through the session API and as fixed 512-token chunks, both with `frame: true`; documents as fixed 512-token chunks. The better run of a set is its baseline.
- Reported for each set: development, held-out and all questions, and a 95% bootstrap interval of the paired difference on the held-out questions. A set counts as improved only when that interval lies above zero.
- `funes-memory`, `swe-chat-zh`, `swe-chat-pt` and LegalBench-RAG had held-out scores in the freeze of v2. Those scores were known when round 5 began; the questions and the per-question results were not read.

Correction after the run: the scorer does not cut a reply at the token budget, so the saved hits were scored again with that cut, for both engines alike. No code, configuration or question changed. `docs/benchmarks.md` has the corrected scores.

# Benchmark Freeze (Round 6)

This section freezes round 6 before its held-out questions are opened. The rules above stay: nothing under `packages/core/src/`, no migration and no retrieval default changes because of a held-out score.

- Core source SHA-256, same method as above: `ab60fb89aacd451a0ce4915b0de8feec3ef3aab7f3062f50612ec9542e9f5e85` (`ab60fb89aacd`, 41 files)
- Core and migrations signature SHA-256, same method as above: `99c491ead2df83f43e4114846113ad03ccfbd438fe92a2c1f12f99bf34228b3f`
- Models: `@cf/google/embeddinggemma-2` (768 dimensions) and `@cf/cloudflare/clef-flash` on Workers AI, the reranker `BAAI/bge-reranker-base` as a local copy (`scale: "logit"`), rerank `on`, no model call when storing, unlimited search budget
- Configuration: `defaults` in `packages/core/src/settings.ts`, unmodified

The set is 300 questions of LegalBench-RAG, 100 each from ContractNLI, CUAD and MAUD, over the 714 documents of the full bank. A hash of the contract chose them. None of their contracts is used by a question of LegalBench-RAG mini or by a development question of any round, and no score on them was seen before. They hold no PrivacyQA question, so the result cannot be compared with scores on LegalBench-RAG mini, those of other systems included.

- The questions run once in the frozen engine with the judge and once without it. Everything else is the same, so the difference is what the judge adds. Documents use `chunk: "auto"` and `frame: true`, without file names.
- Metric: recall@5 of the scorer of the benchmark, the reply cut at 4,096 tokens (`cl100k_base`), and a 95% bootstrap interval of the paired difference. The judge counts as an improvement on documents only when that interval lies above zero.
- The conversation sets are not opened: found@8 cannot move, since the judge does not change what is admitted. (Note after the run: it can. The judge keeps the number of places, not the passages in them. The conversation questions ran later for another comparison; see Round 6 of `benchmarks/TUNING.md`.)

Change after the run, not caused by a score: the judge's tokens now count at their price against every size of the search budget, and not only against the default one, so that a larger budget cannot turn into a bill nobody expected. Core source SHA-256 `9da57ebb7de50eace1eb258339b9926e9884faa52ccecd1c64104b5199621823` (`9da57ebb7de5`), signature `16a1940b9c900327f57e58019566094018353a75cfd22eb7a297a7e5a7f5022f`. All 300 questions ran again from the stored answers, with and without the judge, and returned the same text in the same order. `docs/benchmarks.md` has the scores.

Second change after the run, not caused by a score: linking near memories (`knn`, off by default) asks the vector index for exact scores. It touches `queue.ts` and the type of the port; recall does not run either. Core source SHA-256 `443b04c4b066edbee7a1aa2ca9fdff6e74e9aae8a81816f8ac6600c741f2498c` (`443b04c4b066`), signature `0fe3bd9d466623a360e8cb051fb511956323bf4078751d17de72d29fc6c9c5c1`.

# Benchmark Freeze (Round 7)

This section freezes round 7 before its held-out questions are opened. The rules above stay: nothing under `packages/core/src/`, no migration and no retrieval default changes because of a held-out score.

- Core source SHA-256, same method as above: `6ecf3facb003d464545ffc268ee850917fb13d9018e68f238ebd4fb2a7b01bd3` (`6ecf3facb003`, 41 files)
- Core and migrations signature SHA-256, same method as above: `a918c6c449f74b3c4aa2cbde6230b5eac46af0e011ff0ef9c9e213cbe6ae9d1b`
- Models: `@cf/google/embeddinggemma-2` (768 dimensions, neighbours compared exactly) and `@cf/cloudflare/clef-flash` on Workers AI, the reranker `BAAI/bge-reranker-base` as a local copy (`scale: "logit"`), rerank `on`, no model call when storing, unlimited search budget
- Configuration: `defaults` in `packages/core/src/settings.ts`, unmodified

| Set     | Questions in Japanese                   | With an answer | Without |
| ------- | --------------------------------------- | -------------: | ------: |
| `jqara` | over Japanese passages                  |            200 |      48 |
| `xor`   | over English paragraphs                 |            200 |      50 |
| `k8s`   | over Japanese and English documentation |             57 |      15 |

A hash split the questions before anything was searched, and none of these ran in development. The pages of `k8s` are the same in both parts; the records of the other two are not. The Japanese conversation sets of the development runs have no held-out part, so nothing here confirms the gain on conversations.

- The questions run once in the frozen engine and once in the engine before this round (`3622938`), both with the judge, once with `fill: 8` and once without.
- Primary metric: found@8 of the admitted memories (without `fill`), as the mean of the three sets. The change counts as an improvement only when the 95% bootstrap interval of the paired difference lies above zero. The same is reported for each set, and there a difference of three questions or fewer is not called an improvement.
- Also reported: MRR of the filled lists, how many questions without an answer stay silent and how many with an answer do. Abstention counts as worse when more than three fewer of the 113 questions without an answer stay silent.
- Added on 2026-12-23, before the new engine ran on any of these questions and before any score was read: the engine also counts as worse when, in any of the three sets, more than three more questions with an answer are left silent (without `fill`) than by the engine before this round. The criteria above reward an engine for saying nothing; in development 11 more of 200 answerable `jqara` questions were silent and none of them noticed.

The run was started once from the commit above and stopped after the first set in the engine before this round. The owner had postponed all measurements. No score was computed or read, and the output is set aside and will not be used. The new engine had not run on any of these questions, so they stay valid for one later run.

Change after the stop, not caused by a score: the switch `languages.ja.passages` (off by default) and tests. With the defaults the frozen behaviour is meant to be the same, which the unit tests cover and no benchmark run has confirmed. The later run uses core source SHA-256 `231174057ca6977858c58ce85009113ca0465c085f5ccfbb39931cf34d732dec` (`231174057ca6`), signature `928adb2afe276374f37724a0206fde7722388752e27751b831bec64de0eb8c8a`.

Second change after the stop, not caused by a held-out score: an independent review of the development runs led to fixes in the engine and to `refuse` 0.04 instead of 0.1 (Round 7 of `benchmarks/TUNING.md`). The hashes of this section no longer describe the engine. The later run needs new ones, recorded here before it starts.

# Benchmark Freeze (Round 10)

This section freezes round 10 before its held-out questions are opened. The rules above stay: nothing under `packages/core/src/`, no migration and no retrieval default changes because of a held-out score.

- Core source SHA-256, same method as above: `0c2a71fea5bc7d3c8f1013941d512995cbe899c22ad33876687592a94eda75f1` (`0c2a71fea5bc`, 55 files)
- Core and migrations signature SHA-256, same method as above: `91cd6b89f1d54cc0f21954770a28bb1a54d096ccbf4ea3969448ffeb13d81521`
- Baseline: commit `3253e2b`, the deployed engine. The held-out run that round 7 planned against `3622938` does not take place; this one uses up its questions.
- Models: `@cf/google/embeddinggemma-2` (768 dimensions, neighbours compared exactly) and `@cf/cloudflare/clef-flash` on Workers AI, the reranker `BAAI/bge-reranker-base` as a local copy (`scale: "logit"`), rerank `on`, no model call when storing, `SPIEGEL_PRIVACY=personal`, unlimited search budget. The judge gets the requests of the Worker: six, or four passages each when that needs fewer.
- Configuration: `defaults` in `packages/core/src/settings.ts`, unmodified

| Set         | Questions in Japanese                   | With an answer | Without | SHA-256 of questions and corpus |
| ----------- | --------------------------------------- | -------------: | ------: | ------------------------------- |
| `jqara`     | over Japanese passages                  |            200 |      48 | `4af08ac9bfd2`, `0820f1f392a8`  |
| `xor`       | over English paragraphs                 |            200 |      50 | `63a2d8ba12a9`, `62600992c8e8`  |
| `k8s`       | over Japanese and English documentation |             57 |      15 | `3cb020075bd6`, `9df74a94ee74`  |
| `locomo_ja` | over conversations in Japanese          |            400 |         | `a5838fdc1112`, `ad6bb3ce98a0`  |

`locomo_ja` holds the eight LoCoMo conversations that no Japanese run used, translated by `gemma-4-26b-a4b-it` for this round, with 50 questions of each chosen by a hash. The English originals were used in round 8 to compare how much text a recall returns, so only the Japanese text and these questions are new. The other three are those of round 7. No set holds memories stored as sessions, so nothing here speaks for them.

- Every arm runs once with `limit: 8, fill: 8`: the baseline, the frozen engine, and the frozen engine with the English wording of each question in `also`, written by `gemma-4-26b-a4b-it` in place of the calling model. A second pass repeats requests that failed; an arm counts only when no question was degraded or left without its judge.
- Primary metric: found@8 of the filled list, which is what the MCP tool returns, as the mean of the four sets. The engine counts as better only when the 95% bootstrap interval of the paired difference to the baseline lies above zero. In a single set a difference of three questions or fewer is no difference.
- Also reported: MRR, found@8 of the admitted memories alone (the primary metric round 7 named), silence with and without an answer.
- Abstention: in development 4 fewer of 113 questions without an answer stayed silent. The change is not proposed for deployment when more than 8 fewer stay silent here, or when more questions with an answer stay silent, whatever the primary metric says.
- `also`: the description of the tool keeps asking for the English wording only when the share of questions with the answer among `memories` is higher with it, with an interval above zero over the four sets, and found@8 is not lower with an interval below zero. Otherwise it goes back to the wording of the baseline.
- Hindsight 1.4.1 in its strongest setup of the development runs (`bge-m3`, `bge-reranker-v2-m3`, chunks of 800 characters) answers `k8s` and `locomo_ja` once. The two count as level when the interval of the difference holds zero.
- Answers: on the 400 questions of `locomo_ja` one model (`gpt-oss-120b`) answers from the first eight results of the baseline, the frozen engine and Hindsight, cut at 5,300 tokens, and another (`deepseek-v4.1-flash`) compares each answer with the reference without knowing whose it is. Questions without a verdict are counted and left out for all three.

The run took place once, on 2026-12-26, under these conditions; the results are in `docs/benchmarks.md`. No question was degraded, left without its judge or without a verdict. For 2 of the 970 questions the small model wrote no usable English wording, and they ran without `also`.

Correction after the run: the text above says less than it should about `locomo_ja`. Three of its eight conversations (`conv-41`, `conv-42`, `conv-43`, 150 of the 400 questions) belong to the English development split of rounds 1 to 5, and the other five to the English held-out split that ran for v2. Only the Japanese text and the choice of questions were new. `docs/benchmarks.md` gives the result without this set as well.

Change after the run: the gap to Hindsight on `k8s`, which the development questions show too, led to a search for its cause. What it found, it found and measured on development questions only: the rule that marks an imported document as a historical record (`lifecycleOf` in `packages/core/src/text.ts`) is too wide (Round 10 of `benchmarks/TUNING.md`). The hashes of this section describe the engine that ran, `3dfc11f`, and no longer the head of the branch. The held-out questions did not run again.
