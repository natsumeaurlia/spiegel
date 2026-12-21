"""Report paired development deltas. No provider or corpus access."""

import json, os, statistics, random, subprocess, math, sys
from pathlib import Path

home = Path(os.environ["B"]) / "results"
# Usage: tuning.py BASE CANDIDATE... (result tags under $B/results, development split only).
# Every candidate is compared with the same BASE, the starting point of the round, so small losses cannot add up
# across accepted steps. A tag's scale ladder is read from TAG-scale.
base_tag, *tags = sys.argv[1:]
NAMES = ["pmb", "struct", "locomoR10", "lmeR5", "jp", "empty", "mh"]
LADDER = ["35", "50", "100", "200", "350", "3500", "25008"]


def load(tag):
    source = json.loads((home / ("spiegel-" + tag + ".json")).read_text())
    assert source["protocol"]["split"] == "dev"
    rows = source["rows"]
    jp = json.loads(
        subprocess.check_output(
            ["bun", "benchmarks/jp/evaluate.ts"],
            env={**os.environ, "CONFIG": source["protocol"]["options"]["config"]},
        )
    )
    assert jp["leaks"] == 0 and not sum(
        x["leaks"] for group in rows.values() for x in group
    )
    empty = [
        [1 - x["empty_error"] for x in rows[k] if "empty_error" in x]
        for k in ("precision", "structured")
    ]
    return [
        [x["correct"] for x in rows["precision"]],
        [x["correct"] for x in rows["structured"]],
        [x["r10"] for x in rows["locomo-dev"]],
        [x["r5"] for x in rows["long-dev"]],
        [x["ndcg5"] for x in jp["rows"] if "ndcg5" in x],
        [(x + y) / 2 for x, y in zip(*empty, strict=True)]
        + [x["empty"] for x in jp["rows"] if "empty" in x],
        [x["r10"] for x in rows["locomo-dev"] if x["category"] == "multi-hop"],
    ]


def ladder(tag, sizes=LADDER):
    """PMB text-only correctness and empty-gold correctness at selected scale sizes, or None without a ladder run."""
    path = home / ("spiegel-" + tag + "-scale.json")
    if not path.exists():
        return None
    source = json.loads(path.read_text())
    assert source["protocol"]["split"] == "dev"
    rows = source["rows"]
    kept = [k for k in sizes if k in rows]
    return (
        kept,
        [[x["correct"] for x in rows[k]] for k in kept]
        + [[1 - x["empty_error"] for x in rows[k] if "empty_error" in x] for k in kept],
    )


def avg(a):
    return sum(a) / len(a)


def paired(a, b):
    rng = random.Random(20261221)
    deltas = [
        [x - y for x, y in zip(left, right, strict=True)]
        for left, right in zip(a, b, strict=True)
    ]
    samples = [[avg(rng.choices(x, k=len(x))) for x in deltas] for _ in range(1000)]
    return (
        list(map(avg, deltas)),
        [statistics.stdev(v) for v in zip(*samples)],
        statistics.stdev(avg(row[:6]) for row in samples),
    )


if __name__ == "__main__":
    base, base_lad = load(base_tag), ladder(base_tag)
    for t in tags:
        x, x_lad = load(t), ladder(t)
        measured = base_lad is not None and x_lad is not None
        sizes = [k for k in LADDER if k in (base_lad[0] if base_lad else []) and k in (x_lad[0] if x_lad else [])]
        if measured and sizes:
            _, b_rows = ladder(base_tag, sizes)
            _, x_rows = ladder(t, sizes)
        else:
            b_rows, x_rows = [], []
        names = NAMES + [f"ladder{k}" for k in sizes] + [f"empty{k}" for k in sizes]
        dif, se, global_se = paired(x + x_rows, base + b_rows)
        J = avg(list(map(avg, x))[:6])
        # The mean gain must clear its own noise, no metric may fall by more than its SE and multi-hop may not fall.
        accept = (
            measured
            and bool(sizes)
            and avg(dif[:6]) > global_se
            and dif[6] >= 0
            and all(v >= -e for v, e in zip(dif, se))
        )
        print(
            t,
            "J",
            round(J, 7),
            "mean",
            round(avg(dif[:6]), 7),
            "se",
            round(global_se, 7),
            " ".join(f"{n}={v:+.4f}/{e:.4f}" for n, v, e in zip(names, dif, se)),
            "accept" if accept else "reject" if measured else "reject (no ladder)",
        )
