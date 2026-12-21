# Changelog

All notable changes are recorded here. The format follows Keep a Changelog and the project uses semantic versioning.

## [Unreleased]

### Fixed

- MCP treats top-level null optional arguments as omitted for `spiegel_recall`, `spiegel_retain`, `spiegel_brief`, `spiegel_list_skills` and `spiegel_get_skill`. Both `spiegel_get_memory` and `spiegel_get_skill` reject null IDs. Required fields on all tools, including `spiegel_report_use`, remain required.

### Added

- Cloudflare Worker with D1 storage, Workers AI embeddings and reranking, optional Vectorize, R2 and Agent Memory copies, and scheduled consolidation.
- Hybrid recall: identifier, body, tag, temporal, dense and graph legs, rank fusion, an evidence gate that may return nothing, and explainable results.
- MCP server with recall, retain, brief, memory lookup, usage reports and skills.
- Dashboard with mirror graph, recall, review, dreaming, skills, health and settings pages.
- CLI for retain, recall, brief, health, sync and guided deployment.
- Tasklog plugin with in-process SDK, service binding and remote MCP modes.
- Client templates in `AI_Instructions/` and documentation for deployment, security, Tasklog integration and benchmarks.

### Changed

- Names are taken from heading and field lines (`Canonical:`, `Aliases:`, `Also known as:`, `AKA:`) instead of every identifier in the body.
- A memory becomes historical only when its text states a status such as superseded, deprecated or replaced by.
- Dates, Unix times, hashes, integer limits and digits inside long identifiers no longer hold a memory for privacy review. Account-like numbers still do.
- When reranking runs, candidates admitted only by dense, joint or graph evidence must have a reranker logit within the calibrated margin of the best one.
- A query that is a single exact identifier returns the memories that contain it, even in a small corpus.
- A hard time window that matches nothing is retried as a ranking hint.
- Reranked results are ordered by a calibrated probability of relevance mixed with the fused score, instead of a rank-percentile multiplier.
- Once a question has an admitted answer, reranked candidates within the calibrated band of the best logit are admitted too.
- When no dense hit stands out, the top dense hits also seed the graph walk.
- Every chunk of a source stays a candidate before reranking; the per-source cap (`select.perSource`) is removed.
- Automatic reranking also runs when a candidate is admitted only by dense, joint or graph evidence.
- The worker routes requests with Hono and validates REST and MCP input with Zod. `HEAD /api/status` now answers like `GET`, MCP `tools/list` describes argument types, enums and integer bounds, and `spiegel_recall` accepts only `open` or `named` as `focus`.
