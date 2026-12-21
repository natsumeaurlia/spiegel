# Security model

This page describes what Spiegel protects, how, and where the limits are. Report vulnerabilities as described in `SECURITY.md`.

## Credentials

- The `SETUP_TOKEN` secret creates the owner credential once (`POST /api/setup`) and can recover it (`POST /api/recover`). The Worker refuses a secret shorter than 32 characters. Recovery revokes every token, including agent tokens and dashboard sessions, and issues a new owner token.
- Owner and agent tokens are random values. D1 stores only their hashes. A token carries grants (`read`, `write`, `write:approved`, `admin` for the owner) and scope keys. A token's expiry must be a future time in milliseconds and its label at most 128 characters. Sign-in refuses a stored expiry that is not an integer, and migration 0003 revokes such tokens written before 0002.
- Agent tokens are limited to scopes the owner can see. Memories written by an agent are always proposals that need the owner's approval. Writes through `/mcp` are proposals even with the owner token, including memories flushed from `spiegel_append_session`.
- The dashboard exchanges the pasted token for a separate session token in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie. The session lasts 12 hours, never longer than the pasted token, and signing out revokes it. Revoking the pasted token also revokes the sessions made from it. A session token cannot sign in for another session. Each principal keeps its 20 newest sessions and older ones are revoked. The five-minute cron deletes ended sessions. Signing out clears the cookie even when its session no longer verifies, after the same origin check as other cookie requests.
- Creating and revoking tokens, setup, recovery, settings, consent, decisions, forgetting, source and principal protection, export and import are written to `sp_audit_log` without memory text. The import entry counts the rows stored, also when a later row fails.

## Rate limits

- Failed setup or recovery attempts: six per minute per client address and sixty per minute across all addresses. Once a bucket is full, the next attempt is refused with 429 before the secret is compared, even if it is correct, until the minute passes. During a flood from many addresses this also blocks a legitimate recovery for that minute.
- Failed token checks: ten per minute per client address, also checked before the comparison. Across all addresses, sixty wrong tokens a minute are counted in D1; past that, wrong tokens get 429 without a write until the minute passes, and valid tokens still pass. While that shared count is full, wrong tokens are not added to the per-address count either, so one address can try more than ten in that minute; tokens carry 256 random bits, so this does not make guessing practical. Requests without credentials get 401 and are not counted.
- Authenticated requests: 120 per minute per token. Each Worker isolate counts in memory and adds to the shared D1 counter in steps of 30, so most requests write nothing and the shared limit is approximate across isolates.

## Requests

- Hono decodes percent-encoded paths before routing. The decoded route determines authentication, grants and origin checks. For example, `/api/%73tatus` is public and `/api/memories/%31` requires the same access as `/api/memories/1`.

- Cookie-authenticated requests that change state must come from the same origin and carry the `X-Spiegel: 1` header. Requests with a different `Origin` are refused.
- `/mcp` accepts only `POST` with a bearer token. The CLI refuses plain HTTP except for loopback hosts and never follows redirects.
- Dashboard assets are served with a strict Content Security Policy (`default-src 'self'`, no framing, no inline scripts), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a restrictive `Permissions-Policy`.

## Visibility

- Every memory belongs to one scope. Search builds one visibility predicate from the principal, the source restrictions, suspension and expiry, and rechecks candidate ids against D1 before returning content.
- Optional copies (Vectorize, R2, Agent Memory) are written only after the owner allows external processing. A copy is published in D1 only when consent, scope generation and revision still match; revocation invalidates copies and schedules their deletion.
- Vectorize and Agent Memory partitions are not an access boundary. With `vector.partitionMode: "coarse"` (the free tier), all public scopes share one partition and all internal scopes another, so a search there returns IDs from scopes the caller cannot read. Every dense and Agent Memory hit is joined against the visibility predicate in D1 when the leg is read and again by `recall.recheck` before any content is returned, and semantic neighbour edges are written only between memories of the same scope and internal flag.

## Privacy redaction

Text passes through a redactor before it is stored, embedded or sent to a model. The result has one of three states:

