# Coding benchmark harness (scaffold)

Offline scaffolding for evaluating Spiegel on the 61-task coding benchmark registered in [`benchmarks/registry.json`](../registry.json).

## Protocol

- **Tasks**: 61 total (`history: 27`, `conversation: 27`, `amended: 6`, `other: 1`), pinned to the upstream commit recorded in `registry.json`.
- **Arms**: `memory-off` (control, same model and tasks) vs `v3` (authenticated Spiegel HTTP API with isolated scopes, never bypassing auth).
- **Repeats**: 3 repeats per arm; keep harness, model, and prompt fixed (one variable at a time).
- **Isolation**: each task runs in a disposable Docker workspace with zero production secrets.
- **Resume on quota exhaustion**: results are appended per task to a JSONL ledger locked by run fingerprint (`computeRunFingerprint`), so interrupted runs resume cleanly from remaining tasks.
- **Cost & owner approval**: estimated `$11.5–$38.7` per 61-task run (`$138–$464` for 2 memories × 2 wirings × 3 repeats). Live runs are blocked unless **both** `--approve-paid-run` and `SPIEGEL_ALLOW_PAID_BENCH=1` are set.

## Offline dry-run

```sh
bun benchmarks/coding/harness.ts --dry-run
```
