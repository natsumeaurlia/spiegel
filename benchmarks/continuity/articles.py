"""Prepare a local two-source retrieval task from the Japanese long-context corpus.

Only the two original article bodies are indexed. Each bank mixes twenty
independent pairs. The scorer uses source identity, never the answer field.
The train/test split here is for this experiment only.
"""

import argparse
import csv
import hashlib
import json
import unicodedata
from collections import Counter
from pathlib import Path

DIGEST = "18c7ee672ca2002fa1b7095bff5b55e886dfd4100a7cbbaa9419c6bf95e4704d"
WIDTH = 20


def digest(text):
    return hashlib.sha256(text.encode("utf8")).hexdigest()


def development(qid):
    return int(digest("blind-article-v1/" + qid), 16) % 5 == 0


def key(article):
    return digest("".join(unicodedata.normalize("NFC", article).split()))


def samples(path, split):
    if hashlib.sha256(path.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("Unexpected copy of jemhop_with_context.csv")
    csv.field_size_limit(100_000_000)
    excluded = set()
    seen = set()
    rows = []
    counts = Counter()
    with path.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            qid = row["qid"]
            if not qid or qid in seen:
                raise ValueError("Duplicate input question ID")
            seen.add(qid)
            dev = development(qid)
            if split == "dev" and not dev:
                continue
            pages = [page.strip() for page in row["context"].split("\n")]
            if dev and split == "test":
                excluded.update(map(key, pages))
                continue
            if len(pages) != 2 or not all(pages) or not row["question"].strip():
                raise ValueError("Invalid article pair")
            rows.append((digest("article-order-v1/" + qid), row["question"], pages))
    if len(seen) != 1059:
        raise ValueError("Unexpected input size")
    counts["pool"] = len(rows)
    chosen = []
    for _, question, pair in sorted(rows):
        ids = set(map(key, pair))
        if len(ids) < 2 or ids.intersection(excluded):
            counts["overlap"] += 1
            continue
        excluded.update(ids)
        chosen.append((question, pair))
    target = (3 if split == "dev" else 12) * WIDTH
    if len(chosen) < target:
        raise ValueError("Too few independent pairs")
    counts["unused"] = len(chosen) - target
    counts["selected"] = target
    return chosen[:target], counts


def prepare(path, split, prefix):
    pairs, counts = samples(path, split)
    with (
        Path(f"{prefix}.corpus.jsonl").open("x", encoding="utf8") as corpus,
        Path(f"{prefix}.questions.jsonl").open("x", encoding="utf8") as queries,
    ):
        for start in range(0, len(pairs), WIDTH):
            scope = "bank-" + str(start // WIDTH)
            block = pairs[start : start + WIDTH]
            texts = [article for _, pages in block for article in pages]
            ids = {}
            for i, text in enumerate(sorted(texts, key=digest)):
                doc = "doc-" + str(start * 2 + i)
                ids[text] = doc
                counts["chars"] += len(text)
                row = {"scope": scope, "id": doc, "text": text}
                print(json.dumps(row, ensure_ascii=False), file=corpus)
            for i, (question, pair) in enumerate(block):
                row = {
                    "scope": scope,
                    "id": "request-" + str(start + i),
                    "q": question,
                    "stratum": "articles",
                    "gold": [{"doc": ids[page]} for page in pair],
                }
                print(json.dumps(row, ensure_ascii=False), file=queries)
    print(json.dumps(counts))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("split", choices=("dev", "test"))
    parser.add_argument("prefix", type=Path)
    args = parser.parse_args()
    prepare(args.source, args.split, args.prefix)
