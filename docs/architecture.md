# Spiegel architecture

## D1 storage

D1 holds the authoritative memory, revisions, sources and scope keys. A batch either records the new revision and its derived indexes or rolls back. The SQLite adapter uses savepoints for equivalent local behavior. Migrations are additive and idempotent.

## Full-text retrieval

FTS5 keeps identifiers separate from prose. The identifier index preserves spelling, repeats canonical forms and folds aliases. Body terms include Latin words, conservative stems and CJK bigrams. SQLite ranks matches with BM25. The optional vocabulary table supplies document frequencies.

## Graph retrieval

The bipartite graph joins memories to entities. Indexed lookups fetch mentions and typed connections in two statements. Personalized PageRank distributes restart mass over seed memories and matched entities. Common entities receive less weight. The graph inspector displays the authorized neighborhood.

## Hybrid ranking

The ranking stage combines reciprocal rank fusion and normalized scores. The evidence gate checks identity, lexical coverage, dense outliers, combined evidence, graph paths and calibrated reranker scores. An empty result is valid. Recall can return the scores, cutoffs and selected windows for inspection.

When the reranker runs, each candidate's score becomes `(1 - w) * fused / max(fused) + w * P`, with `w = rerank.weight` (0.7). `P` is the calibrated probability `1 / (1 + exp((shift - logit) / temp))` from the model's calibration; a candidate the reranker did not read gets the median probability. The gate uses the calibrated logits (accept, floor, margin for dense, joint and graph admissions, and the near-tie band around an admitted answer) only when a calibration exists for the model and the reranker declares whether it returns logits or probabilities. Otherwise the reranker only reorders, with the logit's rank standing in for `P`.

## Query time

A reference time anchors relative dates. A record can separately describe the date of an event, the time it was mentioned and its validity interval. Historical questions can include earlier decisions. An explicit as-of query tests the validity interval.

## Nightly review

Nightly consolidation proposes links, summaries, project cards and follow-up tasks. A card pins its supporting revisions. Updating or removing a member invalidates the card. Reviewers can accept or dismiss proposed work. The queue reconciles interrupted acceptance with the proposal sink.

## Optional copies

Vectorize, R2 and Agent Memory hold disposable copies. The queue stages a deletion before a remote write. It publishes the reference in D1 only if consent, scope generation and revision still match. Revocation invalidates existing references and schedules cleanup.

## Access boundaries

The Worker verifies the credential and builds a principal. The visibility predicate applies the host policy, all source restrictions, suspension and expiry. Search rechecks candidate IDs against D1 before returning content. Restricted links receive no memories.

## Briefing

The briefing starts with stable rules, denials and decisions in an explicit trust boundary. Recent observations and topic results follow the stable prefix. The response includes a prefix hash and epoch for prompt caching.
