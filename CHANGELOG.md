# Changelog

All notable changes are recorded here. The format follows Keep a Changelog and the project uses semantic versioning.

## [Unreleased]

### Fixed

- MCP treats top-level null optional arguments as omitted for `spiegel_recall`, `spiegel_retain`, `spiegel_brief`, `spiegel_list_skills` and `spiegel_get_skill`. Both `spiegel_get_memory` and `spiegel_get_skill` reject null, boolean, array, whitespace-padded, leading-zero and exponent IDs, accepting only positive integers or decimal digit strings. Required fields on all tools, including `spiegel_report_use`, remain required.
- Calibrated reranking without a dense leg now keeps margin candidates scored at or above `near` instead of dropping them below `accept`.
- External HTTP reranker works under the bundled workerd compatibility settings (`redirect: "manual"`, rejecting 3xx responses without following), enforces an 800 ms total timeout across headers and body, rejects URL userinfo and invalid URLs without crashing routes or cron, cancels oversized bodies over 256 KB, does not inherit Workers AI `@cf/...` model IDs or scales, and validates probability scores are within `[0, 1]`.
- `subjectNames()` caps and normalizes the first line to prevent quadratic regex backtracking, splits CJK clauses at punctuation or particles, and ignores redaction markers.
- `recall.frame` enforces caller lifecycle and `all`/`any`/`none` tag filters and skips adjacent chunks flagged for instruction injection.
- `narrow_any` R1 exact-vs-fuzzy tie-breaking no longer affects free-text queries across distinct names and re-evaluates demoted candidates under non-tag admission rules.
- `abstain: "off"` no longer marks ungrounded `context` items as `grounded: true`, and early abstentions with `fill: true` return `context: []`.

### Added

- Scale-invariant admission gate (`0004_profile.sql`, `sp_memory_stats`, `sp_scope_stats`, `packages/core/src/recall/gate.ts`) using visible-only document frequencies and length-aware chance expectation (`lnChance`).
- Two-tier recall (`fill` returning ungrounded non-floor candidates in `context` with `evidence: "context"`, excluded from `grounded` and `match_confidence`).
- Opt-in response-side adjacent chunk framing (`frame`, `frameTokens`, default 1,200, max 4,000) via a single indexed `recall.frame` query.
- Optional external HTTP reranker port (`SPIEGEL_RERANK_URL`, `SPIEGEL_RERANK_TOKEN`) supporting `{ results }`, `[{ index, score }]` and `{ scores }`, usable without an `AI` binding, with status reported as `EXTERNAL_RERANKER` in `GET /api/settings`.
- CLI flags (`--fill`, `--frame`, `--frame-tokens`) and Dashboard Live recall checkboxes/display for `context` and adjacent `frame` excerpts.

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
- The worker routes requests with Hono and validates REST and MCP input with Zod. `HEAD /api/status` now answers like `GET`, MCP `tools/list` describes argument types, enums and integer bounds, `spiegel_recall` accepts boolean `fill` (matching its published schema) and documents `fill` and `frame`, and `spiegel_recall` accepts only `open` or `named` as `focus`.
- **Upgrade note (two-tier recall)**: `memories` is now stricter across corpus sizes because ungrounded candidates no longer pass fixed-size gates. Hosts that want background context for answer generation should pass `fill: true` (and optionally `frame: true`) and read `context` alongside `memories`.
- `filter.fallback.widen` now also clears `narrow_any` when opted in (default remains off).
- Opening-clause `subjectNames()` and broader inline aliases extract names without polluting explicit `canonicalName` records with body identifiers.
