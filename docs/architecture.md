# Spiegel architecture

## D1 storage

D1 holds the authoritative memory, revisions, sources and scope keys. A batch either records the new revision and its derived indexes or rolls back. The SQLite adapter uses savepoints for equivalent local behavior. Migrations are additive and idempotent: `0005_v3.sql` adds context headers, the source-sequence index and image assets, `0006_sessions.sql` adds the sessions tables, and `0007_efficiency.sql` adds image thumbnails (`sp_media_thumbs`), two partial indexes on memories that hold a vector, and the `sp_media_thumbs_stale`, `sp_fact_vector_dropped`, `sp_fact_vector_deleted`, `sp_digest_member_lifecycle` and `sp_principal_suspended_media` triggers.

## Full-text retrieval

FTS5 keeps identifiers separate from prose. The identifier index preserves spelling, repeats canonical forms and folds aliases. Body terms include Latin words, conservative stems and CJK bigrams. SQLite ranks matches with BM25. The optional vocabulary table supplies document frequencies.

## Context headers

Every write gets a short header that places it in its document, built without a model call: the title, the first Markdown heading or party line (`Between … and …`, `以下「甲」…以下「乙」`), the source file name without its extension, and the mention date, at most 320 characters. A body split with `chunk: "auto"` gives each chunk the document header plus the nearest heading above where the chunk starts. A caller can pass its own `contextHeader`.

The header goes through the same privacy scrub and injection check as the body. A held or injected header is dropped, and a held memory gets none. It is stored in `sp_memory_context`, never in `sp_memories.body`, so the body stays verbatim. Header parts the body lacks (dates excepted) are added to the identifier and body tokens, the header is prepended to the text sent to the embedder and quoted to fact extraction, and memory views return it as `context_header`.

## Graph retrieval

The bipartite graph joins memories to entities. Indexed lookups fetch mentions and typed connections in two statements. Personalized PageRank distributes restart mass over seed memories and matched entities. Common entities receive less weight. The walk follows accepted edges whose pinned versions still match, including the semantic neighbours below. The graph inspector displays the authorized neighborhood.

### Semantic neighbours

When the copy queue writes a memory's vector, it asks Vectorize for the `knn.topK` nearest vectors in the same partition (default 6, at most 12) and keeps those scoring at least `knn.minScore` (0.78). Each pair becomes an accepted `related` edge with `origin='semantic_knn'`, stored from the lower id and pinning both versions, only when both memories are approved, clean or redacted, in the same scope with the same internal flag, and neither is a digest or dream card. An edit deletes the memory's stale pairs and the next sync links it again. With `coarse` partitions the nearest vectors can belong to other scopes; they are not linked, so a memory may get fewer links. `knn.enabled: false` in the configuration stops linking.

## Hybrid ranking

The ranking stage combines reciprocal rank fusion and normalized scores across identifier, body, tag, temporal, dense, IMPRINT, Agent Memory and bipartite-graph legs. Scope and per-memory statistics (`sp_scope_stats`, `sp_memory_stats`, migration `0004_profile`) supply length-aware chance expectation (`lnChance`) over independent matched units, with visible-only document frequencies (`recall.profile_df`, df cap 2,000, at most 60,000 matches read).

### IMPRINT leg

IMPRINT (`recall/imprint.ts`) ranks memories by the rare query units they contain, with no model call and no length penalty. When scope statistics are available, `recall.profile_df` counts, for each query unit found in at most 2,000 documents, the visible memories and sources that hold it, reading at most 60,000 matches. It is its own D1 round trip, run while the query is embedded. The Worker turns the counts into weights: a unit weighs its IDF times its source specificity, `idf * (1 + spec) / 2`, where `spec = 1 - ln(1 + sources with the unit) / ln(1 + sources in scope)`, so a unit confined to a few sources outweighs one spread across many. `recall.imprint` then scores inside D1 using `WITH r AS MATERIALIZED` (avoiding double evaluation of the FTS and visibility join) and the full lifecycle `where` filter: a memory gets the sum of its matched unit weights plus `0.15 * avg weight` for each query unit that only other chunks of its source contain, and only the best `gate.listK` (50) memories leave the database. The leg is skipped when a tag filter, an as-of time or a hard time window applies, or when the counts add up to 60,000, since they may be short; the gate then uses vocabulary frequencies too. Its fusion weights are `rrf.w.imprint` 0.9 and `fusion.a.imprint` 0.15.