| State      | Meaning                                                                                                          | Indexed |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | ------- |
| `clean`    | Nothing matched.                                                                                                 | yes     |
| `redacted` | Secrets, e-mail addresses, phone and card numbers, addresses and similar values were replaced with placeholders. | yes     |
| `held`     | The text still looks private after replacement.                                                                  | no      |

A memory is held for one of these reasons:

- `sensitive_category`: the text names a special category of personal data or an identity document.
- `unremoved_number`: a run of seven or more digits remains that is not clearly technical.
- `check_failed`: the redactor could not run.

Held memories stay in D1 but are excluded from full-text search, tags, entities and embeddings, even when the caller confirmed the privacy prompt, so recall never returns them. The owner can still read them through `GET /api/memories` and `GET /api/memories/ID` (`privacy_state: held`), and edit or forget them; the dashboard marks such a memory as held and not searchable wherever it shows one, but has no memory list yet. `POST /api/retain` saves a held write as a proposal and answers 409 `PRIVACY_HOLD` with the saved candidate in the body. The CLI checks retained text and recall and brief questions with the same redactor before sending anything.

### Which long numbers are held

The rules run on a folded copy of the text (Unicode NFKC, with zero-width and other invisible characters removed, and dashes, minus signs and the long vowel mark between digits read as hyphens), so full-width digits, hidden characters and look-alike dashes cannot split a number. Clean text is stored as written.

A run of seven or more digits holds the text unless it is clearly technical. It always holds when it stands alone (`12345678`), follows a short prefix of one to three letters (`C1234567`, `ID-1234567`), looks like a domestic phone number (`0` and nine or ten more digits), or has a label within 32 characters on either side: account, customer, client, member, user, order, invoice, card, SSN, tel, phone, id, no, number, ref, passport, policy, patient, employee, or 口座, 顧客, 会員, 社員, 番号, 電話, 携帯, 契約, 保険, 免許.

Otherwise it is technical, and does not hold the text, when it is:

- a valid calendar date `YYYYMMDD` (1900 to 2099) or a Unix time of 10 or 13 digits, but only after a time key, at the start of a log line before a level such as `INFO` or `ERROR`, or directly beside a date with a time of day on the same line (`2025-01-01T10:00:00Z 1712345678`). The keys `ts`, `exp`, `iat`, `nbf`, `timestamp` and keys ending in `_at`, `_on`, `_ms` or `_time` (or `At`, `On`, `Ms`, `Time` in camel case) may be followed by a space, `:` or `=`; the ordinary words `time`, `created`, `updated` and `modified` count only with `:` or `=`. A date without a time of day nearby does not make a number technical,
- a hexadecimal run of 16 or more characters with at least one letter from a to f, or `0x` followed by eight or more hexadecimal characters,
- a UUID,
- a signed or unsigned limit of a 24 to 64 bit integer, such as 2147483647,
- part of an identifier that carries both a calendar date and a random part, such as `session-20250101-abc12345`.

Digits split into groups (one to six digits in the first group, two to six in each following group) by spaces (up to three), hyphens, dots, slashes, middle dots or parentheses (with up to three spaces around them) also hold the text when there are ten or more in all, not counting a date at the start (the build stamp `2026.12.01.1234` stays clean), unless they are a list of years or dates. A one-digit first group is left out of these date checks and counts as one digit, so `Q4 2026-10-01 2026-12-31` and `v2 2026.12.01.1234` stay clean while `1-212-555-1234` holds. Phone numbers starting with `0` or `+` are replaced with `[電話番号]` with the same separators (`03(1234)5678`, `090.1234.5678`). Twelve digits written as one run or as three groups of four with the same separator are replaced with `[個人番号]`, which also holds the text as a sensitive category; 13 to 19 digits that pass the Luhn check are replaced with `[カード番号]`. Addresses (`192.168.10.200`) are replaced with `[IP]`; times (`12:34:56.789`) and numbers with thousands separators (`1,234,567,890`) are not counted.

A URL whose path contains seven or more digits, or ten or more in separated groups, keeps only its scheme and host.

