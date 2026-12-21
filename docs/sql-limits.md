# SQL limits

The local SQLite shell and a separate Python SQLite connection compiled 368 distinct registered statements. Both used expression depth 70, 100 parameters and five compound terms. The largest observed minimum depth was 66 and the largest parameter count was 42. The migration also ran with these limits.

The harness captures statement shapes exercised by the SDK, HTTP, contract and bilingual tests, including a maximal filter. Depth is the smallest parser limit that accepts EXPLAIN with prepared statement caching off. This is coverage of the exercised shapes. Host SQL fragments need their own integration tests.

## Miniflare D1

A1 checks vocabulary availability, A2 checks JSON joins and membership, A12 checks cascading removal and A14 checks indexed loop order. Plans below include the actual graph statements.

```text
A0 0001_init 0002_hardening 0003_indexes 0004_profile
A1 {"fts5vocab":true}
A2 JOIN and IN passed
A12 FK cascade and pruning passed
A14 [
  'SEARCH e USING PRIMARY KEY (entity_id=?)',
  'SEARCH m USING INTEGER PRIMARY KEY (rowid=?)'
]
stats.clear SEARCH sp_memory_stats USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH m USING INDEX idx_sp_memories_fingerprint (source_fingerprint=?)
stats.store SEARCH m USING INDEX idx_sp_memories_fingerprint (source_fingerprint=?)
scope.stats SEARCH sp_scope_stats USING PRIMARY KEY (scope_key=?)
graph.G1 SEARCH em USING COVERING INDEX idx_sp_entity_mentions_memory (memory_id=?) -> SEARCH e USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH e USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH e USING INDEX idx_sp_entities_norm (norm=? AND scope_key=?) -> SEARCH em USING PRIMARY KEY (entity_id=?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
graph.G2 SEARCH x USING INDEX idx_sp_edges_src (src_id=? AND state=?) -> SEARCH ma USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH mb USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH x USING INDEX idx_sp_edges_dst (dst_id=? AND state=?) -> SEARCH ma USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH mb USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH s USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH n USING INDEX idx_sp_memories_source (source_ref=? AND source_seq>? AND source_seq<?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
expire SEARCH sp_pair_reads USING INDEX idx_sp_pair_reads_target (target_id=?) -> SEARCH sp_pair_reads USING PRIMARY KEY (memory_id=?)
sweep.next SEARCH g USING PRIMARY KEY (digest_id>?) -> SEARCH q USING INTEGER PRIMARY KEY (rowid>?)
stats.backfill SEARCH m USING INTEGER PRIMARY KEY (rowid>? AND rowid<?) -> SEARCH s USING INTEGER PRIMARY KEY (rowid=?)
digest.stale SEARCH g USING PRIMARY KEY (digest_id>?) -> SEARCH b USING PRIMARY KEY (digest_id=?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN -> SEARCH sp_pair_reads USING INDEX idx_sp_pair_reads_target (target_id=?) -> SEARCH sp_pair_reads USING PRIMARY KEY (memory_id=?)
proposal.orphaned SEARCH q USING INTEGER PRIMARY KEY (rowid>?) -> SEARCH m USING INTEGER PRIMARY KEY (rowid=?)
budget.expire SEARCH sp_auth_failures USING INDEX idx_sp_auth_failures_window (window_start<?)
recall.frame SEARCH s USING INTEGER PRIMARY KEY (rowid=?) -> SEARCH m USING INDEX idx_sp_memories_source (source_ref=? AND source_seq>? AND source_seq<?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH s USING PRIMARY KEY (memory_id=?) -> SEARCH x USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
optimize available
```

## Registry