Earlier builds read one row per match (`recall.profile`) and aggregated the rows in the Worker. Before adding `MATERIALIZED`, Miniflare D1 with a synthetic scope of 200 sources and a five-unit query read 129,328 rows (`meta.rows_read`) for 7,500 matches across `recall.profile_df` and `recall.imprint` while returning 55 rows, versus 30,006 read and 7,500 returned for the old single query; `WITH r AS MATERIALIZED` removes the duplicate CTE evaluation inside `recall.imprint`. The tradeoff remains D1 rows read (which the Free plan meters) and one more round trip, against transferring and aggregating every match in the Worker.

### Dense leg

The dense leg searches only scopes that hold an approved memory with a vector (`recall.vector_scopes`, in the first batch), so a scope without vectors costs neither an embedding nor a Vectorize query. It reads at most `select.partitions` (4) partitions and sets `degraded.dense_partitions` when more would be needed. A partition is a scope key; with `vector.partitionMode: "coarse"`, public scopes share one partition and internal scopes another, and the leg's D1 join and `recall.recheck` still apply every visibility rule before content is returned. Vectors of other scopes then count against the 50 nearest a partition returns, so a scope can get fewer dense hits.

With `vector.lazyDense`, a recall without a time window, history intent, `asOf` or negation cues, and with a `focus` other than `open`, runs the lexical legs first. It skips the embedding and dense budget reservation when scope statistics show a lexical single winner (`lnE` ≤ −8, at least 90% query-weight coverage, leading the next match by at least 3). Otherwise it reserves the dense budget and runs the dense leg as one more round trip.

### Leg-protected pools

With `interleave` on (default `{ enabled: true, perLeg: 2 }`), the candidate pool (`select.pool`, 60) and the reranker window (`rerank.max`, 40) always keep the top two hits of each active identifier, dense, IMPRINT, graph, tag and strict-body leg, then fill the rest in fused order. A leg that finds the answer alone is not crowded out by candidates that several weaker legs agree on.

### Within-source drilldown

After fusion, one D1 batch rechecks the pool against the visibility predicate (`recall.recheck`), reads companion edges and, unless the request sets `drilldown: false`, runs `recall.drilldown`: up to `rerank.drilldown.maxExtra` (24) other visible chunks within `±32` sequence numbers of the matched anchors in the filtered `topSources` (3) best-ranked sources, ordered by how many query units they contain and then by distance from the matched chunk. These chunks can reach the reranker even when no leg found them. With drilldown on and `dedupe: "none"`, the per-source cap on reranker candidates rises from `select.perSource` (8) to `rerank.drilldown.perSource` (16).

### Evidence gate

The evidence gate separates strict admission from background context:

- `memories` keeps only admitted candidates: identity tags (`R1`, with non-destructive exact-vs-fuzzy tie-breaking inside `narrow_any` that re-evaluates demoted items under non-tag rules), chance-expectation or full-coverage lexical hits (`R2`), dense outliers (`R3`), margin or joint hits (`R4`), graph rescues (`R5`), and calibrated reranker admissions (`R6`).
- Opt-in `fill` (`true` for up to `limit`, or a count from 1 to 50) returns non-admitted, non-floor candidates in a separate `context` tier (`evidence: "context"`), excluded from `grounded` and `match_confidence`.
- Opt-in `frame` (`frameTokens`, default 1,200, max 4,000) attaches adjacent visible clean/redacted non-dream/non-digest chunks in the same scope and source through a single indexed `recall.frame` query, inheriting caller lifecycle and `all`/`any`/`none` filters and skipping already-emitted or injection-flagged chunks.
- `abstain: "off"` returns ungrounded rows with `evidence: "context"` without marking `grounded: true`.

