# Spiegel

Spiegel is a memory engine for AI agents and people that runs entirely on Cloudflare: D1 for storage and full-text search, Workers AI for embeddings and reranking, optional Vectorize, R2 and Agent Memory copies, and an MCP server for agent clients.

It aims to return the memories that matter and nothing else. Recall combines identifier, body, tag, temporal, dense and graph evidence, verifies weak matches with a cross-encoder when reranking is enabled, and returns an empty result when nothing is supported. It does not reach that yet at scale: on the development benchmarks, text-only questions with no answer still get results 80 to 88 percent of the time once a hundred or more unrelated documents are stored (`docs/benchmarks.md`).

## Features

- Hybrid recall with rank fusion, personalized PageRank over entities and an explainable evidence gate.
- Memory kinds for rules, denials, decisions, exceptions, facts, preferences, observations and handoffs, with revisions, validity intervals and supersession.
- Briefings for the start of an agent session, with a stable prefix for prompt caching.
- Nightly consolidation that proposes links, summaries and cards for review.
- Privacy redaction before storage, embedding or model calls, and poisoning checks that route suspicious writes to review.
- Dashboard with a knowledge graph, live recall with gate evidence, review queue and settings.
- CLI and a Tasklog plugin (in-process SDK, service binding or remote MCP).

## Benchmarks and comparison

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

`*` Spiegel values are zero-LLM retrieval metrics on development splits (`80308c3`), not end-to-end QA accuracy; PrecisionMemBench is 53/77 (68.8%) for both text and structured (text degrades to 8/77 at 25,008 noise docs). Other columns are published AMB / vendor figures from different models and setups. See `docs/benchmarks.md` for full sources and notes.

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
- `docs/benchmarks.md`: development results, methodology and comparison with Hindsight, Supermemory, Honcho and Mem0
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
