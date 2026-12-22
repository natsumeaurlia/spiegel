# SQL limits

The local SQLite shell and a separate Python SQLite connection compiled 712 distinct registered statements. Both used expression depth 70, 100 parameters and five compound terms. The largest observed minimum depth was 63 and the largest parameter count was 59. The migration also ran with these limits.

The harness captures statement shapes exercised by the SDK, HTTP, contract and bilingual tests, including a maximal filter. Depth is the smallest parser limit that accepts EXPLAIN with prepared statement caching off. This is coverage of the exercised shapes. Host SQL fragments need their own integration tests.

## Miniflare D1

A1 checks vocabulary availability, A2 checks JSON joins and membership, A12 checks cascading removal and A14 checks indexed loop order. Plans below include the actual graph statements.

```text
A0 0001_init 0002_hardening 0003_indexes 0004_profile 0005_v3 0006_sessions 0007_efficiency 0008_sessions_hardening 0009_sessions_review 0010_session_window 0011_session_boundaries 0012_session_review_boundaries 0013_containment
A1 {"fts5vocab":true}
A2 JOIN and IN passed
A12 FK cascade and pruning passed
A13 fact vector triggers passed
A14 [
  'SEARCH e USING PRIMARY KEY (entity_id=?)',
  'SEARCH m USING INTEGER PRIMARY KEY (rowid=?)'
]
stats.clear SEARCH sp_memory_stats USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH m USING INDEX idx_sp_memories_fingerprint (source_fingerprint=?)
stats.store SEARCH m USING INDEX idx_sp_memories_fingerprint (source_fingerprint=?)
scope.stats SEARCH sp_scope_stats USING PRIMARY KEY (scope_key=?)
recall.vector_scopes SEARCH m EXISTS USING INDEX idx_sp_memories_vector_scope (scope_key=? AND status=?)
recall.profile_df SEARCH m USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?)
recall.imprint SEARCH m USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?)
graph.G1 SEARCH em USING COVERING INDEX idx_sp_entity_mentions_memory (memory_id=?) -> SEARCH e USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH e USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH e USING INDEX idx_sp_entities_norm (norm=? AND scope_key=?) -> SEARCH em USING PRIMARY KEY (entity_id=?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?)
graph.G2 SEARCH x USING INDEX idx_sp_edges_src (src_id=? AND state=?) -> SEARCH ma USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?) -> SEARCH mb USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?) -> SEARCH x USING INDEX idx_sp_edges_dst (dst_id=? AND state=?) -> SEARCH ma USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?) -> SEARCH mb USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?) -> SEARCH s USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH n USING INDEX idx_sp_memories_scope_source_seq (scope_key=? AND source_ref=? AND source_seq>? AND source_seq<?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?)
recall.drilldown SEARCH s USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH m EXISTS USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?) -> SEARCH m USING INDEX idx_sp_memories_scope_source_seq (scope_key=? AND source_ref=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?)
recall.profile_cards SEARCH t USING COVERING INDEX idx_sp_memory_tags_vocab (vocab_id=?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?)
session.flush_due SEARCH s USING INDEX idx_sp_sessions_flush (document_enabled=? AND last_activity_at<?)
session.search SEARCH t USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING INTEGER PRIMARY KEY (rowid=?)
session.sweep SEARCH sp_session_turns USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH sp_session_turns USING COVERING INDEX idx_sp_session_turns_expires (expires_at>? AND expires_at<?)
recall.frame SEARCH s USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH m USING INDEX idx_sp_memories_scope_source_seq (scope_key=? AND source_ref=? AND source_seq>? AND source_seq<?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?)
expire SEARCH sp_pair_reads USING INDEX idx_sp_pair_reads_target (target_id=?) -> SEARCH sp_pair_reads USING PRIMARY KEY (memory_id=?)
sweep.next SEARCH g USING PRIMARY KEY (digest_id>?) -> SEARCH q USING INTEGER PRIMARY KEY (rowid>?)
stats.backfill SEARCH m USING INTEGER PRIMARY KEY (rowid>? AND rowid<?) -> SEARCH s USING INTEGER PRIMARY KEY (rowid=?)
digest.stale SEARCH g USING PRIMARY KEY (digest_id>?) -> SEARCH b USING PRIMARY KEY (digest_id=?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH sp_pair_reads USING INDEX idx_sp_pair_reads_target (target_id=?) -> SEARCH sp_pair_reads USING PRIMARY KEY (memory_id=?)
proposal.orphaned SEARCH q USING INTEGER PRIMARY KEY (rowid>?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?)
vector.purge SEARCH m USING INDEX idx_sp_memories_vector_inactive (lifecycle=?)
budget.expire SEARCH sp_auth_failures USING INDEX idx_sp_auth_failures_window (window_start<?)
queue.target SEARCH m USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?)
media.thumb SEARCH t USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH g USING PRIMARY KEY (digest_id=?)
checked_shapes 712
A15 sweep_boundaries rows_read bounded passed
optimize available
```

