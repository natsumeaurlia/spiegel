"""One-bank source accuracy on paired Japanese document trials.

All runs see the same corpus. Repeated queries for an identical answer
move together in the paired bootstrap. This interval describes uncertainty
over queries within this fixed bank, not over new corpora.
"""

import argparse
import json
from pathlib import Path

from score_dialogues import compare, interval, measure, read


def reports(corpus, questions, runs):
    owners = {key: row["scope"] for key, row in corpus.items()}
    if (
        len(set(owners.values())) != 1
        or any(len(q["gold"]) != 1 for q in questions.values())
        or len({q["stratum"] for q in questions.values()}) != 1
    ):
        raise ValueError("Expected one corpus, one stratum, one source per query")
    first = next(iter(runs.values()))
    by_name = {path.name: rows for path, rows in runs.items()}
    if len(by_name) != len(runs):
        raise ValueError("Use distinct result filenames")
    for row in compare(corpus, questions, runs):
        run = by_name[row["run"]]
        cap = row["cap"]
        admitted = row["view"] == "admitted"
        pairs = []
        top = 0
        for key, q in questions.items():
            score = measure(q, run[key], cap, owners, admitted)
            top += int(score["rr"] == 1)
            if first is not run and not admitted:
                old = measure(q, first[key], cap, owners)
                pairs.append((q["gold"][0]["doc"], old["all"], score["all"]))
        row["top1"] = top
        if pairs:
            row["paired"] = diff = interval(pairs)
            diff["unique_docs"] = diff.pop("banks")
        yield row


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("questions", type=Path)
    parser.add_argument("runs", nargs="+", type=Path)
    args = parser.parse_args()
    for item in reports(
        read(args.corpus), read(args.questions), {p: read(p) for p in args.runs}
    ):
        print(json.dumps(item, allow_nan=False))
