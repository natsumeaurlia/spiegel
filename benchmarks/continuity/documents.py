"""Prepare local Japanese document retrieval trials from pinned JMTEB files.

Use the same corpus for validation and test. Retain only the passage, never
the original document identifier or the title/query. Collapse byte-identical
answers in both the corpus and the qrels before either system sees them.
"""

import argparse
import hashlib
import json
from pathlib import Path

import pyarrow.parquet as pq

REVISION = "6064d6d00e3eccca0f9673621022b409f79d1a18"
SETS = {
    "journal": {
        "name": "nlp_journal_title_abs",
        "corpus": "408517ddb2e2cdc272f265f541e161d5cb474938dd9b9c47ec550c9742389172",
        "validation": "b8a5d7fdb531c90f61dc4598dbd5a34275aeb432dba05bb91adc6ea1ee141b5b",
        "test": "7ef1e003a6943a2fc5d4ae8092c1e224c2e7dda7571221316e63ce86319c7c77",
    },
    "faq": {
        "name": "jagovfaqs_22k",
        "corpus": "ce26ade1303207b89be5df9b07246de8f71f9609cf5593549fb17b8c473ae4c6",
        "validation": "ec8831ca46a612631939b6959015aef24bdb1d52254d691224b67c1e3aeb9d81",
        "test": "d60870c9406c4f371a526044f54c6948b31661d4c20a3d15039009edd73ae180",
    },
}


def parquet(root, dataset, split):
    config = SETS[dataset]
    name = config["name"]
    path = root / f"{name}-{split}.parquet"
    if (
        not path.is_file()
        or hashlib.sha256(path.read_bytes()).hexdigest() != config[split]
    ):
        job = "corpus" if split == "corpus" else "query"
        url = (
            f"https://huggingface.co/datasets/sbintuitions/JMTEB/resolve/{REVISION}"
            f"/data/{name}-{job}/{split}.parquet"
        )
        raise ValueError(f"Expected {path} from {url}")
    return pq.read_table(path).to_pylist()


def prepare(root, dataset, split, prefix, sample=0):
    docs = parquet(root, dataset, "corpus")
    questions = parquet(root, dataset, split)
    if sample < 0 or sample > len(questions):
        raise ValueError("Sample size outside the split")
    ids = {}
    unique = {}
    for row in docs:
        text, doc = row["text"], row["docid"]
        if not text.strip() or doc in ids:
            raise ValueError("Invalid corpus record")
        ids[doc] = unique.setdefault(text, f"doc-{len(unique)}")
    chosen = range(len(questions))
    if sample:

        def priority(i):
            return hashlib.sha256(f"document-trial-1/{i}".encode()).digest()

        chosen = sorted(sorted(chosen, key=priority)[:sample])
    trials = []
    for i in chosen:
        question = questions[i]
        labels = question["relevant_docs"]
        if not isinstance(labels, list):
            labels = [labels]
        gold = sorted({ids[n] for n in labels})
        query = question["query"]
        if len(gold) != 1 or not query.strip() or len(query.encode("utf-16-le")) > 2048:
            raise ValueError(f"Invalid trial {i}")
        trials.append(
            {
                "id": f"q-{i}",
                "q": query,
                "scope": "bank-0",
                "stratum": dataset,
                "gold": [{"doc": gold[0]}],
            }
        )
    prefix.parent.mkdir(parents=True, exist_ok=True)
    with Path(f"{prefix}.corpus.jsonl").open("x", encoding="utf-8") as out:
        for text, key in unique.items():
            print(
                json.dumps(
                    {"scope": "bank-0", "id": key, "text": text}, ensure_ascii=False
                ),
                file=out,
            )
    with Path(f"{prefix}.questions.jsonl").open("x", encoding="utf-8") as out:
        for trial in trials:
            print(json.dumps(trial, ensure_ascii=False), file=out)
    print(
        len(unique), "unique documents from", len(docs), "and", len(trials), "queries"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("dataset", choices=SETS)
    parser.add_argument("split", choices=["validation", "test"])
    parser.add_argument("prefix", type=Path)
    parser.add_argument("--sample", type=int, default=0)
    args = parser.parse_args()
    prepare(args.root, args.dataset, args.split, args.prefix, args.sample)