| Statement                | Shapes | Depth | Binds | Access  |
| ------------------------ | -----: | ----: | ----: | ------- |
| admin.backfill           |      1 |    38 |     9 | visible |
| admin.overview           |      1 |    36 |     7 | review  |
| admin.settings           |      5 |     3 |    13 | system  |
| admin.state              |      1 |     2 |     0 | system  |
| agent.create             |      1 |     1 |     1 | system  |
| agent.revoke             |      1 |     3 |     2 | system  |
| agent.revoke.sessions    |      1 |     9 |     2 | system  |
| agent.scope              |      1 |     1 |     2 | system  |
| agent.token              |      1 |     5 |     6 | system  |
| aliases.store            |      2 |     8 |     5 | write   |
| audit.settings.terms     |      1 |     1 |     3 | write   |
| audit.setup              |      1 |     1 |     1 | system  |
| auth.count               |      1 |     3 |     8 | system  |
| auth.issue               |      1 |     5 |     1 | system  |
| auth.open                |      1 |     3 |     3 | system  |
| auth.owner               |      1 |     1 |     0 | system  |
| auth.ready               |      1 |     3 |     0 | system  |
| auth.revoke              |      1 |     2 |     1 | system  |
| auth.setup               |      1 |     2 |     1 | system  |
| auth.verify              |      1 |     8 |     2 | system  |
| blob.done                |      1 |     2 |     1 | system  |
| blob.stage               |      1 |     1 |     3 | system  |
| blob.written             |      1 |     2 |     1 | system  |
| brief.approved           |      2 |    41 |    10 | visible |
| brief.epoch              |      1 |    11 |     1 | system  |
| budget.expire            |      1 |     2 |     1 | system  |
| budget.open              |      1 |     1 |     1 | system  |
| budget.reserve           |      2 |    12 |     8 | system  |
| copies.revoke            |      1 |     4 |     0 | system  |
| copy.cancel              |      1 |     3 |     2 | system  |
| copy.commit              |      3 |    13 |     5 | system  |
| copy.release             |      3 |     8 |     4 | system  |
| decisions.audit_memories |      1 |    38 |     8 | visible |
| delete.done              |      1 |     2 |     1 | system  |
| delete.due               |      1 |     3 |     2 | system  |
| delete.retry             |      1 |     3 |     2 | system  |
| delete.revive            |      1 |     2 |     0 | system  |
| delete.stage             |      1 |     1 |     4 | system  |
| digest.pin               |      1 |     4 |     3 | write   |
| digest.sources           |      1 |     6 |     3 | write   |
| digest.stale             |      1 |    28 |     3 | system  |
| entity.store             |      4 |    39 |    10 | write   |
| expire                   |      1 |    11 |     2 | system  |
| export.sources           |      1 |     3 |     1 | system  |
| fts.store                |      4 |    39 |    11 | write   |
| graph.G1                 |      2 |    40 |    13 | visible |
| graph.G2                 |      2 |    42 |    42 | visible |
| graph.links              |      1 |    40 |    17 | visible |
| graph.mentions           |      1 |    39 |     8 | visible |
| graph.uses               |      1 |     5 |     1 | system  |
| health.count             |      1 |    15 |     2 | system  |
| health.queue             |      1 |     5 |     0 | system  |
| health.search            |      1 |     2 |     1 | system  |
| health.usage             |      1 |     4 |     1 | system  |
| job.acquire              |      1 |     2 |     4 | system  |
| job.release              |      1 |     3 |     2 | system  |
| leg.agent_memory         |      1 |    40 |     9 | visible |
| leg.body_loose           |      8 |    41 |    31 | visible |
| leg.body_strict          |      8 |    41 |    29 | visible |
| leg.dense                |      2 |    40 |    10 | visible |
| leg.tag                  |      7 |    41 |    29 | visible |
| leg.temporal             |      2 |    40 |    34 | visible |
| memory.decide            |      1 |    38 |    15 | write   |
| memory.edit              |      1 |    37 |    27 | write   |
| memory.finish            |      1 |     4 |     2 | write   |
| memory.forget            |      2 |    37 |     8 | write   |
| memory.insert            |      2 |    18 |    38 | write   |
| memory.list              |      4 |    38 |     9 | visible |
| memory.listed            |      1 |    37 |     8 | visible |
| memory.manage            |      1 |    37 |     8 | review  |
| memory.receipt           |      1 |     4 |     2 | write   |
| memory.refs              |      1 |     2 |     1 | system  |
| memory.visible           |      1 |    37 |     8 | visible |
| mentions.store           |      4 |    40 |    10 | write   |
| night.cursor             |      1 |     2 |     0 | system  |
| night.dismissed          |      1 |     2 |     1 | system  |
| night.done               |      1 |     2 |     4 | system  |
| night.edges              |      1 |     4 |     1 | system  |
| night.members            |      1 |    41 |    10 | system  |
| night.pairs              |      1 |     3 |     1 | system  |
| night.pins               |      1 |     3 |     2 | system  |
| night.propose            |      1 |    12 |     8 | system  |
| night.read               |      1 |     8 |     1 | system  |
| night.scopes             |      1 |     3 |     2 | system  |
| night.status             |      1 |     2 |     0 | system  |
| principal.create         |      1 |     1 |     1 | write   |
| principal.resume         |      1 |     2 |     1 | write   |
| principal.state          |      1 |     5 |     2 | write   |
| privacy.terms            |      1 |     2 |     0 | system  |
| proposal.claim           |      1 |    66 |    16 | review  |
| proposal.orphaned        |      1 |    17 |     1 | system  |
| proposal.settle          |      1 |     3 |     4 | system  |
| proposal.unsettled       |      1 |     3 |     1 | system  |
| queue.done               |      1 |     3 |     2 | system  |
| queue.due                |      1 |     3 |     2 | system  |
| queue.ingest             |      1 |    10 |     4 | write   |
| queue.last               |      1 |     2 |     1 | system  |
| queue.retry              |      1 |     3 |     3 | system  |
| queue.sync               |      6 |    40 |    11 | write   |
| queue.target             |      1 |    11 |     2 | system  |
| recall.companions        |      2 |    40 |    16 | visible |
| recall.frame             |      2 |    41 |    10 | visible |
| recall.linked            |      2 |    40 |    10 | visible |
| recall.profile           |      3 |    40 |    10 | visible |
| recall.recheck           |      7 |    41 |    28 | visible |
| rerank.breaker           |      2 |     3 |     1 | system  |
| review.edge              |      1 |    60 |    18 | review  |
| review.edges             |      1 |    41 |    15 | review  |
| review.ends              |      1 |    37 |     8 | visible |
| review.proposals         |      2 |    66 |    11 | review  |
| revision.append          |      2 |     5 |     5 | write   |
| revision.close           |      1 |    12 |     6 | write   |
| revision.list            |      1 |    39 |     8 | visible |
| schema.0002.0            |      1 |     1 |     0 | system  |
| schema.0002.1            |      1 |     5 |     0 | system  |
| schema.0002.2            |      1 |     5 |     0 | system  |
| schema.0002.3            |      1 |     5 |     0 | system  |
| schema.0003.0            |      1 |     1 |     0 | system  |
| schema.0003.1            |      1 |     5 |     0 | system  |
| schema.0004.0            |      1 |     2 |     0 | system  |
| schema.0004.1            |      1 |     1 |     0 | system  |
| schema.0004.2            |      1 |     1 |     0 | system  |
| schema.0004.3            |      1 |     8 |     0 | system  |
| schema.0004.4            |      1 |     7 |     0 | system  |
| schema.0004.5            |      1 |     7 |     0 | system  |
| schema.0004.6            |      1 |     3 |     0 | system  |
| schema.1                 |      1 |     2 |     0 | system  |
| schema.10                |      1 |     1 |     0 | system  |
| schema.11                |      1 |     1 |     0 | system  |
| schema.12                |      1 |     1 |     0 | system  |
| schema.13                |      1 |     1 |     0 | system  |
| schema.14                |      1 |     1 |     0 | system  |
| schema.15                |      1 |     2 |     0 | system  |
| schema.16                |      1 |     2 |     0 | system  |
| schema.17                |      1 |     2 |     0 | system  |
| schema.18                |      1 |     2 |     0 | system  |
| schema.19                |      1 |     2 |     0 | system  |
| schema.2                 |      1 |     2 |     0 | system  |
| schema.20                |      1 |     2 |     0 | system  |
| schema.21                |      1 |     3 |     0 | system  |
| schema.22                |      1 |     4 |     0 | system  |
| schema.23                |      1 |     2 |     0 | system  |
| schema.24                |      1 |     1 |     0 | system  |
| schema.25                |      1 |     2 |     0 | system  |
| schema.26                |      1 |     1 |     0 | system  |
| schema.27                |      1 |     2 |     0 | system  |
| schema.28                |      1 |     1 |     0 | system  |
| schema.29                |      1 |     1 |     0 | system  |
| schema.3                 |      1 |     1 |     0 | system  |
| schema.30                |      1 |     1 |     0 | system  |
| schema.31                |      1 |     5 |     0 | system  |
| schema.32                |      1 |     4 |     0 | system  |
| schema.33                |      1 |     1 |     0 | system  |
| schema.34                |      1 |     4 |     0 | system  |
| schema.35                |      1 |     1 |     0 | system  |
| schema.36                |      1 |     1 |     0 | system  |
| schema.37                |      1 |     2 |     0 | system  |
| schema.38                |      1 |     4 |     0 | system  |
| schema.39                |      1 |     1 |     0 | system  |
| schema.4                 |      1 |     4 |     0 | system  |
| schema.40                |      1 |     1 |     0 | system  |
| schema.41                |      1 |     1 |     0 | system  |
| schema.42                |      1 |     1 |     0 | system  |
| schema.43                |      1 |     1 |     0 | system  |
| schema.44                |      1 |     3 |     0 | system  |
| schema.45                |      1 |     4 |     0 | system  |
| schema.46                |      1 |     1 |     0 | system  |
| schema.47                |      1 |     1 |     0 | system  |
| schema.48                |      1 |     4 |     0 | system  |
| schema.49                |      1 |     7 |     0 | system  |
| schema.5                 |      1 |     4 |     0 | system  |
| schema.50                |      1 |     5 |     0 | system  |
| schema.51                |      1 |     4 |     0 | system  |
| schema.52                |      1 |     5 |     0 | system  |
| schema.53                |      1 |     1 |     0 | system  |
| schema.54                |      1 |     1 |     0 | system  |
| schema.55                |      1 |     2 |     0 | system  |
| schema.56                |      1 |     1 |     0 | system  |
| schema.57                |      1 |     4 |     0 | system  |
| schema.58                |      1 |     1 |     0 | system  |
| schema.59                |      1 |     1 |     0 | system  |
| schema.6                 |      1 |     1 |     0 | system  |
| schema.60                |      1 |     2 |     0 | system  |
| schema.61                |      1 |     1 |     0 | system  |
| schema.62                |      1 |     4 |     0 | system  |
| schema.63                |      1 |     1 |     0 | system  |
| schema.64                |      1 |     1 |     0 | system  |
| schema.65                |      1 |     4 |     0 | system  |
| schema.66                |      1 |     1 |     0 | system  |
| schema.67                |      1 |     4 |     0 | system  |
| schema.68                |      1 |     3 |     0 | system  |
| schema.69                |      1 |     4 |     0 | system  |
| schema.7                 |      1 |     4 |     0 | system  |
| schema.70                |      1 |     3 |     0 | system  |
| schema.71                |      1 |     4 |     0 | system  |
| schema.72                |      1 |     3 |     0 | system  |
| schema.73                |      1 |     5 |     0 | system  |
| schema.74                |      1 |     5 |     0 | system  |
| schema.75                |      1 |     1 |     0 | system  |
| schema.76                |      1 |     1 |     0 | system  |
| schema.77                |      1 |     1 |     0 | system  |
| schema.78                |      1 |     1 |     0 | system  |
| schema.79                |      1 |     4 |     0 | system  |
| schema.8                 |      1 |     1 |     0 | system  |
| schema.80                |      1 |     4 |     0 | system  |
| schema.81                |      1 |     1 |     0 | system  |
| schema.82                |      1 |     4 |     0 | system  |
| schema.83                |      1 |     1 |     0 | system  |
| schema.84                |      1 |     4 |     0 | system  |
| schema.85                |      1 |     1 |     0 | system  |
| schema.86                |      1 |     1 |     0 | system  |
| schema.87                |      1 |     4 |     0 | system  |
| schema.88                |      1 |     1 |     0 | system  |
| schema.89                |      1 |     1 |     0 | system  |
| schema.9                 |      1 |     4 |     0 | system  |
| schema.90                |      1 |     2 |     0 | system  |
| schema.91                |      1 |     2 |     0 | system  |
| schema.92                |      1 |     7 |     0 | system  |
| schema.93                |      1 |     2 |     0 | system  |
| schema.94                |      1 |     4 |     0 | system  |
| schema.commit            |      2 |     1 |     1 | system  |
| schema.vocab             |      1 |     3 |     1 | system  |
| scope.count              |      1 |     3 |     1 | system  |
| scope.create             |      1 |     1 |     4 | write   |
| scope.labels             |      1 |     3 |     1 | system  |
| scope.restrict           |      1 |     1 |     1 | write   |
| scope.stats              |      1 |     3 |     1 | system  |
| scope.suspend            |      1 |    11 |     2 | write   |
| session.cap              |      1 |    13 |     2 | system  |
| session.issue            |      1 |     5 |     4 | system  |
| session.prune            |      1 |     4 |     1 | system  |
| session.revoke           |      1 |     4 |     2 | system  |
| settings                 |      1 |     2 |     0 | system  |
| skill.activate           |      1 |    10 |     4 | system  |
| skill.append             |      1 |     9 |     6 | system  |
| skill.create             |      1 |     1 |     4 | system  |
| skill.decide             |      1 |     4 |     4 | system  |
| skill.feedback           |      1 |     1 |     3 | system  |
| skill.pin                |      1 |     8 |     3 | system  |
| skill.supersede          |      1 |    10 |     4 | system  |
| skills.list              |      4 |    66 |    10 | visible |
| source.attach            |      1 |     4 |     6 | write   |
| source.changed           |      1 |    14 |     5 | write   |
| source.delete            |      1 |    11 |     2 | write   |
| source.restrict          |      1 |    11 |     3 | write   |
| source.revoke            |      1 |    11 |     2 | write   |
| source.visibility        |      1 |     4 |     3 | write   |
| stats.backfill           |      1 |    13 |     2 | system  |
| stats.backfill.next      |      1 |     2 |     1 | system  |
| stats.clear              |      4 |    58 |     9 | write   |
| stats.days               |      1 |     2 |     2 | system  |
| stats.legs               |      1 |     2 |     1 | system  |
| stats.store              |      4 |    39 |    10 | write   |
| stats.top                |      1 |    38 |     8 | visible |
| supersedes.close         |      1 |     8 |     3 | write   |
| supersedes.link          |      1 |    38 |    10 | write   |
| sweep.cursor             |      1 |     2 |     0 | system  |
| sweep.next               |      1 |     8 |     3 | system  |
| tag.exact                |      3 |    60 |     9 | visible |
| tag.fuzzy                |      3 |    62 |     9 | visible |
| tags.list                |      3 |    40 |    10 | visible |
| tags.store               |      4 |    40 |    10 | write   |
| terms.clear              |      1 |     1 |     0 | system  |
| terms.df                 |      1 |     3 |     1 | system  |
| terms.list               |      1 |     2 |     0 | system  |
| terms.names              |      1 |     3 |     1 | system  |
| terms.private            |      1 |     3 |     1 | system  |
| tokens.list              |      1 |     2 |     0 | system  |
| trigrams.store           |      4 |    40 |    10 | write   |
| usage.legs               |      1 |     3 |     2 | system  |
| usage.report             |      2 |    37 |    10 | visible |
| usage.retrieved          |      1 |     3 |     2 | system  |
| usage.search             |      1 |     3 |     4 | system  |
| vocab.store              |      4 |    39 |    10 | write   |
