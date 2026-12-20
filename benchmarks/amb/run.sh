#!/usr/bin/env bash
set -eu
export B="${AMB_BENCH_HOME:-${B:-${TMPDIR:-/tmp}/amb-bench}}"
export PYTHONDONTWRITEBYTECODE=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
export PYTHONPATH="$B"
export PRECISIONMEMBENCH_DATA_PATH="$B/fixtures"
export TIKTOKEN_CACHE_DIR="$B/cache/tiktoken"
export TOKENIZERS_PARALLELISM=false
cd "$(dirname "$0")/../.."
exec "$B/.venv/bin/python" -B benchmarks/amb/evaluate.py "$@"
