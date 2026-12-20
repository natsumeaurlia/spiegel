# Contributing

Thank you for helping. Spiegel is a small codebase, so a focused change with a clear reason is easier to review than a large one.

## Setup

```sh
bun install
bun run quality   # format check, oxlint, type check
bun test          # unit, Miniflare D1, HTTP, MCP and Tasklog contract tests
bun run build
```

CI also runs the D1 limit check and the benchmark-string guard. Run them, and the graph benchmark when you touch ranking, before a pull request:

```sh
bun run scripts/sql-limits.ts             # D1 expression depth, bound variables, compound selects
bun run scripts/no-benchmark-strings.ts   # no dataset names, IDs or question text in the source
bun packages/core/tests/perf/ppr.bench.ts # personalized PageRank p95 under 2 ms
```

`scripts/sql-limits.ts` also rewrites `docs/sql-limits.md`. Commit the regenerated file when a statement changes.

## Guidelines

- Keep the D1 limits in mind: expression depth 70 or less, 100 bound variables or less, five compound selects or less per statement.
- Migrations are additive and idempotent. Do not rewrite an existing migration.
- Search changes come with a measurement. Run the development split as described in `docs/benchmarks.md`, record the hypothesis, the numbers and the decision in `benchmarks/TUNING.md`, and keep rejected attempts in the log.
- Never tune against held-out data and never add branches for a dataset, a benchmark question or an identifier. `scripts/no-benchmark-strings.ts` checks the source tree for such strings.
- Do not put real names, internal host names, real environment URLs, local absolute paths or secrets in code, tests, documents or commit messages. Use placeholders such as `YOUR-WORKER.example.workers.dev`.
- Format only the files you changed (`bun fmt path/to/file`).

## Pull requests

Describe what changed, why, and how you verified it. Include benchmark deltas for search changes and screenshots for dashboard changes.
