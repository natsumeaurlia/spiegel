# Spiegel architecture

## D1 storage

D1 holds the authoritative memory, revisions, sources and scope keys. A batch either records the new revision and its derived indexes or rolls back. The SQLite adapter uses savepoints for equivalent local behavior. Migrations are additive and idempotent.

## Full-text retrieval

FTS5 keeps identifiers separate from prose. The identifier index preserves spelling, repeats canonical forms and folds aliases. Body terms include Latin words, conservative stems and CJK bigrams. SQLite ranks matches with BM25. The optional vocabulary table supplies document frequencies.

## Graph retrieval

The bipartite graph joins memories to entities. Indexed lookups fetch mentions and typed connections in two statements. Personalized PageRank distributes restart mass over seed memories and matched entities. Common entities receive less weight. The graph inspector displays the authorized neighborhood.

## Hybrid ranking

The ranking stage combines reciprocal rank fusion and normalized scores across identifier, body, tag, temporal, dense and bipartite-graph legs. Scope and per-memory statistics (`sp_scope_stats`, `sp_memory_stats`, migration `0004_profile`) supply length-aware chance expectation (`lnChance`) over independent matched units, with visible-only document frequencies (`recall.profile`, df cap 2,000, row limit 60,000).

The evidence gate separates strict admission from background context:

- `memories` keeps only admitted candidates: identity tags (`R1`, with non-destructive exact-vs-fuzzy tie-breaking inside `narrow_any` that re-evaluates demoted items under non-tag rules), chance-expectation or full-coverage lexical hits (`R2`), dense outliers (`R3`), margin or joint hits (`R4`), graph rescues (`R5`), and calibrated reranker admissions (`R6`).
- Opt-in `fill` returns non-admitted, non-floor candidates in a separate `context` tier (`evidence: "context"`), excluded from `grounded` and `match_confidence`.
- Opt-in `frame` (`frameTokens`, default 1,200, max 4,000) attaches adjacent visible clean/redacted non-dream/non-digest chunks in the same scope and source through a single indexed `recall.frame` query, inheriting caller lifecycle and `all`/`any`/`none` filters and skipping already-emitted or injection-flagged chunks.
- `abstain: "off"` returns ungrounded rows with `evidence: "context"` without marking `grounded: true`.

When the reranker runs (either Workers AI `@cf/baai/bge-reranker-base` or an optional external endpoint via `SPIEGEL_RERANK_URL`), each candidate's score becomes `(1 - w) * fused / max(fused) + w * P`, with `w = rerank.weight` (0.7). `P` is the calibrated probability `1 / (1 + exp((shift - logit) / temp))` from the model's calibration; a candidate the reranker did not read gets the median probability. The gate uses calibrated logits only when the model has a calibration and declares `logit` or `probability` (probabilities outside `[0, 1]` mark `degraded.rerank`). Without a dense leg, calibrated reranking still keeps margin candidates read at `near` or above. Otherwise the reranker only reorders. An empty result is valid. Recall can return the scores, cutoffs and selected windows for inspection.

## Query time

A reference time anchors relative dates. A record can separately describe the date of an event, the time it was mentioned and its validity interval. Historical questions can include earlier decisions. An explicit as-of query tests the validity interval.

## Nightly review

Nightly consolidation proposes links, summaries, project cards and follow-up tasks. When Workers AI is enabled, the relation judge (`d.decider ?? d.generator`, up to 4 pairs per nightly run) uses a strict fixed-object JSON schema returning `relation` (`extends`, `contradicts`, `duplicates`, `updates` or `none`), `confidence` and a concise `evidence` note; pairs classified as `none` are recorded in `sp_pair_reads` without adding noise edges. A card pins its supporting revisions. Updating or removing a member invalidates the card. Reviewers can accept or dismiss proposed work. The queue reconciles interrupted acceptance with the proposal sink.

## Structured decisions

Spiegel provides a Cloudflare-native structured decision engine (`packages/core/src/decisions.ts`) backed by `SPIEGEL_DECISION_MODEL` (default `@cf/google/gemma-4-26b-a4b-it` with `enable_thinking: false` and strict fixed-object JSON schemas, ~1 neuron per short decision on Workers AI):

- `POST /api/decide`: typed `boolean`, `choice` and clamped `score` evaluation over scrubbed trajectories with verbatim evidence snippets.
- `POST /api/audit-trajectory` (MCP `spiegel_audit_trajectory`): online evaluation of recalled visible memories against a trajectory for grounding, rule violations and prompt injection (combined with deterministic regex checks), with optional visibility-checked `used` recording.
- `POST /api/distill` (MCP `spiegel_distill`): Stage-1 deterministic EN/JA/ZH salience scoring (`salienceScore`) over session windows followed by Stage-2 Workers AI extraction. Held windows are skipped before any outbound call, duplicates are collapsed, and persisted items always enter `status: "proposed"` through the full privacy and injection gates.

## Optional copies

Vectorize, R2 and Agent Memory hold disposable copies. The queue stages a deletion before a remote write. It publishes the reference in D1 only if consent, scope generation and revision still match. Revocation invalidates existing references and schedules cleanup.

## Access boundaries

The Worker verifies the credential and builds a principal. The visibility predicate applies the host policy, all source restrictions, suspension and expiry. Search rechecks candidate IDs against D1 before returning content. Restricted links receive no memories.

## Briefing

The briefing starts with stable rules, denials and decisions in an explicit trust boundary. Recent observations and topic results follow the stable prefix. The response includes a prefix hash and epoch for prompt caching.
