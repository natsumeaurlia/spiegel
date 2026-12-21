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
```

`--dry-run` prints the plan without touching the account. A real run asks you to type the name to confirm. It then:

1. creates or reuses the D1 database named after the deployment,
2. creates the optional resources given with `--with` (`vectorize`, `r2`, `agent-memory`),
3. applies the D1 migrations,
4. stores a fresh random `SETUP_TOKEN` secret and prints it once,
5. deploys the Worker and checks `/api/status`.

The generated Wrangler configuration lives in a temporary directory and is removed afterwards. The repository `wrangler.jsonc` is not modified.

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

Give each agent or MCP client its own token instead of the owner token:

```sh
curl -s -X POST https://YOUR-WORKER.example.workers.dev/api/tokens \
  -H "Authorization: Bearer $OWNER_TOKEN" -H 'Content-Type: application/json' \
  --data '{"label":"laptop agent","grants":["read","write"],"scopeKeys":["space"]}'
```

- `grants` is a subset of `read`, `write` and `write:approved`. Memories written with an agent token are always proposals; they reach recall after the owner approves them on the Review page.
- `scopeKeys` must be scopes the owner can see. Each token also gets a private `agent:` scope.
- Add `expiresAt` (a future time in milliseconds since the epoch, as an integer) to make the token expire. `label` is at most 128 characters and cannot be `dashboard`, which marks dashboard sessions.

`GET /api/tokens` lists tokens (dashboard sessions are not listed) and `DELETE /api/tokens/ID` revokes one, together with the dashboard sessions signed in with it. The token value is shown only in the creation response.

## Clients

- MCP: `POST /mcp` with `Authorization: Bearer TOKEN`. Templates for common clients are in `AI_Instructions/`. Writes through MCP are always proposals, even with the owner token.
- CLI: set `SPIEGEL_URL` and `SPIEGEL_TOKEN`, or write both to `~/.config/spiegel/config.json` with mode `0600`. `--token` also works but stays in shell history and process lists. The CLI refuses plain HTTP except for loopback hosts, and checks retained text and recall and brief questions with the privacy redactor before sending them. `spiegel health` reads the health and settings endpoints, which need the owner token.

## Export and import

`GET /api/export` returns up to 100 approved memories per page as NDJSON, with the next cursor in `X-Next-Cursor`. Each line carries the scope, text, names, tags, times, lifecycle, the internal flag and the source with its sequence number and visibility key, so `POST /api/import` restores the same audience. Import checks every row before storing the first: each must be an object with a string `scope` and `body`, and an `internal` flag, when present, must match the scope name. A row that fails while being stored stops the import with the rows before it kept and counted in the audit log. A memory that one line cannot carry is left out and counted in `X-Skipped`: held memories, memories with more than one source (summaries and cards) and memories whose internal flag was set by a source change rather than by the scope name. Revisions, review state, usage, edges and external copies are not exported.

## Scheduled work

`wrangler.jsonc` registers two cron triggers. The five-minute trigger drains the copy queue, retries pending work and sweeps stale summaries and orphaned task proposals 200 at a time, and deletes ended dashboard sessions. The daily trigger runs nightly consolidation for `night.scopes` scopes (4 by default); `GET /api/health` reports `night_cycle_days`, the days one pass over all scopes takes.

An external copy whose deletion failed ten times is marked exhausted and shown in health. Retry those with `POST /api/sync` and `{"retryExhausted": true}`.

## Optional bindings

| Option         | Resource                 | Purpose                                              |
| -------------- | ------------------------ | ---------------------------------------------------- |
| `vectorize`    | Vectorize index, 768 dim | Dense retrieval leg                                  |
| `r2`           | R2 bucket                | Disposable copies of approved memories               |
| `agent-memory` | Agent Memory namespace   | Additional retrieval leg backed by Cloudflare memory |

Reranking is off by default. Set Rerank to `on` or `auto` on the Settings page to let the cross-encoder verify weak matches. The calibrated gates (reranker admission, the floor, the margin for weak matches and the near-tie band) need to know whether the reranker returns logits or probabilities: set `SPIEGEL_RERANK_SCALE` to `logit` or `probability`. Without it the reranker only reorders. A live probe of Workers AI `@cf/baai/bge-reranker-base` confirmed it returns probabilities in `(0, 1)` with a floor near `3.73e-5` (logit `-10.195`), so both wrangler configs set `SPIEGEL_RERANK_SCALE` to `probability`.

To use an external reranker instead of Workers AI (for example a hosted `bge-reranker-v2-m3`, `gte-reranker-modernbert-base` or `Qwen3-Reranker-4B` endpoint), set `SPIEGEL_RERANK_URL` (HTTPS only, except loopback HTTP for local testing; userinfo is rejected), optional `SPIEGEL_RERANK_TOKEN` (sent as a bearer token), a non-`@cf/` `SPIEGEL_RERANK_MODEL` and `SPIEGEL_RERANK_SCALE`. Redirects are never followed (`redirect: "manual"`, any 3xx response fails and degrades `rerank`), calls abort at 800 ms across headers and body, and responses over 256 KB are rejected before JSON parsing. Requests send `{ model?, query, documents, top_n, return_documents: false }` and accept `{ results: [{ index, relevance_score }] }`, `[{ index, score }]` or `{ scores: number[] }`. Workers AI `@cf/...` model names and scales are not inherited when `SPIEGEL_RERANK_URL` is set, so an external endpoint without its own non-`@cf/` model name and calibration reorders candidates only. Leave `SPIEGEL_RERANK_URL` unset to keep the default Workers AI reranker. An invalid `SPIEGEL_RERANK_URL` does not crash routes or cron: `GET /api/settings` reports `EXTERNAL_RERANKER: "error"` and recall sets `degraded.rerank`.

The benchmark numbers in `docs/benchmarks.md` were measured with `on`, a local `bge-reranker-base` that returns logits and an unlimited search budget; end-to-end benchmark scores on Workers AI itself have not been measured. `auto` reranks whenever the best two scores are close or a dense, joint or graph admission needs confirmation, which on the development corpora is most questions, so it costs about as much as `on`. Each reranked recall reserves the tokens it actually sends against `search_daily_tokens`; when the daily budget runs out, recall falls back to D1 and reports it in `degraded`.

- `SPIEGEL_DECISION_MODEL` (default `@cf/google/gemma-4-26b-a4b-it`) powers `/api/decide`, `/api/audit-trajectory`, `/api/distill` and the nightly relation judge using strict fixed-object JSON schemas (`chat_template_kwargs: { enable_thinking: false }` for `gemma-4` and `qwen3` models). Leave it unset to match the default; `GET /api/settings` exposes active model names under `models`.

External copies are written only after the owner enables external processing on the Settings page. Withdrawing consent queues deletion of existing copies.

## Local development

```sh
SETUP_TOKEN=$(openssl rand -hex 32) bun run dev
```

`bun run dev` builds the Worker and the dashboard and serves them with Miniflare and a local D1 database at `http://127.0.0.1:8796`. Use the `SETUP_TOKEN` value you exported for the first login. Workers AI, Vectorize and the reranker are not available locally, so recall runs on the lexical, tag, temporal and graph legs.
