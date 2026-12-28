# Changelog

All notable changes are recorded here. The format follows Keep a Changelog and the project uses semantic versioning.

## [Unreleased]

### Japanese retrieval

- Verify a generated answer's sources using short quotations from the visible excerpts. Allow a reader to decline related records that do not answer the question. Supply the statement date, relative calendar dates and a separate question date.
- Estimate the daily allowance for planning, synthesis and decisions using the escaped prompt, schema, Japanese character count and reply limit.
- Correct the caller's own unconfirmed facts and document tags through versioned Hindsight MCP updates. Keep reviewed memories protected.
- Keep the speaker and source in view when ranking Japanese session quotes. Long multiline requests can search for later topics and give priority to conversations that add distinct information.
- Add optional paragraph-aware retention (`--paragraphs`) and a separate text-only BGE-M3 deployment option. Support the TEI rerank format and an adjustable request timeout. See [deployment](docs/deployment.md#optional-multilingual-text-retrieval) for index and data-sharing requirements.
- Compare independent indexes under the same token limits, report irrelevant evidence and check retrieval against original Japanese dialogue goals. See the [protocol](benchmarks/continuity/PROTOCOL.md).

### Shared memory and Markdown wiki

- Connect clients using the [Hindsight MCP tool names](docs/shared-memory.md#compatibility) on `/mcp/{bank_id}/` or `/mcp/`. Keep native tools on `/mcp` and `/mcp?tools=full`. The client templates now request the full native set explicitly.
- Connect a client to approved pages on `/mcp/kb/{bank_id}/`. The dashboard generates Codex and Claude Code settings, issues scoped keys and revokes recent keys. A `wiki:read` key can optionally submit drafts with `wiki:draft`.
- Track supported Japanese and English corrections across agents, keep history and conflicts, and recheck evidence versions before returning a reflection. Multi-part questions expose the source IDs for each part and any unanswered parts.
- Bind harness reads to a scope, look up named subjects of short work requests and opt into immediate handoff on a completed, recorded exchange. The Worker templates enable the value and topic indexes. Existing installations can opt in with `SPIEGEL_CONTINUITY=true`.
- Review Markdown pages, links, revisions and agent drafts in the wiki. Keep questions as live pages refreshed from visible sources. Inspect an existing vault locally, select specific pages in the browser and export Markdown with the CLI. [English guide](docs/shared-memory.md) · [日本語](docs/shared-memory.ja.md)

### The judge reads more and says more

- The judge reads the 24 best candidates instead of 8 (`rerank.final.top`). On five Japanese development sets the answer is among the first eight results in 0.903 instead of 0.873 of the questions. A judged recall takes 1.9 to 2.6 times as much of the daily search budget, so a day holds about half as many of them; `docs/deployment.md` has the numbers. `rerank.final.top: 8` goes back. An installation that still has `search_daily_tokens` 500,000 should raise it, because half of that no longer holds one reading of a long document.
- A recall that does not set `dedupe` used to return one memory for each document or conversation, so a second passage was lost even when the judge liked it. It now returns one that the judge gives at least 0.3 (`rerank.final.again`; 0.903 to 0.917), unless it is shorter than 300 characters. `dedupe: "source"` still returns one for each.
- The description of the MCP tool `recall` now asks for the English wording of a question in `also` unless the records are known to be in its language. Over English records the right memory was among those returned for 0.79 to 0.85 instead of 0.64 to 0.73 of the Japanese questions.

### A document that mentions a deprecation is found again

- An imported text of less than 800 characters that contained "deprecated", "replaced by" or 「廃止した」 anywhere was stored as a historical record, and recall left it out unless asked for history. Now only a text that says this of itself is one, for example "Status: superseded" or 「この決定は廃止された」. Memories stored before keep their mark; revise those that are wrong with `lifecycle: "current"`.

### A personal memory keeps what it is told

- `SPIEGEL_PRIVACY=personal`, now set in `wrangler.jsonc`, keeps names, contacts, addresses, dates and numbers. 「田中さん」 used to be stored as 「[人名]さん」, and a note on health or income was held and never found. Credentials and payment card numbers are still removed; paths, pod names, session IDs, image digests and `Token: false` are no longer taken for one. `spiegel index-git` and the CLI follow the same rules. A deployment that others read should delete the variable.
- A message of a session longer than 20,000 characters is kept whole in a personal memory, as several turns in a row (`id`, `id#2`, …). Under the strict rules the middle is still left out, and in both so are the arguments of tool calls beyond that length.
- With `contextTokens`, a scope of more than 400 short memories gives all the texts beside a hit, and a passage the judge lets in is no longer listed twice.
- Conversation turns are kept for good unless a session sets `retentionDays`; the default was 7 days. A session that exists keeps the end it was created with, also for turns added later; to keep those too, set `retention_days = 0` in `sp_sessions` and `expires_at = NULL` in `sp_session_turns` and `sp_session_seen`.
- `recall` over MCP also returns what matched too weakly to count as an answer, in `context`. It used to say nothing about it unless asked with `fill`.
- A search budget above 10,000,000 tokens a day still counts 20 tokens for one of a language model. Raising it used to drop that weight.
- With `fill`, the best vector hits keep up to three of the first eight places even where the reranker refused them (`retrieval.vectorPlaces`, 0 turns it off; pieces of a session take none), and memories that were admitted but did not fit within `limit` come first in `context` instead of being dropped. `memories` stay the same.

### A long document fills the reply

- With `frame` and `maxTokens`, recall returns the document that leads the search as up to five longer passages that use the budget, or whole when it fits. `frame.chunks` names every memory that was joined in. The order, the scores and whether there is an answer do not change, conversations stay as they are, and no model is called. `retrieval.passages: 0` turns it off.

### Recall says when, who and which day

- Every memory a recall returns now carries `when` (the day it was said, in the reader's time zone), `speakers` (for conversations) and `dates`: what "yesterday", "three weeks ago", 「先週の金曜日」 or 「先月の20日」 meant on that day. The body keeps its own words. Vague words ("recently", "a few days ago", 「数日前」) get no date. English and Japanese. `time.notes: false` turns it off.
- `contextTokens` on a recall (500 to 64,000) also returns `passages`: the texts to read, none twice, with pieces of conversations oldest first and documents in the order of the ranking. `readPassages` writes them as one text. A scope that fits comes back whole; otherwise the hits that fit and, in the room they leave, the pieces next to them. Where the reranker puts the best text far ahead of the others, they stop at 7,000 tokens. Over MCP the reply is then that text instead of the list. CLI: `--context-tokens`. Off unless asked for.

### Spiegel speaks up during a session

- An append with `session: { thoughts: true }` lets Spiegel look in the background for a memory that matters to the work and return it, quoted, with a later append. Off by default. REST has `/api/sessions/:id/thoughts`, MCP `spiegel_session_thoughts`, and the hook `--thoughts`. Migration `0018_thoughts.sql`. How well real models choose has not been measured.
- A check is a recall by words and at most one call of the decision model, within limits per session and per day and half of the background budget. A failure, a doubt or an empty budget stays silent.

### Hook output that Claude Code and Codex read

- The hook printed `decision: "allow"` and `context`, which are not in the documented output of either client. It now prints `hookSpecificOutput` with `additionalContext`, `permissionDecision` for guards and `decision: "block"` for missing checks, as both clients document. Wrappers that send an adapter's own event shape get the same output as before.
- `--adapter codex` reads the events Codex itself sends.

### Recall can show what a tool returned

- `sessions` on a recall (REST, SDK, MCP, CLI `--sessions`) also returns matching session turns, tool output included, as `session_evidence`, with session, sequence number, role and time. It is off by default, calls no model, stays inside `maxTokens` and changes nothing else in the answer.
- The harness hook stores the conversation with its tool calls and outputs when `--session-scope` names a scope. Before, no hook sent any turn. It also takes tool results that are objects, which Claude Code sends, and `PostToolUseFailure`.
- `spiegel sessions append` sends tool calls and tool outputs, and whole files with `--messages`. Before, it could send only text.
- `append` reads `tool_calls` and `tool_call_id` as chat-completions clients write them. Before, it dropped them without an error. `spiegel_append_session` takes texts of up to 200,000 characters, as REST does, instead of refusing more than 20,000.
- Appends to one session at the same time are all stored. Before, the fourth and later ones could fail, as with parallel tool calls.
- Session search reads matches best first and stops at the limit. With 3,000 matching turns that is 35 D1 rows instead of 12,000 in Miniflare. It also finds words after the first 16,000 characters of a tool output, in turns stored from now on.

### Questions in Japanese get settings of their own

- Recall recognizes a question in Japanese by its sentence, and one whose characters do not tell by the memories that hold its words. A Japanese name or quotation in an English, Chinese or Korean question does not make it Japanese. It then gives vectors more weight and the reranker less, and lets the judge decide what comes in: a passage it is sure of is admitted (`evidence: "judge"`, rule `R7`), and when it read all that may be the answer and found nothing in it, the recall stays silent. On 759 development questions admitted found@8 rose from 0.442 to 0.650 as the mean of five sets, and 127 instead of 275 of them were left silent. Of 113 questions without an answer 56 instead of 53 stayed silent, which is no difference. Round 7 of `benchmarks/TUNING.md` has the runs. These are development results; the held-out run is still to come.
- `languages` in the configuration holds these values. They replace defaults only, so a changed `fusion.a.dense` or `rerank.weight` stays. A value that is left out keeps its default, and `languages: {}` turns the choice off. `languages.ja.passages` (off, not measured) extends the choice to questions in another language over Japanese memories. Questions recognized as English, Chinese or another language are answered as before.
- The judge now runs on nearly every Japanese recall, 11.5 neurons a question instead of 6.6. The daily search budget and the judge's half of it do not change.
- The models stay the same for every language. Without the judge a local `bge-reranker-v2-m3` ordered better than `bge-reranker-base` (MRR 0.698 against 0.604); with the judge it was not measured. The judge as the only reranker was worse, and none of `plamo-embedding-1b`, `bge-m3` and `qwen3-embedding-0.6b` was better on every set.
- `explain.query.language` is new.

### Standing instructions and preferences come with every recall

- What a person asked for once and for all ("from now on, answer in metric units", `今後は結論から書いて`) is found when it is stored, in English, Japanese and Chinese, without a model. `recall` and `reflect` return what still holds in `standing`, whatever the question, with the memory it was said in. A later wish replaces an earlier one, and an entry goes with its source.
- Only a person's own words count: never tool output, assistant turns, quotations or texts flagged for injection.
- The field takes at most 400 tokens and 15% of `maxTokens`; `standing_omitted` counts what did not fit. Ranking and abstention do not change. `standing: false` in a request, or `standing.enabled: false` in the configuration, turns it off.
- The harness hook and MCP recall show it. `0019_standing.sql` adds the table; memories stored before are read by the cron.
- `standing.model` (off) lets the decision model place the sentences the rules leave open. The rules alone found 54 of 162 wishes in unseen conversations, with 57 of 64 entries right. `docs/architecture.md` has the design and Round 7 of `benchmarks/TUNING.md` the measurement.

### Value history

- `values.enabled` (off) keeps the sentences in which a person stated a value or what they did and never did, in English, Japanese and Chinese, without a model. A recall about one of them returns `history`: the statements oldest first, marked as `changed` or as `conflict`. It takes at most 200 tokens and 10% of `maxTokens`. Its gain is not measured yet.

### Topic timeline

- `topics.enabled` (off) keeps the opening sentence of each request. A question about an order, a history or a summary, or a request with `timeline: true`, returns `timeline`: what was brought up and when, oldest first, in the person's own words and spread over the whole time. It takes at most 600 tokens and 25% of `maxTokens` and needs no model. Its gain is not measured yet.

### Extraction no longer takes a memory's vector on the free preset

- The free preset set `vector.skipExtractedParent`, so a memory lost its own vector once one of its extracted facts had one, and whatever the facts left out could only be found by its exact words. The preset now leaves the option off, as the default does; it stays available. Memories that already lost their vector get it back when they are next synced (`POST /api/sync` with `{"what":"copies"}`, a page at a time, or an edit).

### A judge reads the leading candidates last

- `SPIEGEL_JUDGE_MODEL` names a Clef decision model on Workers AI. After the reranker it reads the leading candidates, each beside the opening of its document, and orders them. How many places each document gets stays as the gate decided; which of its passages take them can change. Both wrangler configs set it to `@cf/cloudflare/clef-flash`; without the variable nothing changes. SDK callers pass `judge` in the dependencies and tune `rerank.final`.
- Each of its tokens counts 12 against the search budget, and it stops when half of the day's search tokens or calls are spent. With the default budget a day holds about a third fewer reranked recalls than without the judge; `docs/deployment.md` has the numbers.
- Three failed readings one after another rest the judge for five minutes. Readings that failed together count once, and a caller that waited less than a second does not count.
- `explain.results[].judge_chance` and `models.judge` in `GET /api/settings` are new.
- On 300 LegalBench-RAG questions never used before, recall@5 rose from 0.379 to 0.555. `docs/benchmarks.md` has the results, with the production embedding model for the first time, and Round 6 of `benchmarks/TUNING.md` the development runs.
- CI builds before it runs the tests, which start the built hook of the harness.

### Links between near memories work on Vectorize

- `knn` (off by default) compared the scores Vectorize estimates, about 0.2 too low, with `knn.minScore`: of 1,320 pairs above 0.78 in a test index it would have linked 20. It now asks for exact scores and links 1,320, 1,303 of them the true ones. `VectorIndex.query` takes `exact` for this.
- Recall keeps the estimated scores. On 412 questions exact ones brought no clear gain (MRR +0.010, 95% interval -0.006 to +0.027); Round 6 of `benchmarks/TUNING.md` has the measurement.

### Recall by exchange, other languages and named documents

- A session flush now cuts a conversation by exchange (one request and everything done for it) and records each chunk's place in `sp_memory_exchange` (`0016_exchanges.sql`). `frame: "exchange"` returns one hit per exchange with the request it served, the reply that closed it and the next request. It is the default of `spiegel_recall` over MCP; REST, CLI (`--exchange`), dashboard and SDK callers opt in. Export and import carry the place.
- `also` takes up to three other wordings of a question, for records in another language or in other terms. Each wording is matched and judged on its own, so a wording cannot borrow evidence from another one.
- Japanese and Chinese: queries are cut at word boundaries before the two-character terms are made, so a pair of characters that spans two words no longer counts as a term, and a noun of one character is searched by prefix.
- The wide keyword leg (`body_loose`) asks for up to 40 words of the question instead of the 12 rarest and weighs more in the fusion. Keyword legs take matches from FTS5 best first and stop at the limit, which cuts the D1 rows a recall reads.
- When a question names a document, recall reads that document once more for what the question asks besides the name (`rerank.drilldown.within`, 0 turns it off). The second call has its own budget reservation and cannot undo the first.
- `GET /api/memories/:id?around=N` and `spiegel_get_memory` `around` add up to ten chunks on each side from the same source.
- A deployment where AI was never turned on and the search settings were never changed starts with reranking `on` and a search budget of 2,000 calls and 10,000,000 tokens a day, at most 2,830 of the 10,000 free Workers AI neurons. Language model calls count 20 tokens for one while the budget has that size. Every other deployment keeps its settings.
- `maxTokens` and `frameTokens` count one token for each Japanese, Chinese, Korean or Thai character instead of a quarter.
- Development results and rejected experiments are in Round 5 of `benchmarks/TUNING.md`.

### Phase 4 (Zero-Approval Self-Improvement, Outbound Gate & Claim Linting)

- Added `LearningConfig` (`slowPathEnabled: false` by default) and `packages/core/src/learning.ts` (`shouldLaunchSlowPath`, `filterLearningSignals`, `validateLearningDraft`, `applyLearningRunBounds`, `runLearningCycle`, `evaluateRollback`, `rollbackLearningRun`, `measureFalseRejectionRate`), exported from `@natsumeaurlia/spiegel-core` along with `flat` and `ungrounded`.
- Added single Worker external-AI egress gate `packages/worker/src/outbound.ts` (`consentKey`, `readWorkerExternalConfig` ignoring `SPIEGEL_TRAJECTORY_*`, recursive `scrubOutboundPayload`, `sendExternalAi` with pre- and post-scrub 256 KB caps, HTTPS-only, `redirect: "error"`, role timeouts, and default OFF).
- Added CLI `lint-claims` (`packages/cli/src/lint-claims.ts`) enforcing `sources.md` allowlist, 30-claim cap, and proposals-only verdicts (`supported | outdated | contradicted | not_found`).
- Added `packages/core/tests/learning.test.ts`, `packages/worker/tests/outbound.test.ts`, `packages/cli/tests/lint-claims.test.ts`, `benchmarks/canary/canary.test.ts`, and `docs/phase4-gate-report.md` (`raven-1` skipped; live 489-pair slow-path evaluation `unverified`).

### Phase 3 (Harness, Five Slim MCP Tools, Events & CLI Ecosystem)

- Added `packages/core/src/port.ts` (`SpiegelPort`, `EventEnvelopeInput`, `EventItemResult`, `GuardRuleSpec`, `ObserveInput`) and exported it from `@natsumeaurlia/spiegel-core`.
- Added zero-dependency `@natsumeaurlia/spiegel-harness` (`packages/harness/`) with pure `protocol.ts`, `guard.ts`, `step.ts`, four identical-directive adapters (`claude-code`, `codex`, `opencode`, `hermes`), and single-file Node 20+ `dist/hook.mjs` (`bun run build:harness`, `--health`, `0o600` state, timeout degradation with visible `unverified` line).
- Added `POST /api/events` and `validateOidcClaims` (`packages/worker/src/events.ts`), rejecting spoofed attestation fields, missing `recallId`, PR workflows, and replayed `jti` values while holding private text before persistence.
- Slimmed default `POST /mcp` to 5 tools (`recall`, `reflect`, `get_memory`, `search_sessions`, `observe`), added `spiegel_observe` with 12-word EN / 24-char CJK `isExternalCopy` downgrade, `undo`, and `ignored` reporting, preserved legacy tools under `?tools=full`, and added `MCP-Protocol-Version: 2026-07-28`.
- Added CLI `index-git` (root-commit repo ID, `git patch-id --stable` dedupe, no author/email, diff default OFF, redaction/hold), `init`, `doctor [--live]`, and `verify [--replay N]`.
- Added `packages/harness/tests/harness.test.ts`, `packages/worker/tests/events.test.ts`, `packages/cli/tests/index-git.test.ts`, and `docs/phase3-gate-report.md`.

### Phase 2 (Five-Stage Retrieval Engine, Gear-2 Reflect & Model-Free Replay)

- Added five-stage retrieval modules under `packages/core/src/recall/{compile,generate,score,decide,pack}.ts` (`score`, `decide`, and `pack` are pure and I/O-free), exporting helpers from `@natsumeaurlia/spiegel-core` with zero external runtime dependencies.
- Added `RetrievalConfig` per-stage rollback flags (`vnextDecide`, `facetPrune`, `anchorSwap`, `gear2Reflect` default ON; `sourceSplit`, `nameRescue`, `nearBest`, `highlights` default OFF), `longQuery` (16,384-char cap with span-level privacy masking and `query_report`), optional `deadlineMs`, and `SpiegelDeps.waitUntil` deferred usage writes.
- Enforced Z1 §3.5 invariants: covered rows excluded on present queries and flagged `prior_value: true` on historical queries, prompt-injection rows excluded from `lanes`, `auto:<writer> c<commitId>` provenance on auto-applied entries, `<memory>...</memory>` quote framing and `untrusted: true` on external sources, and uncalibrated rerankers returning `p: null`.
- Added deterministic Gear-2 multi-hop bridge resolution in `reflect.ts` (`scoreBridgeTerms` using whole-identifier tokens, `selectBridgeTerm`, direct identifier follow-up queries, request-local `deadEnds`, `checked: { freshness: true, refutation: true }`).
- Added model-free `benchmarks/replay/` suite (916-query replay in ~8 ms, frozen 100-question suite, 5- and 121-scope small-scope probes, Gear-2 2/3-hop chain gate, 200-passage EN/JA highlights guard check, and 100 long operational queries) plus `packages/core/tests/phase2-retrieval.test.ts`.

### Phase 1 (vNext Cell Truth Engine & Progressive D1 Cutover)

- Added zero-dependency `@natsumeaurlia/spiegel-cell` (`packages/cell/`) with canonical `schema.sql` (`ac3e08fc...`), `engine.ts` (all Z1 ledger/slot/cover/undo/skill functions plus `propose`, `decide`, `gcSuspended`, and default-OFF `splitClauses`), `drivers/{named,bun,d1,cell}.ts`, AES-256-GCM `vault.ts`, tombstone-safe `backup.ts`, `migrate.ts`, and Worker-compatible `bridge.ts`.
- Added additive migration `0015_cell.sql` (123 comment-stripped `sg_*` DDL statements; v3 `sp_*` tables intact), `scripts/cell-guards.ts` (covering both `packages/cell/src` and `packages/core/src`), and Miniflare D1 `A16` probe in `scripts/d1.mjs`. DO remains frozen (`S1-S4` not run).
- Wired `runtime.cellMode` (`off | shadow_write | shadow_read | read | write`, default `"off"`) and structural `CellBridgePort` into `packages/core` (zero external dependencies) and `packages/worker` (`SPIEGEL_CELL_MODE`), combining `legacyReads` and `cellMode` updates atomically in `admin.updateSettings` without rotating `consent_generation`.
- Added Phase 1B gate tests: `packages/cell/tests/meter-budget.test.ts` (Miniflare D1 row budget: `append=1`, `retain=13`, `recall=3,564`, `brief=2,108`), `packages/core/tests/phase1-cell-bridge.test.ts` (rollout + instant rollback), `packages/worker/tests/phase1-surfaces.test.ts` (8-surface zero-leak across 5 actions in `off` and `read`), and Tasklog 3-mode contract (SDK, Service binding, HTTP/MCP) plus `audienceKeys` latency (`p95=0.0057 ms`).

### Phase 0.5A (Zero-Approval Default, Ground + Sheet & Undo)

- Zero-approval default (`0014_zero_approval.sql`): added `sp_scope_modes` (no row means `auto`; owner opt-in `approve` for shared/organization scopes), `sp_commits`, `sp_covers`, `idx_sp_memories_learned` and trigger `sp_cover_replaced`. Flipped `auto_approve_agent_writes` default to ON (`SPIEGEL_AUTO_APPROVE_AGENT_WRITES="false"` / `"0"` turns it OFF globally). Supersedes prior default-OFF descriptions in Wave 0 / v3 entries below.
- Ground + sheet (`store.ts`, `policy.ts`, `undo.ts`): removed `AUTO_KINDS`; clean/redacted writes across all kinds apply immediately as `authority='observed'` without mutating or closing underlying person-approved rows (`sp_covers`) or locked (`pinned`) rows. External sources downgrade to `observed` with aliases stripped and no supersession. Added `POST /api/undo`, `GET /api/commits`, `GET /api/scopes` `modes`, `POST /api/scopes/mode`, CLI `recent`/`undo`/`mode`, MCP `spiegel_undo` (15 tools total), version-checked MCP `supersedes: [{ id, version }]` (resolving `T0-23`), and Dashboard **Learned automatically** / **Undo** / **Lock** / **Scopes that wait for a person**.
- Grounding & skill guard (`grounding.ts`, `extract.ts`, `decisions.ts`, `profiles.ts`, `dreaming.ts`, `poisoning.ts`): required verbatim `quote` checks (`ungrounded()`) for extracted facts (`T0-22`), distillation and nightly cards; prevented extracted facts from inheriting parent `authority`/`approved_by`; unified executable-syntax checks in `runnable()` across nested fences, lists, quoted/uppercase headers and invisible/full-width characters; updated `brief()` to four ordered sections (person-approved, learned automatically, untrusted quoted data, latest automatic changes).
- D1 REAL parity (`Z-22`): fixed `session_authors` integer/REAL comparison, `m<id>` source ref formatting in `extract.ts`, and `forget` change counts excluding trigger/cascade rows.
- Updated Tasklog contract `C5`, test suites (44 files patched + 20 new tests in `packages/core/tests/zero-approval.test.ts`), and docs.

### Phase 0 S6 (Benchmark Guardrails, Replay Export & Scaffolding)

- Hardened `scripts/no-benchmark-strings.ts` to cover the new coding and stream benchmark suites, `.mjs`/`.toml`/`.md`/`.py` extensions, and `benchmarks/registry.json` forbidden IDs/fragments.
- Added text-free candidate/rank/logit replay export (`candidates` and optional NDJSON via `replayPath` / `SPIEGEL_REPLAY_OUT`) to `benchmarks/amb/spiegel_bridge.ts`.
- Added `benchmarks/registry.json`, `benchmarks/lib/` (deterministic cluster-paired bootstrap, Wilson intervals, leakage metrics, resumable hash-locked JSONL ledger, model-free gate replay, tests), and dry-run/approval-gated scaffolding under `benchmarks/coding/`, `benchmarks/stream/`, and `benchmarks/spikes/` (S1–S4, not deployed).

### Phase 0 S5 (Recall Read Reduction)

- Rewrote `leg.ident`, `leg.body_strict`, `leg.body_loose` (bounded FTS-first CTEs with pigeonhole/df-capped `body_loose`), `recall.imprint` (single-pass bounded `imprintRowsQuery` scored with `imprintLeg`, skipping the separate `recall.profile_df` round trip), `graph.G1` (materialized `top_e`/`cand` before `visible()`), and `recall.recheck` (`json_each` join instead of `MULTI-INDEX OR`), with `runtime.legacyReads: true` kept as a rollback flag.

### Phase 0 PR-3 (Audit Hardening & R5-1/R5-2)

- AI budget isolation (`T0-26`): capped read-only callers in `decide` and `auditTrajectory` at 25% of `daily_calls` / `daily_tokens`.
- Author-scoped idle flush (`T0-27`): extended `sp_session_authors` in `0013_containment.sql` with `kind` and `approves`; `flushDueSessions` skips suspended authors, runs each chunk as its recorded author principal (atomically checking suspension inside the flush batch), and forces `proposed` for legacy authorless sessions and agent writes in internal scopes.
- Redaction hardening (`T0-28`, `R5-1`, `R5-2`): widened token prefixes (`gl(?:pat|dt|rt|cbt)-`, `[sr]k_(?:live|test)_`), added `*_PASS`/`*_PW`/`*_CREDENTIALS`/`*_KEY` and Japanese token-sentence rules, redacted all canonical printable-no-space Basic auth pairs (fixing 4-char `a:b` gaps), and reset `pemMarkRe.lastIndex` in `scrubLong()` (using a non-global regex for first-marker scans) so isolated END markers cannot skip subsequent BEGIN or END markers.
- Score and audience containment (`T0-29`, `T0-31`): returned rank-only scores (`1 / (i + 1)`) without `explain` to non-owners from `recall`/`reflect`, and applied `audience` narrowing to `list`, `sessions.list`, `sessions.search` and `graph`.
- Strict argument checks (`T0-32`): rejected unknown fields in core `retain` (allowing `internal` for exports) and `forget` with `INVALID_INPUT`, and returned stripped argument names as `ignored` from MCP `spiegel_retain`.
- Forget copy notice (`T0-33`): returned `sessions: [{ id, scope }]` from `forget` when turns still remain in the source session.
- Principal controls (`T0-34`): joined `principal` and `state` onto `GET /api/tokens` and added owner-only `POST /api/principals { ref, action }`.
- Skill command-injection guard (`T0-35`): rejected `` !`cmd` ``, fenced ` ```! ` / `~~~!` blocks and `allowed-tools:` / `hooks:` headers in `skills.propose`.

### Wave 0 (Containment, Safety & Portability)

- `/mcp` contract lock (`W0-1`): locked the 14-tool `/mcp` plugin contract, argument schema snapshot, `</memory>` suffix and `FORBIDDEN` errors.
- Auto-approve containment (`W0-2`, `0013_containment.sql`): restricted auto-approved writes to descriptive kinds (`observation`, `fact`, `handoff`) stored with `authority='observed'`, added `sp_session_authors` writer tracking across session flushes, added `sp_writer_suspending`/`sp_writer_suspended`/`sp_writer_resumed` triggers, excluded unconfirmed rows from `brief` rules/denials/decisions/exceptions and `denied_by` (keeping them in `conflicts`), and added one-time `sp_migrations`-gated backfills for prior self-approved agent rows, `system`-flushed session rows and derived AI facts.
- Principal controls, bulk revoke and export parity (`W0-3`): added `GET /api/principals`, `POST /api/principals/:ref/suspend|resume`, `POST /api/revoke` (dry-run default, `expected` 409 guard, 200-row batch cap, `status="approved"` targeting `observed` and `status="proposed"` targeting `candidate`, plus fact state reset and proposed fact pruning), `GET /api/memories?authority=`, CLI `principals`/`revoke` commands and `authority`/`proposedBy` export/import parity (with control-character validation on `proposedBy`).
- `supersedes` lifecycle hardening (`W0-4`): unified `closeSuperseded` across retain, approve and `decideEdge` (requiring `manageable` access on the `supersedes` destination), added `proposeSuccessor`, `supersedes.carry` and `supersedes.decline`, and added unchecked-by-default `review.successors` checkboxes with confirmed/pinned warnings in the Dashboard.
- `brief` single-batch rewrite (`W0-5`): switched `brief()` to one newest-first / ID-order batch using `idx_sp_memories_notes`, nested default merging for `brief` and `brief.shares`, fixed overflow markers, epoch counting on `updated_at` and overflow, `[k<id>]` skill markers and `[m<id> unconfirmed]` labels.
- Ingest guards (`W0-6`): restricted `lifecycleOf` inference to non-agent, non-session sourced imports, rejected `mentionedAt` more than 1 day in the future (pre-validated across all `/api/import` rows before saving row 0), checked header+body and title+header+body for prompt injection, and updated all five `AI_Instructions/*.md` templates.
- Neighbours, kNN and nightly noise (`W0-7`): excluded `origin='ai'` facts from `recall.frame`, `recall.drilldown` and `temporal_next`, defaulted `knn.enabled` to `false` (skipping `semantic_knn` edges when off), and left unread nightly pairs as `unavailable`.
- Session scrubbing and long turns (`W0-8`): added per-value `scrubCalls` with `SECRET_KEY` masking and nested JSON inspection, allowed arbitrary key names solely inside `toolCalls[].arguments` (depth `<= 32`), and added a 200k-char intake ceiling with separate head/tail scrubbing before 12k/6k truncation (`truncated: true`).
- Privacy Stage L, home usernames, honorifics and held D1 search (`W0-9`): added Stage L secret rules, home-path username masking to `[ユーザー]`, narrowed `様` honorific matching, allowed held questions to search D1 without calling external models or probing vectored scopes, added CLI OS username masking and `sensitive_category`-only `scrubQuery`, and excluded redaction labels from `identifiers`, `namesOf`, `extractLabels` and `indexStatements`.

### Added (v3)

- Retrieval: a zero-LLM IMPRINT leg that ranks memories by rare, source-specific query units without a length penalty; leg-protected candidate and reranker pools (`interleave`); within-source drilldown of the best three sources (`recall.drilldown`, opt out with `drilldown: false`); context headers stored in `sp_memory_context` and indexed and embedded with the chunk while the body stays verbatim; `maxTokens` with `spanPreserve`; `includeProfile` (picking the latest valid `card:profile` and `card:timeline` independently as ungrounded context, matched via normalized tags across casing); and semantic neighbour edges (`related`, `origin='semantic_knn'`, version-pinned) written when the text copy queue syncs a memory's vector (immediate multimodal image sync commits the same vector ID without running the text-queue kNN pass).
- Learning: opt-in atomic fact extraction at write time (`extractFacts: true` or `extract.enabled`), storing `origin='ai'` facts that inherit their parent's sources and pin its version, with `derived_from` edges; nightly `card:profile` and `card:timeline` cards partitioned by internal flag/visibility and pinned to their members.
- `reflect` (`POST /api/reflect`, MCP `spiegel_reflect`, `spiegel reflect`, a Dashboard checkbox): a two-step recall charged to the `search` daily budget that checks principal suspension before Pass 1, skips planner/synthesizer LLM calls on held or injected questions (after Pass 1 recall), atomically verifies candidates and consent with `search` budget reservation, plans follow-up queries for missing aspects, invalidates and discards the entire planner (`missing_aspects`, `follow_up_queries`) or synthesizer (`synthesis`) output if any sent record or consent generation changes mid-call, clips synthesis safely before citation validation, and synthesizes a cited answer only when at least one non-card grounded record survives (with normalized `card:profile`/`card:timeline` matching).
- Images: `POST /api/retain/media`, `GET /api/memories/:id/media`, `GET /api/media/:id`, `spiegel retain --image` and Dashboard upload. PNG, JPEG, WebP and GIF only, checked by leading bytes; full un-truncated body/OCR/caption/entities/tags/preview privacy and injection inspection before storage truncation; atomic `held` + `sp_media_assets` write; pinned `(version, scope_generation, scope_key)` and pre-upload/post-read D1 consent/visibility rechecks; combined image and text embeddings; bytes in R2 when it is bound and allowed.
- Sessions (`api.sessions`): idempotent turn append (persisted across `dropSavedTurns` via `sp_session_seen`, with atomic caller and session/owner active checks inside `session.advance` guarding turn, seen, review and FTS inserts), numeric metadata and ID privacy checks, BM25 search without model calls (searching across readable scopes when `scope` is omitted), search-only sessions, atomic incremental flushes (defaulting to `status: "proposed"` unless `auto_approve_agent_writes` is enabled, with explicit `status: "proposed"` persisted per turn and across partial flushes in `sp_session_review`; `retain`, `flushed_seq`/`sp_session_progress`/`sp_session_boundaries`, `sp_session_review` and `dropSavedTurns` commit in one D1 batch guarded by `sp_sessions.id`-scoped `idempotencyKey`, active owner, session state and flush lease; 500-turn / 16,000-character multi-turn grouping cap with `sp_session_progress` for longer single turns) after ten turn ends or ten idle minutes with tool output kept out of memory text, `fixed` or task-aware `scan` chunking, and retention.
- Sessions in the Worker: `GET /api/sessions`, `POST /api/sessions/search`, `GET`, `DELETE`, `POST …/append` and `POST …/flush` on `/api/sessions/:sessionId`; MCP `spiegel_list_sessions`, `spiegel_search_sessions`, `spiegel_get_session` and `spiegel_append_session` (explicitly whitelisting allowed fields on `spiegel_retain`, `spiegel_append_session` and `spiegel_distill` to strip undocumented management args such as `supersedes` and `confirmPrivacy`, defaulting flushes to `status: "proposed"` unless `auto_approve_agent_writes` is enabled while persisting explicit `status: "proposed"` via `sp_session_review`, and enforcing `messages` 1–100 plus unified 1,024 UTF-16 code unit — JavaScript `.length`, up to 512 astral characters such as `"𠮷"` — query limits across `spiegel_recall`, `spiegel_reflect`, `spiegel_search_sessions`, core and the Dashboard, non-whitespace for `search_sessions`); `spiegel sessions list|get|search|append|flush`, which checks session IDs locally for e-mail/phone patterns while the server enforces the full private-term dictionary with `409 PRIVACY_HOLD`; and a dashboard Sessions tab with turn view, search (clearing stale hits on query change or error) and flush.
- Free tier: `SPIEGEL_TIER=free` applies `freePreset()` (`runtime` and `vector` limits, including `extractLimit: 2` with batched fact writes and D1 budget deferral leaving pending queue rows untouched without burning attempts or leaking locks, idle session flush `1`, `sweepLimit: 100`, single-query `ensureSchema` cold start and an invocation-wide Free-tier `scheduled()` D1 call budget counting `open`/`ensureSchema` and `pruneSessions` before passing the remaining budget to `jobs.queue({ d1Budget })` within the `44` Free / `400` Paid guard, and tail `nightlyInCron` when `done === 0` and > 2 s remain with `limit + 1` cursor wrap), `SPIEGEL_EMBEDDING_DIMS` (128, 256, 512 or 768) applies `mrlSlice` (L2-renormalizing reduced prefixes when `dims < vec.length`, preserving input values at full dims, and rejecting all-zero or non-finite vectors in both cases), and `spiegel deploy --free` creates a 256-dimension `<name>-memories-256` index and leaves R2 out unless `--with r2` is given.
- Cost controls: `runtime.queueLimit`, `extractLimit`, `sweepLimit`, `nightlyScopes` and `nightlyInCron`; `vector.skipExtractedParent`, `purgeInactive`, `lazyDense` and `partitionMode: "coarse"`; fact extraction skipped by `shouldExtractFacts` for records that are already one fact (under 140 chars or 50 chars for CJK, no sentence break, no non-date `contextHeader`, no EN/JA/ZH pronoun or relative date) and packed up to four records (two on Free) of one source and audience per call (`extractAtomicFactsBatch`); the dense leg skipped for scopes without vectors (`recall.vector_scopes`).
- Image previews of at most 32 KB (`thumbnailBase64`) stored in `sp_media_thumbs` and served by `GET /api/media/:id` when there is no R2 copy. The dashboard keeps GIFs unchanged and scales other images > 1,024 pixels on the long edge (or > 5 MB) to WebP when supported and smaller, falling back to JPEG on a white background (or keeping the original if not smaller).
- Migrations `0005_v3.sql`, `0006_sessions.sql`, `0007_efficiency.sql`, `0008_sessions_hardening.sql` (split out from `0007` to add `sp_session_seen` with backfill of existing un-dropped turns and `sp_session_progress`), `0009_sessions_review.sql` (`sp_session_review`, persisting explicit `status: "proposed"` per session turn and across partial flushes), `0010_session_window.sql` (`sp_session_window`, pinning the ending turn `seq` of an in-progress flush page), `0011_session_boundaries.sql` (`sp_session_boundaries`, backfilling live `sp_session_window` rows, clearing `sp_session_window`, and storing ordered page and review boundaries so neither bounded resumes nor later appends cross inspected chunk boundaries), `0012_session_review_boundaries.sql` (one-time backfill of legacy pre-0012 `sp_session_review` interval ends into `sp_session_boundaries`, gated by `sp_migrations` so re-applying it never turns new per-turn marks into boundaries) and `0013_containment.sql` (`sp_session_authors`, `idx_sp_memories_notes`, `idx_sp_memories_unconfirmed`, `sp_writer_suspending`/`sp_writer_suspended`/`sp_writer_resumed` triggers, and one-time `sp_migrations`-gated backfills marking prior self-approved agent rows, `system`-flushed session rows and derived AI facts as `observed`).
- Opt-in auto-approval (`auto_approve_agent_writes` in Settings via dirty-only `PATCH /api/settings` with `expected_auto_approve_agent_writes` returning `409 CONFLICT` on stale concurrent toggles, stored in `sp_settings.config_json` without rotating `consent_generation`, environment default `SPIEGEL_AUTO_APPROVE_AGENT_WRITES="true"` or `"1"`, default `false`) for clean or redacted MCP `spiegel_retain`/`spiegel_append_session`/`spiegel_distill`, agent `retain`, session flushes and `distill`, with an atomic SQL check degrading in-flight writes to `proposed` on concurrent OFF toggles without rotating `consent_generation`; `origin='digest'` and `origin='dream'` derived cards, regular `member` writes without `write:approved`, host-policy-forced `proposed` writes, prompt-injection detections (including `distill` source-window injection propagation setting `injection_review: true` and `status: "proposed"`), privacy `held` writes, explicit `status: "proposed"` writes (persisted in `sp_session_review`) and unauthorized/suspended callers (including `distill` pre-LLM suspension checks and atomic caller/owner active checks in `session.append`) stay blocked (`proposed` or `FORBIDDEN`), while `origin='ai'` extracted facts follow their own `extract.ts` path (approving clean facts from an approved parent on both OFF and ON, pinned via `sp_digest_members`).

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