`limit` defaults to 8 and accepts 1 to 50. `maxTokens` (clamped to 200–32,000) caps the estimated tokens (characters / 4) of the memories, open questions, supporting excerpts and context returned. An item that does not fit is left out whole; the first admitted memory is always kept. With `spanPreserve: false`, the last item that would overflow is cut to a query-centered excerpt instead, if at least 200 characters remain. `includeProfile: true` adds up to two current `card:profile` and `card:timeline` cards from the requested scopes with `evidence: "context"` and `match_legs: ["profile"]`. A card never grounds an answer: it joins `memories` only when something else was admitted, and otherwise `context`, which exists only with `fill`.

When the reranker runs (either Workers AI `@cf/baai/bge-reranker-base` or an optional external endpoint via `SPIEGEL_RERANK_URL`), each candidate's score becomes `(1 - w) * fused / max(fused) + w * P`, with `w = rerank.weight` (0.7). `P` is the calibrated probability `1 / (1 + exp((shift - logit) / temp))` from the model's calibration; a candidate the reranker did not read gets the median probability. The ten best candidates are sent with excerpts of up to `rerank.excerptChars` (1,800) characters and the rest with up to 600, within `rerank.tokens` (27,000). The gate uses calibrated logits only when the model has a calibration and declares `logit` or `probability` (probabilities outside `[0, 1]` mark `degraded.rerank`). Without a dense leg, calibrated reranking still keeps margin candidates read at `near` or above. Otherwise the reranker only reorders. An empty result is valid. Recall can return the scores, cutoffs and selected windows for inspection.

## Reflect

`reflect` (`recall/reflect.ts`) answers questions that need several lookups. The first pass is an ordinary recall with `fill`, `drilldown`, `dedupe: "none"`, `includeProfile` (default `true`), `limit` (default 20, at most 50) and `maxTokens` (default 8,000, 500–32,000). When Workers AI is enabled with consent and the question is not held, the decision model (`SPIEGEL_DECISION_MODEL`) reads the scrubbed first-pass records (300 characters each, skipping held and injection-flagged ones) and returns whether they suffice, the missing aspects and up to `maxSubqueries` (default 2, at most 3) new queries of under 256 characters. Each follow-up runs as a recall with the same options and only the query swapped. The passes are merged by best score per memory and packed within `maxTokens`.

`synthesize: true` asks for a short answer citing `[m<id>]` records. It runs only when a pass was grounded; an answer that cites nothing or cites a record that was not sent is dropped. Without AI, reflect returns the first pass with `degraded.reflect: true`. The result carries `subqueries`, `missing_aspects`, `synthesis`, `grounded`, `abstained`, `match_confidence` and `degraded`.

## Atomic facts

Fact extraction (`extract.ts`) is off by default. A write opts in with `extractFacts: true`, and all writes do when `extract.enabled` is set in the configuration. Configuration keys such as `extract`, `knn`, `profiles`, `runtime` and `vector` are read from `sp_settings.config_json` or from the core `config` of a host that embeds Spiegel; the Settings API does not change them yet. An approved, non-held write then queues an `extract_facts` task, which the five-minute cron runs when Workers AI is enabled with consent. Facts, digests and dream cards are never extracted from, and `sp_memory_state.extracted_version` keeps a version from being extracted twice.

`shouldExtractFacts` skips the model for a record that is already one fact: under 140 characters, with no sentence break followed by more text, no pronoun (English, Japanese or Chinese) and no relative date such as `yesterday` or `先週`. Such a record is marked extracted without a call. The queue packs up to four pending tasks that share a scope, a source reference and the same source visibility keys, at most 6,000 characters together, into one call (`extractAtomicFactsBatch`); a record without a source reference goes alone. Each run makes at most `runtime.extractLimit` calls. When the daily budget is spent, the tasks wait until 60 seconds after the next UTC midnight without using an attempt; any other failure retries with backoff and counts one.

