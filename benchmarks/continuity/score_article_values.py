"""Secondary literal-coverage diagnostic for article retrieval.

Seen values can be coincidental. Missing labels may be expressed in another
form. This does not evaluate the correctness of an answer or its reasoning.
"""

import argparse
import csv
import hashlib
import json
import re
import unicodedata
from collections import Counter
from pathlib import Path

import pyarrow.parquet as pq
from articles import DIGEST, development, digest
from score_dialogues import cost, interval, read

REFERENCE = "0283395ad555f80e7be7a02fb69682a862418135ce282e41e70154081fc675a2"


def normalize(s):
    return "".join(unicodedata.normalize("NFKC", s).casefold().split())


def contains(haystack, needle):
    value = normalize(needle)
    if not value:
        return False
    before = r"(?<!\d)" if value[0].isdecimal() else ""
    after = r"(?!\d)" if value[-1].isdecimal() else ""
    return re.search(before + re.escape(value) + after, haystack) is not None


def labels(questions, corpus, csv_path, references, split):
    if hashlib.sha256(csv_path.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("Unexpected context file")
    if hashlib.sha256(references.read_bytes()).hexdigest() != REFERENCE:
        raise ValueError("Unexpected derivation file")
    by_id = {
        r["qid"]: r
        for r in pq.read_table(references).to_pylist()
        if development(r["qid"]) == (split == "dev")
    }
    csv.field_size_limit(100_000_000)
    mapping = {}
    with csv_path.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            if row["qid"] in by_id:
                keys = tuple(digest(t.strip()) for t in row["context"].split("\n"))
                mapping[row["question"], keys] = by_id[row["qid"]]
    by_doc = {k: digest(v["text"]) for k, v in corpus.items()}
    counts = Counter()
    result = {}
    for qid, q in questions.items():
        docs = [g["doc"] for g in q["gold"]]
        r = mapping[q["q"], tuple(by_doc[x] for x in docs)]
        steps = r["derivations"]
        if normalize(q["q"]) != normalize(r["question"]):
            counts["different_wording"] += 1
            continue
        if len(steps) != 2 or any(not step["2"] for step in steps):
            counts["missing_step"] += 1
            continue
        if not all(
            any(contains(normalize(corpus[k]["text"]), v) for v in step["2"])
            for k, step in zip(docs, steps)
        ):
            counts["value_absent_from_article"] += 1
            continue
        result[qid] = {doc: step["2"] for doc, step in zip(docs, steps)}
        counts["eligible"] += 1
    return result, dict(counts)


def hit(row, expected, cap, admitted):
    hits = row["hits"]
    if admitted:
        hits = hits[: row["admitted"]]
    found = set()
    for h in hits[:8]:
        cap -= cost(h["text"])
        if cap < 0:
            break
        text = normalize(h["text"])
        if any(contains(text, v) for v in expected.get(h["doc"], [])):
            found.add(h["doc"])
    return int(len(found) == 2)


def evaluate(args):
    questions = read(Path(f"{args.prefix}.questions.jsonl"))
    corpus = read(Path(f"{args.prefix}.corpus.jsonl"))
    known, counts = labels(questions, corpus, args.source, args.reference, args.split)
    print(json.dumps({"counts": counts}))
    baseline = {}
    for path in args.runs:
        run = read(path)
        if run.keys() != questions.keys():
            raise ValueError("Run IDs do not match")
        for i, row in run.items():
            if (
                row.get("error")
                or row.get("degraded")
                or any(
                    corpus[h["doc"]]["scope"] != questions[i]["scope"]
                    for h in row["hits"]
                )
            ):
                raise ValueError("Invalid retrieval")
        for cap in (2000, 5300):
            for admitted in (False, True):
                if admitted and not all("admitted" in row for row in run.values()):
                    continue
                scores = {i: hit(run[i], g, cap, admitted) for i, g in known.items()}
                key = cap, admitted
                report = {
                    "run": path.name,
                    "cap": cap,
                    "view": "admitted" if admitted else "candidates",
                    "values": sum(scores.values()),
                    "n": len(known),
                }
                if key in baseline:
                    report["paired"] = interval(
                        [
                            (questions[i]["scope"], baseline[key][i], score)
                            for i, score in scores.items()
                        ]
                    )
                else:
                    baseline[key] = scores
                print(json.dumps(report, allow_nan=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("split", choices=("dev", "test"))
    parser.add_argument("prefix", type=Path)
    parser.add_argument("runs", nargs="+", type=Path)
    evaluate(parser.parse_args())
