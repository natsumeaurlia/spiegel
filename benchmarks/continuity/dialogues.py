"""Prepare retrieval trials from the public JMultiWOZ 1.0 archive, offline.

The dialogue is the only text for retention. Goal descriptions were supplied
to participants independently, so they can act as queries for the source.
Two-goal questions are an extra, synthetic test of retrieving both sources.
"""
import argparse
import hashlib
import html
import json
import re
import zipfile
from pathlib import Path

SHA256 = "283dea36f5abeea8f016fea2bd4df4dfba67a40f89c4600e47ed701c57ea2bc2"
ROLES = {"USER": "user", "SYSTEM": "assistant"}


def prepare(archive, split, output):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
        raise ValueError("Expected the pinned JMultiWOZ 1.0 archive")
    with zipfile.ZipFile(archive) as z:
        ids = json.load(z.open("JMultiWOZ_1.0/split_list.json"))[split]
        data = json.load(z.open("JMultiWOZ_1.0/dialogues.json"))
    if len(ids) != 300 or len(set(ids)) != len(ids):
        raise ValueError("Incomplete split")
    output.mkdir(parents=True, exist_ok=True)
    corpus, queries = [], []
    for i, key in enumerate(ids):
        row = data[key]
        doc, bank = f"dialogue-{i}", f"bank-{i // 50}"
        turns = [
            {"role": ROLES[t["speaker"]], "text": t["utterance"]}
            for t in row["turns"] if t["utterance"].strip()
        ]
        # Preserve the task wording. The formatting and common introductory
        # travel instructions never enter the question.
        goal = "\n".join(
            html.unescape(re.sub(r"<[^>]*>", "", instruction)).strip()
            for domain, instructions in row["goal_description"].items()
            if domain != "general"
            for instruction in instructions
        ).strip()
        if not turns or not goal:
            raise ValueError(f"Empty trial {i}")
        corpus.append({"scope": bank, "id": doc, "turns": turns})
        queries.append({"scope": bank, "id": f"single-{i}", "q": goal,
                        "gold": [{"doc": doc}], "stratum": "single"})
    for start in range(0, len(corpus), 50):
        group = queries[start:start+50]
        if len({q["q"] for q in group}) != len(group):
            raise ValueError("Identical goals within a bank")
        # Disjoint pairs. Keep order fixed and leave room for the API limit.
        for a, b in zip(group[::2], group[1::2]):
            question = "次の二つの依頼に対応する記録を探してください。\n" + "\n".join(
                task["q"][:480] for task in (a, b)
            )
            queries.append({"scope": a["scope"], "id": "pair-" + a["id"],
                            "q": question, "gold": a["gold"] + b["gold"],
                            "stratum": "pair"})
    if any(len(q["q"].encode("utf-16-le")) > 2048 for q in queries):
        raise ValueError("Query exceeds recall limit")
    # A balanced first block for hardware-limited reproductions. Its singles
    # and pairs use different source records. The remaining blocks complete
    # the same trial, without repeating a question.
    first = [q for i, q in enumerate(queries[:300]) if i % 5 == 4]
    first += [q for i, q in enumerate(queries[300:]) if i % 5 in (0, 3)]
    used = {q["id"] for q in first}
    rest = [q for q in queries if q["id"] not in used]
    for suffix, rows in [
        ("corpus", corpus), ("questions", queries),
        ("balanced", first),
        ("remaining_pairs", [q for q in rest if q["stratum"] == "pair"]),
        ("remaining_singles", [q for q in rest if q["stratum"] == "single"]),
    ]:
        with (output / f"dialogue_{split}.{suffix}.jsonl").open("x") as stream:
            for row in rows:
                print(json.dumps(row, ensure_ascii=False), file=stream)
    print(len(corpus), "dialogues,", len(queries), "trials")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("split", choices=["dev", "test"])
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    prepare(args.archive, args.split, args.output)
