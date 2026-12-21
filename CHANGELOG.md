# Changelog

All notable changes are recorded here. The format follows Keep a Changelog and the project uses semantic versioning.

## [Unreleased]

### Added (v3)

- Retrieval: a zero-LLM IMPRINT leg that ranks memories by rare, source-specific query units without a length penalty; leg-protected candidate and reranker pools (`interleave`); within-source drilldown of the best three sources (`recall.drilldown`, opt out with `drilldown: false`); context headers stored in `sp_memory_context` and indexed and embedded with the chunk while the body stays verbatim; `maxTokens` with `spanPreserve`; `includeProfile` (picking the latest valid `card:profile` and `card:timeline` independently as ungrounded context, matched via normalized tags across casing); and semantic neighbour edges (`related`, `origin='semantic_knn'`, version-pinned) written when the text copy queue syncs a memory's vector (immediate multimodal image sync commits the same vector ID without running the text-queue kNN pass).
- Learning: opt-in atomic fact extraction at write time (`extractFacts: true` or `extract.enabled`), storing `origin='ai'` facts that inherit their parent's sources and pin its version, with `derived_from` edges; nightly `card:profile` and `card:timeline` cards partitioned by internal flag/visibility and pinned to their members.
- `reflect` (`POST /api/reflect`, MCP `spiegel_reflect`, `spiegel reflect`, a Dashboard checkbox): a two-step recall charged to the `search` daily budget that checks principal suspension before Pass 1, skips planner/synthesizer LLM calls on held or injected questions (after Pass 1 recall), atomically verifies candidates and consent with `search` budget reservation, plans follow-up queries for missing aspects, invalidates and discards the entire planner (`missing_aspects`, `follow_up_queries`) or synthesizer (`synthesis`) output if any sent record or consent generation changes mid-call, clips synthesis safely before citation validation, and synthesizes a cited answer only when at least one non-card grounded record survives (with normalized `card:profile`/`card:timeline` matching).
- Images: `POST /api/retain/media`, `GET /api/memories/:id/media`, `GET /api/media/:id`, `spiegel retain --image` and Dashboard upload. PNG, JPEG, WebP and GIF only, checked by leading bytes; full un-truncated body/OCR/caption/entities/tags/preview privacy and injection inspection before storage truncation; atomic `held` + `sp_media_assets` write; pinned `(version, scope_generation, scope_key)` and pre-upload/post-read D1 consent/visibility rechecks; combined image and text embeddings; bytes in R2 when it is bound and allowed.
- Sessions (`api.sessions`): idempotent turn append (persisted across `dropSavedTurns` via `sp_session_seen`), numeric metadata and ID privacy checks, BM25 search without model calls (searching across readable scopes when `scope` is omitted), search-only sessions, atomic incremental flushes into proposed memories (`retain`, `flushed_seq`/`sp_session_progress`, and `dropSavedTurns` in one D1 batch guarded by `sp_sessions.id`-scoped `idempotencyKey`, active owner, session state and flush lease; 500-turn / 16,000-character multi-turn grouping cap with `sp_session_progress` for longer single turns) after ten turn ends or ten idle minutes with tool output kept out of memory text, `fixed` or task-aware `scan` chunking, and retention.
- Sessions in the Worker: `GET /api/sessions`, `POST /api/sessions/search`, `GET`, `DELETE`, `POST …/append` and `POST …/flush` on `/api/sessions/:sessionId`; MCP `spiegel_list_sessions`, `spiegel_search_sessions`, `spiegel_get_session` and `spiegel_append_session`, whose flushes are always proposals and whose schemas enforce `messages` 1–100 and unified 1,024-character query limits across MCP and core (`recall`, `reflect`, `search_sessions`, non-whitespace for `search_sessions`); `spiegel sessions list|get|search|append|flush`, which checks session IDs locally for e-mail/phone patterns while the server enforces the full private-term dictionary with `409 PRIVACY_HOLD`; and a dashboard Sessions tab with turn view, search (clearing stale hits on query change or error) and flush.
- Free tier: `SPIEGEL_TIER=free` applies `freePreset()` (`runtime` and `vector` limits, including `extractLimit: 2` with batched fact writes and D1 budget deferral leaving pending queue rows untouched without burning attempts or leaking locks, idle session flush `1`, `sweepLimit: 100`, `d1Budget` call guard of `44` Free / `400` Paid, and tail `nightlyInCron` when `done === 0` and > 2 s remain with `limit + 1` cursor wrap), `SPIEGEL_EMBEDDING_DIMS` (128, 256, 512 or 768) applies `mrlSlice` (L2-renormalizing reduced prefixes when `dims < vec.length`, preserving input values at full dims, and rejecting all-zero or non-finite vectors in both cases), and `spiegel deploy --free` creates a 256-dimension `<name>-memories-256` index and leaves R2 out unless `--with r2` is given.
- Cost controls: `runtime.queueLimit`, `extractLimit`, `sweepLimit`, `nightlyScopes` and `nightlyInCron`; `vector.skipExtractedParent`, `purgeInactive`, `lazyDense` and `partitionMode: "coarse"`; fact extraction skipped by `shouldExtractFacts` for records that are already one fact (under 140 chars or 50 chars for CJK, no sentence break, no non-date `contextHeader`, no EN/JA/ZH pronoun or relative date) and packed up to four records (two on Free) of one source and audience per call (`extractAtomicFactsBatch`); the dense leg skipped for scopes without vectors (`recall.vector_scopes`).
- Image previews of at most 32 KB (`thumbnailBase64`) stored in `sp_media_thumbs` and served by `GET /api/media/:id` when there is no R2 copy. The dashboard keeps GIFs unchanged and scales other images > 1,024 pixels on the long edge (or > 5 MB) to WebP when supported and smaller, falling back to JPEG on a white background (or keeping the original if not smaller).
- Migrations `0005_v3.sql`, `0006_sessions.sql`, `0007_efficiency.sql` and `0008_sessions_hardening.sql` (split out from `0007` to add `sp_session_seen` with backfill of existing un-dropped turns and `sp_session_progress`).
- Opt-in auto-approval (`auto_approve_agent_writes` in Settings / `PATCH /api/settings`, stored in `sp_settings.config_json` without rotating consent, environment default `SPIEGEL_AUTO_APPROVE_AGENT_WRITES`, default `false`) for clean or redacted MCP `spiegel_retain`/`spiegel_append_session`, agent `retain`, session flushes and `distill`, while keeping prompt injection, privacy `held`, derived records, explicit `status: "proposed"` and unauthorized/suspended callers blocked.

