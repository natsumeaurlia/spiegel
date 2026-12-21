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

| System              | Deployment                                | Write-time LLM               | PrecisionMemBench (77q retrieval)                               | LoCoMo                      | LongMemEval-S               |
| ------------------- | ----------------------------------------- | ---------------------------- | --------------------------------------------------------------- | --------------------------- | --------------------------- |
| Spiegel (main, dev) | Cloudflare Workers + D1 + Workers AI; MIT | Optional (off in benchmarks) | 53/77 text (empty error 0.48; 8/77 at 25k); 53/77 struct (0.04) | R@10 0.877 (retrieval only) | R@10 0.963 (retrieval only) |
| Hindsight           | OSS (MIT) / Cloud; PostgreSQL + pgvector  | Yes                          | 66/77 (0.10.0, `tag_groups`); 9/77 (paper baseline)             | QA 92.0% (AMB)              | QA 94.6% (AMB)              |
| Supermemory         | Managed Cloud API + connectors            | Yes                          | 21/77 (paper baseline)                                          | QA 93.0% (Nov 2026)         | QA 94.0%                    |
| Honcho              | OSS / Cloud memory agent                  | Yes                          | n/a                                                             | QA 89.9% (Dec 2025)         | QA 90.4%                    |
| Mem0                | OSS SDK / Managed Cloud                   | Yes                          | 9/77 (paper baseline)                                           | QA 92.5% (Apr 2026 managed) | QA 94.4% (Apr 2026 managed) |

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
