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

The response contains an owner token (`sp_owner_...`). A second call returns `410`. Open the Worker URL in a browser and sign in with the owner token; the dashboard keeps a `HttpOnly`, `Secure`, `SameSite=Strict` session cookie for 12 hours.

If the owner token is lost, `POST /api/recover` with the same setup token revokes every owner token and issues a new one. Rotate the secret with `wrangler secret put SETUP_TOKEN` when you no longer need recovery.

## Agent tokens

Give each agent or MCP client its own token instead of the owner token:

```sh
curl -s -X POST https://YOUR-WORKER.example.workers.dev/api/tokens \
  -H "Authorization: Bearer $OWNER_TOKEN" -H 'Content-Type: application/json' \
  --data '{"label":"laptop agent","grants":["read","write"],"scopeKeys":["space"]}'
```

- `grants` is a subset of `read`, `write` and `write:approved`. Memories written with an agent token are always proposals; they reach recall after the owner approves them on the Review page.
- `scopeKeys` must be scopes the owner can see. Each token also gets a private `agent:` scope.
- Add `expiresAt` (milliseconds since the epoch) to make the token expire.

`GET /api/tokens` lists tokens and `DELETE /api/tokens/ID` revokes one. The token value is shown only in the creation response.

## Clients

- MCP: `POST /mcp` with `Authorization: Bearer TOKEN`. Templates for common clients are in `AI_Instructions/`.
- CLI: set `SPIEGEL_URL` and `SPIEGEL_TOKEN`, or write both to `~/.config/spiegel/config.json` with mode `0600`. The CLI refuses plain HTTP except for loopback hosts.

## Scheduled work

`wrangler.jsonc` registers two cron triggers. The five-minute trigger drains the copy queue and retries pending work. The daily trigger runs nightly consolidation, which proposes links, summaries and cards for review.

## Optional bindings

| Option         | Resource                 | Purpose                                              |
| -------------- | ------------------------ | ---------------------------------------------------- |
| `vectorize`    | Vectorize index, 768 dim | Dense retrieval leg                                  |
| `r2`           | R2 bucket                | Disposable copies of approved memories               |
| `agent-memory` | Agent Memory namespace   | Additional retrieval leg backed by Cloudflare memory |

Reranking is off by default. Set Rerank to `on` or `auto` on the Settings page to let the cross-encoder verify weak matches; the published benchmark numbers use `on`.

External copies are written only after the owner enables external processing on the Settings page. Withdrawing consent queues deletion of existing copies.

## Local development

```sh
SETUP_TOKEN=$(openssl rand -hex 32) bun run dev
```

`bun run dev` builds the Worker and the dashboard and serves them with Miniflare and a local D1 database at `http://127.0.0.1:8796`. Use the `SETUP_TOKEN` value you exported for the first login. Workers AI, Vectorize and the reranker are not available locally, so recall runs on the lexical, tag, temporal and graph legs.