The generation model (`SPIEGEL_GENERATION_MODEL`) splits each scrubbed record, with its context header and mention date, into at most `extract.maxFacts` facts (default 12, at most 24) of 15 to 40 words. Pronouns become names, relative dates become ISO dates, and negative or contradictory statements stay separate facts. Each fact is scrubbed again; a fact with any held part is skipped, and one that trips the injection rules is stored as a proposal.

A fact is a memory with `origin='ai'` in its parent's scope with the parent's internal flag, owner, source reference, lifecycle and validity. It copies every `sp_memory_sources` row of the parent, keeping their `visibility_key`, adds a `memory` source pointing to the parent, pins the parent version in `sp_digest_members` and gets an accepted `derived_from` edge to it. Revising, revoking, moving or deleting the parent turns its facts back into proposals in the same statement (the digest triggers of `0001_init.sql`), and the five-minute sweep deletes them. A source change, restriction or deletion reaches facts through their copied sources.

## Nightly review

Nightly consolidation proposes links, summaries, project cards, profile and timeline cards and follow-up tasks. It reads a scope's members without digests, dream cards and extracted facts (`origin='ai'`), so it works from the records themselves and not their restatements. When Workers AI is enabled, the relation judge (`d.decider ?? d.generator`, up to 4 pairs per nightly run) uses a strict fixed-object JSON schema returning `relation` (`extends`, `contradicts`, `duplicates`, `updates` or `none`), `confidence` and a concise `evidence` note; pairs classified as `none` are recorded in `sp_pair_reads` without adding noise edges. A card pins its supporting revisions. Updating or removing a member invalidates the card. Reviewers can accept or dismiss proposed work. The queue reconciles interrupted acceptance with the proposal sink.

Profile and timeline cards (`profiles.ts`) summarise up to `profiles.maxMembers` (default 20, at most 40) approved, non-held members of a scope. The generation model lists preferences, key traits, active constraints, ideas already tried or rejected, and a dated timeline; without a model, the cards group the members by kind and date with `[m<id> v<version>]` markers. Both are proposed `card` memories tagged `card:profile` and `card:timeline`, pinned to their member versions like digests. A card is written again only when its pinned member set changes, and a dismissed card does not return for the same members. `profiles.enabled: false` in the configuration skips them.

## Images

`POST /api/retain/media` stores a memory with one to four images, sent as base64 JSON (`media: [{ dataBase64, mimeType, thumbnailBase64?, pageNumber?, width?, height? }]`) or as a form with a `payload` JSON field and `image` or `file` parts. The Worker passes form parts to the core library as raw `bytes` instead of base64, and base64 is encoded and decoded with the runtime's native codec when it has one. Only PNG, JPEG, WebP and GIF of at most 5 MB are accepted, the core library checks on both paths that the leading bytes match the declared type, and the request body is limited to 8 MiB. URLs are never fetched. Before an upload, the dashboard draws an image longer than 1,024 pixels on its long edge onto a `<canvas>` at that size and encodes it as WebP at quality 0.85 (JPEG on a white background where the browser cannot encode WebP), keeping the original when the result is not smaller; GIFs are sent unchanged.

The vision model (`SPIEGEL_VISION_MODEL`, default `@cf/google/gemma-4-26b-a4b-it`) returns a caption, verbatim OCR text, entities and topic tags through a strict JSON schema. Each image reserves 1,500 tokens of the daily budget and runs only with Workers AI enabled and consent. If it is unavailable, the memory is still stored and the response sets `degraded_vision`. The memory body is the given text followed by `[Image caption]` and `[Image OCR]` sections (or `[Image attachment]`), stored without chunking; clean entities and topics become `entity:` and `image:` tags.