## Registry

| Statement                     | Shapes | Depth | Binds | Access  |
| ----------------------------- | -----: | ----: | ----: | ------- |
| admin.backfill                |      1 |    36 |     9 | visible |
| admin.overview                |      1 |    34 |     7 | review  |
| admin.settings                |     22 |     5 |    14 | system  |
| admin.settings.clear_rev      |      1 |     4 |     1 | write   |
| admin.state                   |      1 |     2 |     0 | system  |
| agent.create                  |      1 |     1 |     1 | system  |
| agent.revoke                  |      1 |     3 |     2 | system  |
| agent.revoke.sessions         |      1 |     9 |     2 | system  |
| agent.scope                   |      1 |     1 |     2 | system  |
| agent.token                   |      1 |     5 |     6 | system  |
| aliases.store                 |      3 |    40 |    13 | write   |
| audit.consent.grant           |      1 |     9 |     3 | write   |
| audit.memory.decide           |      1 |     9 |     4 | write   |
| audit.settings.terms          |      1 |     1 |     3 | write   |
| audit.settings.update         |      1 |     9 |     2 | write   |
| audit.setup                   |      1 |     1 |     1 | system  |
| audit.writes.revoke           |      1 |    13 |     5 | write   |
| auth.count                    |      1 |     3 |     8 | system  |
| auth.issue                    |      1 |     5 |     1 | system  |
| auth.open                     |      1 |     3 |     3 | system  |
| auth.owner                    |      1 |     1 |     0 | system  |
| auth.ready                    |      1 |     3 |     0 | system  |
| auth.revoke                   |      1 |     2 |     1 | system  |
| auth.setup                    |      1 |     2 |     1 | system  |
| auth.verify                   |      1 |    10 |     2 | system  |
| blob.done                     |      1 |     2 |     1 | system  |
| blob.stage                    |      2 |    46 |    12 | system  |
| blob.written                  |      1 |     8 |     3 | system  |
| brief.epoch                   |      1 |    14 |     3 | system  |
| brief.kind                    |      8 |    38 |    13 | visible |
| brief.open                    |      2 |    38 |    10 | visible |
| brief.recent                  |      2 |    38 |    10 | visible |
| budget.expire                 |      1 |     2 |     1 | system  |
| budget.open                   |      1 |     1 |     1 | system  |
| budget.reserve                |     10 |    61 |    19 | system  |
| context.clear                 |      1 |    11 |     3 | write   |
| context.store                 |      2 |     5 |     4 | write   |
| copies.revoke                 |      1 |    21 |     1 | write   |
| copy.commit                   |      5 |    31 |    10 | system  |
| copy.guard                    |      5 |    31 |     9 | system  |
| copy.parents                  |      1 |    31 |     8 | system  |
| copy.release                  |      3 |     8 |     4 | system  |
| copy.unstage                  |      1 |     5 |     2 | system  |
| decisions.audit_memories      |      1 |    36 |     8 | visible |
| delete.done                   |      1 |     2 |     1 | system  |
| delete.due                    |      1 |     3 |     2 | system  |
| delete.retry                  |      1 |     3 |     2 | system  |
| delete.revive                 |      1 |     2 |     0 | system  |
| delete.stage                  |      5 |    46 |    13 | system  |
| digest.pin                    |      1 |     4 |     3 | write   |
| digest.sources                |      1 |     6 |     3 | write   |
| digest.stale                  |      1 |    28 |     4 | system  |
| distill.principal             |      1 |     3 |     1 | system  |
| entity.store                  |      5 |    39 |    12 | write   |
| expire                        |      1 |    21 |     2 | system  |
| export.sources                |      1 |     3 |     1 | system  |
| fact.confirm                  |      1 |    62 |    13 | write   |
| fact.done                     |      1 |     5 |     1 | system  |
| fact.edge                     |      1 |     4 |     4 | write   |
| fact.existing                 |      1 |     8 |     1 | system  |
| fact.extracted                |      1 |    16 |     5 | system  |
| fact.finish                   |      1 |     4 |     2 | write   |
| fact.insert                   |      1 |    18 |    25 | write   |
| fact.pin                      |      1 |     4 |     4 | write   |
| fact.prune                    |      1 |    21 |     6 | write   |
| fact.reset                    |      1 |    16 |     6 | write   |
| fact.revision                 |      1 |     4 |     3 | write   |
| fact.sources                  |      1 |     5 |     7 | write   |
| fact.visibility               |      1 |     9 |     1 | system  |
| fts.store                     |      5 |    39 |    13 | write   |
| graph.G1                      |      2 |    38 |    13 | visible |
| graph.G2                      |      2 |    40 |    42 | visible |
| graph.links                   |      1 |    38 |    17 | visible |
| graph.mentions                |      1 |    37 |     8 | visible |
| graph.uses                    |      1 |     5 |     1 | system  |
| health.count                  |      1 |    15 |     2 | system  |
| health.queue                  |      1 |     5 |     0 | system  |
| health.search                 |      1 |     2 |     1 | system  |
| health.usage                  |      1 |     4 |     1 | system  |
| job.acquire                   |      1 |     2 |     4 | system  |
| job.release                   |      1 |     3 |     2 | system  |
| knn.link                      |      1 |    13 |     3 | system  |
| knn.stale                     |      1 |     5 |     4 | system  |
| leg.agent_memory              |      2 |    38 |    12 | visible |
| leg.body_loose                |     13 |    39 |    31 | visible |
| leg.body_strict               |     13 |    39 |    29 | visible |
| leg.dense                     |      5 |    38 |    12 | visible |
| leg.tag                       |      7 |    39 |    29 | visible |
| leg.temporal                  |      2 |    38 |    34 | visible |
| media.asset                   |      2 |    36 |     8 | visible |
| media.cancel                  |      1 |     3 |     2 | system  |
| media.commit                  |      1 |    27 |     8 | system  |
| media.created                 |      1 |     4 |     1 | system  |
| media.insert                  |      1 |     5 |     4 | write   |
| media.memory                  |      1 |    13 |     1 | system  |
| media.recheck_blob            |      1 |    17 |     6 | system  |
| media.recheck_vector          |      1 |    17 |     5 | system  |
| media.release                 |      1 |     8 |     2 | system  |
| media.stage                   |      1 |     2 |     4 | system  |
| media.thumb                   |      2 |    38 |     9 | visible |
| media.thumbnail               |      1 |    21 |    10 | write   |
| media.unstage                 |      1 |     8 |     3 | system  |
| media.vector                  |      1 |    21 |     6 | system  |
| media.verify_r2               |      1 |    37 |    11 | visible |
| media.verify_thumb            |      1 |    38 |     9 | visible |
| memory.decide                 |      2 |    59 |    29 | write   |
| memory.decide_finish          |      1 |     3 |     2 | write   |
| memory.edit                   |      1 |    35 |    28 | write   |
| memory.finish                 |      1 |     4 |     2 | write   |
| memory.forget                 |      2 |    35 |     8 | write   |
| memory.forget_copies          |      2 |    37 |     8 | visible |
| memory.insert                 |     16 |    61 |    48 | write   |
| memory.list                   |      5 |    36 |     9 | visible |
| memory.listed                 |      1 |    35 |     8 | visible |
| memory.manage                 |      3 |    35 |     8 | review  |
| memory.receipt                |      7 |    20 |    14 | write   |
| memory.refs                   |      1 |     2 |     1 | system  |
| memory.visible                |      2 |    35 |     8 | visible |
| mentions.store                |      5 |    40 |    12 | write   |
| night.append_check            |      1 |     9 |     0 | system  |
| night.cursor                  |      1 |     2 |     0 | system  |
| night.dismissed               |      1 |     2 |     1 | system  |
| night.done                    |      1 |     2 |     4 | system  |
| night.due                     |      1 |     8 |     2 | system  |
| night.edges                   |      1 |     4 |     1 | system  |
| night.members                 |      1 |    39 |    10 | system  |
| night.pairs                   |      1 |     3 |     1 | system  |
| night.pins                    |      1 |     3 |     2 | system  |
| night.propose                 |      1 |    13 |     9 | system  |
| night.read                    |      1 |     8 |     1 | system  |
| night.scopes                  |      1 |     3 |     2 | system  |
| night.status                  |      1 |     2 |     0 | system  |
| principal.create              |      1 |     1 |     1 | write   |
| principal.create_agent        |      1 |     1 |     1 | write   |
| principal.find                |      1 |     2 |     1 | system  |
| principal.has_observed        |      1 |     4 |     1 | system  |
| principal.page_proposed       |      1 |     4 |     1 | system  |
| principal.page_rows           |      1 |     3 |     1 | system  |
| principal.page_unconfirmed    |      1 |     5 |     1 | system  |
| principal.refs                |      1 |     4 |     3 | system  |
| principal.resume              |      1 |     7 |     1 | write   |
| principal.state               |      1 |    21 |     2 | write   |
| principal.tokens              |      1 |     7 |     1 | system  |
| privacy.terms                 |      1 |     2 |     0 | system  |
| profile.seen                  |      1 |     8 |     1 | system  |
| proposal.claim                |      1 |    63 |    16 | review  |
| proposal.orphaned             |      1 |    17 |     2 | system  |
| proposal.settle               |      1 |     3 |     4 | system  |
| proposal.unsettled            |      1 |     3 |     2 | system  |
| queue.defer                   |      1 |     3 |     3 | system  |
| queue.done                    |      1 |     3 |     2 | system  |
| queue.due                     |      1 |     3 |     2 | system  |
| queue.extract_facts           |      5 |    41 |    13 | write   |
| queue.ingest                  |      1 |    10 |     4 | write   |
| queue.last                    |      1 |     2 |     1 | system  |
| queue.retry                   |      1 |     3 |     3 | system  |
| queue.sync                    |      7 |    40 |    13 | write   |
| queue.target                  |      1 |    13 |     1 | system  |
| recall.companions             |      2 |    38 |    16 | visible |
| recall.drilldown              |     11 |    63 |    59 | visible |
| recall.frame                  |      2 |    39 |    12 | visible |
| recall.imprint                |      6 |    39 |    13 | visible |
| recall.linked                 |      4 |    38 |    11 | visible |
| recall.profile_cards          |      4 |    39 |    12 | visible |
| recall.profile_df             |      4 |    38 |    10 | visible |
| recall.recheck                |     11 |    39 |    28 | visible |
| recall.vector_scopes          |      1 |    11 |     1 | system  |
| reflect.consent               |      1 |    11 |     2 | system  |
| reflect.verify                |      3 |    37 |     9 | visible |
| rerank.breaker                |      2 |     3 |     1 | system  |
| review.edge                   |      3 |    59 |    19 | review  |
| review.edges                  |      1 |    39 |    15 | review  |
| review.ends                   |      1 |    35 |     8 | visible |
| review.proposals              |      2 |    63 |    11 | review  |
| review.replace                |      1 |    36 |    18 | review  |
| review.replaces               |      1 |    36 |     8 | visible |
| review.successors             |      1 |    36 |     8 | visible |
| revision.append               |      2 |     5 |     5 | write   |
| revision.close                |      1 |    12 |     6 | write   |
| revision.list                 |      1 |    37 |     8 | visible |
| schema.0002.0                 |      1 |     1 |     0 | system  |
| schema.0002.1                 |      1 |     5 |     0 | system  |
| schema.0002.2                 |      1 |     5 |     0 | system  |
| schema.0002.3                 |      1 |     5 |     0 | system  |
| schema.0003.0                 |      1 |     1 |     0 | system  |
| schema.0003.1                 |      1 |     5 |     0 | system  |
| schema.0004.0                 |      1 |     2 |     0 | system  |
| schema.0004.1                 |      1 |     1 |     0 | system  |
| schema.0004.2                 |      1 |     1 |     0 | system  |
| schema.0004.3                 |      1 |     8 |     0 | system  |
| schema.0004.4                 |      1 |     7 |     0 | system  |
| schema.0004.5                 |      1 |     7 |     0 | system  |
| schema.0004.6                 |      1 |     3 |     0 | system  |
| schema.0005.0                 |      1 |     1 |     0 | system  |
| schema.0005.1                 |      1 |     2 |     0 | system  |
| schema.0005.2                 |      1 |     4 |     0 | system  |
| schema.0005.3                 |      1 |     1 |     0 | system  |
| schema.0005.4                 |      1 |     1 |     0 | system  |
| schema.0005.5                 |      1 |     3 |     0 | system  |
| schema.0005.6                 |      1 |     7 |     0 | system  |
| schema.0006.0                 |      1 |     2 |     0 | system  |
| schema.0006.1                 |      1 |     1 |     0 | system  |
| schema.0006.2                 |      1 |     2 |     0 | system  |
| schema.0006.3                 |      1 |     2 |     0 | system  |
| schema.0006.4                 |      1 |     1 |     0 | system  |
| schema.0006.5                 |      1 |     1 |     0 | system  |
| schema.0006.6                 |      1 |     2 |     0 | system  |
| schema.0006.7                 |      1 |     1 |     0 | system  |
| schema.0006.8                 |      1 |     3 |     0 | system  |
| schema.0007.0                 |      1 |     3 |     0 | system  |
| schema.0007.1                 |      1 |     7 |     0 | system  |
| schema.0007.2                 |      1 |    11 |     0 | system  |
| schema.0007.3                 |      1 |    11 |     0 | system  |
| schema.0007.4                 |      1 |     8 |     0 | system  |
| schema.0007.5                 |      1 |     4 |     0 | system  |
| schema.0007.6                 |      1 |     2 |     0 | system  |
| schema.0007.7                 |      1 |     3 |     0 | system  |
| schema.0008.0                 |      1 |     1 |     0 | system  |
| schema.0008.1                 |      1 |     2 |     0 | system  |
| schema.0008.2                 |      1 |     1 |     0 | system  |
| schema.0008.3                 |      1 |     1 |     0 | system  |
| schema.0009.0                 |      1 |     1 |     0 | system  |
| schema.0010.0                 |      1 |     1 |     0 | system  |
| schema.0011.0                 |      1 |     1 |     0 | system  |
| schema.0011.1                 |      1 |     5 |     0 | system  |
| schema.0011.2                 |      1 |     1 |     0 | system  |
| schema.0012.0                 |      1 |    16 |     0 | system  |
| schema.0012.1                 |      1 |     1 |     0 | system  |
| schema.0013.0                 |      1 |     2 |     0 | system  |
| schema.0013.1                 |      1 |     4 |     0 | system  |
| schema.0013.10                |      1 |     1 |     0 | system  |
| schema.0013.2                 |      1 |     2 |     0 | system  |
| schema.0013.3                 |      1 |     5 |     0 | system  |
| schema.0013.4                 |      1 |     4 |     0 | system  |
| schema.0013.5                 |      1 |     7 |     0 | system  |
| schema.0013.6                 |      1 |    14 |     0 | system  |
| schema.0013.7                 |      1 |    14 |     0 | system  |
| schema.0013.8                 |      1 |    16 |     0 | system  |
| schema.0013.9                 |      1 |    21 |     0 | system  |
| schema.1                      |      1 |     2 |     0 | system  |
| schema.10                     |      1 |     1 |     0 | system  |
| schema.11                     |      1 |     1 |     0 | system  |
| schema.12                     |      1 |     1 |     0 | system  |
| schema.13                     |      1 |     1 |     0 | system  |
| schema.14                     |      1 |     1 |     0 | system  |
| schema.15                     |      1 |     2 |     0 | system  |
| schema.16                     |      1 |     2 |     0 | system  |
| schema.17                     |      1 |     2 |     0 | system  |
| schema.18                     |      1 |     2 |     0 | system  |
| schema.19                     |      1 |     2 |     0 | system  |
| schema.2                      |      1 |     2 |     0 | system  |
| schema.20                     |      1 |     2 |     0 | system  |
| schema.21                     |      1 |     3 |     0 | system  |
| schema.22                     |      1 |     4 |     0 | system  |
| schema.23                     |      1 |     2 |     0 | system  |
| schema.24                     |      1 |     1 |     0 | system  |
| schema.25                     |      1 |     2 |     0 | system  |
| schema.26                     |      1 |     1 |     0 | system  |
| schema.27                     |      1 |     2 |     0 | system  |
| schema.28                     |      1 |     1 |     0 | system  |
| schema.29                     |      1 |     1 |     0 | system  |
| schema.3                      |      1 |     1 |     0 | system  |
| schema.30                     |      1 |     1 |     0 | system  |
| schema.31                     |      1 |     5 |     0 | system  |
| schema.32                     |      1 |     4 |     0 | system  |
| schema.33                     |      1 |     1 |     0 | system  |
| schema.34                     |      1 |     4 |     0 | system  |
| schema.35                     |      1 |     1 |     0 | system  |
| schema.36                     |      1 |     1 |     0 | system  |
| schema.37                     |      1 |     2 |     0 | system  |
| schema.38                     |      1 |     4 |     0 | system  |
| schema.39                     |      1 |     1 |     0 | system  |
| schema.4                      |      1 |     4 |     0 | system  |
| schema.40                     |      1 |     1 |     0 | system  |
| schema.41                     |      1 |     1 |     0 | system  |
| schema.42                     |      1 |     1 |     0 | system  |
| schema.43                     |      1 |     1 |     0 | system  |
| schema.44                     |      1 |     3 |     0 | system  |
| schema.45                     |      1 |     4 |     0 | system  |
| schema.46                     |      1 |     1 |     0 | system  |
| schema.47                     |      1 |     1 |     0 | system  |
| schema.48                     |      1 |     4 |     0 | system  |
| schema.49                     |      1 |     7 |     0 | system  |
| schema.5                      |      1 |     4 |     0 | system  |
| schema.50                     |      1 |     5 |     0 | system  |
| schema.51                     |      1 |     4 |     0 | system  |
| schema.52                     |      1 |     5 |     0 | system  |
| schema.53                     |      1 |     1 |     0 | system  |
| schema.54                     |      1 |     1 |     0 | system  |
| schema.55                     |      1 |     2 |     0 | system  |
| schema.56                     |      1 |     1 |     0 | system  |
| schema.57                     |      1 |     4 |     0 | system  |
| schema.58                     |      1 |     1 |     0 | system  |
| schema.59                     |      1 |     1 |     0 | system  |
| schema.6                      |      1 |     1 |     0 | system  |
| schema.60                     |      1 |     2 |     0 | system  |
| schema.61                     |      1 |     1 |     0 | system  |
| schema.62                     |      1 |     4 |     0 | system  |
| schema.63                     |      1 |     1 |     0 | system  |
| schema.64                     |      1 |     1 |     0 | system  |
| schema.65                     |      1 |     4 |     0 | system  |
| schema.66                     |      1 |     1 |     0 | system  |
| schema.67                     |      1 |     4 |     0 | system  |
| schema.68                     |      1 |     3 |     0 | system  |
| schema.69                     |      1 |     4 |     0 | system  |
| schema.7                      |      1 |     4 |     0 | system  |
| schema.70                     |      1 |     3 |     0 | system  |
| schema.71                     |      1 |     4 |     0 | system  |
| schema.72                     |      1 |     3 |     0 | system  |
| schema.73                     |      1 |     5 |     0 | system  |
| schema.74                     |      1 |     5 |     0 | system  |
| schema.75                     |      1 |     1 |     0 | system  |
| schema.76                     |      1 |     1 |     0 | system  |
| schema.77                     |      1 |     1 |     0 | system  |
| schema.78                     |      1 |     1 |     0 | system  |
| schema.79                     |      1 |     4 |     0 | system  |
| schema.8                      |      1 |     1 |     0 | system  |
| schema.80                     |      1 |     4 |     0 | system  |
| schema.81                     |      1 |     1 |     0 | system  |
| schema.82                     |      1 |     4 |     0 | system  |
| schema.83                     |      1 |     1 |     0 | system  |
| schema.84                     |      1 |     4 |     0 | system  |
| schema.85                     |      1 |     1 |     0 | system  |
| schema.86                     |      1 |     1 |     0 | system  |
| schema.87                     |      1 |     4 |     0 | system  |
| schema.88                     |      1 |     1 |     0 | system  |
| schema.89                     |      1 |     1 |     0 | system  |
| schema.9                      |      1 |     4 |     0 | system  |
| schema.90                     |      1 |     2 |     0 | system  |
| schema.91                     |      1 |     2 |     0 | system  |
| schema.92                     |      1 |     7 |     0 | system  |
| schema.93                     |      1 |     2 |     0 | system  |
| schema.94                     |      1 |     4 |     0 | system  |
| schema.commit                 |      2 |     1 |     1 | system  |
| schema.vocab                  |      1 |     3 |     1 | system  |
| scope.count                   |      1 |     3 |     1 | system  |
| scope.create                  |      1 |     1 |     4 | write   |
| scope.labels                  |      1 |     3 |     1 | system  |
| scope.restrict                |      1 |     1 |     1 | write   |
| scope.stats                   |      1 |     3 |     1 | system  |
| scope.suspend                 |      1 |    21 |     2 | write   |
| seed.r10.1.d                  |      1 |     1 |     2 | system  |
| seed.r10.1.t                  |      1 |     1 |     6 | system  |
| seed.r10.3.b                  |      1 |     1 |     2 | system  |
| seed.r10.3.t                  |      1 |     1 |     5 | system  |
| session.advance               |      3 |    25 |    10 | write   |
| session.author                |      1 |    15 |    11 | write   |
| session.authors               |      1 |     2 |     1 | system  |
| session.boundaries            |      1 |     8 |     3 | system  |
| session.boundary_clear        |      2 |    16 |    10 | write   |
| session.boundary_mark_flush   |      1 |    16 |    10 | write   |
| session.boundary_set          |      2 |    16 |    14 | write   |
| session.caller_check          |      1 |     3 |     1 | system  |
| session.cap                   |      1 |    13 |     2 | system  |
| session.context               |      1 |     7 |     4 | visible |
| session.create                |      1 |    10 |    15 | write   |
| session.create_cleanup        |      3 |    25 |     5 | write   |
| session.create_commit         |      1 |     4 |     2 | write   |
| session.drop                  |      2 |    16 |    15 | write   |
| session.find                  |      2 |    13 |     4 | visible |
| session.flush_due             |      1 |    13 |     2 | system  |
| session.flushed               |      4 |    15 |    16 | write   |
| session.index                 |      1 |    10 |     7 | write   |
| session.issue                 |      1 |     5 |     4 | system  |
| session.lease_check           |      1 |    22 |    13 | system  |
| session.list                  |      3 |    13 |     6 | visible |
| session.max_seq               |      1 |    12 |     3 | system  |
| session.memories              |      1 |     4 |     2 | system  |
| session.open                  |      3 |    13 |     5 | visible |
| session.progress              |      1 |     2 |     1 | system  |
| session.progress_clear        |      2 |    16 |    11 | write   |
| session.progress_review       |      1 |     3 |     1 | system  |
| session.progress_review_set   |      1 |    16 |    13 | write   |
| session.progress_set          |      4 |    20 |    17 | write   |
| session.prune                 |      1 |     4 |     1 | system  |
| session.reload                |      1 |     9 |     2 | system  |
| session.remove                |      1 |     3 |     1 | write   |
| session.review_clear          |      2 |    16 |    13 | write   |
| session.review_mark           |      1 |     9 |     5 | write   |
| session.review_mark_flush     |      1 |    17 |    11 | write   |
| session.revoke                |      1 |     4 |     2 | system  |
| session.search                |      6 |    17 |     7 | visible |
| session.seen                  |      1 |     7 |     6 | visible |
| session.seen_insert           |      1 |     9 |     6 | write   |
| session.sweep                 |      1 |     7 |     2 | system  |
| session.sweep_boundaries      |      1 |    17 |     2 | system  |
| session.sweep_progress        |      1 |    13 |     2 | system  |
| session.sweep_progress_review |      1 |    14 |     2 | system  |
| session.sweep_review          |      1 |    13 |     2 | system  |
| session.sweep_seen            |      1 |     7 |     2 | system  |
| session.turn                  |      1 |     9 |    16 | write   |
| session.turns                 |      1 |     6 |     4 | visible |
| session.unflushed             |      1 |    20 |     8 | system  |
| session.unflushed_page        |      1 |     9 |     5 | system  |
| settings                      |      1 |     2 |     0 | system  |
| skill.activate                |      1 |    10 |     4 | system  |
| skill.append                  |      1 |     9 |     6 | system  |
| skill.create                  |      1 |     1 |     4 | system  |
| skill.decide                  |      1 |     4 |     4 | system  |
| skill.feedback                |      1 |     1 |     4 | system  |
| skill.pin                     |      1 |     8 |     3 | system  |
| skill.supersede               |      1 |    10 |     4 | system  |
| skills.list                   |      5 |    63 |    12 | visible |
| source.attach                 |      1 |     4 |     6 | write   |
| source.changed                |      1 |    21 |     5 | write   |
| source.delete                 |      1 |    21 |     2 | write   |
| source.restrict               |      1 |    21 |     3 | write   |
| source.revoke                 |      1 |    21 |     2 | write   |
| source.visibility             |      1 |     4 |     3 | write   |
| stats.backfill                |      1 |    13 |     2 | system  |
| stats.backfill.next           |      1 |     2 |     1 | system  |
| stats.clear                   |      5 |    59 |    11 | write   |
| stats.days                    |      1 |     2 |     2 | system  |
| stats.legs                    |      1 |     2 |     1 | system  |
| stats.store                   |      5 |    39 |    12 | write   |
| stats.top                     |      1 |    36 |     8 | visible |
| supersedes.carry              |      1 |    12 |     6 | write   |
| supersedes.close              |      4 |    47 |    18 | write   |
| supersedes.decline            |      1 |    62 |    14 | write   |
| supersedes.link               |      2 |    43 |    21 | write   |
| supersedes.pending            |      1 |     5 |     1 | review  |
| supersedes.propose            |      3 |    36 |    15 | write   |
| supersedes.stale              |      1 |    56 |     9 | review  |
| sweep.cursor                  |      1 |     2 |     0 | system  |
| sweep.next                    |      1 |     8 |     7 | system  |
| tag.exact                     |      4 |    57 |     9 | visible |
| tag.fuzzy                     |      4 |    59 |     9 | visible |
| tags.list                     |      3 |    38 |    10 | visible |
| tags.store                    |      5 |    40 |    12 | write   |
| terms.clear                   |      1 |     1 |     0 | system  |
| terms.df                      |      1 |     3 |     1 | system  |
| terms.list                    |      1 |     2 |     0 | system  |
| terms.names                   |      1 |     3 |     1 | system  |
| terms.private                 |      1 |     3 |     1 | system  |
| tokens.list                   |      1 |     4 |     0 | system  |
| trigrams.store                |      5 |    40 |    12 | write   |
| usage.legs                    |      1 |     3 |     2 | system  |
| usage.report                  |      2 |    35 |    10 | visible |
| usage.retrieved               |      1 |     3 |     2 | system  |
| usage.search                  |      1 |     3 |     4 | system  |
| vector.parent                 |      1 |    21 |     1 | system  |
| vector.purge                  |      1 |    21 |     1 | system  |
| vector.skip                   |      1 |    21 |     2 | system  |
| vocab.store                   |      5 |    39 |    12 | write   |
| writes.closed_by_these        |      1 |     5 |     1 | system  |
| writes.closed_preview         |      1 |    16 |     5 | system  |
| writes.count                  |      1 |     6 |     5 | system  |
| writes.fact_prune             |      1 |    21 |     4 | write   |
| writes.fact_reset             |      1 |    14 |     4 | write   |
| writes.finish                 |      1 |     4 |     2 | write   |
| writes.kept_confirmed         |      2 |     6 |     4 | system  |
| writes.revoke                 |      1 |    21 |    16 | write   |
| writes.targets                |      1 |     6 |     5 | system  |
