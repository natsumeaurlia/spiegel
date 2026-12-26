<p align="center"><img src="assets/spiegel-mirror.svg" alt="Spiegel" width="72" /></p>

# Spiegel

Spiegel is a memory engine for AI agents and people that runs entirely on Cloudflare: D1 for storage and full-text search, Workers AI for embeddings, reranking and generation, optional Vectorize, R2 and Agent Memory copies, and an MCP server for agent clients.

It aims to return the memories that matter and nothing else. Recall combines identifier, body, tag, temporal, dense and graph evidence through a scale-invariant chance gate, verifies weak matches with a cross-encoder when reranking is enabled, and returns an empty result when nothing is supported. On the PrecisionMemBench scale ladder (35 to 25,008 documents, `--rerank on`), empty-gold error stays between 0.08 and 0.16 (2 to 4 of 25 questions; 0.00 in structured mode, measured on v2); remaining retrieval gaps are passages inside long documents, `multi-hop` recall and raw-text structured extraction (`docs/benchmarks.md`).

[日本語の使い方](docs/shared-memory.ja.md) · [Share memory between agents](docs/shared-memory.md) · [Design and research](docs/memory-design.md)

## Share a decision

An agent records a meeting on Tuesday. Someone moves it to Thursday in another session. A third agent can find the current day, check both sources and flag conflicting statements. A person can keep the decision in Markdown or save the question as a live wiki page.

1. [Deploy](docs/deployment.md) and issue a scoped token for each client. For shared use, set `SPIEGEL_PRIVACY=strict` before adding data. The supplied templates use the personal preset.
2. For clients using Hindsight's MCP tool names, set the URL to `https://YOUR-WORKER.example.workers.dev/mcp/space/` and send a Spiegel bearer token. Replace `space` with the desired scope. See the [supported subset and limits](docs/shared-memory.md#compatibility). Native clients can use `/mcp?tools=full`.
3. For access to published notes only, use **Wiki → Connect AI** and choose the wiki-only profile. It generates Codex or Claude Code settings for `/mcp/kb/space/` and a separate scoped key. Add the draft grant to let an agent suggest changes for review.
4. Open **Wiki** to write a page, review links, ask a question or preview an Obsidian folder locally. Choose the notes to import. [Export](docs/shared-memory.md#maintain-pages) writes a fresh Markdown tree.

<details>
<summary>Project wiki with linked notes and sources</summary>

![Example wiki with project decisions, open questions and backlinks](assets/wiki-ja.png)

</details>

## Features

- Hybrid recall with rank fusion, personalized PageRank over entities and a scale-invariant evidence gate (`fill` context tier and `frame` neighbor framing opt-in).
- Conversations recalled by exchange: a hit comes with the request it served and the reply that closed it (`frame: "exchange"`, the default over MCP), and `also` searches the same question in another language or in other terms.
- Memory kinds for rules, denials, decisions, exceptions, facts, preferences, observations and handoffs, with revisions, validity intervals and supersession.
- Briefings for the start of an agent session, separating person-approved rules from learned automatic rules (`sp_commits` / `undo`) with a stable prefix for prompt caching.
- Nightly consolidation that updates grounded profile/timeline cards immediately in `auto` scopes (or proposes links, summaries and cards in opt-in `approve` scopes).
- Cloudflare-native structured decisions (`/api/decide`), online trajectory audits (`/api/audit-trajectory`, MCP `spiegel_audit_trajectory`) and grounding-checked session distillation (`/api/distill`, MCP `spiegel_distill`) powered by Workers AI (`SPIEGEL_DECISION_MODEL`).
- Privacy redaction before storage, embedding or model calls, zero-approval ground+sheet layering (`sp_covers` + `undo`), skill `runnable()` checks, and poisoning checks that route suspicious writes to review.
- Dashboard with a knowledge graph, live recall with gate evidence, Learned automatically / Undo / Lock views, Waiting for a person queue, opt-in approve scopes and settings.
- CLI and a Tasklog plugin (in-process SDK, service binding or remote MCP).

## Benchmarks and comparison

The table below reports earlier frozen runs. For the current shared-memory work, see the [Japanese session audit](docs/benchmarks.md#shared-memory-audits). It counts admitted evidence, optional context, missing answers and coverage of multiple sources separately.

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

The recall-eval and LegalBench-RAG values of Spiegel are round 5 (core hash `4b6f86f2c065`): all official questions, run once after the freeze. The engine before this round scores 64.6%, 71.0%, 75.0% and 38.6% in the same run at its best, so part of the distance to the earlier table comes from the way of measuring. On the questions never used in development round 5 scores 73.2% (168), 90.0% (70), 86.1% (36) and 45.1% (371). Spiegel does not store tool output as memories and searched less text than a system that indexes whole sessions. LegalBench-RAG is without file names for both systems; Hindsight reaches 95.0% with them. The judge that round 6 added is not in these values. On 300 other LegalBench-RAG questions, never used before, it raised R@5 from 37.9% to 55.5% ([`docs/benchmarks.md`](docs/benchmarks.md)).

The other Spiegel values are frozen v2 (`ed0d14a` / freeze `3cbc2a3`, core hash `ec9554734fd6`, zero write-time LLM, local `multilingual-e5-base` and `bge-reranker-base`, `--rerank on`, ~5.2k to 7.3k average context tokens on QA suites, zero empty contexts). QA suites (`LongMemEval S` 435/500, `LoCoMo` 1,393/1,540, `PersonaMem 32K` 456/589 MCQ without judge, `LifeBench EN` 1,401/2,003, `BEAM 100K` 0.5974 / `500K` 0.5538 / `1M` 0.5362 / `10M` 0.4216, and `ATM-Bench QA` 717/1,013) used `gemini-3.8-flash` (answer) and `gemini-3.1-flash-lite` (judge). `SupportBench` (93/114, trap rate 6.1%, conflict 100.0%) used `gemini-3.1-pro-preview` (answer) and `gemini-3.1-flash-lite` (judge) with `pypdfium2` text extraction. Retrieval-only `R@10` (`memories + context`) is `97.7%` all (`97.6%` held-out) on `LongMemEval S` and `92.7%` all (`91.8%` held-out) on `LoCoMo`. `PrecisionMemBench` has no held-out split (`59/77` = `76.6%` text, `ee 0.12`; `55/77` = `71.4%` `structured` zero-LLM, `ee 0.00`; `77/77` = `100.0%` `structured_fields`, `ee 0.04`). `recall-eval` reports frozen v2 full-bank `--frame` scores (default without `--frame`: `52.5%`, `71.0%`, `77.8%`; AMB default chunker without `--frame`: `53.8%`, `63.0%`, `80.6%`). `ATM-Bench` uses the benchmark's processed text records and emails; `ViDoRe V3 (PDF)` uses `pypdfium2` text-layer extraction (8-split mean over 14,514 queries; `ViDoRe V3 (text)` is OCR markdown). `DolphinBench` (requires Hermes and `CLAUDE_CODE_OAUTH_TOKEN`) and full `SDE-Bench` (61 tasks; partial OpenCode `gemini-3-flash-preview` run completed 6/6 solved and 4/6 first-try before hitting the Gemini project monthly spend cap) are not included in the table. Other columns are published AMB / vendor figures from different models and setups. See `docs/benchmarks.md` and `benchmarks/FREEZE.md` for full splits, methodology and sources.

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
- `docs/benchmarks.md`: held-out and development results, methodology and comparison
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
