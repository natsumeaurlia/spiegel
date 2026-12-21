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
