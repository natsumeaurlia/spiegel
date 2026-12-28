# Share memory and maintain a wiki

[日本語で始める](shared-memory.ja.md) · [Design and sources](memory-design.md) · [Evaluation](benchmarks.md)

A person and two agents can share a project scope. One agent records a decision, the next retrieves its source and can record a correction. A person can read and edit the project wiki in the dashboard. Conversation recording is optional. No separate notes service is required.

## Connect

[Deploy Spiegel](deployment.md), sign in as the owner and [issue one token per client](deployment.md#agent-tokens). Grant `read` for lookup, or `read` and `write` for a writer. Give each client only the scopes it needs. Use separate scopes for personal, company and customer material. Tags narrow a search within a scope. They do not grant access.

In **Wiki → Connect AI**, choose a scope. The default is a published wiki connection. Select **Memories and conversations** for a regular Hindsight memory bank. Use a separate key for each client. The owner can select 7, 30 or 90 days of validity, create a key and revoke recent keys. Store the value when it is issued. It cannot be read back later. Copy the [Codex configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) or [Claude Code configuration](https://code.claude.com/docs/en/mcp) into the existing settings and supply the named environment variable to that process. The snippets contain only a reference to it.

The supplied deployment templates set `SPIEGEL_PRIVACY=personal`. For a shared installation, configure `SPIEGEL_PRIVACY=strict` and private terms before ingesting data. Choose `spiegel mode SCOPE approve` where a person should review every agent write. In automatic mode, records an agent can use immediately are marked `observed`. A human approval makes one `stated`. A held record requires review.

### Hindsight clients

Use Streamable HTTP with a Spiegel agent token in `Authorization: Bearer …`. Keep the Hindsight tool names. Change the host and credential to the ones for Spiegel. The server name in your client is local to that client.

```toml
[mcp_servers.hindsight]
url = "https://YOUR-WORKER.example.workers.dev/mcp/space/"
bearer_token_env_var = "SPIEGEL_TOKEN"
```

| Client choice                       | Route or setting                                                                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Published wiki                      | `/mcp/kb/space/` with a `wiki:read` key. Add `wiki:draft` to propose changes.                                                    |
| One fixed bank                      | `/mcp/space/` or `/mcp/space`. Replace `space` with an authorized scope.                                                         |
| Fixed bank in a header              | `/mcp` with `X-Bank-Id: space`. A bank in the path takes precedence.                                                             |
| Select a bank in the tool arguments | `/mcp/` or `/mcp?tools=hindsight`. Pass `bank_id` or use `SPIEGEL_DEFAULT_BANK`, initially `space`.                              |
| Client always posts to `/mcp`       | Set `SPIEGEL_MCP_DIALECT=hindsight` on the Worker.                                                                               |
| Native tools                        | `/mcp?tools=slim` for the original five tools, or `/mcp?tools=full` for the full native interface. Bare `/mcp` defaults to slim. |

Keep the trailing slash on the multi-bank path, or use the explicit query option with clients that remove it. A single-bank route omits `bank_id` from its schemas and rejects a conflicting value. An unavailable default bank returns an error. Every call, including a direct lookup by ID, runs with the selected bank's permissions. On an existing Worker with static assets, route both `/mcp` and `/mcp/*` to the Worker first.

Try an agent with write access and a second, read-only client in the same bank. Use `sync_retain` with `{"document_id":"meeting-1","content":"The weekly operations meeting is on Tuesday."}`. If it returns `pending_review`, approve it in **Review**. On the other client use `recall` with `{"query":"When is the weekly operations meeting?","budget":"low","max_tokens":800}`. Confirm the source with `get_memory`. In another scope, that ID must be unavailable.

## Compatibility

Spiegel implements a subset of the [Hindsight MCP interface](https://hindsight.ai/oss/developer/mcp-server). The reference implementation used for the tool shapes was [Hindsight v1.4.1](https://github.com/hindsightai/hindsight/tree/v1.4.1). Discover the exact accepted fields with `tools/list`. Calls return JSON in `structuredContent` and as a text block. With read and write grants a fixed memory bank has 26 tools and a fixed knowledge bank has 6. The multi-bank route has 35 including `list_banks`, `list_knowledge_banks` and `get_bank_stats`. Discovery can return fewer tools when grants are limited.

| Tools                                                                                                                     | Behaviour and limits                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retain`, `sync_retain`                                                                                                   | Both write inline. Check the returned status before relying on a record. One call accepts up to 20,000 UTF-16 code units of content, an optional context, timestamp, tags, document ID and scalar metadata. The metadata header including its prefix is limited to 320 code units. Replacement and append by document ID require read access and a single unpinned, unconfirmed record from that writer. Repeating an append appends again. |
| `update_memory`, `update_document`                                                                                        | Correct text, context or dates, or replace tags or remove then add tags. Both require a single unpinned and unconfirmed record by the caller. They preserve the document ID. Read the new memory ID from the result. When review is required the previous record remains current until approval.                                                                                                                                            |
| `recall`                                                                                                                  | Returns accepted evidence, context references, document IDs and scores. Optional chunk, entity and source-fact views are projections of stored Spiegel fields. `budget` chooses a limit of 8, 16 or 32. Low skips the reranker. `max_tokens` budgets fact text. Ancillary fields and optional expansions are separate. `query_timestamp` anchors relative dates.                                                                            |
| `reflect`                                                                                                                 | Returns cited synthesis when a model, consent and budget allow it. Otherwise it returns excerpts with IDs. Check `synthesized`, `status` and `missing_aspects`. Explicit compound questions can also return per-question `parts`.                                                                                                                                                                                                           |
| `get_knowledge_bank`, `list_knowledge_banks`, `list_knowledge_documents`, `get_knowledge_document`, `list_knowledge_tags` | A knowledge bank contains approved Markdown from one scope. Document IDs are canonical page paths. It exposes published content, tags and source references without executing saved questions. Listing banks requires the multi-bank route.                                                                                                                                                                                                 |
| `search_knowledge_bank`, `ingest_knowledge_text`                                                                          | Local lexical search over text passages of at most 1,200 UTF-16 code units. Tag and document filters are supported. Text ingestion creates a draft for review. An identical published page is reported as unchanged. Supply `document_id` or `filename` to choose a path. The ID takes precedence.                                                                                                                                          |
| `get_bank`, `list_banks`                                                                                                  | Bank identity and authorized scopes. Only multi-bank clients see `list_banks`.                                                                                                                                                                                                                                                                                                                                                              |
| `list_memories`, `get_memory`, `get_document`, `list_tags`                                                                | Visible records, local IDs, current document content and bank tags. `world` covers direct statements, `experience` maps to handoffs and `observation` maps to cards and digests.                                                                                                                                                                                                                                                            |
| `list_sessions`, `search_sessions`, `get_session`                                                                         | Session history is available only where separately recorded and visible. Tool output is untrusted.                                                                                                                                                                                                                                                                                                                                          |
| `get_page_tree`, `get_page`, `search_pages`, `create_page`, `update_page_node`                                            | Browse folders, read notes and propose a live page with `name` and `source_query`. A person approves publication. Folder IDs use `dir:`. A truncated result is flagged.                                                                                                                                                                                                                                                                     |
| `list_documents`                                                                                                          | Lists documents written through `retain` or `sync_retain`, filtered by literal ID, title or text. `get_document` prefers a stored bank document over a native source with the same name. Concurrent creates and competing approvals require resolving the conflict.                                                                                                                                                                         |
| `create_mental_model`, `update_mental_model`, `refresh_mental_model`                                                      | Propose a saved question for owner review, or retrieve its current evidence synchronously. Creation accepts a name, source query, optional tags, tag matching mode and token allowance. Custom IDs, scheduled refresh and job handles are unavailable.                                                                                                                                                                                      |
| `list_mental_models`, `get_mental_model`, `search_mental_models`                                                          | Mental models here are approved wiki pages with a saved question. Listing returns metadata. Opening one with `content` or `full` retrieves fresh, quoted sources without a model call. Search uses literal matches in the title or Markdown, ordered by update time with reciprocal rank for the keyword score. There is no semantic channel in this search.                                                                                |

On the multi-bank endpoint, `get_bank_stats` counts current readable memories, distinct nonempty source references and accepted links between visible versions within one bank. It gives the last write time for that visible set. Counts cover the selected bank and can include records from native clients. Operation queues and per-model consolidation statistics are unavailable.

For access limited to the published wiki, issue a separate `wiki:read` token, optionally with `wiki:draft`. This key works only on the fixed knowledge endpoint and the page read API. A regular `read` token can also call the ordinary memory and session APIs even when configured with the knowledge endpoint. Check published pages for excerpts and reference names that should remain private.

Listings are bounded. Knowledge bank listings and searches inspect at most 500 pages per request. Page trees and mental model directories inspect at most 500 pages per request. Check `truncated`, `has_more` and `total_is_estimate` before treating results as complete. Document and memory offsets are limited by a scan of eight batches of 200. Narrow the query if that bound is reached. When earlier claims do not fit the recall budget, `history_omitted` tells you how many histories were left out. Read again with a larger `max_tokens` if the reason for a change matters.

Both retain tools accept `strategy: "default"` or `"exact"`. Exact storage keeps one record and skips automatic fact extraction. Privacy, size and review policies still apply. Custom strategies and observation scopes are unavailable.

Use `update_page_node` with `node_id` or `update_mental_model` with `mental_model_id` to propose edits to an approved live question. Only the selected Markdown properties change. The display name is independent of the path and the written body. A reviewer decides which revision to publish. Approval replaces the old ID with the draft ID. Recheck the listing after approval. An empty `tags` array clears the source filter. A trigger can specify `mode: "full"`, `refresh_after_consolidation: false` and `tags_match`. Tags default to `all_strict`. Folder moves, nested settings and scheduled refreshes are unavailable. Use a full Markdown draft to make other edits. Both page search tools use literal matches and report reciprocal keyword ranks.

A missing grant removes the corresponding tools from discovery. `tags_match` supports `any`, `all`, their strict variants and `exact`. Recall accepts a bounded tree of `and`, `or` and `not` tag groups as an alternative to a flat tag filter. Non-strict matching includes untagged records. Use strict matching when the label must actually be present.

A normal `recall` aims to find relevant records. Use `reflect` for a question that calls for an answer. It can split several explicit questions, check each source, demote passages that lack a requested value and report missing parts. Bank reflection can check up to two separate questions at the default low or medium budget and three at high budget. Additional explicit parts within the six-question parser limit are reported as missing. The SDK also exposes the stricter policy as `evidencePolicy: "answer"`. With Hindsight tools, `rerank.prune: true` selects this policy for `recall`. `rerank.dedup: true` removes repeated bodies after Unicode and whitespace normalization. These controls do not request a separate generation call.

A model asked to synthesize must quote each cited record, using only the wording visible to it. It sees the question date, the date of a statement when known and calendar hints for explicit relative dates. If it returns structured citations alone, Spiegel renders their verified IDs at the end. Answers are rechecked against access changes, versions and consent. Quotation checks establish provenance. They cannot prove the inference or the arithmetic. Treat `answerable: false` as an explicit gap. Missing `answerable` means the question has not been verified. An unsynthesized excerpt may still be helpful for inspection.

Bank reflection fits whole records or a whole answer with its citations into `max_tokens`. A small budget can give `truncated: true`, `status: "partial"` and empty text. Raise the budget to request the rest. Source details requested separately with `include_based_on` are outside this text budget. Daily model allowances estimate the cost of the escaped prompt, schema and maximum reply. A provider's tokenizer and chat template can change the actual count.

`temporal_window` takes inclusive `start` and `end` timestamps. It gives matches in that window a ranking boost. The `min_scores` thresholds use Spiegel's local scales. `keyword` uses reciprocal rank in each visible lexical result list and `semantic` uses vector similarity. Each narrows its own retrieval channel. `reranker` requires a scaled model score, converted through a sigmoid. Without a suitable model there are no qualifying results for that threshold. `final` applies to the returned reciprocal rank. Recalibrate thresholds when switching servers.

This is an endpoint for MCP clients. It does not migrate a Hindsight database, forward calls, accept another service's access keys, implement its REST SDK, run its consolidation models or expose administrative deletion, directives, asynchronous operations or bank management. Unsupported fields and operations fail explicitly. The server identity remains Spiegel. Results can differ from Hindsight on the same corpus.

## Capture and handoff

Use `/mcp?tools=full` for `spiegel_brief`, `spiegel_retain`, `spiegel_append_session` and the native page tools. For a deliberate replacement include `supersedes: [{ id, version }]` with the version you read. A recorded exchange can request `turnEnd: true, handoff: true` to start indexing immediately. The idle flush remains available if indexing takes too long.

For event-driven use [build the harness](architecture.md) and supply `SPIEGEL_URL` (the Worker root), `SPIEGEL_TOKEN` and a per-agent, per-scope state path. Register the command with the host's event system. It expects a hook event on standard input.

```sh
bun run build:harness
node packages/harness/dist/hook.mjs --adapter codex --scope space
node packages/harness/dist/hook.mjs --adapter claude-code \
  --session-scope space --handoff --thoughts \
  --state "$HOME/.spiegel/claude-space.json"
```

Use the [two-event hook example](shared-memory.ja.md#プロジェクトにフックを登録する例) for prompts and final responses. Merge it with the project's existing hook configuration. Replace the path and set the adapter for each host. Add tool events separately only when their capture is appropriate.

The first command after the build only reads. Explicit `--scope` without `--session-scope` also suppresses a session scope inherited from the environment. The second opts into recording prompts, responses and tool events. Review those data flows before enabling it. `--thoughts` asks for timely suggestions. `--search-only` creates a session for conversation search without forming a document. The scope for reading defaults to the session scope. A mismatch is rejected. Returned memories do not authorize a new action. Use the calling application's current approvals.

For a short work request such as “Draft an invitation for the Red Line meeting”, the hook can query the literal subject “Red Line meeting”. Only hits containing that subject are offered as task evidence. Standing instructions still apply. Ambiguous or multi-sentence requests use the original query. A recorded conversation keeps the original prompt. This takes one retrieval call.

The templates enable `SPIEGEL_CONTINUITY=true`. The equivalent SDK settings are `values: {enabled: true, resolve: true, tokens: 400}` and `topics: {enabled: true, tokens: 600}`. Older records are indexed gradually by the queue. A clear correction can remove an earlier statement from a current search while retaining its history. A disagreement, an ambiguous subject or a change to a pinned decision requires checking the sources. These rules cover a bounded set of English and Japanese expressions. Use explicit versioned replacements for important decisions.

## Maintain pages

Open **Wiki**, choose a scope, then write `wiki/index.md` or use **Ask** to look for a decision. A manually edited page is a record in its own right. A live page stores a question under `spiegel_query`. The refresh action and the compatibility tool `get_page` recompute evidence under current permissions. A deleted source is absent on the next read. A copied paragraph in a manually written note and the original session have independent lifetimes. Review all copies when deleting sensitive material.

```markdown
---
aliases: [Release]
tags: [operations]
sources: [raw/notes.md]
spiegel_query: "What is the release window?"
---

# Deployment window

See [[Rollout#Schedule|the schedule]].
```

For several independent lookups type one request per line, starting with `- `. A refresh shows the record IDs for each item and keeps missing items visible. Wiki reads can search three items individually. The default `reflect` budget searches two. A saved note can also use a Markdown properties list.

```yaml
spiegel_query:
  - Which entrance is open?
  - Who has the keys?
spiegel_source_tags: [exhibits, operations]
spiegel_tags_match: all_strict
spiegel_max_tokens: 2048
```

The last three fields are optional. Source tags select records in the same bank. They default to requiring all labels and exclude untagged records. Filtered pages omit the unfiltered timeline and value history. Ordinary page `tags` organize notes. `create_page` and `create_mental_model` copy their tags to both fields. Access still depends on the reader's grants. `spiegel_max_tokens` accepts 256 through 8,192, sets an approximate evidence budget (minimum internal read of 500) and caps the evidence text on the bank endpoint. Metadata and optional source lists are separate.

Use **Check links** for missing or ambiguous notes and isolated pages. **Log** lists each current page by its latest change. **Version history** shows edits to that record and lets you start a draft from an earlier version. Concurrent edits require a reload. The native tools `spiegel_list_pages`, `spiegel_get_page` and `spiegel_draft_page` let an agent browse and submit Markdown for human review. To propose an edit, include the page ID and version. An approved replacement has its own ID.

**Import** previews notes in the browser. Review them and select specific notes before uploading. The browser skips files flagged by the local privacy check, hidden files, non-Markdown files, colliding names within a selection and paths in use. Its batch limits are 500 files and 32 MiB. The CLI handles larger collections and can write a fresh export tree.

```sh
bun run build:cli
node packages/cli/dist/spiegel.js wiki inspect ./wiki --prefix wiki
node packages/cli/dist/spiegel.js wiki import ./wiki --prefix wiki --dry-run
# The next commands contact the configured Worker.
node packages/cli/dist/spiegel.js wiki import ./wiki --prefix wiki --scope space --execute
node packages/cli/dist/spiegel.js wiki list --scope space
node packages/cli/dist/spiegel.js wiki lint --scope space
node packages/cli/dist/spiegel.js wiki ask "What is the release window?" --scope space
node packages/cli/dist/spiegel.js wiki export ./new-export --scope space
```

Use an owner credential for the import. Preview uses strict filtering, even for a personal server. `--personal` deliberately relaxes the local check for an owner-only archive. `--details` can display sensitive paths. An import skips a file changed since inspection, reports conflicts and never rewrites the original vault. Each note supports up to 60,000 UTF-16 code units. The server still applies its own privacy rules. The exporter refuses an existing folder and aborts if it detects a version change during the export. Inspect partial exports before retrying with a new directory.

This supports Markdown, common properties, aliases, relative note links, backlinks, headings and task lists. Custom YAML, attachments, Canvas, Dataview, plugins and two-way filesystem sync are outside this importer. Keep your original vault and verify links, sources and a round trip before moving your workflow.
