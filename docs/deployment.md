# Deployment

Spiegel runs as one Cloudflare Worker with a D1 database, Workers AI and static assets for the dashboard. Vectorize, R2 and Agent Memory are optional.

## Requirements

- Bun 1.4 or later
- Wrangler 4, signed in with `wrangler login`
- A Cloudflare account with D1 and Workers AI enabled

## Deploy with the CLI

From a clone of this repository:

```sh
bun install
bun run build
bun packages/cli/src/index.ts deploy --name my-spiegel --dry-run
bun packages/cli/src/index.ts deploy --name my-spiegel --with vectorize
# Workers Free plan: a 256-dimension index and the free preset.
bun packages/cli/src/index.ts deploy --name my-spiegel --free
# Preview a new text-only index for BGE-M3.
bun packages/cli/src/index.ts deploy --name my-notes --embedding bge-m3 --dry-run
```

`--dry-run` prints the plan, including the tier, without touching the account. A real run asks you to type the name to confirm. It then:

1. creates or reuses the D1 database named after the deployment,
2. creates the optional resources given with `--with` (`vectorize`, `r2`, `agent-memory`); `--free` and `--embedding bge-m3` each add Vectorize,
3. applies the D1 migrations (`0001_init.sql` to `0019_standing.sql`),
4. stores a fresh random `SETUP_TOKEN` secret and prints it once,
5. deploys the Worker and checks `/api/status`.

The generated Wrangler configuration lives in a temporary directory and is removed afterwards. The repository `wrangler.jsonc` is not modified.

## Upgrading to v3

v3 adds these migrations and no required binding:

- `0005_v3.sql`: `sp_memory_context` (context headers), an index on scope, source and sequence for drilldown, `sp_media_assets` for retained images, and triggers that queue deletion of an image's R2 copy when the asset is deleted or its memory is unapproved, held, moved or given a new scope generation.
- `0006_sessions.sql`: `sp_sessions`, `sp_session_turns` and the `sp_session_turns_fts` index for agent sessions.
- `0007_efficiency.sql`: `sp_media_thumbs` (image previews of at most 32 KB) with the `sp_media_thumbs_stale` trigger, the `sp_fact_vector_dropped`, `sp_fact_vector_deleted`, `sp_digest_member_lifecycle` and `sp_principal_suspended_media` triggers, and partial indexes on memories that hold a vector (by scope and status, and superseded or historical ones).
- `0008_sessions_hardening.sql`: `sp_session_seen` (retry deduplication across `dropSavedTurns`, backfilling existing un-dropped turns on upgrade) and `sp_session_progress` (sub-turn chunk cursor for bounded D1 flushes).
- `0009_sessions_review.sql`: `sp_session_review` (persisting explicit `status: "proposed"` per session turn and across in-progress partial flushes so subsequent or resumed flushes stay in review even when `auto_approve_agent_writes` is enabled).
- `0010_session_window.sql`: `sp_session_window` (legacy single-boundary table pinning the ending turn `seq` of an in-progress flush page).
- `0011_session_boundaries.sql`: `sp_session_boundaries` (backfilling live `sp_session_window` rows, clearing `sp_session_window`, and storing ordered turn-`seq` boundaries for both active page ends and inspected review ceilings so neither bounded resumes nor later appends cross inspected chunk boundaries).
- `0012_session_review_boundaries.sql`: one-time backfill of legacy pre-0012 `sp_session_review` interval ends (`seq > 0`, `flushed_seq < seq <= last_seq`, no reviewed `seq + 1 <= last_seq`) into `sp_session_boundaries`, gated by `sp_migrations` so re-applying it never turns new per-turn `append({ status: "proposed" })` marks into boundaries.
- `0013_containment.sql`: adds `sp_session_authors` (per-run turn writer tracking for session flushes), `idx_sp_memories_notes`, `idx_sp_memories_unconfirmed`, triggers `sp_writer_suspending`, `sp_writer_suspended` and `sp_writer_resumed` (hiding and clearing copies of `authority='observed'` rows when a writer is suspended and re-queuing sync on resume), and one-time `sp_migrations`-gated backfills marking prior self-approved agent rows, `system`-flushed session rows and their derived AI facts as `observed` (preserving rows whose current revision was edited by another principal).
- `0014_zero_approval.sql`: adds `sp_scope_modes` (no row means `auto`; owner opt-in `approve` for shared/organization scopes), `sp_commits` (ledger of auto-applied memories and skills with `run` IDs for `undo`), `sp_covers` (replacement stack preserving locked/person-approved rows underneath), `idx_sp_memories_learned`, and the `sp_cover_replaced` trigger.
- `0015_cell.sql`: adds the additive, idempotent `sg_*` vNext cell schema (123 statements, leaving all v3 `sp_*` tables intact).
- `0016_exchanges.sql`: adds `sp_memory_exchange` (the exchange of a conversation a chunk belongs to) and `sp_session_exchange` (the exchange still open at the next flush). It also turns reranking on and raises the search budget to 2,000 calls and 10,000,000 tokens a day, only where AI was never turned on and none of these values was ever changed. Any other deployment keeps its settings; to follow, set Rerank to `on` and the budget on the Settings page.
- `0019_standing.sql`: adds `sp_standing`, the places of lasting instructions and preferences in what people said, and `sp_ledger`, which stays empty until `values.enabled` or `topics.enabled` is set. The five-minute cron reads the memories stored before, 40 a run.

All of them are additive and idempotent. Running `spiegel deploy` again, or `wrangler d1 migrations apply DB --remote`, applies them; otherwise the Worker checks `sp_migrations` in a single query on cold start and applies any missing migration on its first request. Existing memories get no context header, no extracted facts and no place in an exchange until they are written again, and a conversation stored before `0016` is found as before. After upgrading, verify `GET /api/settings`: environments that explicitly persisted `auto_approve_agent_writes: false` stay OFF until flipped with `PATCH /api/settings`.

## A personal memory and its size

