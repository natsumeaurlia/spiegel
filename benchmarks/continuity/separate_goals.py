"""Extra comparison for a caller that already has the two original requests.

Reuse the independent single-goal results. No gold source is consulted for
selection or interleaving. This uses two searches and the full original
requests, so it is a diagnostic, separate from the one-query protocol.
"""

import argparse
import json
from itertools import zip_longest
from pathlib import Path

from score_dialogues import read


def split(questions, run):
    if questions.keys() != run.keys():
        raise ValueError("Expected the complete single and paired trials")
    for key, question in questions.items():
        if question["stratum"] == "single":
            yield run[key]
            continue
        if question["stratum"] != "pair" or not key.startswith("pair-single-"):
            raise ValueError("Unknown trial")
        first = int(key.split("-")[-1])
        keys = [f"single-{n}" for n in (first, first + 1)]
        text = "\n".join(questions[k]["q"][:480] for k in keys)
        if any(questions[k]["scope"] != question["scope"] for k in keys) or not (
            question["q"].endswith("\n" + text)
        ):
            raise ValueError("Invalid pair composition")
        seen, hits = set(), []
        for rows in zip_longest(*(run[k]["hits"][:8] for k in keys)):
            for hit in rows:
                if hit is None:
                    continue
                pair = hit["doc"], hit["text"]
                if pair not in seen:
                    hits.append(hit)
                    seen.add(pair)
        yield {
            "id": key,
            "hits": hits[:8],
            "elapsed": sum(run[k]["elapsed"] for k in keys),
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("questions", type=Path)
    parser.add_argument("run", type=Path)
    args = parser.parse_args()
    for result in split(read(args.questions), read(args.run)):
        print(json.dumps(result, ensure_ascii=False))
