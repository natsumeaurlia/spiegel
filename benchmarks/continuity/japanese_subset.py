"""Export the 60-question Japanese reader diagnostic, with absolute dates.

Each bank contains one history. Use the same speakers and the same absolute
times on both engines. Answer IDs and labels stay outside the stored data.
This set is known development data and must not be used for confirmation.
"""

import argparse
import json
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

JST = timezone(timedelta(hours=9))


def date(value):
    dt = datetime.strptime(value[:10] + " " + value[-5:], "%Y/%m/%d %H:%M")
    return dt.replace(tzinfo=JST).astimezone(UTC).isoformat()


def indices(data):
    absent = [i for i, x in enumerate(data) if x["question_id"].endswith("_abs")]
    available = [i for i in range(len(data)) if i not in absent]
    if (len(available), len(absent)) != (470, 30):
        raise ValueError("Unexpected question counts")
    return absent + [available[(2 * j + 1) * len(available) // 60] for j in range(30)]


def export(data, prefix):
    questions = []
    with Path(str(prefix) + ".corpus.jsonl").open("x", encoding="utf-8") as out:
        for bank, i in enumerate(indices(data)):
            row = data[i]
            scope = f"bank-{bank}"
            docs = {}
            for j, (key, when, turns) in enumerate(
                zip(
                    row["haystack_session_ids"],
                    row["haystack_dates"],
                    row["haystack_sessions"],
                    strict=True,
                )
            ):
                # Distractors can repeat in a history. Keep every occurrence,
                # but do not silently pick one of two possible gold sources.
                if key in docs and key in row["answer_session_ids"]:
                    raise ValueError("Ambiguous reference session")
                docs[key] = f"d{bank}-{j}"
                doc = {
                    "scope": scope,
                    "id": docs[key],
                    "at": date(when),
                    "turns": [{"role": t["role"], "text": t["content"]} for t in turns],
                }
                print(json.dumps(doc, ensure_ascii=False), file=out)
            absent = row["question_id"].endswith("_abs")
            questions.append(
                {
                    "scope": scope,
                    "id": f"item-{i}",
                    "at": date(row["question_date"]),
                    "q": row["question"],
                    "absent": absent,
                    "gold": []
                    if absent
                    else [{"doc": docs[k]} for k in row["answer_session_ids"]],
                }
            )
    with Path(str(prefix) + ".questions.jsonl").open("x", encoding="utf-8") as out:
        for q in questions:
            print(json.dumps(q, ensure_ascii=False), file=out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("prefix", type=Path)
    args = parser.parse_args()
    export(json.loads(args.dataset.read_text(encoding="utf-8")), args.prefix)
