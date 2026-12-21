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

Spiegel reports retrieval-only metrics on development splits, whereas the four systems below primarily publish end-to-end QA accuracy with different models, context budgets, and setups; full sources and caveats are in `docs/benchmarks.md`.

| Metric                             | Spiegel (main, dev)                                           | Hindsight                                 | Supermemory         | Honcho              | Mem0                        |
| ---------------------------------- | ------------------------------------------------------------- | ----------------------------------------- | ------------------- | ------------------- | --------------------------- |
| Deployment                         | Cloudflare Workers + D1 + Workers AI (MIT)                    | OSS (MIT) / Cloud (PostgreSQL + pgvector) | Managed Cloud API   | OSS / Cloud         | OSS SDK / Managed Cloud     |
| Write-time LLM                     | Optional (off here)                                           | Yes                                       | Yes                 | Yes                 | Yes                         |
| PrecisionMemBench (77q, retrieval) | 53/77 text (empty err 0.48; 8/77 at 25k); 53/77 struct (0.04) | 66/77 (`tag_groups`); 9/77 (paper)        | 21/77 (paper)       | n/a                 | 9/77 (paper)                |
| LoCoMo                             | R@10 0.877 (retrieval)                                        | QA 92.0% (AMB)                            | QA 93.0% (Nov 2026) | QA 89.9% (Dec 2025) | QA 92.5% (Apr 2026 managed) |
| LongMemEval-S                      | R@10 0.963 (retrieval)                                        | QA 94.6% (AMB)                            | QA 94.0%            | QA 90.4%            | QA 94.4% (Apr 2026 managed) |
| BEAM 10M                           | Not run                                                       | QA 0.641 (AMB)                            | QA 0.705 (audited)  | QA 0.406 to 0.409   | QA 0.486 (Apr 2026 managed) |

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