A source reference is an identifier, so it is checked with a narrower rule: an e-mail address, a phone number (starting with `0` or `+`, or three delimited groups of ten or eleven digits such as `212.555.1234`) or a dictionary word holds the memory, and an edit keeps the hold because stored references are checked again. Record numbers, UUIDs, hashes and URL paths in a reference do not. The CLI replaces such parts of a reference before sending it and leaves other references as written.

Measured on the development corpora (chunks held now, before the round 3 rules in parentheses): PrecisionMemBench 0 of 35 (0), LoCoMo 0 of 415 (0), LongMemEval 110 of 24,558 (54), funes-memory 2,452 of 26,285 (1,907), swe-chat-zh 3,219 of 66,937 (1,544). The stricter rules hold more conversation chunks; held chunks are not searchable in the benchmark either.

## Memory poisoning

Text that tries to steer an assistant (override instructions, reveal prompts, impersonate system roles, send secrets elsewhere, run destructive shell commands) is detected by a fixed rule set. A match never changes the text; it turns the write into a proposal for review. Recall and briefing mark stored content as data inside an explicit trust boundary.

A context header passes the same redactor and rule set as the body. A held or matching header is dropped rather than stored, and the body itself is never rewritten.

## Images

- Images arrive only as inline base64 or form parts. Spiegel never fetches a URL, so a retained image cannot make the Worker request another host.
- Only PNG, JPEG, WebP and GIF are accepted; SVG, HTML and every other format are refused. The Worker route checks the declared type and size of each form part and passes its raw bytes on. The core library checks that the leading bytes match the declared type for form parts and base64 alike, and the CLI checks them before sending. Each image is at most 5 MB, a request carries one to four, and the `/api/retain/media` body is limited to 8 MiB. The route reads the upload only after the token and grant checks, and every image is checked before anything is written or sent to a model.
- The vision prompt marks text in an image as data to transcribe. The full un-truncated original body, OCR text, caption, entities, tags and preview are inspected by the redactor and poisoning rules before any storage truncation; inputs exceeding inspector limits are held or rejected rather than truncated first. A poisoning match turns the write into a proposal. If any field is held, the memory is held (a proposal unless the caller confirmed the privacy prompt); a held caption or OCR text is also left out of both the memory body and the asset, and the Vision hold verdict and `sp_media_assets` rows are committed atomically inside the initial retain batch so the first revision, indexes and queue share the exact same state. Only clean words become `entity:` and `image:` tags.
- A held image memory is never uploaded to R2 or embedded. Uploads, commits, thumbnail inserts and embeddings pin the initial `(version, scope_generation, scope_key)` and also require the memory to be approved, its owner active, and the consent generation and matching copy setting to be unchanged. D1 state and consent are rechecked immediately before each upload so a mid-batch revocation stops subsequent uploads.
- Before an upload, the R2 key (or vector ID) is staged for deletion five minutes ahead in `sp_external_deletes`. The commit that publishes the copy releases the deletion only if the pinned `(version, scope_generation, scope_key)` and consent conditions still hold; otherwise the copy is aborted and the staged delete removes it.
- Triggers from `0005_v3.sql` queue deletion of an image's R2 copy when its asset row is deleted (including when the memory is deleted) or when its memory stops being approved, becomes held, moves scope or gets a new scope generation. Withdrawing consent, changing a processing setting, editing a memory or changing its status, source protection and suspending or resuming a principal all advance the scope generation.
- A preview (`thumbnailBase64`) is at most 32 KB, and its leading bytes must be PNG, JPEG, WebP or GIF. When Vision is enabled with consent, previews are inspected before truncation, scrubbed and checked for prompt injection (dropped if held or Vision fails, forcing `proposed` on injection). It is stored in `sp_media_thumbs` only while the write is handled, and only when the memory is approved and clean or redacted, its owner is active, its initial `(version, scope_generation, scope_key)` still matches and external processing is allowed under an unchanged consent generation. Unlike an upload, it needs neither the R2 binding nor R2 copies to be enabled. The `sp_media_thumbs_stale` trigger from `0007_efficiency.sql` deletes it when its memory stops being approved, becomes held, moves scope or gets a new scope generation, `sp_principal_suspended_media` clears it on principal suspension, and it is deleted with its asset row.
- `GET /api/media/:id` rechecks D1 on every request, both before reading and immediately after reading bytes before returning them, and needs external processing to be allowed. It returns the R2 copy when the asset is synced with an allowed type, its memory passes the caller's visibility predicate in the asset's scope, consent is still active, and the stored bytes match the recorded size and type. Otherwise it returns the preview, if its asset is not deleted, its memory passes the same visibility and consent checks and its leading bytes match its type. Anything else is a 404. Responses carry `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

## Extracted facts and derived cards

- Facts are extracted only from approved, clean or redacted memories of active owners, with Workers AI enabled and consent. The model reads the scrubbed text inside the trust boundary. Each fact is scrubbed again: one with a held part is dropped and one that matches the poisoning rules is stored as a proposal.
- One extraction call reads up to four records (two on Free) only when they share a scope, a source reference and the same set of source visibility keys, so a fact the model attributes to the wrong record still reaches the same audience. A record without a source reference is read alone.
- A fact copies every `sp_memory_sources` row of its parent, with the same `visibility_key`, so it reaches exactly the parent's audience. The visibility predicate refuses a fact without a source row, and source protection (changed, restricted, deleted) reaches facts through the copied rows.
- A fact pins its parent's version in `sp_digest_members`, and `visible()` enforces that pin for `origin='ai'` rows as well as digests and dream cards. Parent lifecycle, validity, expiry and revocation are rechecked before candidate selection, child insertion, marking extracted and external sync (and superseding a parent bumps generation to invalidate in-flight extraction). When the parent is revised, superseded, held, changes status, scope, validity, expiry or internal flag, or is deleted, triggers turn its facts into proposals and clear their copies in the same statement, and the five-minute sweep deletes them. Facts fail closed: they never outlive the parent version they came from.
- Nightly profile and timeline cards partition members by internal flag and visibility so internal-only parents are never copied into non-internal cards, and `visible()` refuses derived records with internal-only parents for agent principals even after approval.

## Sessions

Sessions are reached through `/api/sessions`, the MCP session tools, `spiegel sessions` and the dashboard. Their rules:

- Message content, tool calls, tool output, titles and metadata (including numeric values checked via their string representation) are scrubbed before they are stored. Deduplication identifiers (`id`, `toolCallId`) are never rewritten to collide; non-clean IDs are rejected before storage. A message with any held content/tool/metadata part is stored as held with its tool calls removed. Held turns are never indexed and are left out of `get`, `search`, search context and flushes; they stay in D1 until their retention ends or the session is removed.
- A tool's output never becomes memory text. A flushed tool call is one line naming the tool and a target of at most 120 characters, and the chunk passes through the same redactor and poisoning rules as any other write. With `indexToolOutput`, tool output is searchable within sessions.
- A session is visible only through the principal's scope keys and the host's read policy. Agent principals never see sessions in internal scopes, and a suspended principal or session owner hides the session. `link` principals get no sessions and cannot write. Appending, flushing and removing need the `write` grant, and removing also needs `write:approved` (not as an agent) or ownership of the session.
- Every route checks its grant (`read` for listing, reading and `POST /api/sessions/search`, `write` for the rest) after the session ID has been checked against `^[a-zA-Z0-9._:@-]{1,128}$` (rejecting `.` and `..`). A session that does not exist or that the caller cannot see answers 404 to `GET`, 403 to a flush and `{ "removed": 0 }` to `DELETE`. An ID that exists in several visible scopes answers 409 `CONFLICT` to single-session `GET`, `flush` and `DELETE` until the request names a scope; omitting `scope` on `POST /api/sessions/search` intentionally searches across all of the caller's readable scopes. Request bodies are limited to 256 KB.
- Every session flush (REST append/flush, CLI, dashboard Flush button, MCP `spiegel_append_session` and the idle cron flush) writes `status: "proposed"`, inherits the session's recorded `owner_ref` and `is_internal` flag as trusted values (aborting on contradiction with an existing scope), and commits each chunk's `retain`, `flushed_seq` / `sp_session_progress` cursor update, and `dropSavedTurns` deletion in one atomic D1 batch. The batch is guarded by session existence, active owner, matching `scope_key`/`is_internal`/`owner_ref`/`flushed_seq`, expected sub-turn progress, the per-session flush lease, and an actor-independent `idempotencyKey` scoped by `sp_sessions.id`, so deleting and recreating a session with the same public ID never collides with prior receipts, a concurrent owner suspension or session deletion aborts cleanly without writing memories or dropping turns, and concurrent flushes or `dropSavedTurns` retries (`sp_session_seen`) never silently approve, duplicate or lose turns. Expired turns are filtered immediately on read, search and flush.
- The session ID becomes the source reference `session:<id>` of every flushed memory. The server enforces the full private-term dictionary plus e-mail and phone patterns (including hyphen- or underscore-prefixed forms) with `409 PRIVACY_HOLD`; the CLI checks e-mail and phone patterns locally before sending (without a local copy of the server private-term dictionary).
- Search questions are scrubbed first, and a held question returns no hits.

## Reflect

- Reflect runs in two stages. Principal suspension is checked before Pass 1 so a suspended principal triggers no outbound embedding, vector or model call. For active principals, Pass 1 runs a normal `recall()` first (applying `recall()`'s own query scrub, embedding and vector path). Before any planner or synthesizer LLM call, `reflect` scrubs the question and checks it for prompt injection; a held question, an injection-flagged question, a principal without a key in the requested scopes, or disabled AI or consent skips both the planner and synthesizer LLM calls.
- Planner and synthesizer calls charge the `search` daily budget (`search_daily_calls` and `search_daily_tokens`), verifying every candidate record's `(id, version)`, current `visible()` state and consent generation atomically in the same D1 batch as the `search` budget reservation so no LLM call runs if verification or consent fails. Records sent to the planner and the synthesizer are scrubbed again, quoted inside the trust boundary and cut to 300 or 1,200 characters. Held and injection-flagged records are left out.
- Every follow-up query runs as the same principal with the same scopes, filter, audience and options, so it can never widen access, and each pass goes through the full visibility predicate (skipping injected follow-ups).
- After the planner call (before issuing follow-ups) and after the synthesizer call (before returning the response), `reflect` re-verifies every record actually sent to that LLM call and the consent generation in D1. If any record sent to that LLM call or the consent generation is revoked or changed mid-call, the entire output of that call is invalidated and discarded — including planner `missing_aspects` and `follow_up_queries` as well as synthesizer `synthesis` — preventing content from a revoked input from leaking through derived strings or surviving citations.
- A synthesis is produced only when at least one non-card grounded record survives in the sent set (never on `card:profile` or `card:timeline` cards alone, matched via normalized tag keys and values across casing), is clipped at a Unicode surrogate-safe boundary before validating `[m<id>]` citations, and must cite only records that were sent. An abstention is never turned into an answer.

## Known limits

- The redactor is rule based. It will miss private data written in unexpected forms and will sometimes hold technical text. Image captions and OCR text are model output and are checked by the same rules, so private content in a picture can pass if the model describes it in words the rules do not catch.
- The owner token and the setup secret are bearer credentials. Anyone who holds them has full access.
- The member-name and private-term dictionary starts empty. The owner fills it from the dashboard or `PUT /api/settings/terms`; it applies to new writes, not to memories already stored.
- Workers AI, Vectorize, R2 and Agent Memory are Cloudflare services. Enable external processing only if that fits your data policy.
- External reranker (`SPIEGEL_RERANK_URL`): when set, the Worker sends only the scrubbed query and scrubbed candidate excerpts (never held, digest or dream memories) with `return_documents: false`, optional `Authorization: Bearer` token, and no cookies. Only `https:` (or `http:` on loopback) without URL userinfo is accepted. Redirects are never followed (`redirect: "manual"`, 3xx responses fail and degrade `rerank`), calls abort at 800 ms across headers and body, responses larger than 256 KB are rejected before parsing (cancelling the response body), Workers AI `@cf/...` model names and calibration scales are not inherited, and probabilities outside `[0, 1]` degrade `rerank`. An invalid URL disables only the external reranker without crashing routes or cron (`GET /api/settings` reports `EXTERNAL_RERANKER` status without exposing the URL or token). Tokens and memory text are never logged.