Each image gets an `sp_media_assets` row with its scrubbed caption and OCR text, SHA-256, size, optional dimensions and page number, an R2 key `media/<partition>/<sha256>-<memory>-<index>` and a status (`pending`, `synced`, `deleted`). R2 is optional. The bytes are uploaded only when the memory is approved and not held, external processing and copies are enabled, and the `R2` binding exists; otherwise the asset stays `pending`, no bytes are kept, and the caption and OCR text remain searchable in the memory.

A caller can also send a preview of at most 32 KB (`thumbnailBase64`, or `thumbnailBytes` from a host that embeds the core library) in a raster format, checked by its leading bytes. When Vision is enabled with consent, previews are also inspected, scrubbed and checked for prompt injection (dropped if held or Vision fails, and forcing `proposed` on injection). It is stored in `sp_media_thumbs` when the memory is approved and not held, its owner is active and external processing is allowed, with or without R2, and `GET /api/media/:id` serves it when no R2 copy exists. The CLI and the dashboard send no preview, and form parts cannot carry one. Bytes and previews are stored only while the write is handled: an image memory approved later from review, or edited afterwards, keeps its text but no stored image.

With Vectorize and vector copies enabled, the first image and the memory text are embedded together by the multimodal embedding model (`SPIEGEL_EMBEDDING_MODEL`, default `@cf/google/embeddinggemma-2`) under the vector ID the text sync uses, cut to the configured dimensions like text vectors; a failure sets `degraded_embed`. `GET /api/memories/:id/media` lists a memory's assets and `GET /api/media/:id` returns the stored bytes or the preview. The dashboard shows an image only for a `synced` asset.

## Sessions

`api.sessions` (`session-store.ts`, migration `0006_sessions.sql`) keeps raw agent turns apart from memories. The Worker exposes it under `/api/sessions`, as four MCP tools, as `spiegel sessions` in the CLI and as the dashboard's Sessions tab (see `deployment.md`).

- `sp_sessions` holds one row per scope and session ID with its settings and counters, `sp_session_turns` one row per message, and `sp_session_turns_fts` the content and tool tokens of non-held turns.
- `append` takes 1 to 100 messages (`user`, `assistant`, `system`, `tool`, `developer`) with a client message ID each. A repeated ID is skipped, so retries are idempotent, and sequence numbers come from the row the batch advances. Every field is scrubbed; a message with any held field is stored as held, with its tool calls blanked, and never indexed.
- Settings apply when the session is created: `document` (default `true`), `indexToolOutput` (`true`), `dropSavedTurns` (`false`), `retentionDays` (7; 0 keeps turns), `chunking` (`fixed` or `scan`), `title` and `metadata`.
- `search` ranks turns with BM25 and no model call, filtered by session, role and time, and returns up to 50 hits (default 20) with up to five neighbouring turns each (default 1). `list` and `get` page through sessions and turns.
- Flushing turns them into memories with source `session:<id>`. Each turn renders as `role: content`; a tool call becomes one line, `[tool: name target]`, and tool results never enter memory text. `fixed` chunking splits at speaker changes into about 1,200 characters; `scan` starts a new chunk at a 30-minute pause, a user turn that opens a new task, or 4,000 characters. One flush reads at most 500 turns and 16,000 characters.
- An append flushes once ten `turnEnd` appends are pending, as the appending principal. The five-minute cron flushes sessions idle for ten minutes, 20 per run. `document: false` keeps a session search-only: it flushes only on an explicit forced flush. `dropSavedTurns` deletes flushed turns, and the cron deletes expired turns 200 at a time.
- Every session flush (REST append/flush, CLI, dashboard Flush button, MCP `spiegel_append_session` and the idle cron flush) writes `status: "proposed"`, so agent-appended turns are never silently promoted to approved memories when an owner flushes a shared session. Expired turns (`expires_at <= now`) are filtered immediately on `get`, `search`, context and flush.

## Structured decisions

