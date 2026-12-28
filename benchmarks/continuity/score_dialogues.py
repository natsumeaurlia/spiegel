"""Paired source recall under a shared output budget. Input files stay local."""
import argparse
import json
import math
import random
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import Path

import tiktoken

ENCODING = tiktoken.get_encoding("cl100k_base")


def read(path):
    rows = {}
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            if row["id"] in rows:
                raise ValueError(f"Duplicate row in {path.name}")
            rows[row["id"]] = row
    if not rows:
        raise ValueError(f"No rows in {path.name}")
    return rows


@lru_cache(maxsize=20000)
def cost(text):
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Empty hit")
    return len(ENCODING.encode_ordinary(text))


def measure(q, row, cap, owners, admitted=False):
    gold = {g["doc"] for g in q["gold"]}
    seen = set()
    used = n = relevant = 0
    rr = 0.0
    hits = row["hits"]
    if any(owners.get(h["doc"]) != q["scope"] for h in hits):
        raise ValueError("Unknown or cross-bank hit")
    if admitted:
        if not 0 <= row["admitted"] <= len(hits):
            raise ValueError("Invalid admission count")
        hits = hits[:row["admitted"]]
    for h in hits[:8]:
        price = cost(h["text"])
        if used + price > cap:
            break
        used += price
        n += 1
        if h["doc"] in gold:
            relevant += 1
            rr = rr or 1 / n
            seen.add(h["doc"])
    return {
        "all": int(gold == seen), "any": int(bool(seen)),
        "clean": int(gold == seen and relevant == n),
        "rr": rr, "tokens": used, "count": n, "relevant": relevant,
    }


def interval(pairs):
    # The unit of resampling is a whole bank, including all reused histories.
    groups = defaultdict(list)
    for bank, control, candidate in pairs:
        groups[bank].append(candidate - control)
    totals = [(sum(group), len(group)) for group in groups.values()]
    rng = random.Random(1203)
    differences = []
    for _ in range(10000):
        sample = rng.choices(totals, k=len(totals))
        differences.append(sum(x for x, _ in sample) / sum(n for _, n in sample))
    differences.sort()
    return {
        "delta": sum(x for x, _ in totals) / len(pairs),
        "low": differences[249], "high": differences[9749],
        "banks": len(totals),
        "wins": sum(x < y for _, x, y in pairs),
        "losses": sum(x > y for _, x, y in pairs),
    }


def compare(corpus, questions, runs):
    owners = {i: doc["scope"] for i, doc in corpus.items()}
    if any(not q["gold"] or any(owners[g["doc"]] != q["scope"] for g in q["gold"])
           for q in questions.values()):
        raise ValueError("Invalid source labels")
    for path, run in runs.items():
        if run.keys() != questions.keys():
            raise ValueError(f"Unmatched questions in {path}")
        if any(row.get("error") or row.get("degraded") or
               not math.isfinite(row["elapsed"]) or row["elapsed"] < 0
               for row in run.values()):
            raise ValueError(f"Invalid results in {path}")
    for cap in (2000, 5300):
        for kind in sorted({q["stratum"] for q in questions.values()}):
            ids = [i for i, q in questions.items() if q["stratum"] == kind]
            control = None
            for path, run in runs.items():
                times = sorted(run[i]["elapsed"] for i in ids)
                for admitted in (False, True):
                    if admitted and not all("admitted" in run[i] for i in ids):
                        continue
                    scores = [measure(questions[i], run[i], cap, owners, admitted)
                              for i in ids]
                    sums = Counter()
                    for s in scores:
                        sums.update(s)
                    n = len(ids)
                    report = {
                        "run": path.name, "cap": cap, "stratum": kind,
                        "view": "admitted" if admitted else "candidates",
                        "n": n, "all": sums["all"], "any": sums["any"],
                        "clean": sums["clean"], "mrr": sums["rr"] / n,
                        "meanTokens": sums["tokens"] / n,
                        "meanHits": sums["count"] / n,
                        "precision": (sums["relevant"] / sums["count"]
                                      if sums["count"] else None),
                        "p50ms": times[math.ceil(n * .50) - 1],
                        "p95ms": times[math.ceil(n * .95) - 1],
                    }
                    if not admitted:
                        if control is None:
                            control = scores
                        else:
                            report["paired"] = interval([
                                (questions[i]["scope"], a["all"], b["all"])
                                for i, a, b in zip(ids, control, scores)
                            ])
                    yield report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("questions", type=Path)
    parser.add_argument("runs", nargs="+", type=Path)
    args = parser.parse_args()
    for result in compare(read(args.corpus), read(args.questions), {p: read(p) for p in args.runs}):
        print(json.dumps(result, allow_nan=False))