Both Wrangler configs set `SPIEGEL_PRIVACY` to `personal`: names, contacts, dates and numbers are stored as written, and only credentials, payment card numbers and the private terms you list are removed. Delete the variable when others read the memory. Anything but `personal` means the strict rules. The CLI follows the same variable, or `privacy` in its config file, and is personal by default.

Conversation turns are kept for good unless a session sets `retentionDays`. A message of more than 20,000 characters is stored as several turns; only the arguments of tool calls are still shortened beyond that length. Twelve coding sessions took about 1.1 MB of D1 each with tool output and 0.6 MB without, vectors not counted. D1 holds at most 10 GB per database on the paid plan and 500 MB on the free plan (checked 2026-12-24), so that is about 9,000 or 450 such sessions with tool output. Spiegel does not warn or delete when the database fills up; writes then fail. Watch the size in the Cloudflare dashboard.

## Progressive vNext cell rollout (`SPIEGEL_CELL_MODE`)

The vNext `sg_*` cell stays dormant by default (`runtime.cellMode = "off"`, DO bindings remain frozen). Operators roll out and roll back without dropping v3 tables via `SPIEGEL_CELL_MODE` or `PATCH /api/settings` (`{ "cell_mode": "off" | "shadow_write" | "shadow_read" | "read" | "write" }`, audited without rotating `consent_generation`):

1. `shadow_write`: seeds existing v3 state lazily into `sg_*` (never copying held text) and mirrors mutations.
2. `shadow_read`: compares `recall` and `brief` against guarded `sg_true` visibility while continuing to return v3 results.
3. `read` / `write`: gates `recall` and `brief` through `sg_true`.
4. Rollback: set `cell_mode` back to `"off"` (or redeploy with `SPIEGEL_CELL_MODE=off`); v3 `sp_*` tables remain intact and serve immediately.

## Free and paid plans

`SPIEGEL_TIER` (`paid` by default, or `free`) and `SPIEGEL_EMBEDDING_DIMS` decide how much work one deployment does. With the default Gemma embedding, `spiegel deploy --free` sets them to `free` and `256`, creates a 256-dimension Vectorize index named `<name>-memories-256` (a paid deployment uses the 768-dimension `<name>-memories`), sets a single `"*/5 * * * *"` cron trigger (`nightlyInCron: true`), and leaves R2 out unless you add `--with r2`.

| Setting                                                           | Paid (default)             | Free (`SPIEGEL_TIER=free`)                                                                                                                       |
| ----------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gemma dimensions (`SPIEGEL_EMBEDDING_DIMS`)                       | 768                        | 256                                                                                                                                              |
| Queue items per cron run (`runtime.queueLimit`)                   | 15                         | 4                                                                                                                                                |
| Fact extraction calls per run (`runtime.extractLimit`)            | 5 (pack up to 4)           | 2 (pack up to 2; batched fact writes with D1 budget deferral)                                                                                    |
| Digests, proposals and expired turns per sweep (`sweepLimit`)     | 200                        | 100                                                                                                                                              |
| Idle sessions flushed per cron run                                | 20                         | 1 (incremental cursor + `sp_session_progress`)                                                                                                   |
| D1 call budget guard per cron run (`d1Budget`)                    | 400                        | 44 (invocation-wide budget counting `open`/`ensureSchema` and `pruneSessions`, reserving trailing calls for deletes/state/lease)                 |
| Scopes per nightly consolidation                                  | `night.scopes` (4)         | `runtime.nightlyScopes` (1)                                                                                                                      |
| Nightly consolidation runs from                                   | the daily trigger          | tail of the queue cron when `done === 0` and > 2 s remain (`nightlyInCron`); 24 hours after the last one, every other run skips the queue for it |
| Vector of a fully extracted memory (`vector.skipExtractedParent`) | kept                       | kept; `true` drops it while one of its facts has a vector                                                                                        |
| Vectors of superseded and historical memories (`purgeInactive`)   | kept                       | dropped; full-text search still finds them                                                                                                       |
| Dense leg (`lazyDense`)                                           | runs with the lexical legs | skipped when the lexical legs settle the question                                                                                                |
| Vectorize partitions (`partitionMode`)                            | one per scope              | one public and one internal (`coarse`)                                                                                                           |

With Gemma, `SPIEGEL_EMBEDDING_DIMS` accepts 128, 256, 512 or 768. `mrlSlice` L2-renormalizes reduced prefixes (`dims < vec.length`), preserves input values at full dimensions (`dims === vec.length`) and rejects all-zero or non-finite vectors in both cases. The Vectorize index must have the same number of dimensions, and `spiegel deploy` creates only 768- and 256-dimension Gemma indexes, so create the index yourself for 128 or 512. Under the free tier the preset's `runtime` and `vector` objects replace those in `sp_settings.config_json`. A host that embeds the core library passes its own `config` to `withPreset("free", config)`; a `runtime` or `vector` object there replaces the preset's whole object too, so spread `freePreset().runtime` into it to change a single value.

Choose the tier when you create a deployment. Spiegel does not re-embed stored memories when the tier or the dimensions change: their vectors stay where they were written (another index, or per-scope partitions), so the dense leg misses them until they are written again. The full-text legs still find them.

### Optional multilingual text retrieval

