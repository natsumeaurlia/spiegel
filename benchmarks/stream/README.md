# Stream benchmark harness (scaffold)

Offline scaffolding for evaluating Spiegel on `smoke`, `stream`, and sealed `hidden` splits registered in [`benchmarks/registry.json`](../registry.json).

## Protocol

- **Splits**:
  - `smoke`: synthetic offline fixture run (clean record, held secret record, `> 1,024`-char query rejection) with zero network or LLM calls.
  - `stream`: development evaluation split for tracking `privacy_hold`, length-rejection count, 4-field exact match, and leaks.
  - `hidden`: sealed one-shot split requiring `SPIEGEL_HIDDEN_SEAL_APPROVED=1` and matching run fingerprint; emits aggregate metrics only (never per-item records).
- **Timezone windows**: calendar-day windows take explicit `days` and `timeZone` arguments rather than fixed multiples of 24 hours.
- **Cost & owner approval**: paid LLM calls require **both** `--approve-paid-run` and `SPIEGEL_ALLOW_PAID_BENCH=1`.

## Offline dry-run

```sh
bun benchmarks/stream/harness.ts --split smoke --dry-run
```