### Changed (v3)

- `limit` and integer `fill` accept up to 50 (was 20), and MCP `spiegel_recall` publishes `limit` 1–50 and `maxTokens` 500–32,000.
- With drilldown on and `dedupe: "none"`, up to 16 chunks of one source reach the reranker (`rerank.drilldown.perSource`) instead of 8 (`select.perSource`).
- The five-minute cron also runs queued fact extraction, flushes idle sessions and deletes expired session turns. Its queue and sweep sizes come from `runtime` (15 items and 200 rows by default, 4 and 100 on the free tier).
- IMPRINT counts query units with `recall.profile_df` and scores memories inside D1 with `recall.imprint` (`WITH r AS MATERIALIZED` and full lifecycle filtering), returning one row per unit plus the best 50 memories instead of one row per match; see `docs/architecture.md`.
- The reranker reads up to 1,800 characters of the ten best candidates and up to 600 of the rest within `rerank.tokens` (27,000).
- A spent daily AI budget defers both fact extraction and copy syncs to just after the next UTC midnight without using up a retry or staging phantom deletes.
- Nightly consolidation no longer reads extracted facts (`origin='ai'`) as members.
- Image form parts reach the core library as raw bytes, and base64 uses the runtime's native codec when it has one; the core library still checks the leading bytes of every image.
- `scripts/sql-limits.ts` runs full-registry Miniflare D1 `EXPLAIN QUERY PLAN` scan checking over every captured SQL statement shape.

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
- Every chunk of a source stays a candidate through fusion. The per-source cap (`select.perSource`, 8) still applies after fusion: at most that many chunks of one source go on to reranking and the evidence gate, or `rerank.drilldown.perSource` (16) with drilldown on and `dedupe: "none"`.
- Automatic reranking also runs when a candidate is admitted only by dense, joint or graph evidence.
- The worker routes requests with Hono and validates REST and MCP input with Zod. `HEAD /api/status` now answers like `GET`, MCP `tools/list` describes argument types, enums and integer bounds, `spiegel_recall` accepts boolean `fill` (matching its published schema) and documents `fill` and `frame`, and `spiegel_recall` accepts only `open` or `named` as `focus`.
- **Upgrade note (two-tier recall)**: `memories` is now stricter across corpus sizes because ungrounded candidates no longer pass fixed-size gates. Hosts that want background context for answer generation should pass `fill: true` (and optionally `frame: true`) and read `context` alongside `memories`.
- `filter.fallback.widen` now also clears `narrow_any` when opted in (default remains off).
- Opening-clause `subjectNames()` and broader inline aliases extract names without polluting explicit `canonicalName` records with body identifiers.