For a **new** installation, `deploy --embedding bge-m3` selects [Workers AI BGE-M3](https://developers.cloudflare.com/workers-ai/models/bge-m3/) and provisions a separate 1,024-dimensional cosine index named `<name>-memories-m3` on either tier. The default remains Gemma. BGE-M3 embeds text only. If you use direct image embeddings, keep Gemma. Existing records are not re-embedded by deployment. Use a separate name, database and index to evaluate a change. Re-ingest original documents with their intended visibility before switching readers.

For manual setup, configure a 1,024-dimensional Vectorize binding, `SPIEGEL_EMBEDDING_MODEL="@cf/baai/bge-m3"` and `SPIEGEL_EMBEDDING_DIMS="1024"`. The reranker is a separate decision. The following example uses a trusted [Text Embeddings Inference](https://huggingface.co/docs/text-embeddings-inference/) service running [bge-reranker-v2-m3](https://huggingface.co/BAAI/bge-reranker-v2-m3).

```json
{
  "SPIEGEL_EMBEDDING_MODEL": "@cf/baai/bge-m3",
  "SPIEGEL_EMBEDDING_DIMS": "1024",
  "SPIEGEL_RERANK_URL": "https://your-service.example/rerank",
  "SPIEGEL_RERANK_MODEL": "BAAI/bge-reranker-v2-m3",
  "SPIEGEL_RERANK_FORMAT": "tei",
  "SPIEGEL_RERANK_SCALE": "logit",
  "SPIEGEL_RERANK_TIMEOUT_MS": "12000"
}
```

The external endpoint receives the query and eligible excerpts. Check that it may process the data in every participating scope. Keep bearer tokens in Worker secrets. Remove the template's `SPIEGEL_JUDGE_MODEL` to use the measured pair without a final judge. There is no external endpoint by default. Enabling BGE-M3 alone keeps the existing reranker and judge.

On Japanese queries with a usable dense leg and term statistics, this pair reads up to 60 passages in a single reranking pass with an estimated 52,000-token ceiling. It reserves space for close vector matches and allows multiple ranked passages from the same document. Use `dedupe: "source"` to request just one. `drilldown: true` requests a second pass where available. Set `languages.ja.passageRanker` to `null` in the core configuration to disable this profile. A long multiline Japanese request may use up to three vector lookups per partition, batched in one embedding call. Budget for the extra lookups and measure latency before raising a daily limit.

For long manuals, `spiegel retain file.md --scope project --paragraphs` or `chunk: "paragraph"` prefers section and sentence boundaries within 800 UTF-16 units. Session transcripts keep their exchange boundaries. Keep the same mode for retries. Existing `auto` splits are unchanged.

## First login

The setup token creates the owner credential once:

```sh
curl -s -X POST https://YOUR-WORKER.example.workers.dev/api/setup \
  -H 'Content-Type: application/json' \
  --data '{"setup_token":"SETUP_TOKEN_VALUE"}'
```

The response contains an owner token (`sp_owner_...`). A second call returns `410`. The Worker refuses a `SETUP_TOKEN` shorter than 32 characters; `spiegel deploy` generates a 64-character one. Open the Worker URL in a browser and sign in with the owner token; the dashboard stores a separate session token in a `HttpOnly`, `Secure`, `SameSite=Strict` cookie for up to 12 hours and revokes it when you sign out.

If the owner token is lost, `POST /api/recover` with the same setup token revokes every token (owner, agent and dashboard sessions) and issues a new owner token. Issue new agent tokens afterwards. Rotate the secret with `wrangler secret put SETUP_TOKEN` when you no longer need recovery.

## Agent tokens

Sign in as the owner and open **Wiki → Connect AI** to choose a scope, create separate expiring keys for clients and copy configuration templates. The default key can only read published wiki content. For a memory client, choose **Memories and conversations**. The HTTP equivalent for an agent that reads and writes ordinary memories is shown below.

```sh
curl -s -X POST https://YOUR-WORKER.example.workers.dev/api/tokens \
  -H "Authorization: Bearer $OWNER_TOKEN" -H 'Content-Type: application/json' \
  --data '{"label":"laptop agent","grants":["read","write"],"scopeKeys":["space"]}'
```

- For wiki clients use `"grants":["wiki:read"]` or `"grants":["wiki:read","wiki:draft"]`. These grants are separate from ordinary memory grants. Use the fixed `/mcp/kb/space/` route with the appropriate scope in place of `space`. Submitting a draft requires review before publication.
- For general memory clients `grants` is a subset of `read`, `write` and `write:approved`. By default (`review_mode = 'auto'` and `auto_approve_agent_writes` defaulting ON), clean or redacted agent writes across all memory kinds apply immediately as `authority='observed'` with a `sp_commits` entry and can be undone via `undo`. Writes wait for review (`status: "proposed"`) when the scope opts into `review_mode = 'approve'`, global `auto_approve_agent_writes` is OFF (`SPIEGEL_AUTO_APPROVE_AGENT_WRITES="false"` or `"0"`), a privacy hold or prompt-injection detection triggers, or `status: "proposed"` is explicitly requested.
- `scopeKeys` must be scopes the owner can see. Each token also gets a private `agent:` scope.
- Add `expiresAt` (a future time in milliseconds since the epoch, as an integer) to make the token expire. `label` is at most 128 characters and cannot be `dashboard`, which marks dashboard sessions.

`GET /api/tokens` lists the 100 most recent tokens (dashboard sessions are not listed) and `DELETE /api/tokens/ID` revokes one, together with the dashboard sessions signed in with it. The token value is shown only in the creation response.

## Clients

For a shared instance, set `SPIEGEL_PRIVACY=strict` before the first import. Assign each client a separate scoped token. Use `approve` mode for decisions that require human review. The [shared memory guide](shared-memory.md) includes examples for Hindsight, native MCP, hooks and the Wiki.

Both deployment templates include `/mcp` and `/mcp/*` in `assets.run_worker_first`. Preserve both patterns when upgrading. Use `/mcp/space/` for one Hindsight bank or `/mcp/` to select a bank in a tool call. The default for the latter is `SPIEGEL_DEFAULT_BANK` or `space`. Set `SPIEGEL_MCP_DIALECT=hindsight` for clients that require the bare path `/mcp`. Other clients can select their tools explicitly using `?tools=hindsight`, `?tools=slim` or `?tools=full` on `/mcp`.

`SPIEGEL_CONTINUITY=true` enables the value and topic indexes in the templates. The queue builds them for older records in batches. To disable them, remove the variable. Immediate sharing of a recorded turn also requires opting in to [handoff](shared-memory.md#capture-and-handoff) in the host.

- MCP: `POST /mcp` with `Authorization: Bearer TOKEN`. Templates for common clients are in `AI_Instructions/`. The templates select `/mcp?tools=full`, including `spiegel_undo` and the wiki tools when allowed by the token. By default (`review_mode = 'auto'`, `auto_approve_agent_writes` ON), clean or redacted writes through MCP (`spiegel_retain`, `spiegel_append_session` flushes and `spiegel_distill`) apply immediately as `authority='observed'` (even with the owner token) and return `commit_id` / `previous_id` / `run`; `spiegel_retain` also accepts `supersedes: [{ id, version }]` (up to 16 entries, checked by version). Writes wait for review only when the scope opts into `review_mode = 'approve'`, global `auto_approve_agent_writes` is OFF, privacy holds or prompt-injection detections trigger, or `status: "proposed"` is explicit.
- CLI: set `SPIEGEL_URL` and `SPIEGEL_TOKEN`, or write both to `~/.config/spiegel/config.json` with mode `0600`. `--token` also works but stays in shell history and process lists. The CLI refuses plain HTTP except for loopback hosts, and checks retained text and recall, reflect and brief questions with the privacy redactor before sending them. `spiegel health` reads the health and settings endpoints, which need the owner token.

The CLI commands are `retain`, `recall`, `reflect`, `brief`, `dream`, `health`, `sync`, `principals`, `revoke`, `recent`, `undo`, `mode`, `sessions` and `deploy`. Three came with v3 (and `recent`, `undo`, `mode` with zero-approval v4):

```sh
# Attach up to four PNG, JPEG, WebP or GIF images of at most 5 MB each.
spiegel retain --scope space --image whiteboard.png --image receipt.jpg notes.md
# Two-step recall: follow-up queries for missing aspects, optional cited answer.
spiegel reflect --scope space --max-subqueries 3 --synthesize --include-profile "What did we decide about the release train?"
# Agent sessions.
spiegel sessions append build-42 --scope space --role user --id m1 --content "Ship the release train on Friday" --turn-end
spiegel sessions append build-42 --scope space --role tool --id m2 --tool-call-id c1 --tool-name shell --tool-output - < build.log
spiegel recall "why did the build fail" --sessions
spiegel sessions search release train --session build-42 --role user --context-turns 1
spiegel sessions get build-42 --after-seq 10
spiegel sessions list --scope space
spiegel sessions flush build-42
```

`retain --image` checks each file's leading bytes and size before reading the body and sends the text and all images in one `multipart/form-data` request to `/api/retain/media`, each image as an `image` part built from its bytes, so local file names stay on the machine. `reflect` also takes `--limit`, `--max-tokens`, `--reference-time`, `--tz` and `--explain`. `sessions append` sends one message: `--content` for what was said, `--tool-calls JSON` for an assistant's calls, and `--tool-output` with `--tool-call-id` and `--tool-name` for a result (`-` reads standard input). `--messages FILE` sends a JSON array, in batches of 100. `recall --sessions [--exclude-session ID]` adds matching turns. `--search-only` and `--chunking fixed|scan` take effect when the append creates the session. The CLI scrubs message content and search questions like retained text, and checks session IDs locally for e-mail and phone patterns before sending (the server enforces the full private-term dictionary plus regex patterns with `409 PRIVACY_HOLD`), since the ID becomes the source reference `session:<id>` of every memory the session teaches.

## REST routes added in v3

| Route                         | Grant | Purpose                                                                                                                                                                                                                                                         |
| ----------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/reflect`           | read  | Two-step recall. Body: `query`, optional `scope`, `filter`, `limit` (1–50), `maxTokens` (500–32,000), `maxSubqueries` (1–3), `synthesize`, `includeProfile`, `referenceTime`, `timeZone`, `audience`, `explain`.                                                |
| `POST /api/retain/media`      | write | Retain a memory with one to four images, as JSON (`media: [{ dataBase64, mimeType }]`) or `multipart/form-data` (a `payload` JSON field and `image` or `file` parts). The body is limited to 8 MiB. A held write answers 409 `PRIVACY_HOLD` like `/api/retain`. |
| `GET /api/memories/:id/media` | read  | List the image assets of a memory the caller can see or manage.                                                                                                                                                                                                 |
| `GET /api/media/:id`          | read  | The stored bytes of a synced image, or its preview when there is no R2 copy, with `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.                                                                          |
| `POST /api/undo`              | write | Undo an auto-applied write by `{ commit }`, `{ memory }`, `{ skill }` or `{ run }`. Returns `{ undone, restored, left, more }` (up to 200 per call). Agents can undo only their own writes.                                                                     |
| `GET /api/commits`            | read  | Paginated ledger of auto-applied commits (`changes=1`, `scope`, `run`, `limit`, `cursor`).                                                                                                                                                                      |
| `GET /api/scopes`             | read  | Lists accessible scopes and their `modes` (`auto` by default, or `approve`).                                                                                                                                                                                    |
| `POST /api/scopes/mode`       | admin | Owner-only toggle `{ scope, review_mode: "auto" \| "approve", expected }`; returns `409` on stale `expected`.                                                                                                                                                   |

`POST /api/recall` accepts the new recall options: `limit` and `fill` up to 50, `maxTokens`, `spanPreserve`, `includeProfile`, `drilldown`, `also` (up to three other wordings of the question), `frame: "exchange"`, which together with `maxTokens` also returns the leading document in longer passages, and `sessions` (matching session turns, tool output included, as `session_evidence`; see `architecture.md`). `GET /api/memories/:id?around=N` adds up to ten chunks before and after the memory from the same source. `POST /api/retain` accepts `contextHeader` and `extractFacts`. Give a document its file name or heading in `title`: every chunk carries it to the search and to the reranker, and a question often names the document. A JSON `media` entry of `/api/retain/media` may carry `thumbnailBase64`, a preview of at most 32 KB that is served when no R2 copy exists. Query strings (`query`) are capped uniformly at 1,024 UTF-16 code units (JavaScript `.length`) across `spiegel_recall`, `spiegel_reflect`, `spiegel_search_sessions`, core and the Dashboard (with `search_sessions` also requiring at least one non-whitespace character), so astral characters such as `"𠮷"` count as 2 units (at most 512 astral characters).

### Sessions

| Route                                    | Grant          | Purpose                                                                                                                                                                                                    |
| ---------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/sessions`                      | read           | Sessions in the caller's scopes, most recently active first. Query: `scope` (repeatable), `cursor`, `limit`.                                                                                               |
| `POST /api/sessions/search`              | read           | BM25 search over turns. Body: `query`, optional `scope`, `sessionId`, `excludeSessionId`, `role`, `after`, `before`, `limit`, `contextTurns`.                                                              |
| `GET /api/sessions/:sessionId`           | read           | A session and its turns. Query: `scope`, `afterSeq`, `limit`. 404 when the session does not exist or the caller cannot see it.                                                                             |
| `POST /api/sessions/:sessionId/append`   | write          | Body: `scope`, `messages` (1 to 100, each with an `id` and a `role`), optional `turnEnd`, `session` settings and `status: "proposed"`. Chat-completions names (`tool_calls`, `tool_call_id`) are read too. |
| `GET /api/sessions/:sessionId/thoughts`  | read           | Thoughts that wait for their acknowledgement, and `checking`. Query: `scope`, `audience`. Changes nothing.                                                                                                 |
| `POST /api/sessions/:sessionId/thoughts` | read and write | The same after `ackedThought`. Body: optional `scope`, `ackedThought`, `audience`.                                                                                                                         |
| `POST /api/sessions/:sessionId/flush`    | write          | Flushes unflushed turns into memories. Body: optional `scope`, `force` (also flushes a search-only session) and `status: "proposed"`. 403 when the session is missing or hidden.                           |
| `DELETE /api/sessions/:sessionId`        | write          | Deletes the session and its turns; needs `write:approved` (not as an agent) or ownership of the session. Query: `scope`. `{ "removed": 0 }` when nothing matched.                                          |

`session: { "thoughts": true }` on an append turns thoughts on for that session: Spiegel then looks in the background for a memory that matters to the work and returns it with a later append as `thoughts`, next to `checking`. Each has a `seq` and a `text` ready to show to the agent. Send the highest `seq` shown as `ackedThought` with the next append, and the IDs of memories the agent has seen as `knownMemories` (up to 100). `holdThoughts: true` leaves them for a later append, for turns whose answer the agent does not see. `audience` limits them to what one user of a shared token may read. It is off by default, needs enabled and consented AI and spends the background budget; `architecture.md` lists the limits. MCP has the same fields except `holdThoughts` on `spiegel_append_session`, and `spiegel_session_thoughts` reads and acknowledges.

A session ID matches `^[a-zA-Z0-9._:@-]{1,128}$` and cannot be `.` or `..`; any other ID is refused with 400 before the grant check, and IDs matching an e-mail address, phone number (including hyphen- or underscore-prefixed forms) or server private term are rejected with 409 `PRIVACY_HOLD` on the server unless `SPIEGEL_PRIVACY` is `personal`, which refuses only credentials and private terms (the CLI applies its own `SPIEGEL_PRIVACY` before sending). One ID can exist in several scopes: single-session `GET`, `POST /flush` and `DELETE` without `scope` return 409 `CONFLICT`, whereas `POST /api/sessions/search` with omitted `scope` searches across all of the caller's readable scopes. Request bodies are limited to 256 KB (413). `POST /api/sessions/search` is a read route registered before the `:sessionId` routes: `POST` always searches, and `GET /api/sessions/search` opens a session named `search`.

By default (`review_mode = 'auto'`, `auto_approve_agent_writes` ON), every session flush (REST, CLI, dashboard Flush button, MCP `spiegel_append_session` and the idle cron flush) applies clean or redacted turns immediately as `authority='observed'` unless the scope opts into `approve`, global `auto_approve_agent_writes` is OFF, privacy/injection checks trigger, or `status: "proposed"` was persisted per turn/partial flush in `sp_session_review` (migration `0009_sessions_review.sql`); `session.append` checks caller and session/owner active status atomically inside `session.advance`. Idle cron flushes run with the recorded per-run author principal from `sp_session_authors` (skipping sessions with any suspended author, forcing `proposed` for legacy authorless sessions and agent writes in internal scopes, and rechecking author suspension atomically inside the flush batch). Expired turns are filtered immediately on read, search and flush. Forgetting a memory learned from a session returns `{ removed, sessions: [{ id, scope }] }` when turns still remain in that session so callers know session search still finds the original words.

MCP adds `spiegel_list_sessions` (`scope`, `limit` 1–100, `cursor`), `spiegel_search_sessions` (`query` up to 1,024 UTF-16 code units with at least one non-whitespace character, `scope`, `sessionId`, `role`, `after`, `before`, `limit` 1–50, `contextTurns` 0–5) and `spiegel_get_session` (`sessionId`, `scope`, `afterSeq`, `limit` 1–200) for the `read` grant, `spiegel_append_session` (`scope`, `sessionId`, `messages`, `turnEnd`, `session`) for the `write` grant, and `spiegel_undo` (`commit`, `memory` or `run`) for reverting auto-applied writes (17 tools total). `spiegel_retain` accepts `supersedes: [{ id, version }]` (up to 16 entries) and whitelists allowed fields (reporting stripped names in `ignored`, whereas SDK/REST `retain` and `forget` reject unknown fields with `400 INVALID_INPUT`). `spiegel_recall`, `spiegel_reflect`, `spiegel_search_sessions`, core and the Dashboard share the unified 1,024 UTF-16 code unit (JavaScript `.length`) query limit, so astral characters such as `"𠮷"` count as 2 units (up to 512 astral characters).

Owner tokens also receive `principal` and `state` on each entry of `GET /api/tokens`, and may call `POST /api/principals` with `{ "ref": "...", "action": "suspend" | "resume" }` (in addition to `POST /api/principals/:ref/suspend|resume`) to suspend or resume a principal without suspending themselves or `"owner"`.

The dashboard's Sessions tab lists sessions with their mode (learning or search-only), chunking and flush progress, opens a session's turns 200 at a time with tool output folded, searches turns as you type and has a Flush button for learning sessions with unflushed turns.

## Export and import

`GET /api/export` returns up to 100 approved memories per page as NDJSON, with the next cursor in `X-Next-Cursor`. Each line carries the scope, text, names, tags, times, lifecycle, the internal flag, the source with its sequence number and visibility key, and the place of the text in its conversation, so `POST /api/import` restores the same audience and `frame: "exchange"` works on the imported memories. Import checks every row before storing the first: each must be an object with a string `scope` and `body`, and an `internal` flag, when present, must match the scope name. A row that fails while being stored stops the import with the rows before it kept and counted in the audit log. A memory that one line cannot carry is left out and counted in `X-Skipped`: held memories, memories with more than one source (summaries and cards) and memories whose internal flag was set by a source change rather than by the scope name. Revisions, review state, usage, edges and external copies are not exported.

## Scheduled work

`wrangler.jsonc` registers two cron triggers. On Workers `scheduled()`, a single-query `ensureSchema` cold start and an invocation-wide Free-tier D1 call budget count `open`/`ensureSchema` and `pruneSessions` before passing the remaining budget to `jobs.queue({ d1Budget })`, keeping cold-start executions within Cloudflare D1's 50-call Free limit. The five-minute trigger drains up to `runtime.queueLimit` items of the copy queue (vector sync with semantic neighbour links, R2 and Agent Memory copies, and queued fact extraction with at most `runtime.extractLimit` model calls, batching fact writes on Free and deferring cleanly on tight D1 budgets while leaving pending queue rows untouched without burning attempts, leaking locks or marking parents extracted prematurely), retries pending work, sweeps stale summaries, cards and extracted facts and orphaned task proposals `runtime.sweepLimit` at a time, drops the vectors of superseded and historical memories when `vector.purgeInactive` is set, flushes idle agent sessions (up to 20 per run on Paid, 1 per run on Free, advancing the incremental flush cursor and `sp_session_progress` within the `d1Budget` call guard of 44 on Free / 400 on Paid), deletes up to `runtime.sweepLimit` expired session turns (200 on Paid, 100 on Free), and deletes ended dashboard sessions. Each run stops starting new queue items after 20 seconds or when the remaining `d1Budget` reaches the trailing reserve. The daily trigger runs nightly consolidation, including profile and timeline cards, for `night.scopes` scopes (4 by default; `runtime.nightlyScopes` under the free tier, where the five-minute trigger runs it at the tail of an idle tick when `done === 0` and more than 2 seconds remain, and once 24 hours have passed without one, every other tick skips the queue for it). Consolidation runs at most once per UTC day and reads `limit + 1` scopes so the cursor wraps on the last real page without wasting an empty UTC day. `GET /api/health` reports `night_cycle_days`, the days one pass over all scopes takes.

An external copy whose deletion failed ten times is marked exhausted and shown in health. Retry those with `POST /api/sync` and `{"retryExhausted": true}`.

## Optional bindings

| Option         | Resource                                     | Purpose                                              |
| -------------- | -------------------------------------------- | ---------------------------------------------------- |
| `vectorize`    | Vectorize index, 768 dim (256 with `--free`) | Dense retrieval leg                                  |
| `r2`           | R2 bucket                                    | Disposable copies of approved memories, image bytes  |
| `agent-memory` | Agent Memory namespace                       | Additional retrieval leg backed by Cloudflare memory |

A new deployment starts with Rerank `on`, which takes effect once Workers AI is turned on with consent. The cross-encoder then verifies weak matches and orders the rest; set it to `auto` or `off` on the Settings page. At the Workers AI prices of 2026-12-23 `bge-reranker-base` costs 283 neurons per million tokens, so the default search budget of 10,000,000 tokens a day uses at most 2,830 of the 10,000 free neurons. Calls to a language model draw on the same budget at 20 tokens each while the budget has its default size or more; 30,000,000 tokens and 6,000 calls a day are at most about 8,490 neurons. The calibrated gates (reranker admission, the floor, the margin for weak matches and the near-tie band) need to know whether the reranker returns logits or probabilities: set `SPIEGEL_RERANK_SCALE` to `logit` or `probability`. Without it the reranker only reorders. A live probe of Workers AI `@cf/baai/bge-reranker-base` confirmed it returns probabilities in `(0, 1)` with a floor near `3.73e-5` (logit `-10.195`), so both wrangler configs set `SPIEGEL_RERANK_SCALE` to `probability`.

Both wrangler configs also set `SPIEGEL_JUDGE_MODEL` to `@cf/cloudflare/clef-flash`, a decision model that reads the leading candidates of a reranked recall last and orders them (`docs/architecture.md`). It costs 3,455 neurons per million tokens, about 12 times the reranker: 31 to 50 neurons for a recall over conversations, 58 over long documents and 22 over short passages in the development runs of round 10, on top of 2 to 8 for the reranker. Each of those tokens counts 12 against `search_daily_tokens`, whatever its size, and the judge stops when half of the day's search tokens or calls are spent, so the 2,830 neurons above stay the limit of a day. Both share that budget, so a day holds fewer reranked recalls with the judge than without it. As the engine counted them in the development runs of round 10:

| Recalls a day with the default budget | Without the judge | With the judge: judged, then reranked only |
| ------------------------------------- | ----------------: | -----------------------------------------: |
| over conversations                    |        547 to 602 |                  25 to 33, then 273 to 301 |
| over long documents                   |               410 |                               20, then 205 |
| over short passages                   |      658 to 1,384 |                  42 to 56, then 329 to 692 |

For a question in Japanese the judge also reads when the gate admitted nothing, so it runs on nearly every recall: 868 of 872 development questions instead of 542 (`languages` in `docs/architecture.md`; `languages: {}` in the configuration turns this off).

The judge reads up to 24 leading candidates and 16 more passages of a long document; until round 10 it read 8 and 16. The engine charges its tokens before they are sent, by an estimate of 1 to 1.3 times the real count. With `search_daily_tokens` 30,000,000 and `search_daily_calls` 6,000 a day holds three times as many judged recalls: 75 to 100 over conversations, 60 over long documents, 125 to 170 over short passages. `rerank.final.top: 8` goes back to about half of the cost and 3 points less found@8 (Round 10 of `benchmarks/TUNING.md`).

After that, recall falls back to D1 until the next day. Raise `search_daily_tokens` for more, at 283 neurons per million, or remove `SPIEGEL_JUDGE_MODEL`. With the default settings the judge sends at most six requests a recall, the number of connections a Worker may open at a time, each with four passages, or up to seven where a long document is read further, and a limit of 1.5 seconds; Workers AI allows 500 requests a minute. Of 150 single requests with four passages, six at a time, half took 0.36 seconds or less and none more than 1.1; 40 passages took no longer than 24. That was measured through a local Worker with a remote binding; a deployed one has not been timed. The judge reads all its passages or none: with `search_daily_tokens` 500,000, the value of installations from before migration `0016`, half of a day does not hold one reading of a long document, so raise it. Remove `SPIEGEL_JUDGE_MODEL` to keep the reranker's order. `@cf/cloudflare/clef`, `@cf/cloudflare/clef-2` and `@cf/cloudflare/clef-omni` are accepted too, but only `@cf/cloudflare/clef-flash` was measured. Any other name leaves the judge off. `GET /api/settings` names the model in use under `models.judge`, or `null`.

To use an external reranker instead of Workers AI (for example a hosted `bge-reranker-v2-m3`, `gte-reranker-modernbert-base` or `Qwen3-Reranker-4B` endpoint), set `SPIEGEL_RERANK_URL` (HTTPS only, except loopback HTTP for local testing; userinfo is rejected), optional `SPIEGEL_RERANK_TOKEN` (sent as a bearer token), a non-`@cf/` `SPIEGEL_RERANK_MODEL` and `SPIEGEL_RERANK_SCALE`. Redirects are never followed (`redirect: "manual"`, any 3xx response fails and degrades `rerank`), calls abort after 800 ms across headers and body by default (`SPIEGEL_RERANK_TIMEOUT_MS` accepts integers from 1 to 30000), and responses over 256 KB are rejected before JSON parsing. The default `cohere` format sends `{ model?, query, documents, top_n, return_documents: false }`. The `tei` format sends `{ query, texts, raw_scores }` and sets `raw_scores` only for an explicit logit scale. Both formats accept `{ results: [{ index, relevance_score }] }`, `[{ index, score }]` or `{ scores: number[] }`. Workers AI `@cf/...` model names and scales are not inherited when `SPIEGEL_RERANK_URL` is set, so an external endpoint without its own non-`@cf/` model name and calibration reorders candidates only. Leave `SPIEGEL_RERANK_URL` unset to keep the default Workers AI reranker. An invalid `SPIEGEL_RERANK_URL` does not crash routes or cron: `GET /api/settings` reports `EXTERNAL_RERANKER: "error"` and recall sets `degraded.rerank`.

Except for the separately labelled comparisons in [round 12](../benchmarks/continuity/PROTOCOL.md), the early model benchmarks were measured with `on`, a local `bge-reranker-base` that returns logits and an unlimited search budget, and only those of rounds 6 and 10 with the judge; end-to-end benchmark scores on Workers AI itself have not been measured. `auto` reranks whenever the best two scores are close or a dense, joint or graph admission needs confirmation, which on the development corpora is most questions, so it costs about as much as `on`. Each reranked recall reserves the tokens it actually sends against `search_daily_tokens`; when the daily budget runs out, recall falls back to D1 and reports it in `degraded`.

Workers AI models are chosen with these variables. Leave them unset to use the defaults; `GET /api/settings` exposes the active model names under `models`.

| Variable                   | Default                         | Used for                                                                                                         |
| -------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `SPIEGEL_EMBEDDING_MODEL`  | `@cf/google/embeddinggemma-2`   | Default text and combined image embeddings. Use `@cf/baai/bge-m3` for the optional 1,024-dimensional text index. |
| `SPIEGEL_GENERATION_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Scope label extraction, atomic fact extraction, profile and timeline cards                                       |
| `SPIEGEL_DECISION_MODEL`   | `@cf/google/gemma-4-26b-a4b-it` | `/api/decide`, `/api/audit-trajectory`, `/api/distill`, the nightly relation judge and the `reflect` planner     |
| `SPIEGEL_VISION_MODEL`     | `@cf/google/gemma-4-26b-a4b-it` | Captions and OCR text of retained images                                                                         |

`SPIEGEL_AUTO_APPROVE_AGENT_WRITES` defaults to **ON** when unset; set it to `"false"` or `"0"` to require review globally across all scopes. An explicit boolean stored in `sp_settings.config_json` (`$.autoApproveAgentWrites`, updated via `PATCH /api/settings`) overrides the environment default and never rotates `consent_generation` or revokes external copies. Individual scopes can opt into pre-approval with `review_mode = 'approve'` (`POST /api/scopes/mode`, `spiegel mode <scope> approve`, or Settings -> **Scopes that wait for a person**). The Dashboard sends dirty-only `PATCH /api/settings` payloads with `expected_auto_approve_agent_writes` (`409 CONFLICT` on stale concurrent updates), and in-flight writes recheck the flag atomically in SQL at commit time.

Generation, decision and vision calls use strict fixed-object JSON schemas (`chat_template_kwargs: { enable_thinking: false }` for `gemma-4` and `qwen3` models). Background generation, decision and vision calls reserve tokens against `daily_calls` and `daily_tokens` (each image reserves 1,500 tokens for its vision call), while `reflect`'s planner and synthesizer reserve tokens against the `search` budget (`search_daily_calls` and `search_daily_tokens`). When the budget runs out, fact extraction waits until a minute after the next UTC midnight without using up a retry, images are stored without a caption (`degraded_vision`) and reflect returns its first pass (`degraded.reflect`).

Image bytes go to R2 only when the `r2` binding exists and R2 copies are enabled with external processing allowed. Without R2, a retained image still adds its caption and OCR text to the memory, but the bytes are discarded and the asset stays `pending`. `GET /api/media/:id` then serves the preview sent as `thumbnailBase64`, which is kept in D1 without R2 once external processing is allowed, and answers 404 when there is none. The CLI and the dashboard send no preview, and the dashboard shows an image only when R2 holds it. Images retained as proposals (in `approve` scopes, when global auto-approval is OFF, or when held for privacy or injection review) keep neither bytes nor preview: both are stored only while the write is handled, so approving the memory later does not store them.

External copies are written only after the owner enables external processing on the Settings page. Withdrawing consent queues deletion of existing copies.

## Local development

```sh
SETUP_TOKEN=$(openssl rand -hex 32) bun run dev
```

`bun run dev` builds the Worker and the dashboard and serves them with Miniflare and a local D1 database at `http://127.0.0.1:8796`. Use the `SETUP_TOKEN` value you exported for the first login. Workers AI, Vectorize, R2 and the reranker are not available locally, so recall runs on the lexical, IMPRINT, tag, temporal and graph legs, reflect returns its first pass, facts are not extracted, and a retained image adds no caption and keeps no bytes.

## Hook bundle, slim MCP, and CLI indexing (Phase 3)

- Build the standalone Node 20+ hook bundle with `bun run build:harness` (`packages/harness/dist/hook.mjs`). Verify locally with `node packages/harness/dist/hook.mjs --health`.
- Configure hooks with `--adapter claude-code|codex|opencode|hermes`, `--url`, `--token` (or `SPIEGEL_URL` / `SPIEGEL_TOKEN`), and `--state` (stored with `0o600` permissions). When the Worker is down or exceeds `--deadline-ms`, the hook exits `0` and tells the agent that recall was not available.
- Use `--scope SCOPE` for a project that only reads. An explicit `--scope` suppresses a session scope inherited from the shell. To enable recording alongside this flag, pass `--session-scope` explicitly with the same scope. A read-only agent token is also recommended for lookup.
- Add `--session-scope SCOPE` (or `SPIEGEL_SESSION_SCOPE`) to store the conversation as a session, tool calls and tool outputs included; it is off by default and needs a token with the `write` grant. `--search-only` keeps the session out of memory. Register the hook for `UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure` and `Stop`. Use `--adapter codex` for Codex: it sends the same event names and fields, and `--adapter claude-code` reads them too. A turn that could not be sent is not sent again, and the hook says so on standard error. Hook input over 256 KB is not read.
- Add `--thoughts` (or `SPIEGEL_THOUGHTS=1`) to receive relevant memories unasked while the agent works. It needs `--session-scope` and `--state`, and the hook then waits for the answer to its append before it prints. With `--search-only` nothing is learned from the session and thoughts still come.
- For the events `SessionStart`, `SubagentStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PreCompact` and `Stop` the hook prints the JSON of the clients' own hook documentation (read on 2026-12-23: <https://code.claude.com/docs/en/hooks>, <https://learn.chatgpt.com/docs/hooks>). Text for the agent is `hookSpecificOutput.additionalContext`. A guard gives `permissionDecision` `deny` or `ask`; Codex cannot ask yet, so there `ask` becomes `deny`. Missing checks give `decision: "block"` on `Stop`. Nothing to say is `{}`, and `PreCompact` prints nothing, because Claude Code would read it as instructions for the summary; `SessionStart` runs again after a compaction. Wrappers that send an adapter's own event shape get `decision`, `context` and `delivery` as before.
- One tool call with its output writes about 26 D1 rows (measured with Miniflare), so the 100,000 rows a day of the free plan hold fewer than 3,800 tool calls, before flushes and the deletion of expired turns.
- With the default native dialect, `POST /mcp` lists five tools (`spiegel_recall`, `spiegel_reflect`, `spiegel_get_memory`, `spiegel_search_sessions`, `spiegel_observe`). Use `?tools=full` for the complete set, including `spiegel_list_pages`, `spiegel_get_page` and `spiegel_draft_page`.
- Use `spiegel index-git --scope <scope> [--repo PATH] [--diff] [--max-commits N]` to ingest commit metadata without author/email identifiers and with diffs omitted by default. Use `spiegel init`, `spiegel doctor [--live]`, and `spiegel verify [--replay N] [--guards FILE]` for local setup and guard replay.

## Autonomous learning, outbound AI gate & claim linting (Phase 4)

- Slow-path autonomous rule learning (`config.learning.slowPathEnabled`) ships **OFF** by default until the 489-pair live evaluation passes with 95% CI lower bound `> 0`. Fast-path corrections apply immediately as rollbackable `observed` sheets under a `run` ID without closing human `stated` ground rows.
- External AI egress (`packages/worker/src/outbound.ts`) ships **OFF** by default. Worker code reads only `SPIEGEL_LLM_*` and `SPIEGEL_DECISION_*` and ignores `SPIEGEL_TRAJECTORY_*` (CLI/CI-only). Changing destination URL, model, or role invalidates consent immediately.
- Run `spiegel lint-claims --sources sources.md --claims claims.json [--max 30]` to verify up to 30 claims against allowlisted primary sources; output is proposals only and never mutates live rules.
- `raven-1` is not enabled or required for Phase 4 closure (deferred until 100 labeled items exist with <=5% FP).