Spiegel provides a Cloudflare-native structured decision engine (`packages/core/src/decisions.ts`) backed by `SPIEGEL_DECISION_MODEL` (default `@cf/google/gemma-4-26b-a4b-it` with `enable_thinking: false` and strict fixed-object JSON schemas, ~1 neuron per short decision on Workers AI):

- `POST /api/decide`: typed `boolean`, `choice` and clamped `score` evaluation over scrubbed trajectories with verbatim evidence snippets.
- `POST /api/audit-trajectory` (MCP `spiegel_audit_trajectory`): online evaluation of recalled visible memories against a trajectory for grounding, rule violations and prompt injection (combined with deterministic regex checks), with optional visibility-checked `used` recording.
- `POST /api/distill` (MCP `spiegel_distill`): Stage-1 deterministic EN/JA/ZH salience scoring (`salienceScore`) over session windows followed by Stage-2 Workers AI extraction. Held windows are skipped before any outbound call, duplicates are collapsed, and persisted items always enter `status: "proposed"` through the full privacy and injection gates.

## Optional copies

Vectorize, R2 and Agent Memory hold disposable copies, and R2 also holds the bytes of retained images. The queue stages a deletion before a remote write. It publishes the reference in D1 only if consent, scope generation and revision still match. Revocation invalidates existing references and schedules cleanup.

Two `vector` settings keep fewer vectors; the rows and their full-text entries stay. With `skipExtractedParent`, a memory gives up its vector when its current version is fully extracted, it has no image, and an approved fact derived from that version has a vector. The check runs when the memory syncs and again after each of its facts syncs. With `purgeInactive`, superseded and historical memories give up their vectors, up to `runtime.queueLimit` per cron run. A vector removed this way is deleted from Vectorize through the staged deletion of `sp_copies_replaced`.

When a fact loses its vector (updated or deleted), `sp_fact_vector_dropped` or `sp_fact_vector_deleted` queues its vectorless approved non-inactive parent for a sync when external processing and vector copies are enabled and the owner is active. If no approved fact of the parent's version holds a vector when that sync runs, the parent is embedded again.

## Runtime limits and the free preset

`runtime` bounds each five-minute cron run: `queueLimit` queue items (default 15), `extractLimit` fact extraction calls (5) and `sweepLimit` digests and proposals read by the sweep (200). With `nightlyInCron`, the queue cron also runs the daily consolidation for `nightlyScopes` scopes when the run has time left. Consolidation runs at most once per UTC day, so the daily trigger then finds it done. `vector` holds `skipExtractedParent`, `purgeInactive`, `lazyDense` (all `false` by default) and `partitionMode` (`scope` by default, or `coarse`).

`freePreset()` sets `runtime` to `{ preset: "free", queueLimit: 4, extractLimit: 2, sweepLimit: 100, nightlyScopes: 1, nightlyInCron: true }` and `vector` to `{ skipExtractedParent: true, purgeInactive: true, lazyDense: true, partitionMode: "coarse" }`. `withPreset(tier, config)` puts a host's own `config` over the preset when the tier is `free`. The Worker does this for `SPIEGEL_TIER=free`. Its `config` is merged over `sp_settings.config_json` one top-level key at a time, so under the free preset a stored `runtime` or `vector` object is replaced as a whole.

Embeddings are cut to `SPIEGEL_EMBEDDING_DIMS` (128, 256, 512 or 768; 256 under the free tier, otherwise 768). Below 768, the Worker keeps the first dimensions of the 768 that Workers AI returns and rescales them to unit length, a Matryoshka prefix. The Vectorize index must have the same number of dimensions.

## Access boundaries

The Worker verifies the credential and builds a principal. The visibility predicate applies the host policy, all source restrictions, suspension and expiry. Search rechecks candidate IDs against D1 before returning content. Restricted links receive no memories.

## Briefing

The briefing starts with stable rules, denials and decisions in an explicit trust boundary. Recent observations and topic results follow the stable prefix. The response includes a prefix hash and epoch for prompt caching.
