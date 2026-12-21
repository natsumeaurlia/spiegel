<p align="center"><img src="assets/spiegel-mirror.svg" alt="Spiegel" width="72" /></p>

# Spiegel

Spiegel is a memory engine for AI agents and people that runs entirely on Cloudflare: D1 for storage and full-text search, Workers AI for embeddings, reranking and generation, optional Vectorize, R2 and Agent Memory copies, and an MCP server for agent clients.

It aims to return the memories that matter and nothing else. Recall combines identifier, body, tag, temporal, dense and graph evidence through a scale-invariant chance gate, verifies weak matches with a cross-encoder when reranking is enabled, and returns an empty result when nothing is supported. On the PrecisionMemBench scale ladder (35 to 25,008 documents, `--rerank on`), empty-gold error stays between 0.04 and 0.12 (0.00 in structured mode); remaining retrieval gaps are `multi-hop` recall, raw-text structured extraction and large-bank session recall (`docs/benchmarks.md`).

## Features

- Hybrid recall with rank fusion, personalized PageRank over entities and a scale-invariant evidence gate (`fill` context tier and `frame` neighbor framing opt-in).
- Memory kinds for rules, denials, decisions, exceptions, facts, preferences, observations and handoffs, with revisions, validity intervals and supersession.
- Briefings for the start of an agent session, with a stable prefix for prompt caching.
- Nightly consolidation that proposes links (with confidence and evidence notes), summaries and cards for review.
- Cloudflare-native structured decisions (`/api/decide`), online trajectory audits (`/api/audit-trajectory`, MCP `spiegel_audit_trajectory`) and salience-filtered session distillation (`/api/distill`, MCP `spiegel_distill`) powered by Workers AI (`SPIEGEL_DECISION_MODEL`).
- Privacy redaction before storage, embedding or model calls, and poisoning checks that route suspicious writes to review.
- Dashboard with a knowledge graph, live recall with gate evidence, review queue and settings.
- CLI and a Tasklog plugin (in-process SDK, service binding or remote MCP).

## Benchmarks and comparison

| Benchmark                 | Metric        |   Spiegel | Hindsight | Supermemory | Honcho |  Mem0 |
| ------------------------- | ------------- | --------: | --------: | ----------: | -----: | ----: |
| LongMemEval S             | QA (`*` R@10) | 97.7% `*` |     94.6% |       94.0% |  90.4% | 94.4% |
| LoCoMo                    | QA (`*` R@10) | 92.7% `*` |     92.0% |       93.0% |  89.9% | 92.5% |
| PersonaMem 32K            | QA            |         - |     86.6% |           - |      - |     - |
| LifeBench EN              | QA            |         - |     71.5% |           - |      - |     - |
| BEAM 100K                 | QA            |         - |     73.4% |       75.3% |  63.0% |     - |
| BEAM 500K                 | QA            |         - |     71.1% |       70.8% |  64.6% |     - |
| BEAM 1M                   | QA            |         - |     73.9% |       70.6% |  61.8% | 64.1% |
| BEAM 10M                  | QA            |         - |     64.1% |       70.5% |  40.9% | 48.6% |
| DolphinBench              | acc           |         - |     69.5% |       83.0% |  68.5% | 70.7% |
| PrecisionMemBench         | exact / 77    |     76.6% |     85.7% |       27.3% |      - | 11.7% |
| recall-eval: funes-memory | found@8       | 53.3% `*` |     80.0% |           - |      - |     - |
| recall-eval: swe-chat-zh  | found@8       | 73.0% `*` |     89.0% |           - |      - |     - |
| recall-eval: swe-chat-pt  | found@8       | 77.8% `*` |     97.2% |           - |      - |     - |
| ATM-Bench (retrieval)     | R@10          |         - |     93.1% |           - |      - |     - |
| ATM-Bench (QA)            | QA            |         - |         - |       76.8% |      - | 43.5% |
| LegalBench-RAG mini       | R@5           |         - |     95.0% |           - |      - |     - |
| ViDoRe V3 (PDF)           | NDCG@10       |         - |     68.0% |           - |      - |     - |
| ViDoRe V3 (text)          | NDCG@10       |         - |     66.2% |           - |      - |     - |
| SupportBench              | QA            |         - |     85.1% |           - |      - |     - |
| SDE-Bench (Claude)        | 1st-try       |         - |     80.3% |           - |      - |     - |

`*` Spiegel values are frozen v2 (`3cbc2a3`, core hash `ec9554734fd6`, zero-LLM retrieval with local `multilingual-e5-base` and `bge-reranker-base`, `--rerank on`, unlimited search budget), not end-to-end QA accuracy. LongMemEval S (`n=479`) and LoCoMo (`n=1,493`) report full (`all`) `R@10` with `memories + context` (`fill=true`); held-out `R@10` is `97.6%` (`n=379`) and `91.8%` (`n=754`), and `memories`-only `R@10` is `62.1%` and `40.5%`. PrecisionMemBench has no held-out split (all 77 queries used in dev tuning): `76.6%` (`59/77`, `ee 0.12`) text-only, `71.4%` (`55/77`, `ee 0.00`) `structured` (`zero-llm`), and `100.0%` (`77/77`, `ee 0.04`) `structured_fields` (ideal-extraction upper bound). `recall-eval` runs against the full official session bank with `--frame` (`default` without `--frame`: `funes-memory` `52.5%`, `swe-chat-zh` `71.0%`, `swe-chat-pt` `77.8%`). Other columns are published AMB / vendor figures from different models and setups. See `docs/benchmarks.md` and `benchmarks/FREEZE.md` for full splits, methodology and sources.

## Quick start

```sh
bun install
bun run build
bun packages/cli/src/index.ts deploy --name my-spiegel --dry-run
```

Follow `docs/deployment.md` for the real deployment, the first login and agent tokens. Connect an agent with a template from `AI_Instructions/`.

For local development:

```sh
SETUP_TOKEN=$(openssl rand -hex 32) bun run dev
```

## Documentation

- `docs/architecture.md`: storage, retrieval, ranking and review
- `docs/deployment.md`: deploy, first login, tokens, local development
- `docs/security.md`: credentials, visibility, privacy redaction, known limits
- `docs/tasklog-integration.md`: Tasklog plugin modes and host interface
- `docs/benchmarks.md`: frozen v2 held-out and development results, methodology and comparison
- `benchmarks/FREEZE.md`: pre-held-out freeze manifest and SHA-256 hashes
- `docs/sql-limits.md`: generated report of every D1 statement against the platform limits
- `benchmarks/TUNING.md`: tuning history with accepted and rejected changes

## Development

```sh
bun run quality
bun test
bun run build
bun run scripts/sql-limits.ts
bun run scripts/no-benchmark-strings.ts
```

See `CONTRIBUTING.md`. Report vulnerabilities as described in `SECURITY.md`.

## License

MIT. Third-party notices are in `THIRD_PARTY_NOTICES.md`.
